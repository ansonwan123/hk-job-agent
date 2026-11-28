/**
 * JobsDB apply executor.
 *
 * One navigation, one page evaluation, one screenshot. The funnel script comes
 * from the standalone jobsdb-apply-skill repo (JOBSDB_SKILL_DIR) so the answer
 * table stays in one place; the rest of this app keeps working without it.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = process.env.JOBSDB_SHOTS || join(HERE, '..', 'data', 'shots');

/**
 * apply-flow.js lives in this repo's lib/ (the original engine). It can also be
 * pointed at with JOBSDB_SKILL_DIR, which is what the standalone job-radar repo
 * used before the two were merged.
 */
function flowPath() {
  const candidates = [
    process.env.JOBSDB_SKILL_DIR && join(process.env.JOBSDB_SKILL_DIR, 'scripts', 'lib', 'apply-flow.js'),
    join(HERE, '..', '..', 'lib', 'apply-flow.js'),
    join(HERE, '..', '..', '_ext', 'jobsdb-apply-skill', 'scripts', 'lib', 'apply-flow.js'),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || candidates[0];
}

export function flowAvailable() {
  return existsSync(flowPath());
}

function loadFlow() {
  const p = flowPath();
  if (!existsSync(p)) {
    throw new Error(`apply-flow.js not found (looked at ${p}). Set JOBSDB_SKILL_DIR or keep lib/apply-flow.js.`);
  }
  return require(p);
}

/** Answers the funnel will assert, with regexes stringified for display. */
export function answersSnapshot() {
  const FLOW = loadFlow();
  return Object.fromEntries(
    Object.entries(FLOW.ANSWERS).map(([k, v]) => [k, v instanceof RegExp ? v.toString() : v])
  );
}

const PROBE = `(() => {
  const t = document.body ? document.body.innerText : '';
  return {
    path: location.pathname,
    host: location.host,
    title: document.title,
    challenge: /安全驗證|Just a moment|正在執行安全驗證|challenge-platform/i.test(t + ' ' + document.title),
    login: /\\/(login|signin|sign-in)/i.test(location.pathname) || /Sign in to (continue|Jobsdb)|登入以繼續/i.test(t.slice(0, 400)),
    expired: /no longer advertised|This job is no longer/i.test(t),
    already: /You applied on/i.test(t),
    continueBtn: Array.from(document.querySelectorAll('button')).some((b) => /^Continue/i.test((b.innerText || '').trim())),
    submitBtn: Array.from(document.querySelectorAll('button')).some((b) => /Submit application/i.test(b.innerText || '')),
  };
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @returns {Promise<{state:string, path?:string, steps?:string[], screenshot?:string,
 *                    diagnose?:object, answers?:object, error?:string}>}
 */
export async function applyToJob({ cdp, jobId, submit = false }) {
  if (!flowAvailable()) {
    return { state: 'error', error: 'apply-flow.js missing; set JOBSDB_SKILL_DIR' };
  }
  const FLOW = loadFlow();
  const answers = answersSnapshot();
  const url = `https://hk.jobsdb.com/job/${jobId}/apply`;

  return cdp.withTab(async (session) => {
    await session.send('Page.navigate', { url }, 20000);

    // Wait for a decidable state (funnel, login, challenge, expired, applied, redirect).
    let probe = null;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      await sleep(700);
      try {
        probe = await session.evaluate(PROBE);
      } catch {
        continue;
      }
      if (probe.host !== 'hk.jobsdb.com') break;
      if (probe.challenge || probe.login || probe.expired || probe.already || probe.continueBtn) break;
    }
    if (!probe) return { state: 'error', error: 'page never became readable', answers };

    if (probe.host !== 'hk.jobsdb.com') return { state: 'external', path: probe.host + probe.path, answers };
    if (probe.challenge) return { state: 'challenge', path: probe.path, answers };
    if (probe.login) return { state: 'login-required', path: probe.path, answers };
    if (probe.expired) return { state: 'expired', path: probe.path, answers };
    if (probe.already) return { state: 'already-applied', path: probe.path, answers };
    if (!probe.continueBtn && !probe.submitBtn) {
      return { state: 'blocked', path: probe.path, answers, error: 'no Continue/Submit button on the page' };
    }

    // Run the whole funnel inside one evaluation.
    const result = (await session.evaluate(FLOW.buildApplyScript({ submit }), 240000)) || {};

    // SPA router sometimes lands one step late; one retry settles it.
    if (result.path && result.path.includes('review') && !submit) {
      await sleep(1200);
      const again = await session.evaluate('location.pathname');
      if (again) result.path = again;
    }

    const shot = await capture(session, jobId);
    const ok = submit ? FLOW.isSuccess(result) : /apply\/(review|success)/.test(result.path || '');

    if (ok) {
      return {
        state: submit ? 'submitted' : 'review',
        path: result.path,
        steps: result.steps || [],
        screenshot: shot,
        answers,
      };
    }

    let diagnose = null;
    try {
      diagnose = await session.evaluate(FLOW.buildDiagnoseScript());
    } catch {
      /* best effort */
    }
    return { state: 'blocked', path: result.path, steps: result.steps || [], screenshot: shot, diagnose, answers };
  });
}

async function capture(session, jobId) {
  try {
    mkdirSync(SHOTS, { recursive: true });
    const r = await session.send('Page.captureScreenshot', { format: 'png' });
    const file = `${jobId}-${Date.now()}.png`;
    writeFileSync(join(SHOTS, file), Buffer.from(r.data, 'base64'));
    return file;
  } catch {
    return null;
  }
}
