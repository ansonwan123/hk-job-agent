#!/usr/bin/env node
/**
 * hk-job-agent — agent-driven job search.
 *
 *   hk-job-agent            start the app (default port 8787)
 *   hk-job-agent start -p 8787
 *   hk-job-agent key sk-...  save an LLM key (DeepSeek / any OpenAI-compatible)
 *   hk-job-agent doctor      check node, chrome, CDP, key, port
 *   hk-job-agent mcp         print the MCP server command for a harness
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = join(homedir(), '.hk-job-agent');
const CONFIG = join(HOME, 'config.json');

function readCfg() {
  try {
    return JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch {
    return {};
  }
}

function writeCfg(cfg) {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');
}

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'start';

function flag(name, fallback) {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1]) return args[i + 1];
  return fallback;
}

if (cmd === 'key') {
  const key = args[1];
  if (!key || !key.startsWith('sk-')) {
    console.error('usage: hk-job-agent key sk-xxxxxxxx');
    process.exit(2);
  }
  const cfg = readCfg();
  cfg.llm = { ...(cfg.llm || {}), apiKey: key };
  writeCfg(cfg);
  console.log(`saved to ${CONFIG}`);
  process.exit(0);
}

if (cmd === 'doctor') {
  const out = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  out.push([nodeMajor >= 22, `node ${process.versions.node}`]);

  const chrome = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((p) => existsSync(p));
  out.push([!!chrome, `chrome: ${chrome || 'NOT FOUND'}`]);

  const cfg = readCfg();
  const hasKey = Boolean(process.env.DEEPSEEK_API_KEY || cfg.llm?.apiKey);
  out.push([hasKey, `llm key: ${hasKey ? 'set' : 'missing — run: hk-job-agent key sk-...'}`]);

  try {
    const v = await (await fetch('http://127.0.0.1:9222/json/version', { signal: AbortSignal.timeout(2000) })).json();
    out.push([true, `CDP 9222: ${v.Browser}`]);
  } catch {
    out.push([false, 'CDP 9222: not running (started automatically for JobsDB/Boss)']);
  }

  for (const [ok, msg] of out) console.log(`${ok ? '✓' : '·'} ${msg}`);
  console.log('\nnext: hk-job-agent start');
  process.exit(0);
}

if (cmd === 'mcp') {
  console.log('MCP server (stdio):');
  console.log(`  command: node`);
  console.log(`  args:    ${join(ROOT, 'app', 'mcp-server.mjs')}`);
  console.log(`  env:     JOB_RADAR_API=http://127.0.0.1:${flag('-p', flag('--port', '8787'))}`);
  console.log('\nDSH bundle patch (adjust the path, then install it as a bundle):');
  console.log(`- insert:
    - id: mcp-jobradar
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: jobradar
        transport: stdio
        command: node
        args:
          - ${join(ROOT, 'app', 'mcp-server.mjs')}
        cwd: ${ROOT}
        env:
          JOB_RADAR_API: http://127.0.0.1:${flag('-p', flag('--port', '8787'))}
        failOnStartupError: false
        toolCallTimeoutMs: 300000`);
  process.exit(0);
}

// default: start
const port = flag('-p', flag('--port', '8787'));
if (!existsSync(join(ROOT, 'app', 'server.mjs'))) {
  console.error('app/server.mjs missing — is this a full checkout?');
  process.exit(1);
}
console.log(`hk-job-agent → http://127.0.0.1:${port}`);
console.log(`config: ${CONFIG}`);
const child = spawn(process.execPath, [join(ROOT, 'app', 'server.mjs'), '--port', port], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});
const stop = () => {
  try {
    child.kill();
  } catch {
    /* ignore */
  }
};
process.on('SIGINT', () => {
  stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stop();
  process.exit(0);
});
child.on('exit', (code) => process.exit(code ?? 0));
