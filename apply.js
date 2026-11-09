#!/usr/bin/env node
'use strict';
/**
 * Apply to JobsDB postings through an already-running Chromium.
 *
 *   node apply.js 94798629                 # one job
 *   node apply.js 94798629 94777591        # several
 *   node apply.js --file queue.json        # {"jobs":[{"id":"94798629","title":"AI Engineer"}]}
 *   node apply.js --file queue.json --dry-run   # stop at /apply/review
 *   node apply.js --file queue.json --limit 10
 *
 * Requires Chromium with remote debugging enabled and a logged-in JobsDB
 * session in that profile:
 *
 *   /snap/bin/chromium --no-sandbox --remote-debugging-port=9222 \
 *     --user-data-dir="$HOME/openclaw-browser-profile"
 *
 * Writes a ledger to $JOB_AGENT_HOME (default: this directory).
 */

const fs = require('fs');
const path = require('path');

const { connect, sleep } = require('./lib/cdp-client');
const { buildApplyScript, buildDiagnoseScript, isSuccess, applyUrl } = require('./lib/apply-flow');

const HOME = process.env.JOB_AGENT_HOME || __dirname;
const LEDGER = path.join(HOME, 'applications.json');

function parseArgs(argv) {
  const out = { ids: [], file: null, dryRun: false, limit: Infinity, gapMs: 1500 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') out.file = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--limit') out.limit = Number(argv[++i]);
    else if (a === '--gap') out.gapMs = Number(argv[++i]);
    else if (a.startsWith('--')) throw new Error(`Unknown flag: ${a}`);
    else out.ids.push(a);
  }
  return out;
}

function loadQueue(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.jobs || raw.queue || [];
  return list
    .map((j) => (typeof j === 'string' ? { id: j } : { id: String(j.id || j.jobId || ''), title: j.title || '' }))
    .filter((j) => /^\d+$/.test(j.id));
}

function readLedger() {
  try {
    return JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  } catch (_) {
    return { updated: null, applied: {}, failed: {} };
  }
}

function writeLedger(ledger) {
  ledger.updated = new Date().toISOString();
  fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let jobs = args.ids.map((id) => ({ id, title: '' }));
  if (args.file) jobs = jobs.concat(loadQueue(args.file));
  if (jobs.length === 0) {
    console.error('Nothing to do. Pass job ids or --file queue.json');
    process.exit(2);
  }

  const ledger = readLedger();
  jobs = jobs
    .filter((j) => !ledger.applied[j.id])
    .slice(0, args.limit === Infinity ? undefined : args.limit);

  if (jobs.length === 0) {
    console.log('All requested jobs already recorded as applied.');
    return;
  }

  console.log(`Connecting to Chromium over CDP...`);
  const client = await connect({ preferHost: 'jobsdb' });
  console.log(`Connected. ${jobs.length} job(s) queued. dry-run=${args.dryRun}\n`);

  const script = buildApplyScript({ submit: !args.dryRun });
  let ok = 0;
  let bad = 0;

  for (const job of jobs) {
    const url = applyUrl(job.id);
    const label = job.title ? `${job.id} — ${job.title}` : job.id;
    process.stdout.write(`[${ok + bad + 1}/${jobs.length}] ${label} ... `);

    try {
      await client.navigate(url, { settleMs: 1800 });
      let result = await client.evaluate(script);

      // SPA routing sometimes lands one step late; one retry is enough.
      if (!args.dryRun && result && result.path && result.path.includes('review')) {
        await sleep(1200);
        const again = await client.evaluate(script);
        if (again && again.path) result = again;
      }

      const reached = args.dryRun
        ? Boolean(result && /apply\/(review|success)/.test(result.path))
        : isSuccess(result);

      if (reached) {
        ok++;
        console.log(args.dryRun ? 'REVIEW ✓' : 'SUBMITTED ✓');
        ledger.applied[job.id] = {
          title: job.title || null,
          url,
          at: new Date().toISOString(),
          dryRun: Boolean(args.dryRun),
          steps: result.steps || [],
        };
        delete ledger.failed[job.id];
      } else {
        bad++;
        console.log(`STOPPED at ${result && result.path}`);
        let diag = null;
        try {
          diag = await client.evaluate(buildDiagnoseScript());
        } catch (_) {
          /* diagnostics are best-effort */
        }
        ledger.failed[job.id] = {
          title: job.title || null,
          url,
          at: new Date().toISOString(),
          path: result && result.path,
          diagnose: diag,
        };
      }
      writeLedger(ledger);
    } catch (err) {
      bad++;
      console.log(`ERROR: ${err.message}`);
      ledger.failed[job.id] = {
        title: job.title || null,
        url,
        at: new Date().toISOString(),
        error: err.message,
      };
      writeLedger(ledger);
    }

    if (args.gapMs > 0) await sleep(args.gapMs);
  }

  client.close();
  const reachedLabel = args.dryRun ? 'reached-review' : 'submitted';
  console.log(`\nDone. ${reachedLabel}=${ok} stopped=${bad}`);
  if (args.dryRun && ok > 0) {
    console.log('Dry run: nothing was submitted. The submit button is never clicked.');
  }
  console.log(`Ledger: ${LEDGER}`);
  if (bad > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
