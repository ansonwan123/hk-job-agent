/**
 * Multi-source job discovery — local app.
 *
 * Zero dependencies. Node 24 (global fetch + WebSocket + node:sqlite).
 *
 *   node app/server.mjs [--port 8787]
 *
 * Sources are adapters under ./adapters, each exporting:
 *   { id, label, region, kind: 'api'|'browser', note, search(query, ctx) -> Job[] }
 *
 * A Job is the normalized shape built by lib/normalize.mjs.
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeJob } from './lib/normalize.mjs';
import * as store from './lib/store.mjs';
import * as cdp from './lib/cdp.mjs';
import { applyToJob, answersSnapshot, flowAvailable } from './lib/apply.mjs';
import { contactJob } from './lib/contact.mjs';
import { runAgent } from './lib/agent.mjs';
import { llmAvailable, llmConfig } from './lib/llm.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, 'public');
const DATA = join(HERE, 'data');
const SHOTS = join(DATA, 'shots');

const ADAPTERS = [
  (await import('./adapters/jobsdb.mjs')).default,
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

const health = new Map(ADAPTERS.map((a) => [a.id, { id: a.id, label: a.label, region: a.region, kind: a.kind, note: a.note, status: 'idle', ms: 0, found: 0, error: null, at: null }]));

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

/** One cancellable run at a time (the stop button targets it). */
const runCtl = { ac: null };
const beginRun = () => {
  const ac = new AbortController();
  runCtl.ac = ac;
  return ac;
};
const endRun = (ac) => {
  if (runCtl.ac === ac) runCtl.ac = null;
};

const APP_CONFIG = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const browserProfileDir = () =>
  process.env.JOB_RADAR_PROFILE || APP_CONFIG.browser?.profileDir || join(DATA, 'chrome-profile');

async function runSearch(query, picked) {
  const q = String(query || '').trim();
  const active = ADAPTERS.filter((a) => picked.includes(a.id));
  const limit = 40;

  // Sources not in this run must not keep last run's numbers on screen.
  for (const h of health.values()) {
    if (!picked.includes(h.id)) {
      h.status = 'idle';
      h.found = 0;
      h.ms = 0;
      h.error = null;
      h.needsHuman = null;
    }
  }

  // Browser adapters share one Chrome; running two at once makes them navigate
  // over each other (JobsDB ends up staring at zhipin). API sources are cheap,
  // so they stay parallel; browser sources run one after another.
  const runOne = async (a) => {
    const h = health.get(a.id);
    const t0 = Date.now();
    h.status = 'running';
    h.error = null;
    h.waiting = null;
    try {
      const out = await withTimeout(
        a.search(q, {
          limit,
          cdp,
          // Browser adapters use this to say "I'm blocked on the human".
          onWait: (info) => {
            h.waiting = info;
          },
        }),
        a.kind === 'browser' ? 150000 : 20000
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
  for (const a of browserAdapters) results.push(await runOne(a));

  const jobs = results.flatMap((r) => r.jobs);
  const { fresh } = store.upsert(jobs);
  const clusters = store.clustersByIds([...new Set(jobs.map((j) => j.cluster))]);
  store.recordRun({ query: q, sources: picked.join(','), found: jobs.length, fresh: fresh.length });

  return {
    query: q,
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

// ---------------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return (await serveStatic(res, 'index.html')) || json(res, 404, { error: 'no ui' });
    }
    if (req.method === 'GET' && (await serveStatic(res, url.pathname.slice(1)))) return;

    if (url.pathname === '/api/sources') {
      return json(res, 200, { sources: [...health.values()] });
    }

    if (url.pathname === '/api/search' && req.method === 'POST') {
      if (searching) return json(res, 429, { error: 'another search is running' });
      const b = await body(req);
      const picked = Array.isArray(b.sources) && b.sources.length ? b.sources : ADAPTERS.map((a) => a.id);
      searching = true;
      const t0 = Date.now();
      try {
        const out = await runSearch(b.q, picked);
        out.ms = Date.now() - t0;
        return json(res, 200, out);
      } finally {
        searching = false;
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
      // Focus the tab the user actually needs: the one they asked for, else
      // whichever source is currently blocked on a human.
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
      const s = await cdp.probe();
      return json(res, 200, s);
    }

    // ---- apply + ledger -------------------------------------------------

    if (url.pathname === '/api/stop' && req.method === 'POST') {
      if (!runCtl.ac) return json(res, 200, { stopped: false, reason: 'nothing running' });
      runCtl.ac.abort();
      return json(res, 200, { stopped: true });
    }

    if (url.pathname === '/api/agent' && req.method === 'POST') {
      if (!llmAvailable()) return json(res, 400, { error: 'no LLM key: set DEEPSEEK_API_KEY or app/config.local.json' });
      if (agentRunning) return json(res, 429, { error: 'agent is already running' });
      const b = await body(req);
      const goal = String(b.goal || '').trim();
      if (!goal) return json(res, 400, { error: 'goal is required' });
      const sources = Array.isArray(b.sources) && b.sources.length ? b.sources : null;

      agentRunning = true;
      const ac = beginRun();
      const t0 = Date.now();
      try {
        const out = await runAgent(goal, {
          adapters: ADAPTERS,
          cdp,
          sources,
          waitMs: Number(b.waitMs ?? 45000),
          signal: ac.signal,
        });
        const ids = [...new Set((out.jobs || []).map((j) => j.cluster).filter(Boolean))];
        return json(res, 200, {
          ...out,
          jobs: ids.length ? store.clustersByIds(ids) : [],
          ms: Date.now() - t0,
        });
      } catch (err) {
        if (ac.signal.aborted) {
          return json(res, 499, { ok: false, error: 'stopped by user', ms: Date.now() - t0 });
        }
        return json(res, 500, { ok: false, error: String(err.message || err), ms: Date.now() - t0 });
      } finally {
        agentRunning = false;
        endRun(ac);
      }
    }

    if (url.pathname === '/api/llm') {
      const c = llmConfig();
      return json(res, 200, { available: llmAvailable(), model: c.model, baseURL: c.baseURL });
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
        const browser = await cdp.ensureBrowser({ profileDir: browserProfileDir() });
        void browser;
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

    // ---- Boss: contact (打招呼) -----------------------------------------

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
          answers: { greeting: 'auto: Boss 固定模板' },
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
  console.log(`job-radar listening on http://127.0.0.1:${PORT}`);
  console.log(`sources: ${ADAPTERS.map((a) => a.id).join(', ')}`);
});
