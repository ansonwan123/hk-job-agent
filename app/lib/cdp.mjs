/**
 * Minimal Chrome DevTools Protocol client — zero dependencies.
 * Node 24 provides global WebSocket and fetch.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const BASE = (process.env.WINDOW_MCP_CDP || 'http://127.0.0.1:9222').replace(/\/+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function chromePath() {
  if (process.env.WINDOW_MCP_CHROME && existsSync(process.env.WINDOW_MCP_CHROME)) return process.env.WINDOW_MCP_CHROME;
  return CHROME_CANDIDATES.find((p) => existsSync(p)) || null;
}

async function http(path, init) {
  const res = await fetch(`${BASE}${path}`, { ...init, signal: AbortSignal.timeout(8000) });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function probe() {
  try {
    const v = await http('/json/version');
    const tabs = (await http('/json/list')).filter((t) => t.type === 'page');
    return { reachable: true, browser: v.Browser, tabs: tabs.map((t) => ({ id: t.id, url: t.url, title: t.title })) };
  } catch (err) {
    return { reachable: false, error: String(err.cause?.message || err.message), endpoint: BASE, chrome: chromePath() };
  }
}

export async function ensureBrowser({ profileDir }) {
  const now = await probe();
  if (now.reachable) return { alreadyRunning: true, ...now };
  const exe = chromePath();
  if (!exe) throw new Error('Chrome/Edge not found; set WINDOW_MCP_CHROME');
  const port = new URL(BASE).port || '9222';
  const child = spawn(
    exe,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      'about:blank',
    ],
    { detached: true, stdio: 'ignore', windowsHide: false }
  );
  child.unref();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await sleep(400);
    const p = await probe();
    if (p.reachable) return { launched: true, pid: child.pid, exe, ...p };
  }
  throw new Error(`Chrome started (pid ${child.pid}) but ${BASE} never answered`);
}

/**
 * One tab per browser adapter, keyed by name.
 *
 * JobsDB and Boss both drive a browser; if they share a tab they navigate over
 * each other and each ends up looking at the other site. A tab per source also
 * means a challenge solved in the JobsDB tab stays solved.
 */
const tabIds = new Map();
let lastKey = null;

export async function getTab(key = 'default', url = 'about:blank', hostHint = null) {
  const tabs = await http('/json/list');
  const pages = tabs.filter((t) => t.type === 'page');

  const keyed = tabIds.get(key) && pages.find((t) => t.id === tabIds.get(key));
  if (keyed) {
    lastKey = key;
    return { id: keyed.id, wsUrl: keyed.webSocketDebuggerUrl };
  }

  // Reuse a tab already sitting on this site instead of piling up new ones.
  if (hostHint) {
    const same = pages.find((t) => (t.url || '').includes(hostHint));
    if (same) {
      tabIds.set(key, same.id);
      lastKey = key;
      await http(`/json/activate/${same.id}`).catch(() => {});
      return { id: same.id, wsUrl: same.webSocketDebuggerUrl };
    }
  }

  const created = await http(`/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!created || !created.id) throw new Error('could not create tab');
  tabIds.set(key, created.id);
  lastKey = key;
  // A background tab is throttled and Runtime.evaluate can hang forever.
  await http(`/json/activate/${created.id}`).catch(() => {});

  // Wait until the browser has actually committed the URL. Evaluating during
  // the initial navigation makes Runtime.evaluate hang instead of failing.
  if (url && url !== 'about:blank') {
    const base = url.split('?')[0];
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      const list = await http('/json/list');
      const t = list.find((x) => x.id === created.id);
      if (t && (t.url || '').startsWith(base)) break;
    }
  }
  await sleep(600);
  return { id: created.id, wsUrl: created.webSocketDebuggerUrl };
}

export async function closeTab(key = 'default') {
  const id = tabIds.get(key);
  if (!id) return;
  try {
    await http(`/json/close/${id}`);
  } catch {
    /* ignore */
  }
  tabIds.delete(key);
}

/** Bring the tab for `key` (or the last-used one) to the front. */
export async function focusTab(key) {
  const candidates = [key, lastKey].filter(Boolean);
  const tabs = await http('/json/list');
  for (const k of candidates) {
    const id = tabIds.get(k);
    if (!id) continue;
    const t = tabs.find((x) => x.id === id);
    if (!t) continue;
    const s = await Session.attach(t.webSocketDebuggerUrl);
    try {
      await s.send('Page.bringToFront');
    } finally {
      s.close();
    }
    return { focused: true, key: k, id, url: t.url };
  }
  return { focused: false, reason: `no tab for ${key || 'any source'}` };
}

/** Screenshot an arbitrary target (used after a click navigated away). */
export async function captureTarget(targetId, file, writeFile) {
  const tabs = await http('/json/list');
  const t = tabs.find((x) => x.id === targetId);
  if (!t) throw new Error('target not found');
  const s = await Session.attach(t.webSocketDebuggerUrl);
  try {
    const r = await s.send('Page.captureScreenshot', { format: 'png' }, 20000);
    writeFile(file, Buffer.from(r.data, 'base64'));
  } finally {
    s.close();
  }
}

/** Evaluate one expression in an already-open target, without reusing its tab. */
export async function evaluateTarget(targetId, expression, timeoutMs = 8000) {
  const tabs = await http('/json/list');
  const t = tabs.find((x) => x.id === targetId);
  if (!t) throw new Error('target not found');
  const s = await Session.attach(t.webSocketDebuggerUrl);
  try {
    const r = await s.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs
    );
    return r.result ? r.result.value : undefined;
  } finally {
    s.close();
  }
}

class Session {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    });
  }

  static async attach(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP websocket timeout')), 10000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        rej(new Error('CDP websocket refused'));
      });
    });
    return new Session(ws);
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`page: ${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result ? r.result.value : undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/** Run `fn(session)` in the tab for `key`, always detaching. */
export async function withTab(fn, url = 'about:blank', key = 'default', hostHint = null) {
  const tab = await getTab(key, url, hostHint);
  const session = await Session.attach(tab.wsUrl);
  try {
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    return await fn(session, tab);
  } finally {
    session.close();
  }
}

/**
 * Navigate and wait until `predicate(session)` returns truthy.
 * Returns the predicate value, or null on timeout.
 */
export async function navigate(session, url, predicate, { timeoutMs = 20000, pollMs = 700 } = {}) {
  // The tab may already be opening this URL (we create tabs at the target now).
  // Re-issuing Page.navigate mid-load cancels the load and leaves a blank page.
  const current = await session.evaluate('location.href', 5000).catch(() => '');
  const samePage = current && current !== 'about:blank' && current.split('?')[0] === url.split('?')[0];
  if (!samePage) {
    const go = async () => {
      try {
        await session.send('Page.navigate', { url }, 20000);
      } catch {
        /* target may still be initialising */
      }
      await sleep(1200);
      return session.evaluate('location.href', 5000).catch(() => '');
    };

    let where = await go();
    if (!where || where === 'about:blank') where = await go();
    if (!where || where === 'about:blank') {
      throw new Error(`tab never navigated to ${url} (stuck on about:blank)`);
    }
  }

  return waitFor(session, predicate, { timeoutMs, pollMs });
}

/**
 * Poll `predicate(session)` until it returns truthy. Used both for "page is
 * ready" and for "the human finished the Cloudflare check".
 */
export async function waitFor(session, predicate, { timeoutMs = 60000, pollMs = 1200, attemptMs = 6000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    try {
      // A tab that is still loading can make evaluate hang; cap each attempt so
      // one stuck poll cannot eat the whole budget.
      const hit = await Promise.race([predicate(session), sleep(attemptMs).then(() => null)]);
      if (hit) return hit;
    } catch {
      /* mid-navigation / context rebuilt */
    }
  }
  return null;
}

/**
 * A private view of the tab pool for one run.
 *
 * Two runs that both want hk.jobsdb.com must NOT share a tab: the second one
 * would navigate away from the first one's half-filled form. So every key is
 * namespaced with the run prefix, and `hostHint` is deliberately dropped -
 * adopting "whatever tab happens to be on that site" is exactly the hijack.
 *
 * Tabs are closed by `closeAll()` when the run finishes, so a long day of
 * parallel runs does not leave 40 windows behind.
 */
export function scope(prefix) {
  const keys = new Set();
  const keyed = (key) => {
    const full = `${prefix}:${key}`;
    keys.add(full);
    return full;
  };
  return {
    withTab: (fn, url, key = 'default') => withTab(fn, url, keyed(key), null),
    focusTab: (key = 'default') => focusTab(keyed(key)),
    getTab: (key = 'default', url = 'about:blank') => getTab(keyed(key), url, null),
    closeAll: async () => {
      for (const k of keys) {
        await closeTab(k).catch(() => {});
      }
      keys.clear();
    },
    // pure session helpers - no tab identity involved
    navigate,
    waitFor,
    probe,
    ensureBrowser,
  };
}
