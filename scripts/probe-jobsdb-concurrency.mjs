/**
 * JobsDB concurrency probe.
 *
 * Read-only: each worker opens its OWN tab and loads one search page, then we
 * record how it went. No applications, no logins touched.
 *
 * Stages escalate 1 -> 2 -> 4 -> 8 concurrent searches. Any Cloudflare
 * challenge anywhere stops the run immediately, so we never push past the
 * point where the site starts objecting.
 *
 * usage: node _work/probe_jobsdb.mjs [--stages 1,2,4,8] [--settle 12000]
 */
const CDP = 'http://127.0.0.1:9222';
const args = process.argv.slice(2);
const argOf = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const STAGES = String(argOf('--stages', '1,2,4,8')).split(',').map(Number);
const SETTLE = Number(argOf('--settle', 12000));
const GAP = 25000;

const KEYWORDS = ['ai engineer', 'data scientist', 'machine learning', 'llm engineer', 'python developer', 'backend engineer', 'ml ops', 'nlp engineer'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Tab {
  constructor(info) { this.info = info; this.id = 1; this.pending = new Map(); }
  async connect(ms = 90000) {
    this.ws = new WebSocket(this.info.webSocketDebuggerUrl);
    await new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error('ws open timeout')), ms);
      this.ws.addEventListener('open', () => { clearTimeout(t); ok(); });
      this.ws.addEventListener('error', (e) => { clearTimeout(t); no(new Error('ws error')); });
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      const f = this.pending.get(m.id);
      if (f) { this.pending.delete(m.id); f(m); }
    });
  }
  send(method, params = {}, ms = 60000) {
    return new Promise((res, rej) => {
      const i = this.id++;
      const t = setTimeout(() => rej(new Error(`timeout ${method}`)), ms);
      this.pending.set(i, (m) => {
        clearTimeout(t);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      });
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }
  async evalJs(expr, ms = 45000) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, ms);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval failed');
    return r.result ? r.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function newTab(url) {
  const r = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const info = await r.json();
  if (!info.id) throw new Error('no tab id');
  return info;
}

async function closeTab(id) {
  await fetch(`${CDP}/json/close/${id}`).catch(() => {});
}

/** One search: fresh tab, load, wait, read the page's own verdict. */
async function worker(kw, idx) {
  const t0 = Date.now();
  const url = `https://hk.jobsdb.com/jobs?keywords=${encodeURIComponent(kw)}`;
  const info = await newTab(url);
  const tab = new Tab(info);
  let out;
  try {
    await tab.connect();
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');

    // wait for the document to settle, polling the page itself
    let probe = null;
    const deadline = Date.now() + SETTLE;
    while (Date.now() < deadline) {
      await sleep(900);
      try {
        probe = await tab.evalJs(`(() => {
          const t = document.body ? document.body.innerText : '';
          const cards = document.querySelectorAll('[data-automation="normalJob"], article').length;
          return {
            title: document.title,
            challenge: /Just a moment|正在執行安全驗證|安全驗證|challenge-platform/i.test(t + ' ' + document.title),
            blocked: /too many requests|rate limit|429|存取被拒|請稍後/i.test(t),
            cards,
            len: t.length,
            sample: t.slice(0, 90).replace(/\s+/g, ' '),
          };
        })()`, 20000);
      } catch (e) {
        probe = { error: String(e.message || e) };
      }
      if (probe && (probe.challenge || probe.blocked)) break;
      if (probe && probe.cards > 3) break;
    }
    out = { kw, ms: Date.now() - t0, ...(probe || {}) };
  } catch (e) {
    out = { kw, ms: Date.now() - t0, error: String(e.message || e) };
  } finally {
    tab.close();
    await closeTab(info.id);
  }
  return out;
}

const rows = [];
for (const n of STAGES) {
  const batch = Array.from({ length: n }, (_, i) => KEYWORDS[(i + n) % KEYWORDS.length]);
  console.log(`\n=== concurrency ${n} ===`);
  const t0 = Date.now();
  const out = await Promise.all(batch.map((kw, i) => worker(kw, i)));
  const wall = Date.now() - t0;

  const ok = out.filter((o) => !o.challenge && !o.blocked && !o.error && o.cards > 0).length;
  const challenged = out.filter((o) => o.challenge).length;
  const blocked = out.filter((o) => o.blocked).length;
  const errored = out.filter((o) => o.error).length;
  const avg = Math.round(out.reduce((s, o) => s + (o.ms || 0), 0) / out.length);

  console.log(`  wall ${wall} ms | avg worker ${avg} ms | ok ${ok}/${n} | challenge ${challenged} | blocked ${blocked} | error ${errored}`);
  for (const o of out) {
    const flag = `${o.challenge ? 'CHALLENGE' : ''}${o.blocked ? ' BLOCKED' : ''}${o.error ? ' ERR:' + o.error.slice(0, 40) : ''}`;
    console.log(`   - ${String(o.kw).padEnd(18)} cards=${String(o.cards ?? '-').padStart(2)} len=${String(o.len ?? '-').padStart(5)} ${flag}${o.cards ? '' : ' | ' + (o.sample || '')}`);
  }
  rows.push({ n, wall, avg, ok, challenged, blocked, errored });

  if (challenged || blocked) {
    console.log('\nSite pushed back — stopping here. Everything past this is the site telling us the number.');
    break;
  }
  await sleep(GAP);
}

console.log('\n summary');
for (const r of rows) {
  console.log(`  n=${r.n}  ok=${r.ok}/${r.n}  wall=${r.wall}ms  avg=${r.avg}ms  challenge=${r.challenged}  blocked=${r.blocked}  err=${r.errored}`);
}
process.exit(0);
