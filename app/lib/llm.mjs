/**
 * OpenAI-compatible LLM client (DeepSeek by default).
 *
 * Key resolution order: env DEEPSEEK_API_KEY > app/config.local.json (gitignored).
 * Never log the key.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOCAL = join(HERE, '..', 'config.local.json');
const USER = join(homedir(), '.job-radar', 'config.json');

function readJson(path) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  } catch {
    return {};
  }
}

function localCfg() {
  // dev override first, then the per-user config written by `job-radar key`
  return { ...(readJson(USER).llm || {}), ...(readJson(LOCAL).llm || {}) };
}

export function llmConfig() {
  const c = localCfg();
  return {
    baseURL: process.env.LLM_BASE_URL || c.baseURL || 'https://api.deepseek.com/v1',
    model: process.env.LLM_MODEL || c.model || 'deepseek-chat',
    apiKey: process.env.DEEPSEEK_API_KEY || c.apiKey || '',
  };
}

export function llmAvailable() {
  return Boolean(llmConfig().apiKey);
}

export async function chat(messages, { tools, temperature = 0.2, maxTokens = 1500, timeoutMs = 90000, signal } = {}) {
  const { baseURL, model, apiKey } = llmConfig();
  if (!apiKey) throw new Error('no LLM key: set DEEPSEEK_API_KEY or app/config.local.json');

  const body = { model, messages, temperature, max_tokens: maxTokens };
  if (tools && tools.length) body.tools = tools;

  const timeout = AbortSignal.timeout(timeoutMs);
  const sig = signal ? AbortSignal.any([timeout, signal]) : timeout;

  const res = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: sig,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const json = await res.json();
  return { message: json.choices?.[0]?.message || {}, usage: json.usage || null, model: json.model };
}
