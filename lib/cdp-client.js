'use strict';
/**
 * Minimal Chrome DevTools Protocol client.
 *
 * Talks to a Chromium instance started with --remote-debugging-port, e.g.
 *
 *   /snap/bin/chromium --no-sandbox --remote-debugging-port=9222 \
 *     --user-data-dir="$HOME/openclaw-browser-profile"
 *
 * No puppeteer/playwright dependency: only `ws`.
 */

const WebSocket = require('ws');

const DEFAULT_HTTP = process.env.CDP_URL || 'http://127.0.0.1:9222';

async function listTargets(httpBase) {
  const resp = await fetch(`${httpBase}/json`);
  if (!resp.ok) throw new Error(`CDP discovery failed: HTTP ${resp.status}`);
  return resp.json();
}

/** Pick a page target, preferring one already on the given host substring. */
async function findPage(httpBase, preferHost) {
  const targets = await listTargets(httpBase);
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (pages.length === 0) {
    throw new Error('No page targets. Is Chromium running with --remote-debugging-port=9222?');
  }
  if (preferHost) {
    const hit = pages.find((t) => (t.url || '').includes(preferHost));
    if (hit) return hit;
  }
  return pages[0];
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 15000);

      ws.on('open', () => {
        clearTimeout(timer);
        resolve(this);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch (_) {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`${msg.error.message} (code ${msg.error.code})`));
          else res(msg.result);
          return;
        }
        if (msg.method && this.handlers.has(msg.method)) {
          for (const fn of this.handlers.get(msg.method)) fn(msg.params);
        }
      });
    });
  }

  send(method, params = {}, timeoutMs = 60000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  async enable() {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    return this;
  }

  /**
   * Navigate and resolve once the load event fires (or the timeout expires).
   * Job board SPAs frequently never fire a clean load, so a timeout is normal.
   */
  async navigate(url, { settleMs = 1500, timeoutMs = 30000 } = {}) {
    const loaded = new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      this.on('Page.loadEventFired', finish);
      setTimeout(finish, timeoutMs);
    });
    await this.send('Page.navigate', { url });
    await loaded;
    await sleep(settleMs);
    return this;
  }

  /**
   * Evaluate an expression in the page and return its JSON-serialisable value.
   * Await promises, so async IIFEs work directly.
   */
  async evaluate(expression, { awaitPromise = true, timeoutMs = 120000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: true,
      },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = d.exception && (d.exception.description || d.exception.value);
      throw new Error(`Page exception: ${text || d.text}`);
    }
    return res.result ? res.result.value : undefined;
  }

  async currentUrl() {
    const r = await this.evaluate('location.href', { awaitPromise: false });
    return r;
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_) {
        /* ignore */
      }
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function connect({ preferHost = 'jobsdb', httpBase = DEFAULT_HTTP } = {}) {
  const page = await findPage(httpBase, preferHost);
  const client = new CDPClient(page.webSocketDebuggerUrl);
  await client.connect();
  await client.enable();
  return client;
}

module.exports = { CDPClient, connect, findPage, listTargets, sleep, DEFAULT_HTTP };
