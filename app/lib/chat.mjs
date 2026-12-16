/**
 * The conversation between the user and the agent.
 *
 * Two kinds of messages live here:
 *   - user / ai: a normal chat turn (POST /api/chat)
 *   - notice:    something the agent noticed on its own (a login wall, a
 *                Cloudflare check, a failed batch) so the user is told even if
 *                they never type anything
 *
 * Persisted to app/data/chat.json so a restart does not erase the thread.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { chat as llmChat } from './llm.mjs';
import { runAssistant } from './agent.mjs';

const MAX = 300;
const KEEP_FOR_MODEL = 16;

let file = null;
let messages = [];

export function init(path) {
  file = path;
  try {
    messages = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  } catch {
    messages = [];
  }
  if (!Array.isArray(messages)) messages = [];
  return messages;
}

function save() {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(messages.slice(-MAX), null, 1));
  } catch {
    /* non-fatal */
  }
}

export function list() {
  return messages.slice(-MAX);
}

export function append(role, text, kind = '') {
  const msg = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    role,
    text: String(text || '').slice(0, 4000),
    kind,
    at: new Date().toISOString(),
  };
  messages.push(msg);
  save();
  return msg;
}

const SYSTEM = `你是 HK Job Agent 里的助手。用户在用这个工具找工作（香港 JobsDB、Boss直聘、大陆/欧美公司）。
你的职责：
- 用用户的语言回答（用户说中文就中文）。
- 解释搜索结果、投递结果、失败原因。
- 当有需要人处理的事（Cloudflare 验证、登录、SMTP 未配置），说清楚要去哪里做什么，以及做完之后怎么继续。
- 不要编造岗位或投递结果；只能用下面「当前状态」里的数字。
- 回答简短，2-4 句，必要时用短列表。`;

/**
 * @param {string} userText
 * @param {string} context  live snapshot rendered by the server
 */
export async function reply(userText, context = '', opts = {}) {
  append('user', userText);
  // history excludes the message just appended (runAssistant adds it again)
  const history = messages
    .filter((m) => m.role === 'user' || m.role === 'ai')
    .slice(-KEEP_FOR_MODEL, -1)
    .map((m) => ({ role: m.role === 'ai' ? 'assistant' : 'user', content: m.text }));

  try {
    const res = await runAssistant(userText, { ...opts, history, context });
    const text = res.ok ? res.text : String(res.error || '(no reply)');
    return append('ai', text);
  } catch (err) {
    return append('ai', `调用失败：${err.message}`, 'error');
  }
}
