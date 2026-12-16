/**
 * The agent: the model decides which sources to query, with which words, and
 * which results to keep. Adapters are just tools ("the hands").
 */
import { chat, llmAvailable } from './llm.mjs';
import { makeJob } from './normalize.mjs';
import { evaluateJob } from './filter.mjs';
import * as store from './store.mjs';
import { listSkills, readSkill } from './skills.mjs';
import { appendFileSync } from 'node:fs';
import { inspect as inspectPage, saveSelector, countMatches, KEYS as SELECTOR_KEYS } from './site-inspect.mjs';

const MAX_ROUNDS = 8;

const SOURCE_HINTS = {
  jobsdb: '香港为主，中英文标题都有',
  boss: '大陆，中文为主——必须用中文关键词（软件工程师 / 大模型 / 算法）',
  unitree: '宇树科技，中文',
  tencent: '腾讯，中文',
  meituan: '美团，中文',
  greenhouse: '欧美科技公司，英文',
  ashby: '欧美科技公司，英文',
  lever: '欧美科技公司，英文',
};

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_jobs',
      description:
        '在一个来源里搜索岗位。可以多次调用、换关键词、换来源。Boss 必须用中文；欧美来源用英文。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: Object.keys(SOURCE_HINTS) },
          query: { type: 'string', description: '该来源搜索引擎能读懂的关键词' },
        },
        required: ['source', 'query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_skill',
      description:
        '读取一份技能文档。里面有某个站点的实测细节：选择器、坑、限额、失败怎么绕。开搜之前或遇到 0 结果/报错时，先读对应那份。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '技能名，见系统提示里的清单' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_page',
      description:
        '打开某个来源的搜索页，返回它的真实结构：每个已保存 selector 匹配多少节点、页面上重复最多的元素形状（候选 selector）、是否卡在验证页。来源返回 0 条或报错时先用它看清楚。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '目前支持 jobsdb' },
          query: { type: 'string', description: '用哪个关键词打开搜索页' },
        },
        required: ['source', 'query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_selector',
      description:
        '修改某个来源的页面选择器，下一次搜索立即生效。写入前会用当前页面验证：匹配 0 个节点的会被拒绝。修完要再调一次 search_jobs 确认能抓回来。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string' },
          key: { type: 'string', enum: ['card', 'link', 'title', 'company', 'location', 'salary', 'posted', 'detail'] },
          selector: { type: 'string' },
          query: { type: 'string', description: '验证用哪个关键词打开搜索页' },
        },
        required: ['source', 'key', 'selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sql',
      description:
        '在本地 SQLite 上执行一条 SQL（SELECT / INSERT / UPDATE / DELETE）。现有工具做不到的数据库操作都用它，例如按关键词删除岗位：' +
        "DELETE FROM postings WHERE cluster IN (SELECT fingerprint FROM clusters WHERE lower(title) LIKE '%analyst%')；" +
        "再删 clusters 里没有 postings 的行。禁止 DDL（DROP/ALTER/PRAGMA）。表：clusters(fingerprint,title,company,location,first_seen,last_seen)；" +
        'postings(id,source,source_id,cluster,title,company,location,salary,url,posted,first_seen,last_seen)；applications(ledger,append-only)。',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: '一条 SQL，参数用 ? 占位' },
          params: { type: 'array', items: { type: 'string' }, description: '可选参数' },
        },
        required: ['sql'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clean_jobs',
      description:
        '删除本地数据库里「超过 N 天没再见到」的岗位（last_seen 早于 N 天前）。用户说清理/删掉旧岗位时用它，不要用 search_jobs。先 dryRun 看数量。',
      parameters: {
        type: 'object',
        properties: {
          olderThanDays: { type: 'number', description: '超过多少天就算旧，例如 7' },
          by: {
            type: 'string',
            enum: ['posted', 'seen'],
            description: "posted = 职位本身发布已超过 N 天（默认，用户说「旧岗位」通常指这个）；seen = 本地 last_seen 超过 N 天没再见到（库里的行很久没被刷新）",
          },
          dryRun: { type: 'boolean', description: 'true 只统计不删除' },
        },
        required: ['olderThanDays'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'saved_jobs',
      description: '从本地已存岗位库里按关键词查，不发任何请求。用来复用之前搜过的结果。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  },
];

const SYSTEM = `你是 Job Radar 的调度者。用户给出求职意图，你自己决定：查哪些来源、每个来源用什么词、最后保留哪些岗位。

规则：
- 来源与语言：${Object.entries(SOURCE_HINTS).map(([k, v]) => `${k}=${v}`).join('；')}
- jobsdb 是香港站，用**英文**或中英混合（如 "AI engineer"、"machine learning"）；用中文会搜出一堆无关结果。
- 大陆来源（boss/tencent/meituan/unitree）用**中文**；欧美来源（greenhouse/ashby/lever）用**英文**。
- **关键词里不要塞城市/薪资/学历**：Boss 的城市由站点参数控制；腾讯/美团/宇树的关键词只放技术词
  （「大模型 算法」而不是「深圳 大模型 算法 本科 30k」），否则会直接 0 结果。
- 工具返回 error 或 needsHuman（需要人过验证/登录）时，换一个来源继续，不要卡在同一个站。
- 可以调多次工具；不够就换词再搜，但最多 6 步。
- 不要编造岗位，只能用工具返回的结果。
- 某个来源返回 0 条或报错、而页面其实有内容时：先 inspect_page 看真实结构，从 candidates 里挑一个匹配数对的，用 set_selector 改掉（验证不过会被拒绝），再 search_jobs 试一次。
  不要凭空猜 selector；不要用改 selector 去绕过登录/验证页。
- 用户要求清理/删除本地数据库里的旧岗位时，用 clean_jobs（按 last_seen），不要改成去搜索；
  先 dryRun 看数量再删，最后在 note 里写清楚删了多少、剩下多少。
- 用户可能提到城市/薪资/不要某类岗位，用关键词和筛选体现（例如 "深圳 大模型"、"不要销售"→自己排除销售岗）。
- 最后必须只输出一个 JSON 对象（不要 markdown 代码块）：
  {"keep": ["<来源>:<id>", ...], "note": "一句话说明你筛掉了什么、为什么"}
  如果一条都不合适，keep 给空数组。`;

function compact(job) {
  return {
    id: `${job.source}:${job.sourceId}`,
    title: job.title,
    company: job.company,
    location: job.location,
    salary: job.salary || undefined,
    posted: job.posted || undefined,
  };
}

function parseFinal(text) {
  const t = String(text || '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * @param {string} goal 自然语言意图
 * @param {{adapters: any[], cdp: any, limit?: number}} ctx
 */
export async function runAgent(goal, { adapters, cdp, limit = 12, sources = null, waitMs = 45000, signal = null, settings = {}, onWait = null }) {
  if (!llmAvailable()) throw new Error('no LLM key: set DEEPSEEK_API_KEY or app/config.local.json');

  // The UI's source chips are authoritative: never touch a site the user did not pick.
  const pool = sources && sources.length ? adapters.filter((a) => sources.includes(a.id)) : adapters;
  if (!pool.length) throw new Error('no sources selected');

  const byId = new Map(); // "source:id" -> full job
  const steps = [];
  const skills = listSkills();
  const skillIndex = skills.length
    ? `\n\n可用技能（不确定某个站怎么抓时，先 read_skill 读全文）：\n${skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')}`
    : '';
  const available = `\n\n本次只能查这些来源（用户已勾选）：${pool.map((a) => a.id).join(' / ')}。其他来源禁止调用。`;
  const messages = [
    { role: 'system', content: SYSTEM + available + skillIndex },
    { role: 'user', content: goal },
  ];
  const toolbox = makeToolbox({ pool, cdp, settings, signal, waitMs, onWait, limit, byId, steps, skills });
  let usage = { prompt_tokens: 0, completion_tokens: 0 };
  let model = null;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (signal?.aborted) throw new Error('stopped by user');
    const { message, usage: u, model: m } = await chat(messages, { tools: TOOLS, signal });
    model = model || m;
    if (u) {
      usage.prompt_tokens += u.prompt_tokens || 0;
      usage.completion_tokens += u.completion_tokens || 0;
    }

    const calls = message.tool_calls || [];
    if (!calls.length) {
      const final = parseFinal(message.content);
      if (!final) {
        return { ok: false, error: 'model did not return JSON', raw: message.content, steps, usage };
      }
      const jobs = (final.keep || [])
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((j) => ({ ...j }));
      return { ok: true, jobs, note: final.note || '', steps, usage, model, rounds: round + 1 };
    }

    messages.push({ role: 'assistant', content: message.content || '', tool_calls: calls });

    for (const call of calls) {
      const name = call.function?.name;
      let args = {};
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        args = {};
      }

      let payload;
      try {
        payload = await toolbox.run(name, args);
      } catch (err) {
        payload = { error: String(err.message || err) };
        steps.push({ tool: name, args, error: payload.error });
      }

      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(payload) });
    }
  }

  // Out of rounds: force a final answer instead of throwing everything away.
  messages.push({
    role: 'user',
    content: '工具调用次数用完了。现在只输出最终 JSON：{"keep":[...],"note":"..."}，不要调用工具。',
  });
  try {
    const { message } = await chat(messages, {});
    const final = parseFinal(message.content);
    if (final) {
      const jobs = (final.keep || []).map((id) => byId.get(id)).filter(Boolean).map((j) => ({ ...j }));
      return { ok: true, jobs, note: final.note || '', steps, usage, model, rounds: MAX_ROUNDS, forced: true };
    }
  } catch {
    /* fall through */
  }

  return { ok: false, error: `gave up after ${MAX_ROUNDS} rounds`, steps, usage, model, partial: [...byId.values()].slice(0, 20) };
}

/**
 * One tool dispatcher shared by the planner (runAgent) and the assistant
 * (runAssistant). Keeping the switch in one place is the whole point: when the
 * chat tab could not reach these tools, "clean the old jobs" just produced an
 * apology - and a fake "done".
 */
function makeToolbox(ctx) {
  const { pool, cdp, settings, signal, waitMs, onWait, limit, byId, steps, skills } = ctx;
  return {
    async run(name, args) {
      let payload;
        if (name === 'search_jobs') {
          if (!args.source) throw new Error(`缺少 source，必须是：${Object.keys(SOURCE_HINTS).join(' / ')}`);
          if (!args.query) throw new Error('缺少 query');
          const adapter = pool.find((a) => a.id === args.source);
          if (!adapter) {
            throw new Error(`这个来源本次不可用，只能查：${pool.map((a) => a.id).join(' / ')}`);
          }
          // Wait for the human (Cloudflare/login) instead of hopping to another site.
          const aborted = new Promise((_, rej) => {
            if (!signal) return;
            if (signal.aborted) return rej(new Error('stopped by user'));
            signal.addEventListener('abort', () => rej(new Error('stopped by user')), { once: true });
          });
          const out = await Promise.race([
            adapter.search(args.query, {
              limit: 15,
              cdp,
              waitMs,
              settings,
              signal,
              onWait: onWait ? (info) => onWait({ ...(info || {}), source: adapter.id }) : undefined,
            }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('tool timeout 45s')), 45000)),
            aborted,
          ]);
          const list = Array.isArray(out) ? out : out.jobs || [];
          const all = list.map((j) => makeJob(adapter, j));
          store.upsert(all);

          // The same screening the keyword search applies, so the form's salary /
          // experience / age rules mean the same thing on both paths.
          let jobs = all;
          let filteredOut = 0;
          if (settings.applyFilters !== false) {
            jobs = [];
            for (const j of all) {
              const verdict = evaluateJob(j, settings);
              if (verdict.pass) jobs.push(j);
              else filteredOut++;
            }
          }

          for (const j of jobs) byId.set(`${j.source}:${j.sourceId}`, j);
          payload = {
            source: args.source,
            query: args.query,
            count: jobs.length,
            scraped: all.length,
            filteredOut,
            needsHuman: out && out.needsHuman ? out.needsHuman.reason : undefined,
            jobs: jobs.slice(0, limit).map(compact),
          };
          steps.push({
            tool: name,
            source: args.source,
            query: args.query,
            count: jobs.length,
            scraped: all.length,
            filteredOut,
            needsHuman: payload.needsHuman,
          });
        } else if (name === 'read_skill') {
          const sk = readSkill(args.name);
          if (!sk) {
            throw new Error(`没有这个技能，可用：${skills.map((s) => s.name).join(' / ')}`);
          }
          payload = { name: sk.name, truncated: sk.truncated, text: sk.text };
          steps.push({ tool: name, skill: sk.name, chars: sk.text.length });
        } else if (name === 'inspect_page') {
          if (args.source !== 'jobsdb' && args.source !== undefined) {
            throw new Error('inspect_page 目前只支持 jobsdb');
          }
          const url = `https://hk.jobsdb.com/jobs?keywords=${encodeURIComponent(String(args.query || 'ai engineer'))}`;
          const out = await inspectPage(cdp, 'jobsdb', url);
          payload = out;
          steps.push({
            tool: name,
            source: 'jobsdb',
            cards: out.saved ? out.saved.card : null,
            candidates: (out.candidates || []).length,
            challenge: Boolean(out.challenge),
          });
        } else if (name === 'set_selector') {
          const source = args.source || 'jobsdb';
          if (source !== 'jobsdb') throw new Error('set_selector 目前只支持 jobsdb');
          if (!SELECTOR_KEYS.includes(args.key)) throw new Error(`key 必须是 ${SELECTOR_KEYS.join(' / ')}`);
          let matched = null;
          if (args.key !== 'detail') {
            const url = `https://hk.jobsdb.com/jobs?keywords=${encodeURIComponent(String(args.query || 'ai engineer'))}`;
            matched = await countMatches(cdp, url, args.selector);
            if (!matched) throw new Error('这个 selector 在当前页面匹配 0 个节点，已拒绝写入');
          }
          const out = saveSelector(source, args.key, args.selector);
          payload = { ...out, matched };
          steps.push({ tool: name, source, key: args.key, matched });
        } else if (name === 'sql') {
          const out = store.rawSql(args.sql, Array.isArray(args.params) ? args.params : []);
          payload = out;
          steps.push({ tool: name, sql: String(args.sql || '').slice(0, 120), rows: out.rows ? out.rows.length : undefined, changes: out.changes });
        } else if (name === 'clean_jobs') {
          const days = Number(args.olderThanDays);
          if (!Number.isFinite(days) || days < 0) throw new Error('olderThanDays 必须是非负数字');
          const by = args.by === 'seen' ? 'seen' : 'posted';
          const out = store.pruneJobs({ olderThanDays: days, by, dryRun: args.dryRun === true });
          payload = out;
          steps.push({ tool: name, olderThanDays: days, by: out.by, dryRun: out.dryRun, deleted: out.dryRun ? 0 : out.postings });
        } else if (name === 'saved_jobs') {
          const tokens = String(args.query || '')
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
          const clusters = store.listClusters({ q: '', limit: 500 }).filter((c) => {
            const hay = `${c.title} ${c.company} ${c.location}`.toLowerCase();
            return tokens.every((t) => hay.includes(t));
          }).slice(0, 20);
          const jobs = clusters
            .map((c) => c.postings[0] && {
              source: c.postings[0].source,
              sourceId: c.postings[0].sourceId,
              cluster: c.fingerprint,
              title: c.title,
              company: c.company,
              location: c.location,
              salary: c.postings[0].salary,
            })
            .filter(Boolean);
          for (const j of jobs) byId.set(`${j.source}:${j.sourceId}`, j);
          payload = { query: args.query, count: jobs.length, jobs: jobs.slice(0, limit).map(compact) };
          steps.push({ tool: name, query: args.query, count: jobs.length });
        } else {
          throw new Error(`unknown tool ${name}`);
        }
      return payload;
    },
  };
}

const ASSISTANT_SYSTEM = `你是 HK Job Agent 的助手，直接跟用户对话。你可以调用工具真的去做事，而不是只在嘴上回答。

规则：
- 用户要求做事（搜索、清理数据库、看页面结构、改 selector、查已存岗位）时，必须调用对应工具；
  **没有成功的工具返回，就不要说已经做了**。
- 工具报错或 dryRun 只是统计时，如实说清楚，不要编造数字。
- 任何其他数据库操作（按关键词删/找/改、统计）直接用 sql 工具写一条 SQL，不要说自己没有工具。
- clean_jobs: olderThanDays + by。用户说「7 天内的岗位」→ olderThanDays=7, by='posted' 表示按发布时间；
  by='seen' 是本地 last_seen。先 dryRun:true 看数量，再真正执行，然后报告删了多少、剩多少。
- 搜索类问题先看用户是否想要行动：要行动就 search_jobs；只问信息就 saved_jobs / clean_jobs(dryRun)。
- 回答简短（2-4 句），中文，不要输出 JSON 给用户看。`;

/**
 * Chat-tab assistant: same tools, no planner JSON contract. It answers in prose
 * after doing the work.
 */
export async function runAssistant(text, { adapters = [], cdp, settings = {}, signal = null, history = [], context = '' } = {}) {
  if (!llmAvailable()) throw new Error('no LLM key: set DEEPSEEK_API_KEY or app/config.local.json');
  const steps = [];
  const byId = new Map();
  const skills = listSkills();
  const pool = adapters;
  const toolbox = makeToolbox({ pool, cdp, settings, signal, waitMs: 45000, onWait: null, limit: 12, byId, steps, skills });
  const messages = [
    { role: 'system', content: ASSISTANT_SYSTEM + (context ? `\n\n当前状态：\n${context}` : '') },
    ...history,
    { role: 'user', content: text },
  ];
  let usage = { prompt_tokens: 0, completion_tokens: 0 };
  let model = null;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (signal?.aborted) throw new Error('stopped by user');
    const { message, usage: u, model: m } = await chat(messages, { tools: TOOLS, signal });
    model = model || m;
    if (u) {
      usage.prompt_tokens += u.prompt_tokens || 0;
      usage.completion_tokens += u.completion_tokens || 0;
    }
    const calls = message.tool_calls || [];
    if (!calls.length) {
      return { ok: true, text: (message.content || '').trim() || '(no reply)', steps, usage, model, rounds: round + 1 };
    }
    messages.push({ role: 'assistant', content: message.content || '', tool_calls: calls });
    for (const call of calls) {
      const name = call.function?.name;
      let args = {};
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        args = {};
      }
      let payload;
      try {
        payload = await toolbox.run(name, args);
      } catch (err) {
        payload = { error: String(err.message || err), stack: String(err.stack || '').split('\n').slice(0, 4) };
        steps.push({ tool: name, args, error: payload.error });
        try {
          appendFileSync('app/data/assistant-errors.log', `${new Date().toISOString()} ${name} ${JSON.stringify(args)} :: ${err.stack}\n`);
        } catch { /* logging is best effort */ }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(payload) });
    }
  }
  return { ok: false, error: `assistant gave up after ${MAX_ROUNDS} rounds`, steps, usage, model };
}
