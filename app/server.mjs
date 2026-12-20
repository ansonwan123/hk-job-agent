/**
 * Multi-source job discovery & unified console -- local server.
 *
 * Zero dependencies. Requires Node >= 22.5 (global fetch + WebSocket + node:sqlite + node:tls).
 *
 *   node app/server.mjs [--port 8787]
 */
import http from 'node:http';
import tls from 'node:tls';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, extname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeJob } from './lib/normalize.mjs';
import { evaluateJob } from './lib/filter.mjs';
import * as store from './lib/store.mjs';
import * as cdp from './lib/cdp.mjs';
import { applyToJob, answersSnapshot, flowAvailable } from './lib/apply.mjs';
import { contactJob } from './lib/contact.mjs';
import { runAgent } from './lib/agent.mjs';
import { chat, llmAvailable, llmConfig } from './lib/llm.mjs';
import { readCvText } from './lib/cv.mjs';
import * as chatStore from './lib/chat.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, 'public');
const DATA = join(HERE, 'data');
const SHOTS = join(DATA, 'shots');
const LOCAL_CFG_PATH = join(HERE, 'config.local.json');
const APPROVAL_STORE_PATH = join(DATA, 'email-approval-queue.json');
const SUPPRESSED_STORE_PATH = join(DATA, 'email-approval-suppressed.json');

const ADAPTERS = [
  (await import('./adapters/jobsdb.mjs')).default,
  (await import('./adapters/ctgoodjobs.mjs')).default,
  (await import('./adapters/boss.mjs')).default,
  (await import('./adapters/unitree.mjs')).default,
  (await import('./adapters/tencent.mjs')).default,
  (await import('./adapters/meituan.mjs')).default,
  (await import('./adapters/greenhouse.mjs')).default,
  (await import('./adapters/ashby.mjs')).default,
  (await import('./adapters/lever.mjs')).default,
];

const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : 8787);

store.init(join(DATA, 'jobs.db'));
chatStore.init(join(DATA, 'chat.json'));

/** Append a notice, but never twice in a row with the same text. */
function notifyOnce(text, kind = 'notice') {
  const last = chatStore.list().slice(-1)[0];
  if (last && last.text === text) return last;
  return chatStore.append('ai', text, kind);
}

/**
 * Tell the assistant tab what an AI run did. Without this the run only appears
 * in the search pane, and a Cloudflare/login wall never reaches the user.
 */
function reportAgentRun(out, kept) {
  const steps = out.steps || [];
  const searched = steps.filter((s) => s.tool === 'search_jobs');
  const bySource = new Map();
  for (const s of searched) {
    if (!s.source) continue;
    bySource.set(s.source, (bySource.get(s.source) || 0) + (s.count || 0));
  }

  const lines = [`AI 搜索完成：保留 ${kept} 个岗位，${out.rounds || 0} 轮，${Math.round((out.ms || 0) / 1000)} 秒。`];
  if (bySource.size) {
    const parts = [...bySource].map(([id, n]) => `${ADAPTERS.find((a) => a.id === id)?.label || id} ${n} 条`);
    lines.push(`查了：${parts.join('、')}`);
  }
  if (out.note) lines.push(out.note);
  if (out.forced) lines.push('（轮次用尽，按已有结果收尾）');
  chatStore.append('ai', lines.join('\n'), 'run');

  for (const s of steps.filter((x) => x.needsHuman)) {
    const label = ADAPTERS.find((a) => a.id === s.source)?.label || s.source;
    const why = s.needsHuman === 'challenge-timeout' ? 'Cloudflare 验证没在等待时间内通过' : s.needsHuman;
    notifyOnce(`${label} 需要你处理：${why}。浏览器窗口已经切到那一页，处理完跟我说一声，我重跑。`);
  }
}

/** JobsDB clusters that are still worth attempting (external ones are skipped). */
function applyCandidates() {
  const out = [];
  for (const c of store.listClusters({ limit: 500 })) {
    const p = (c.postings || []).find((x) => x.source === 'jobsdb');
    if (!p) continue;
    const st = c.application && c.application.status;
    if (st && ['submitted', 'already-applied', 'contacted', 'external'].includes(st)) continue;
    out.push({
      fingerprint: c.fingerprint,
      title: c.title,
      jobId: p.source_id ?? p.sourceId,
      at: (c.application && c.application.at) || '',
      tried: Boolean(c.application),
    });
  }
  // never-attempted first, oldest attempt last, so a second batch moves forward
  out.sort((a, b) => a.at.localeCompare(b.at));
  return out;
}

/** How many jobs have never been attempted. */
function remainingJobs() {
  return applyCandidates().filter((c) => !c.tried).length;
}

/** Progress of the batch currently running (or the last one). */
let batch = { running: false, submit: false, total: 0, done: 0, current: null, results: [] };

/** Boss has no applications - it has greetings. Separate queue, separate cap. */
let contactBatch = { running: false, total: 0, done: 0, current: null, results: [] };

/** Boss clusters worth greeting: no 'contacted' in the ledger, never tried first. */
function greetCandidates() {
  const out = [];
  for (const c of store.listClusters({ limit: 500 })) {
    const p = (c.postings || []).find((x) => x.source === 'boss');
    if (!p) continue;
    const st = c.application && c.application.status;
    if (st && ['contacted', 'submitted', 'already-applied', 'external'].includes(st)) continue;
    out.push({
      fingerprint: c.fingerprint,
      title: c.title,
      jobId: p.source_id ?? p.sourceId,
      url: p.url,
      at: (c.application && c.application.at) || '',
      tried: Boolean(c.application),
    });
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  return out;
}

const greetRemaining = () => greetCandidates().filter((c) => !c.tried).length;

/** Live snapshot handed to the assistant so it never has to guess numbers. */
function chatContext() {
  const s = store.stats();
  const waiting = [...health.values()].filter((h) => h.needsHuman || h.waiting);
  const lines = [
    `本地岗位库：${s.clusters} 个岗位 / ${s.postings} 条来源记录`,
    `需要人处理：${waiting.length ? waiting.map((h) => `${h.label}(${h.needsHuman ? h.needsHuman.reason : 'waiting'})`).join('、') : '无'}`,
    `可用来源：${ADAPTERS.map((a) => a.id).join(', ')}`,
    `能力：关键词搜索、AI 搜索、JobsDB 批量投递(apply-all)、Boss 打招呼、导出邮件草稿`,
  ];
  return lines.join('\n');
}

const health = new Map(
  ADAPTERS.map((a) => [
    a.id,
    { id: a.id, label: a.label, region: a.region, kind: a.kind, note: a.note, status: 'idle', ms: 0, found: 0, error: null, at: null },
  ])
);

// ---------------------------------------------------------------- JSON helpers

function readJsonSafe(p, fallback) {
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonSafe(p, data) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

const APP_CONFIG = readJsonSafe(join(HERE, 'config.json'), {});

function mergedSettings() {
  const local = readJsonSafe(LOCAL_CFG_PATH, {});
  const llm = llmConfig();
  return {
    llm: {
      baseURL: llm.baseURL,
      model: llm.model,
      apiKey: llm.apiKey,
      hasKey: Boolean(llm.apiKey),
    },
    filters: {
      maxPages: Number(local.filters?.maxPages ?? APP_CONFIG.filters?.maxPages ?? 2),
      maxCardsPerPage: Number(local.filters?.maxCardsPerPage ?? APP_CONFIG.filters?.maxCardsPerPage ?? 10),
      fetchJobDetails: local.filters?.fetchJobDetails !== undefined
        ? Boolean(local.filters.fetchJobDetails)
        : (APP_CONFIG.filters?.fetchJobDetails !== false),
      minSalaryHkd: Number(local.filters?.minSalaryHkd ?? APP_CONFIG.filters?.minSalaryHkd ?? 0),
      maxSalaryHkd: Number(local.filters?.maxSalaryHkd ?? APP_CONFIG.filters?.maxSalaryHkd ?? 0),
      maxRequiredExperienceYears: Number(local.filters?.maxRequiredExperienceYears ?? APP_CONFIG.filters?.maxRequiredExperienceYears ?? 5),
      minSkillOverlap: Number(local.filters?.minSkillOverlap ?? APP_CONFIG.filters?.minSkillOverlap ?? 0),
      maxJobAgeDays: Number(local.filters?.maxJobAgeDays ?? APP_CONFIG.filters?.maxJobAgeDays ?? 0),
      disallowedTitleKeywords: Array.isArray(local.filters?.disallowedTitleKeywords)
        ? local.filters.disallowedTitleKeywords
        : (APP_CONFIG.filters?.disallowedTitleKeywords || []),
    },
    profile: {
      fullName: local.profile?.fullName || 'Candidate',
      email: local.profile?.email || '',
      phone: local.profile?.phone || '',
      skills: local.profile?.skills || ['python', 'sql', 'machine learning', 'llm'],
    },
    email: {
      smtpServer: local.email?.smtpServer || APP_CONFIG.email?.smtpServer || 'smtp.gmail.com',
      smtpPort: Number(local.email?.smtpPort || APP_CONFIG.email?.smtpPort || 587),
      sender: process.env.EMAIL_SENDER || local.email?.sender || '',
      password: process.env.EMAIL_SMTP_PASSWORD || local.email?.password || '',
      targetRecipient: local.email?.targetRecipient || '',
      allowedRecipients: local.email?.allowedRecipients || [],
      cvPath: local.email?.cvPath || '',
      dryRun: local.email?.dryRun !== undefined ? Boolean(local.email.dryRun) : true,
    },
  };
}

// ---------------------------------------------------------- Pre-flight Checker

async function runPreflight({ mode = 'search', sources = [], goal = '', q = '' } = {}) {
  const errors = [];
  const warnings = [];
  const cfg = mergedSettings();
  const picked = sources.length ? sources : ADAPTERS.map((a) => a.id);
  const needsBrowser = ADAPTERS.some((a) => picked.includes(a.id) && a.kind === 'browser');

  if (mode === 'search' && !String(q || '').trim()) {
    errors.push('Search keywords are required before starting a search.');
  }
  if (mode === 'agent') {
    if (!String(goal || '').trim()) errors.push('AI search goal is required.');
    if (!llmAvailable()) {
      errors.push('Missing DeepSeek API Key: please enter DEEPSEEK_API_KEY in Settings and save before running AI Search.');
    }
  } else if (!llmAvailable()) {
    warnings.push('DEEPSEEK_API_KEY is not set (Keyword Search works normally, but AI Search is locked).');
  }

  let cdpStatus = { reachable: false };
  if (needsBrowser) {
    cdpStatus = await cdp.probe();
    if (!cdpStatus.reachable && !cdpStatus.chrome) {
      errors.push('Browser source selected (JobsDB / CTgoodjobs / Boss), but Chrome/Edge was not found and CDP 9222 is unreachable.');
    } else if (!cdpStatus.reachable) {
      warnings.push('Chrome CDP 9222 is not active yet (Chrome will auto-launch when you run a browser search).');
    }
  }

  if (cfg.email.cvPath && !existsSync(cfg.email.cvPath)) {
    warnings.push(`CV attachment path does not exist: ${cfg.email.cvPath} (emails will send without CV attachment).`);
  }

  if (mode === 'send-live') {
    if (!cfg.email.smtpServer || !cfg.email.sender || !cfg.email.password) {
      errors.push('Live Send requires SMTP Server, Sender Email, and App Password in Settings.');
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    llmReady: llmAvailable(),
    cdpReachable: Boolean(cdpStatus.reachable),
    smtpReady: Boolean(cfg.email.smtpServer && cfg.email.sender && cfg.email.password),
  };
}

// ------------------------------------------------ Built-in Zero-Dep SMTP Client

function sendSmtpMail({ host, port, user, pass, from, to, subject, body, attachmentPath }) {
  return new Promise((resolve, reject) => {
    const cleanPass = String(pass || '').replace(/\s+/g, '');
    const boundary = `----=_Part_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const lines = [
      `From: <${from}>`,
      `To: <${to}>`,
      `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    ];

    if (attachmentPath && existsSync(attachmentPath)) {
      const fileBuf = readFileSync(attachmentPath);
      const fname = basename(attachmentPath);
      lines.push(
        `--${boundary}`,
        `Content-Type: application/pdf; name="${fname}"`,
        `Content-Disposition: attachment; filename="${fname}"`,
        'Content-Transfer-Encoding: base64',
        '',
        fileBuf.toString('base64').replace(/(.{76})/g, '$1\r\n')
      );
    }
    lines.push(`--${boundary}--`, '');
    const rawMsg = lines.join('\r\n').replace(/^\./gm, '..');

    let step = 0;
    let buf = '';
    let socket = port === 465
      ? tls.connect({ host, port, servername: host, timeout: 20000 })
      : net.connect({ host, port, timeout: 20000 });

    const sendCmd = (cmd) => socket.write(cmd + '\r\n');
    const fail = (err) => {
      try { socket.destroy(); } catch {}
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const attachHandlers = (sock) => {
      sock.on('error', fail);
      sock.on('timeout', () => fail(new Error('SMTP connection timeout')));
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const parts = buf.split('\r\n');
        buf = parts.pop() || '';
        for (const line of parts) {
          if (!line || /^\d{3}-/.test(line)) continue;
          const code = Number(line.slice(0, 3));
          if (code >= 400) return fail(new Error(`SMTP ${line}`));

          if (step === 0 && code === 220) {
            step = 1;
            sendCmd('EHLO localhost');
          } else if (step === 1 && code === 250) {
            if (port !== 465) {
              step = 2;
              sendCmd('STARTTLS');
            } else {
              step = 4;
              sendCmd('AUTH LOGIN');
            }
          } else if (step === 2 && code === 220) {
            step = 3;
            sock.removeAllListeners('data');
            sock.removeAllListeners('error');
            const tlsSock = tls.connect({ socket: sock, servername: host });
            socket = tlsSock;
            attachHandlers(tlsSock);
            tlsSock.once('secureConnect', () => sendCmd('EHLO localhost'));
          } else if (step === 3 && code === 250) {
            step = 4;
            sendCmd('AUTH LOGIN');
          } else if (step === 4 && code === 334) {
            step = 5;
            sendCmd(Buffer.from(user, 'utf8').toString('base64'));
          } else if (step === 5 && code === 334) {
            step = 6;
            sendCmd(Buffer.from(cleanPass, 'utf8').toString('base64'));
          } else if (step === 6 && code === 235) {
            step = 7;
            sendCmd(`MAIL FROM:<${from}>`);
          } else if (step === 7 && code === 250) {
            step = 8;
            sendCmd(`RCPT TO:<${to}>`);
          } else if (step === 8 && (code === 250 || code === 251)) {
            step = 9;
            sendCmd('DATA');
          } else if (step === 9 && code === 354) {
            step = 10;
            socket.write(rawMsg + '\r\n.\r\n');
          } else if (step === 10 && code === 250) {
            step = 11;
            sendCmd('QUIT');
            resolve({ ok: true });
          }
        }
      });
    };
    attachHandlers(socket);
  });
}

// --------------------------------------------------------- Approval Queue Sync

function readSuppressed() {
  const raw = readJsonSafe(SUPPRESSED_STORE_PATH, {});
  if (Array.isArray(raw)) return new Set(raw.filter(Boolean));
  if (Array.isArray(raw.keys)) return new Set(raw.keys.filter(Boolean));
  return new Set(Object.keys(raw).filter((key) => raw[key]));
}

function addSuppressed(keys) {
  const set = readSuppressed();
  for (const key of keys || []) if (key) set.add(key);
  writeJsonSafe(SUPPRESSED_STORE_PATH, { keys: [...set].sort() });
  return set;
}

function syncApprovalQueueFromClusters(clusters) {
  const queue = readJsonSafe(APPROVAL_STORE_PATH, {});
  const suppressed = readSuppressed();
  const cfg = mergedSettings();
  const skillsStr = (cfg.profile.skills || []).slice(0, 8).join(', ') || 'Python, SQL, Machine Learning, LLM';
  let added = 0;
  let removed = 0;

  // Cleared/sent jobs are permanently suppressed and must not come back.
  for (const key of Object.keys(queue)) {
    if (suppressed.has(key)) {
      delete queue[key];
      removed++;
    }
  }

  // Migrate drafts created before AI refinement existed.
  for (const item of Object.values(queue)) {
    if (item.refined === undefined) item.refined = false;
    if (item.draftSource === undefined) item.draftSource = 'template';
    if (item.refinedAt === undefined) item.refinedAt = null;
    if (item.refineError === undefined) item.refineError = null;
    if (item.edited === undefined) item.edited = false;
    if (item.language === undefined) item.language = null;
  }

  for (const c of clusters) {
    const key = c.fingerprint;
    if (!key || queue[key] || suppressed.has(key)) continue;
    const primary = (c.postings && c.postings[0]) || {};
    const role = c.title || 'AI / Machine Learning Role';
    const company = c.company || 'Hiring Team';
    const url = primary.url || '';
    queue[key] = {
      key,
      title: role,
      company,
      source: primary.source || '',
      url,
      to: cfg.email.targetRecipient || '',
      subject: `Application for ${role} - ${cfg.profile.fullName}`,
      body:
        `Dear ${company} Hiring Team,\n\n` +
        `I am writing to apply for the ${role} position at ${company}${url ? ` (${url})` : ''}.\n\n` +
        `I bring hands-on experience in ${skillsStr} and practical problem-solving skills. ` +
        `My CV is attached for your review, and I would welcome the opportunity to discuss how I can contribute.\n\n` +
        `Best regards,\n${cfg.profile.fullName}\n${cfg.profile.email} | ${cfg.profile.phone}`,
      approved: false,
      sent: false,
      sentAt: null,
      refined: false,
      draftSource: 'template',
      refinedAt: null,
      refineError: null,
      edited: false,
      language: null,
    };
    added++;
  }
  writeJsonSafe(APPROVAL_STORE_PATH, queue);
  return { queue: Object.values(queue), added, removed };
}

// ------------------------------------------------------- LLM Draft Refinement

function parseDraftResponse(content) {
  let text = String(content || '').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  const coerce = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    const subject = String(obj.subject || '').trim();
    const body = String(obj.body || '').trim();
    return subject && body ? { subject, body } : null;
  };

  try {
    const parsed = coerce(JSON.parse(text));
    if (parsed) return parsed;
  } catch {
    /* try harder below */
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = coerce(JSON.parse(text.slice(start, end + 1)));
      if (parsed) return parsed;
    } catch {
      /* fall through */
    }
  }

  const match = text.match(/^\s*Subject\s*:\s*(.+)$/im);
  if (match) {
    const body = text.slice(match.index + match[0].length).replace(/^\s*\n/, '').trim();
    if (body) return { subject: match[1].trim(), body };
  }
  return null;
}

function countCjk(text) {
  return (String(text || '').match(/[\u3400-\u9fff]/g) || []).length;
}

function draftLanguage(role, jd) {
  const chinese = countCjk(role) > 0 || countCjk(jd) > 0;
  if (chinese) {
    return {
      code: 'zh',
      label: 'Chinese',
      instruction:
        'The job title or job advertisement is in Chinese. Write the ENTIRE subject and body in Chinese, ' +
        'using the same Chinese script as the job ad (Simplified or Traditional). Use a natural Chinese business email: ' +
        'Chinese greeting (e.g. 尊敬的招聘经理：), Chinese sign-off, and no English sentences. ' +
        'Aim for roughly 300-450 Chinese characters. ' +
        'The only Latin text allowed is the candidate email address and proper nouns normally written in Latin letters.',
    };
  }
  return {
    code: 'en',
    label: 'English',
    instruction:
      'The job title and job advertisement are not in Chinese. Write the ENTIRE subject and body in English. ' +
      'Use a standard English greeting (e.g. "Dear Hiring Manager,") and English sign-off. Do not write the email in Chinese.',
  };
}

async function refineQueueItem(item, cfg, cvText) {
  const context = store.draftContext(item.key);
  const descriptions = (context?.postings || [])
    .map((p) => String(p.description || '').trim())
    .filter(Boolean);
  const jd = [...new Set(descriptions)].join('\n\n---\n\n').slice(0, 7000);
  const role = item.title || context?.title || 'the advertised role';
  const company = item.company || context?.company || 'your company';
  const location = context?.location || 'Hong Kong';
  const url = item.url || context?.postings?.[0]?.url || '';
  const skills = (cfg.profile.skills || []).join(', ') || 'not specified';
  const language = draftLanguage(role, jd);

  const system = [
    'You are an expert career coach writing one job-application email.',
    'Use ONLY facts explicitly present in the candidate profile, skills list, and CV text supplied by the user.',
    'Never invent employers, degrees, certifications, metrics, or experience. If the CV does not prove a skill, do not claim it.',
    'Match the candidate to the job requirements, but stay strictly truthful and specific.',
    'Return ONLY valid JSON with this exact shape: {"subject":"...","body":"..."}',
    'Subject: a concise application subject, max 120 characters.',
    'Body: 120-180 words, professional and warm, 3-4 short paragraphs.',
    'Reference 2-4 specific job requirements the candidate genuinely matches. Mention the role and company.',
    'Include one concrete, truthful achievement or project from the CV when relevant. State that the CV is attached.',
    'Sign off with the candidate profile name, email, and phone. The profile name is authoritative even if the CV shows a different name. No placeholders like [Company] or [Skill].',
    'The EMAIL LANGUAGE instruction in the user message is mandatory. Write BOTH the subject and body in that language. Never mix languages.',
  ].join(' ');

  const user = [
    `EMAIL LANGUAGE REQUIREMENT`,
    language.instruction,
    '',
    `CANDIDATE PROFILE`,
    `Name: ${cfg.profile.fullName || 'Candidate'}`,
    `Email: ${cfg.profile.email || ''}`,
    `Phone: ${cfg.profile.phone || ''}`,
    `Configured skills: ${skills}`,
    '',
    `CV TEXT`,
    cvText,
    '',
    `JOB ADVERTISEMENT`,
    `Title: ${role}`,
    `Company: ${company}`,
    `Location: ${location}`,
    url ? `URL: ${url}` : '',
    '',
    jd || 'No full job description was stored; use the title and company to tailor the email.',
    '',
    `Write the application email now in ${language.label}. Return only the JSON object.`,
  ].filter((line) => line !== undefined).join('\n');

  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  let parsed = null;
  let problem = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const correction =
      attempt === 0
        ? ''
        : `\n\nCORRECTION: Your previous response did not satisfy the language requirement. Rewrite the entire subject and body in ${language.label} only.`;
    const { message } = await chat(
      [
        messages[0],
        { role: 'user', content: user + correction },
      ],
      { temperature: 0.4, maxTokens: 1200, timeoutMs: 90000 }
    );

    const candidate = parseDraftResponse(message?.content);
    if (!candidate) {
      problem = 'not a usable subject/body JSON object';
      continue;
    }
    if (candidate.body.length < 80) {
      problem = 'body too short';
      continue;
    }
    if (language.code === 'zh' && countCjk(candidate.body) < 30) {
      problem = 'the email body was not written in Chinese';
      continue;
    }
    parsed = candidate;
    break;
  }

  if (!parsed) {
    throw new Error(`LLM did not return a usable ${language.label} draft (${problem || 'unknown reason'}).`);
  }

  return {
    subject: parsed.subject.slice(0, 200),
    body: parsed.body.slice(0, 9000),
    language: language.code,
  };
}

async function refineDrafts(keys, cfg, cvText) {
  const queue = readJsonSafe(APPROVAL_STORE_PATH, {});
  const targets = keys.map((key) => queue[key]).filter((item) => item && !item.sent);
  const results = [];
  let cursor = 0;

  const worker = async () => {
    while (cursor < targets.length) {
      const item = targets[cursor++];
      try {
        const draft = await refineQueueItem(item, cfg, cvText);
        const row = queue[item.key];
        if (row) {
          row.subject = draft.subject;
          row.body = draft.body;
          row.refined = true;
          row.draftSource = 'llm';
          row.refinedAt = new Date().toISOString();
          row.refineError = null;
          row.edited = false;
          row.language = draft.language;
        }
        results.push({ key: item.key, company: item.company, ok: true, message: 'Refined with AI' });
      } catch (err) {
        const row = queue[item.key];
        if (row) row.refineError = String(err.message || err);
        results.push({ key: item.key, company: item.company, ok: false, message: String(err.message || err) });
      }
    }
  };

  const concurrency = Math.min(3, Math.max(1, targets.length));
  await Promise.all(Array.from({ length: concurrency }, worker));
  writeJsonSafe(APPROVAL_STORE_PATH, queue);
  return results;
}

// ---------------------------------------------------------------- HTTP helpers

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function body(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

async function serveStatic(res, rel) {
  const path = join(PUBLIC, rel);
  if (!path.startsWith(PUBLIC) || !existsSync(path)) return false;
  const buf = await readFile(path);
  res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  res.end(buf);
  return true;
}

// ------------------------------------------------------------------- searching

let searching = false;
let applying = false;
let contacting = false;
let agentRunning = false;

const runCtl = { ac: null };
const beginRun = () => {
  const ac = new AbortController();
  runCtl.ac = ac;
  return ac;
};
const endRun = (ac) => {
  if (runCtl.ac === ac) runCtl.ac = null;
};

const browserProfileDir = () =>
  process.env.JOB_RADAR_PROFILE || APP_CONFIG.browser?.profileDir || join(DATA, 'chrome-profile');

async function runSearch(query, picked, signal = null, overrides = {}) {
  const q = String(query || '').trim();
  const baseCfg = mergedSettings();
  const cfg = {
    ...baseCfg,
    filters: {
      ...baseCfg.filters,
      ...(overrides.maxPages ? { maxPages: Number(overrides.maxPages) } : {}),
      ...(overrides.maxRequiredExperienceYears !== undefined && overrides.maxRequiredExperienceYears !== ''
        ? { maxRequiredExperienceYears: Number(overrides.maxRequiredExperienceYears) }
        : {}),
      ...(overrides.minSalaryHkd !== undefined && overrides.minSalaryHkd !== ''
        ? { minSalaryHkd: Number(overrides.minSalaryHkd) }
        : {}),
      ...(overrides.maxSalaryHkd !== undefined && overrides.maxSalaryHkd !== ''
        ? { maxSalaryHkd: Number(overrides.maxSalaryHkd) }
        : {}),
    },
  };
  const applyFilters = overrides.applyFilters !== false;
  const active = ADAPTERS.filter((a) => picked.includes(a.id));
  const limit = 60;

  if (active.some((a) => a.kind === 'browser')) {
    await cdp.ensureBrowser({ profileDir: browserProfileDir() });
  }

  for (const h of health.values()) {
    if (!picked.includes(h.id)) {
      h.status = 'idle';
      h.found = 0;
      h.ms = 0;
      h.error = null;
      h.needsHuman = null;
    }
  }

  const runOne = async (a) => {
    const h = health.get(a.id);
    const t0 = Date.now();
    h.status = 'running';
    h.error = null;
    h.waiting = null;
    try {
      const out = await withAbort(
        withTimeout(
          a.search(q, {
            limit,
            cdp,
            settings: cfg,
            signal,
            onWait: (info) => {
              h.waiting = info;
              if (info && info.reason) {
                const what = info.reason === 'challenge' ? 'Cloudflare 验证' : info.reason === 'login' ? '登录' : info.reason;
                notifyOnce(`${a.label} 卡在${what}，浏览器已经切到那一页。你在窗口里处理一下，我这边会继续等。`);
              }
            },
          }),
          a.kind === 'browser' ? 210000 : 20000
        ),
        signal
      );
      const jobs = (Array.isArray(out) ? out : out.jobs || []).map((j) => makeJob(a, j));
      h.status = 'ok';
      h.found = jobs.length;
      h.ms = Date.now() - t0;
      h.needsHuman = out && out.needsHuman ? out.needsHuman : null;
      h.at = new Date().toISOString();
      return { id: a.id, jobs };
    } catch (err) {
      h.status = 'error';
      h.error = String(err.message || err);
      h.ms = Date.now() - t0;
      h.found = 0;
      h.at = new Date().toISOString();
      return { id: a.id, jobs: [] };
    }
  };

  const apiAdapters = active.filter((a) => a.kind !== 'browser');
  const browserAdapters = active.filter((a) => a.kind === 'browser');
  const results = await Promise.all(apiAdapters.map(runOne));
  for (const a of browserAdapters) {
    if (signal?.aborted) break;
    results.push(await runOne(a));
  }

  const rawJobs = results.flatMap((r) => r.jobs);
  let filteredOut = 0;
  const jobs = applyFilters
    ? rawJobs.filter((j) => {
        const verdict = evaluateJob(j, cfg);
        if (!verdict.pass) filteredOut++;
        return verdict.pass;
      })
    : rawJobs;

  const { fresh } = store.upsert(jobs);
  const clusters = store.clustersByIds([...new Set(jobs.map((j) => j.cluster))]);
  store.recordRun({ query: q, sources: picked.join(','), found: jobs.length, fresh: fresh.length });
  syncApprovalQueueFromClusters(clusters);

  // Tell the user, in the assistant tab, when a site is waiting on them.
  const waiting = picked.map((id) => health.get(id)).filter((h) => h && h.needsHuman);
  for (const h of waiting) {
    const what = h.needsHuman.reason === 'challenge-timeout' ? 'Cloudflare 验证' : h.needsHuman.reason === 'login-required' ? '登录' : h.needsHuman.reason;
    notifyOnce(`${h.label} 这次没抓到：需要你过一下${what}。浏览器窗口已经切到那一页，处理完跟我说一声，我重跑。`);
  }
  if (!signal?.aborted) {
    const failed = picked.map((id) => health.get(id)).filter((h) => h && h.status === 'error');
    const failLine = failed.length
      ? `失败：${failed.map((h) => `${h.label}(${(h.error || 'error').slice(0, 80)})`).join('、')}`
      : '';
    chatStore.append(
      'ai',
      [
        `搜索完成：「${q}」保留 ${jobs.length} 个（原始 ${rawJobs.length}，过滤掉 ${filteredOut}），新增 ${fresh.length} 个。`,
        failLine,
        waiting.length ? '有来源需要你处理，见上一条。' : '',
      ]
        .filter(Boolean)
        .join('\n'),
      'run'
    );
  }

  return {
    query: q,
    stopped: Boolean(signal?.aborted),
    rawFound: rawJobs.length,
    filteredOut,
    found: jobs.length,
    fresh: fresh.length,
    clusters: clusters.length,
    sources: [...health.values()],
    jobs: clusters,
  };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))]);
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve({ jobs: [] });
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ jobs: [] });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); if (signal.aborted) resolve({ jobs: [] }); else reject(e); }
    );
  });
}

// ---------------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return (await serveStatic(res, 'index.html')) || json(res, 404, { error: 'no ui' });
    }
    if (req.method === 'GET' && (await serveStatic(res, url.pathname.slice(1)))) return;

    // ---- Pre-flight & Settings ------------------------------------------

    if (url.pathname === '/api/preflight' && req.method === 'POST') {
      const b = await body(req);
      return json(res, 200, await runPreflight(b));
    }

    if (url.pathname === '/api/settings' && req.method === 'GET') {
      return json(res, 200, mergedSettings());
    }

    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const b = await body(req);
      const cur = readJsonSafe(LOCAL_CFG_PATH, {});
      if (b.llm) {
        cur.llm = {
          baseURL: String(b.llm.baseURL || cur.llm?.baseURL || 'https://api.deepseek.com/v1').trim(),
          model: String(b.llm.model || cur.llm?.model || 'deepseek-chat').trim(),
          apiKey: String(b.llm.apiKey !== undefined ? b.llm.apiKey : cur.llm?.apiKey || '').trim(),
        };
        if (cur.llm.apiKey) process.env.DEEPSEEK_API_KEY = cur.llm.apiKey;
      }
      if (b.filters) {
        cur.filters = {
          maxPages: Math.max(1, Math.min(10, Number(b.filters.maxPages ?? 2))),
          maxCardsPerPage: Math.max(1, Math.min(25, Number(b.filters.maxCardsPerPage ?? 10))),
          fetchJobDetails: Boolean(b.filters.fetchJobDetails),
          minSalaryHkd: Number(b.filters.minSalaryHkd ?? 0),
          maxSalaryHkd: Number(b.filters.maxSalaryHkd ?? 0),
          maxRequiredExperienceYears: Number(b.filters.maxRequiredExperienceYears ?? 5),
          minSkillOverlap: Number(b.filters.minSkillOverlap ?? 0),
          maxJobAgeDays: Number(b.filters.maxJobAgeDays ?? 0),
          disallowedTitleKeywords: Array.isArray(b.filters.disallowedTitleKeywords)
            ? b.filters.disallowedTitleKeywords
            : String(b.filters.disallowedTitleKeywords || '').split(',').map((x) => x.trim()).filter(Boolean),
        };
      }
      if (b.profile) {
        cur.profile = {
          fullName: String(b.profile.fullName || 'Candidate').trim(),
          email: String(b.profile.email || '').trim(),
          phone: String(b.profile.phone || '').trim(),
          skills: Array.isArray(b.profile.skills)
            ? b.profile.skills
            : String(b.profile.skills || '').split(',').map((x) => x.trim()).filter(Boolean),
        };
      }
      if (b.email) {
        cur.email = {
          smtpServer: String(b.email.smtpServer || 'smtp.gmail.com').trim(),
          smtpPort: Number(b.email.smtpPort || 587),
          sender: String(b.email.sender || '').trim(),
          password: String(b.email.password || '').trim(),
          targetRecipient: String(b.email.targetRecipient || '').trim(),
          allowedRecipients: Array.isArray(b.email.allowedRecipients)
            ? b.email.allowedRecipients
            : String(b.email.allowedRecipients || '').split(',').map((x) => x.trim()).filter(Boolean),
          cvPath: String(b.email.cvPath || '').trim(),
          dryRun: b.email.dryRun !== false,
        };
      }
      writeJsonSafe(LOCAL_CFG_PATH, cur);
      return json(res, 200, { ok: true, settings: mergedSettings() });
    }

    // ---- Email Approval Gate --------------------------------------------

    if (url.pathname === '/api/email/queue' && req.method === 'GET') {
      const synced = syncApprovalQueueFromClusters(store.listClusters({ limit: 200 }));
      const suppressed = readSuppressed();
      return json(res, 200, { queue: synced.queue.filter((item) => !suppressed.has(item.key)) });
    }

    if (url.pathname === '/api/email/update' && req.method === 'POST') {
      const b = await body(req);
      const queue = readJsonSafe(APPROVAL_STORE_PATH, {});
      if (b.key && queue[b.key]) {
        if (b.to !== undefined) queue[b.key].to = String(b.to).trim();
        if (b.subject !== undefined) {
          queue[b.key].subject = String(b.subject);
          queue[b.key].edited = true;
        }
        if (b.body !== undefined) {
          queue[b.key].body = String(b.body);
          queue[b.key].edited = true;
        }
        if (b.approved !== undefined) queue[b.key].approved = Boolean(b.approved);
        writeJsonSafe(APPROVAL_STORE_PATH, queue);
      }
      return json(res, 200, { ok: true, queue: Object.values(queue) });
    }

    if (url.pathname === '/api/email/approve-bulk' && req.method === 'POST') {
      const b = await body(req);
      const queue = readJsonSafe(APPROVAL_STORE_PATH, {});
      const keys = Array.isArray(b.keys) ? b.keys : [];
      const approve = b.approved !== false;
      let changed = 0;
      for (const key of keys) {
        const item = queue[key];
        if (item && !item.sent && item.approved !== approve) {
          item.approved = approve;
          changed++;
        }
      }
      if (changed) writeJsonSafe(APPROVAL_STORE_PATH, queue);
      return json(res, 200, { ok: true, changed, queue: Object.values(queue) });
    }

    if (url.pathname === '/api/email/delete' && req.method === 'POST') {
      const b = await body(req);
      const queue = readJsonSafe(APPROVAL_STORE_PATH, {});
      const keys = (Array.isArray(b.keys) ? b.keys : []).filter((key) => queue[key]);
      for (const key of keys) delete queue[key];
      if (keys.length) {
        addSuppressed(keys);
        writeJsonSafe(APPROVAL_STORE_PATH, queue);
      }
      return json(res, 200, { ok: true, deleted: keys.length, queue: Object.values(queue) });
    }

    if (url.pathname === '/api/email/refine' && req.method === 'POST') {
      if (!llmAvailable()) return json(res, 400, { ok: false, error: 'No LLM API key. Add one in Settings first.' });
      const b = await body(req);
      const queue = readJsonSafe(APPROVAL_STORE_PATH, {});
      const keys = (Array.isArray(b.keys) ? b.keys : []).filter((key) => queue[key] && !queue[key].sent);
      if (!keys.length) return json(res, 400, { ok: false, error: 'No drafts selected for refinement.' });

      const cfg = mergedSettings();
      const cv = readCvText(cfg.email.cvPath);
      if (cv.error) return json(res, 400, { ok: false, error: cv.error });

      try {
        const results = await refineDrafts(keys, cfg, cv.text);
        const updated = readJsonSafe(APPROVAL_STORE_PATH, {});
        return json(res, 200, {
          ok: true,
          results,
          queue: Object.values(updated),
          cvChars: cv.text.length,
          cvCached: cv.cached,
        });
      } catch (err) {
        return json(res, 500, { ok: false, error: String(err.message || err) });
      }
    }

    if (url.pathname === '/api/email/send' && req.method === 'POST') {
      const cfg = mergedSettings().email;
      const pre = await runPreflight({ mode: cfg.dryRun ? 'dry' : 'send-live' });
      if (!pre.ok) return json(res, 400, { ok: false, error: pre.errors.join('; ') });

      const queue = readJsonSafe(APPROVAL_STORE_PATH, {});
      const targets = Object.values(queue).filter((item) => item.approved && !item.sent);
      if (!targets.length) return json(res, 400, { ok: false, error: 'No selected unsent drafts.' });

      const warnings = [];
      const unrefined = targets.filter((item) => !item.refined).length;
      if (unrefined) {
        warnings.push(`${unrefined} selected draft(s) are still templates and have not been refined with AI.`);
      }

      const allowSet = new Set((cfg.allowedRecipients || []).map((x) => x.toLowerCase()));
      const results = [];
      const removeKeys = [];

      for (const item of targets) {
        const to = String(item.to || '').trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
          results.push({ key: item.key, company: item.company, ok: false, message: 'Invalid or empty recipient email address (kept for retry)' });
          continue;
        }
        if (allowSet.size > 0 && !allowSet.has(to.toLowerCase())) {
          results.push({ key: item.key, company: item.company, ok: false, message: `${to} is not in allowedRecipients allowlist (kept for retry)` });
          continue;
        }
        if (cfg.dryRun) {
          removeKeys.push(item.key);
          results.push({ key: item.key, company: item.company, ok: true, message: `[DRY RUN] Simulated email to ${to} and removed from queue` });
          continue;
        }
        try {
          await sendSmtpMail({
            host: cfg.smtpServer,
            port: cfg.smtpPort,
            user: cfg.sender,
            pass: cfg.password,
            from: cfg.sender,
            to,
            subject: item.subject,
            body: item.body,
            attachmentPath: cfg.cvPath,
          });
          removeKeys.push(item.key);
          results.push({ key: item.key, company: item.company, ok: true, message: `Sent live email to ${to} and removed from queue` });
        } catch (err) {
          results.push({ key: item.key, company: item.company, ok: false, message: `${String(err.message || err)} (kept for retry)` });
        }
      }

      if (removeKeys.length) {
        for (const key of removeKeys) delete queue[key];
        addSuppressed(removeKeys);
      }
      writeJsonSafe(APPROVAL_STORE_PATH, queue);
      return json(res, 200, { ok: true, results, warnings, queue: Object.values(queue) });
    }

    // ---- Search & Agent Routes ------------------------------------------

    if (url.pathname === '/api/sources') {
      return json(res, 200, { sources: [...health.values()] });
    }

    if (url.pathname === '/api/search' && req.method === 'POST') {
      if (searching) return json(res, 429, { error: 'Another search is already running' });
      const b = await body(req);
      const picked = Array.isArray(b.sources) && b.sources.length ? b.sources : ADAPTERS.map((a) => a.id);
      const pre = await runPreflight({ mode: 'search', sources: picked, q: b.q });
      if (!pre.ok) return json(res, 400, { error: pre.errors.join('; ') });

      searching = true;
      const ac = beginRun();
      const t0 = Date.now();
      try {
        const out = await runSearch(b.q, picked, ac.signal, {
          maxPages: b.maxPages,
          maxRequiredExperienceYears: b.maxRequiredExperienceYears,
          minSalaryHkd: b.minSalaryHkd,
          maxSalaryHkd: b.maxSalaryHkd,
          applyFilters: b.applyFilters !== false,
        });
        out.ms = Date.now() - t0;
        return json(res, 200, out);
      } finally {
        searching = false;
        endRun(ac);
      }
    }

    if (url.pathname === '/api/clean' && req.method === 'POST') {
      const b = await body(req).catch(() => ({}));
      const cleared = store.clearJobs({ applications: b.applications === true });
      return json(res, 200, { cleared });
    }

    if (url.pathname === '/api/jobs' && req.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || 100);
      const q = url.searchParams.get('q') || '';
      return json(res, 200, { jobs: store.listClusters({ limit, q }) });
    }

    if (url.pathname === '/api/stats') {
      return json(res, 200, {
        ...store.stats(),
        contactsToday: store.contactsToday(),
        dailyCap: Number(APP_CONFIG.boss?.dailyCap || 15),
      });
    }

    if (url.pathname === '/api/browser/ensure' && req.method === 'POST') {
      const b = await body(req).catch(() => ({}));
      const info = await cdp.ensureBrowser({ profileDir: browserProfileDir() });
      let key = b.source;
      if (!key) {
        const waiting = [...health.values()].find((h) => h.waiting || h.needsHuman);
        key = waiting ? waiting.id : undefined;
      }
      const focus = await cdp.focusTab(key).catch(() => ({ focused: false }));
      return json(res, 200, { ...info, focus, key: key || null });
    }

    if (url.pathname === '/api/browser/focus' && req.method === 'POST') {
      return json(res, 200, await cdp.focusTab());
    }

    if (url.pathname === '/api/jobsdb/status') {
      return json(res, 200, await cdp.probe());
    }

    if (url.pathname === '/api/stop' && req.method === 'POST') {
      if (!runCtl.ac) return json(res, 200, { stopped: false, reason: 'nothing running' });
      runCtl.ac.abort();
      return json(res, 200, { stopped: true });
    }

    if (url.pathname === '/api/agent' && req.method === 'POST') {
      const b = await body(req);
      const sources = Array.isArray(b.sources) && b.sources.length ? b.sources : null;
      const pre = await runPreflight({ mode: 'agent', sources: sources || [], goal: b.goal });
      if (!pre.ok) return json(res, 400, { ok: false, error: pre.errors.join('; ') });
      if (agentRunning) return json(res, 429, { error: 'AI agent is already running' });

      agentRunning = true;
      const ac = beginRun();
      const t0 = Date.now();
      try {
        const activeList = sources ? ADAPTERS.filter((a) => sources.includes(a.id)) : ADAPTERS;
        if (activeList.some((a) => a.kind === 'browser')) {
          await cdp.ensureBrowser({ profileDir: browserProfileDir() });
        }
        const out = await runAgent(String(b.goal).trim(), {
          adapters: ADAPTERS,
          cdp,
          sources,
          waitMs: Number(b.waitMs ?? 45000),
          signal: ac.signal,
          // the form's Pages / experience / salary must reach the agent too
          settings: (() => {
            const base = mergedSettings();
            const over = {};
            if (b.maxPages) over.maxPages = Number(b.maxPages);
            if (b.maxRequiredExperienceYears !== undefined && b.maxRequiredExperienceYears !== '') {
              over.maxRequiredExperienceYears = Number(b.maxRequiredExperienceYears);
            }
            if (b.minSalaryHkd !== undefined && b.minSalaryHkd !== '') over.minSalaryHkd = Number(b.minSalaryHkd);
            if (b.maxSalaryHkd !== undefined && b.maxSalaryHkd !== '') over.maxSalaryHkd = Number(b.maxSalaryHkd);
            return { ...base, applyFilters: b.applyFilters !== false, filters: { ...base.filters, ...over } };
          })(),
          onWait: (info) => {
            if (!info || !info.reason) return;
            const label = ADAPTERS.find((a) => a.id === info.source)?.label || info.source || '站点';
            const what = info.reason === 'challenge' ? 'Cloudflare 验证' : info.reason === 'login' ? '登录' : info.reason;
            notifyOnce(`${label} 卡在${what}，浏览器已经切到那一页。你在窗口里处理一下，我这边会继续等。`);
          },
        });
        const ids = [...new Set((out.jobs || []).map((j) => j.cluster).filter(Boolean))];
        const clusters = ids.length ? store.clustersByIds(ids) : [];
        syncApprovalQueueFromClusters(clusters);
        reportAgentRun({ ...out, ms: Date.now() - t0 }, clusters.length);
        return json(res, 200, {
          ...out,
          jobs: clusters,
          ms: Date.now() - t0,
        });
      } catch (err) {
        if (ac.signal.aborted) {
          notifyOnce(`AI 搜索已停止（你按了停止），已有结果保留。`, 'run');
          return json(res, 499, { ok: false, error: 'stopped by user', ms: Date.now() - t0 });
        }
        const msg = String(err.message || err);
        notifyOnce(`AI 搜索失败：${msg}`, 'error');
        return json(res, 500, { ok: false, error: msg, ms: Date.now() - t0 });
      } finally {
        agentRunning = false;
        endRun(ac);
      }
    }

    if (url.pathname === '/api/llm') {
      const c = llmConfig();
      return json(res, 200, { available: llmAvailable(), model: c.model, baseURL: c.baseURL });
    }

    if (url.pathname === '/api/chat' && req.method === 'GET') {
      return json(res, 200, { messages: chatStore.list(), available: llmAvailable() });
    }

    if (url.pathname === '/api/chat' && req.method === 'POST') {
      if (!llmAvailable()) return json(res, 400, { error: 'no LLM key; set it in Settings first' });
      const b = await body(req);
      const text = String(b.text || '').trim();
      if (!text) return json(res, 400, { error: 'text is required' });
      const msg = await chatStore.reply(text, chatContext());
      return json(res, 200, { reply: msg, messages: chatStore.list() });
    }

    if (url.pathname === '/api/chat/notify' && req.method === 'POST') {
      const b = await body(req);
      const text = String(b.text || '').trim();
      if (!text) return json(res, 400, { error: 'text is required' });
      return json(res, 200, { message: chatStore.append('ai', text, b.kind || 'notice') });
    }

    if (url.pathname === '/api/apply-all/status' && req.method === 'GET') {
      return json(res, 200, { ...batch, remaining: remainingJobs() });
    }

    if (url.pathname === '/api/apply-all' && req.method === 'POST') {
      if (applying) return json(res, 429, { error: 'another application is running' });
      const b = await body(req);
      const submit = b.submit === true;
      const limit = Math.max(1, Math.min(Number(b.limit) || 10, 25));

      const queue = applyCandidates();
      const todo = queue.slice(0, limit);
      if (!todo.length) return json(res, 200, { submit, requested: 0, results: [], stopped: 'nothing-to-apply', remaining: 0 });
      if (!flowAvailable()) return json(res, 500, { error: 'apply-flow.js missing', results: [] });

      applying = true;
      const results = [];
      let stopped = null;
      batch = { running: true, submit, total: todo.length, done: 0, current: null, startedAt: Date.now(), results: [] };
      try {
        await cdp.ensureBrowser({ profileDir: browserProfileDir() });
        for (const t of todo) {
          batch.current = { fingerprint: t.fingerprint, title: t.title };
          try {
            const r = await applyToJob({ cdp, jobId: t.jobId, submit });
            store.recordApplication({
              fingerprint: t.fingerprint,
              source: 'jobsdb',
              jobId: t.jobId,
              mode: submit ? 'submit' : 'dry-run',
              status: r.state,
              path: r.path,
              steps: r.steps,
              answers: r.answers,
              screenshot: r.screenshot,
              error: r.error || (r.diagnose ? JSON.stringify(r.diagnose) : null),
            });
            results.push({ fingerprint: t.fingerprint, title: t.title, state: r.state, path: r.path, error: r.error || null });
            batch.done = results.length;
            batch.results = results.map((x) => ({ title: x.title, state: x.state }));
            if (['login-required', 'challenge'].includes(r.state)) {
              stopped = r.state;
              break;
            }
          } catch (err) {
            store.recordApplication({
              fingerprint: t.fingerprint,
              source: 'jobsdb',
              jobId: t.jobId,
              mode: submit ? 'submit' : 'dry-run',
              status: 'error',
              error: String(err.message || err),
            });
            results.push({ fingerprint: t.fingerprint, title: t.title, state: 'error', error: String(err.message || err) });
            batch.done = results.length;
            batch.results = results.map((x) => ({ title: x.title, state: x.state }));
          }
        }
      } finally {
        applying = false;
        batch.running = false;
        batch.current = null;
        batch.finishedAt = Date.now();
      }

      const remaining = remainingJobs();
      const applied = results.filter((r) => r.state === 'submitted').length;
      const reviewed = results.filter((r) => r.state === 'review').length;
      const externals = results.filter((r) => r.state === 'external');
      const failed = results.filter((r) => r.state === 'error');

      if (stopped) {
        notifyOnce(
          `批量投递停在第 ${results.length} 个：${stopped === 'challenge' ? 'JobsDB 出了 Cloudflare 验证' : 'JobsDB 需要登录'}。你去浏览器窗口处理一下，回来点 Apply All 继续（还剩 ${remaining} 个）。`
        );
      } else {
        const counts = [
          applied ? `${applied} 个已提交` : '',
          reviewed ? `${reviewed} 个到 review` : '',
          externals.length ? `${externals.length} 个外部站点跳过` : '',
          failed.length ? `${failed.length} 个失败` : '',
        ]
          .filter(Boolean)
          .join('，');
        chatStore.append(
          'ai',
          [
            `批量投递完成：这一批 ${results.length}/${todo.length} 个，${counts || '没有成功的'}。`,
            remaining ? `还剩 ${remaining} 个，点 Apply All 继续下一批（每次最多 10 个）。` : 'JobsDB 的岗位已经全部处理完了。',
          ].join('\n'),
          'run'
        );
      }

      // Rule: an external posting is skipped, never retried, and reported.
      if (externals.length) {
        const titles = externals.slice(0, 5).map((r) => `「${r.title}」`).join('、');
        notifyOnce(
          `跳过 ${externals.length} 个外部站点岗位（${titles}${externals.length > 5 ? ' …' : ''}）：这些岗位在雇主自己的网站上投递，每家的流程和表单都不一样，本工具不保证成功，也不会重试。想投的话点 Open 自己填，或者告诉我哪一家，我看看能不能适配。`
        );
      }
      return json(res, 200, {
        submit,
        requested: todo.length,
        attempted: results.length,
        applied,
        reviewed,
        external: externals.length,
        failed: failed.length,
        remaining,
        stopped,
        results,
      });
    }

    if (url.pathname === '/api/apply' && req.method === 'POST') {
      if (applying) return json(res, 429, { error: 'another application is running' });
      const b = await body(req);
      const fingerprint = String(b.fingerprint || '');
      const submit = b.submit === true;
      const force = b.force === true;

      const posting = fingerprint ? store.postingFor(fingerprint, 'jobsdb') : null;
      if (!posting) return json(res, 404, { error: 'no jobsdb posting for this cluster' });

      const latest = store.latestApplication(fingerprint);
      if (latest && ['submitted', 'already-applied'].includes(latest.status) && !force) {
        return json(res, 409, { error: `already ${latest.status}`, ledger: latest });
      }

      applying = true;
      try {
        if (!flowAvailable()) {
          return json(res, 500, { error: 'apply-flow.js missing; set JOBSDB_SKILL_DIR', ledger: null });
        }
        await cdp.ensureBrowser({ profileDir: browserProfileDir() });
        const result = await applyToJob({ cdp, jobId: posting.source_id, submit });

        const ledger = store.recordApplication({
          fingerprint,
          source: 'jobsdb',
          jobId: posting.source_id,
          mode: submit ? 'submit' : 'dry-run',
          status: result.state,
          path: result.path,
          steps: result.steps,
          answers: result.answers,
          screenshot: result.screenshot,
          error: result.error || (result.diagnose ? JSON.stringify(result.diagnose) : null),
        });

        // Rule: external postings are skipped, not attempted, and explained.
        if (result.state === 'external') {
          const title = store.clustersByIds([fingerprint])[0]?.title || fingerprint;
          notifyOnce(
            `「${title}」在外部站点投递（${result.path || '雇主网站'}）：每家公司自己的申请流程和表单都不同，本工具不保证成功，已跳过并记账。要投的话点 Open 自己填。`
          );
        }
        return json(res, 200, { ...result, ledger });
      } catch (err) {
        const ledger = store.recordApplication({
          fingerprint,
          source: 'jobsdb',
          jobId: posting.source_id,
          mode: submit ? 'submit' : 'dry-run',
          status: 'error',
          error: String(err.message || err),
        });
        return json(res, 500, { state: 'error', error: String(err.message || err), ledger });
      } finally {
        applying = false;
      }
    }

    if (url.pathname === '/api/contact-all/status' && req.method === 'GET') {
      return json(res, 200, { ...contactBatch, remaining: greetRemaining(), today: store.contactsToday(), cap: Number(APP_CONFIG.boss?.dailyCap || 15) });
    }

    if (url.pathname === '/api/contact-all' && req.method === 'POST') {
      if (contacting) return json(res, 429, { error: 'another greet is running' });
      const b = await body(req);
      const limit = Math.max(1, Math.min(Number(b.limit) || 10, 20));
      const cap = Number(APP_CONFIG.boss?.dailyCap || 15);
      let sentToday = store.contactsToday();
      if (sentToday >= cap) {
        return json(res, 429, { error: `daily cap reached (${sentToday}/${cap})`, today: sentToday, cap, remaining: greetRemaining() });
      }

      const queue = greetCandidates();
      const todo = queue.slice(0, Math.min(limit, cap - sentToday));
      if (!todo.length) return json(res, 200, { requested: 0, attempted: 0, greeted: 0, failed: 0, remaining: 0, stopped: 'nothing-to-greet', results: [] });

      contacting = true;
      const results = [];
      let stopped = null;
      contactBatch = { running: true, total: todo.length, done: 0, current: null, results: [] };
      try {
        await cdp.ensureBrowser({ profileDir: browserProfileDir() });
        for (const t of todo) {
          contactBatch.current = { fingerprint: t.fingerprint, title: t.title };
          try {
            const r = await contactJob({ cdp, jobId: t.jobId, jobUrl: t.url });
            store.recordApplication({
              fingerprint: t.fingerprint,
              source: 'boss',
              jobId: t.jobId,
              mode: 'contact',
              status: r.state,
              path: r.path,
              steps: ['open:job_detail', 'click:.btn-startchat'],
              answers: { greeting: 'auto: Boss fixed template' },
              screenshot: r.screenshot,
              error: r.error || null,
            });
            results.push({ fingerprint: t.fingerprint, title: t.title, state: r.state, error: r.error || null });
            contactBatch.done = results.length;
            contactBatch.results = results.map((x) => ({ title: x.title, state: x.state }));
            sentToday = store.contactsToday();
            if (['login-required', 'challenge'].includes(r.state)) {
              stopped = r.state;
              break;
            }
            if (sentToday >= cap) {
              stopped = 'daily-cap';
              break;
            }
          } catch (err) {
            store.recordApplication({
              fingerprint: t.fingerprint,
              source: 'boss',
              jobId: t.jobId,
              mode: 'contact',
              status: 'error',
              error: String(err.message || err),
            });
            results.push({ fingerprint: t.fingerprint, title: t.title, state: 'error', error: String(err.message || err) });
            contactBatch.done = results.length;
          }
        }
      } finally {
        contacting = false;
        contactBatch.running = false;
        contactBatch.current = null;
        contactBatch.finishedAt = Date.now();
      }

      const greeted = results.filter((r) => r.state === 'contacted').length;
      const already = results.filter((r) => r.state === 'already-contacted').length;
      const blocked = results.filter((r) => r.state === 'blocked').length;
      const unknown = results.filter((r) => r.state === 'unknown').length;
      const failed = results.filter((r) => r.state === 'error').length;
      const remaining = greetRemaining();

      if (stopped === 'daily-cap') {
        notifyOnce(`Boss 今天的打招呼次数用完了（${sentToday}/${cap}）。明天再来，或者去 Boss 设置里调整上限。`, 'notice');
      } else if (stopped) {
        notifyOnce(`Boss 批量打招呼停在第 ${results.length} 个：${stopped === 'challenge' ? '需要过验证' : '需要登录'}。处理后点 Greet All 继续（还剩 ${remaining} 个）。`, 'notice');
      } else {
        const breakdown = [
          greeted ? `${greeted} 个已发出` : '',
          already ? `${already} 个之前就沟通过` : '',
          blocked ? `${blocked} 个被 Boss 挡下` : '',
          unknown ? `${unknown} 个点了但没反应` : '',
          failed ? `${failed} 个失败` : '',
        ]
          .filter(Boolean)
          .join('，');
        const firstBlock = results.find((r) => r.state === 'blocked' || r.state === 'unknown');
        chatStore.append(
          'ai',
          [
            `Boss 批量打招呼完成：这一批 ${results.length}/${todo.length} 个，${breakdown}。今天已用 ${sentToday}/${cap}。`,
            firstBlock && firstBlock.error ? `首个未成功的：${firstBlock.error}` : '',
            remaining ? `还剩 ${remaining} 个，点 Greet All 继续。` : 'Boss 的岗位都打过招呼了。',
          ]
            .filter(Boolean)
            .join('\n'),
          'run'
        );
      }

      return json(res, 200, {
        requested: todo.length,
        attempted: results.length,
        greeted,
        already,
        blocked,
        unknown,
        failed,
        remaining,
        stopped,
        today: sentToday,
        cap,
        results,
      });
    }

    if (url.pathname === '/api/contact' && req.method === 'POST') {
      if (contacting) return json(res, 429, { error: 'another contact is running' });
      const b = await body(req);
      const fingerprint = String(b.fingerprint || '');
      const force = b.force === true;

      const posting = fingerprint ? store.postingFor(fingerprint, 'boss') : null;
      if (!posting) return json(res, 404, { error: 'no boss posting for this cluster' });

      const latest = store.latestApplication(fingerprint);
      if (latest && latest.status === 'contacted' && !force) {
        return json(res, 409, { error: 'already contacted', ledger: latest });
      }

      const cap = Number(APP_CONFIG.boss?.dailyCap || 15);
      const sentToday = store.contactsToday();
      if (sentToday >= cap) {
        return json(res, 429, { error: `daily cap reached (${sentToday}/${cap})`, today: sentToday, cap });
      }

      contacting = true;
      try {
        await cdp.ensureBrowser({ profileDir: browserProfileDir() });
        const result = await contactJob({ cdp, jobId: posting.source_id, jobUrl: posting.url });
        const ledger = store.recordApplication({
          fingerprint,
          source: 'boss',
          jobId: posting.source_id,
          mode: 'contact',
          status: result.state,
          path: result.path,
          steps: ['open:job_detail', 'click:.btn-startchat'],
          answers: { greeting: 'auto: Boss fixed template' },
          screenshot: result.screenshot,
          error: result.error || null,
        });
        return json(res, 200, { ...result, ledger, today: store.contactsToday(), cap });
      } catch (err) {
        const ledger = store.recordApplication({
          fingerprint,
          source: 'boss',
          jobId: posting.source_id,
          mode: 'contact',
          status: 'error',
          error: String(err.message || err),
        });
        return json(res, 500, { state: 'error', error: String(err.message || err), ledger });
      } finally {
        contacting = false;
      }
    }

    if (url.pathname === '/api/applications' && req.method === 'GET') {
      const fingerprint = url.searchParams.get('fingerprint');
      if (fingerprint) {
        return json(res, 200, {
          latest: store.latestApplication(fingerprint),
          history: store.applicationHistory(fingerprint),
        });
      }
      return json(res, 200, store.ledger());
    }

    if (url.pathname === '/api/answers') {
      if (!flowAvailable()) return json(res, 500, { error: 'apply-flow.js missing; set JOBSDB_SKILL_DIR' });
      return json(res, 200, { answers: answersSnapshot() });
    }

    if (url.pathname.startsWith('/shots/')) {
      const name = decodeURIComponent(url.pathname.slice('/shots/'.length));
      const file = join(SHOTS, name);
      if (!file.startsWith(SHOTS) || !existsSync(file)) return json(res, 404, { error: 'no shot' });
      const buf = await readFile(file);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' });
      return res.end(buf);
    }

    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: String(err.message || err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`job-radar unified server listening on http://127.0.0.1:${PORT}`);
  console.log(`sources (${ADAPTERS.length}): ${ADAPTERS.map((a) => a.id).join(', ')}`);
});
