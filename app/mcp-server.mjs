#!/usr/bin/env node
/**
 * dsh-job-radar MCP server (stdio).
 *
 * Thin bridge: exposes the running Job Radar app as MCP tools so a DSH agent
 * (with the job skills loaded) can drive it directly. Nothing here duplicates
 * logic — every tool proxies to http://127.0.0.1:8787/api/*.
 *
 * Env:
 *   JOB_RADAR_API   default http://127.0.0.1:8787
 */
const API = (process.env.JOB_RADAR_API || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const PROTOCOL = ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05'];
const log = (...a) => process.stderr.write(`[job-radar-mcp] ${a.join(' ')}\n`);

async function api(path, init) {
  const res = await fetch(API + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init && init.headers) },
    signal: AbortSignal.timeout(240000),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

const TOOLS = {
  search_jobs: {
    description:
      '在指定来源搜索岗位。source 省略则查全部。Boss/腾讯/美团/宇树用中文关键词，JobsDB/Greenhouse/Ashby/Lever 用英文。',
    input: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        source: { type: 'string', description: 'jobsdb|boss|unitree|tencent|meituan|greenhouse|ashby|lever' },
      },
      required: ['query'],
    },
    run: async ({ query, source }) => {
      const body = { q: query, sources: source ? [source] : undefined };
      const t0 = Date.now();
      const r = await api('/api/search', { method: 'POST', body: JSON.stringify(body) });
      return {
        found: r.found,
        ms: r.ms ?? Date.now() - t0,
        sources: (r.sources || []).map((s) => ({ id: s.id, status: s.status, n: s.found, ms: s.ms, error: s.error, human: s.needsHuman && s.needsHuman.reason })),
        jobs: (r.jobs || []).slice(0, 40).map(summarize),
      };
    },
  },

  saved_jobs: {
    description: '查本地已存岗位（不发请求）。',
    input: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    run: async ({ query }) => {
      const r = await api(`/api/jobs?limit=200&q=${encodeURIComponent(query || '')}`);
      return { count: r.jobs.length, jobs: r.jobs.slice(0, 40).map(summarize) };
    },
  },

  agent_search: {
    description:
      '让 app 内置的小模型自己规划一次搜索（多源、自动翻译、自动筛选）。只有当你想省 token、不想自己逐源调时可以偷懒用；你亲自调 search_jobs 通常更准。',
    input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'] },
    run: async ({ goal }) => {
      const r = await api('/api/agent', { method: 'POST', body: JSON.stringify({ goal }) });
      return { ok: r.ok, kept: (r.jobs || []).length, note: r.note, steps: r.steps, jobs: (r.jobs || []).map(summarize) };
    },
  },

  apply_job: {
    description: 'JobsDB 投递。submit=false 只走到 Review 页（试填）。需要浏览器已登录 JobsDB。',
    input: {
      type: 'object',
      properties: { fingerprint: { type: 'string' }, submit: { type: 'boolean' } },
      required: ['fingerprint'],
    },
    run: async ({ fingerprint, submit }) => {
      const r = await api('/api/apply', { method: 'POST', body: JSON.stringify({ fingerprint, submit: submit === true }) });
      return { state: r.state, path: r.path, error: r.error, ledger: r.ledger };
    },
  },

  contact_job: {
    description: 'Boss 直聘打招呼（一键发平台固定模板，不可撤回）。有每日上限。',
    input: { type: 'object', properties: { fingerprint: { type: 'string' } }, required: ['fingerprint'] },
    run: async ({ fingerprint }) => {
      const r = await api('/api/contact', { method: 'POST', body: JSON.stringify({ fingerprint }) });
      return { state: r.state, path: r.path, today: r.today, cap: r.cap, error: r.error };
    },
  },

  ledger: {
    description: '投递/打招呼账本：最近记录与按状态统计。',
    input: { type: 'object', properties: {} },
    run: async () => api('/api/applications'),
  },

  list_skills: {
    description: '列出可用的求职技能文档（boss-zhipin-jobs / jobsdb-apply / cn-company-careers）。',
    input: { type: 'object', properties: {} },
    run: async () => {
      const { listSkills } = await import('./lib/skills.mjs');
      return { skills: listSkills().map((s) => ({ name: s.name, description: s.description })) };
    },
  },

  read_skill: {
    description: '读一份技能文档全文：选择器、坑、限额、失败怎么绕。开搜前或遇到 0 结果时先读。',
    input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: async ({ name }) => {
      const { readSkill } = await import('./lib/skills.mjs');
      const s = readSkill(name, { maxChars: 20000 });
      if (!s) throw new Error(`no skill ${name}`);
      return s;
    },
  },
};

function summarize(c) {
  const p = (c.postings || [])[0] || {};
  return {
    fingerprint: c.fingerprint,
    title: c.title,
    company: c.company,
    location: c.location,
    salary: p.salary || undefined,
    sources: [...new Set((c.postings || []).map((x) => x.source))],
    url: p.url,
    status: c.application ? c.application.status : undefined,
  };
}

// ------------------------------------------------------------------ protocol

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyErr = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const text = (payload, isError) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const asked = params && params.protocolVersion;
    return reply(id, {
      protocolVersion: PROTOCOL.includes(asked) ? asked : PROTOCOL[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dsh-job-radar', version: '0.1.0' },
      instructions: 'Job Radar 的搜索/投递/账本工具。先用 list_skills/read_skill 读技能，再用 search_jobs。',
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return undefined;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    return reply(id, {
      tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.input })),
    });
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const tool = TOOLS[name];
    if (!tool) return replyErr(id, -32602, `unknown tool ${name}`);
    try {
      const value = await tool.run(params.arguments || {});
      return reply(id, text(value));
    } catch (err) {
      log(`tool ${name} failed: ${err.message}`);
      return reply(id, text({ ok: false, error: String(err.message || err) }, true));
    }
  }
  if (method.startsWith('resources/') || method.startsWith('prompts/')) {
    return reply(id, method === 'resources/list' ? { resources: [] } : method === 'prompts/list' ? { prompts: [] } : { resourceTemplates: [] });
  }
  if (id === undefined) return undefined;
  return replyErr(id, -32601, `Method not found: ${method}`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    Promise.resolve(handle(msg)).catch((err) => {
      log(`handler crashed: ${err.stack || err}`);
      if (msg && msg.id !== undefined) replyErr(msg.id, -32603, String(err.message || err));
    });
  }
});
process.stdin.on('end', () => process.exit(0));
log(`ready; api=${API}`);
