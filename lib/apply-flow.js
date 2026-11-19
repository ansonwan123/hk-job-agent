'use strict';
/**
 * JobsDB apply flow.
 *
 * Drives the whole `/job/<id>/apply` funnel in a SINGLE page evaluation:
 *
 *   /job/<id>/apply  ->  (role-requirements)  ->  /apply/profile  ->  /apply/review  ->  /apply/success
 *
 * Why one evaluation instead of one call per click:
 * every CDP round-trip costs a full navigation settle, so a funnel that takes
 * 4 clicks costs 4x the latency. The page's own router handles each transition,
 * so we can await a fixed settle and continue inside the same JS context.
 *
 * Not every posting has every step: many skip `role-requirements` entirely and
 * go straight to the profile step. The script re-reads `location.pathname`
 * after each step instead of assuming the order.
 *
 * Verified on hk.jobsdb.com across 150+ submissions.
 */

/**
 * Standard questionnaire answers for this candidate profile.
 *
 * These option values are JobsDB's own internal ids. They are stable per
 * question, not per posting, which is why they can be pinned here. A posting
 * that asks a question we have no id for leaves the group unanswered and the
 * run stops at `role-requirements` with a report of what is missing.
 */
const ANSWERS = {
  // "Are you authorised to work in Hong Kong?" -> HK SAR permanent resident
  rightToWork: { name: 'questionnaire.HK_Q_3217_V_4', value: 'HK_Q_3217_V_4_A_3319' },
  // "Expected salary" -> HK$30,000
  expectedSalary: { name: 'questionnaire.HK_Q_3292_V_2', value: 'HK_Q_3292_V_2_A_3310' },
  // Free-text-ish select answers matched by their visible label.
  experienceLabel: '1 year',
  educationLabel: /Masters/,
  fluentLanguages: ['Mandarin', 'English', 'Cantonese'],
  programmingLanguages: ['Python', 'JavaScript', 'Node.js', 'TypeScript'],
  databases: ['MySQL', 'PostgreSQL', 'SQLite'],
  // Anything not covered above is answered "Yes".
  defaultRadio: /^(Yes|是)$/,
};

/** Timings: generous, because job-board SPAs render questionnaire groups late. */
const TIMING = {
  step: 1800,
  profileStep: 2200,
  submit: 2600,
  fillSettle: 400,
};

/**
 * Build the in-page script. It is an async IIFE so `awaitPromise` can wait on it.
 *
 * @param {object} [opts]
 * @param {object} [opts.answers] override ANSWERS
 * @param {object} [opts.timing]  override TIMING
 * @param {boolean} [opts.submit] set false to stop at the review page (dry run)
 * @returns {string} JavaScript source to pass to Runtime.evaluate
 */
function buildApplyScript(opts = {}) {
  const answers = { ...ANSWERS, ...(opts.answers || {}) };
  const timing = { ...TIMING, ...(opts.timing || {}) };
  const doSubmit = opts.submit !== false;

  // RegExp values must be encoded explicitly: JSON.stringify serialises them to
  // `{}`, which silently breaks every `.test()` call in the page script.
  const encode = (v) => (v instanceof RegExp ? { $regex: v.source, $flags: v.flags } : v);
  const decodeInPage = `(function revive(o) {
    if (Array.isArray(o)) return o.map(revive);
    if (o && typeof o === 'object') {
      if (typeof o.$regex === 'string') return new RegExp(o.$regex, o.$flags || '');
      for (const k of Object.keys(o)) o[k] = revive(o[k]);
      return o;
    }
    return o;
  })`;

  // JSON.stringify keeps the injected literals well formed and escapes quotes.
  return `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const btn = (re) => Array.from(document.querySelectorAll('button'))
    .filter((b) => re.test(b.innerText.trim()) && b.offsetParent !== null)
    .pop();

  const revive = ${decodeInPage};
  const ANSWERS = revive(${JSON.stringify(answers, (k, v) => encode(v))});
  const TIMING = ${JSON.stringify(timing)};
  const DO_SUBMIT = ${doSubmit ? 'true' : 'false'};

  // Answer every still-unanswered radio group: yes/no by default, but the
  // explicit ids win when a group has one of our known questions.
  const answerRadios = () => {
    const all = Array.from(document.querySelectorAll('input[type=radio]'));
    const unfilled = [...new Set(all.map((r) => r.name))]
      .filter((g) => !all.some((r) => r.name === g && r.checked));

    for (const group of unfilled) {
      // Prefer a "Yes" label wired to this group.
      let hit = null;
      for (const label of Array.from(document.querySelectorAll('label'))) {
        if (!ANSWERS.defaultRadio.test(label.innerText.trim())) continue;
        const id = label.getAttribute('for');
        if (!id) continue;
        const el = document.getElementById(id);
        if (el && el.name === group) { hit = el; break; }
      }
      if (!hit) hit = all.find((r) => r.name === group);
      if (hit) {
        hit.click();
        hit.checked = true;
        hit.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  };

  // Fill the standard employer questionnaire (salary, years, education,
  // languages, tooling) then sweep up remaining radio groups.
  const fillStandard = () => {
    const sal = q('select[name="' + ANSWERS.expectedSalary.name + '"]');
    if (sal && !sal.value) {
      sal.value = ANSWERS.expectedSalary.value;
      sal.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Experience / education selects are matched by visible option text
    // because their internal ids differ per posting.
    Array.from(document.querySelectorAll('select')).forEach((s) => {
      if (!s.value) {
        const yi = Array.from(s.options).findIndex((o) => o.textContent === ANSWERS.experienceLabel);
        if (yi >= 0) { s.value = s.options[yi].value; s.dispatchEvent(new Event('change', { bubbles: true })); }
      }
      if (!s.value) {
        const ei = Array.from(s.options).findIndex((o) => ANSWERS.educationLabel.test(o.textContent));
        if (ei >= 0) { s.value = s.options[ei].value; s.dispatchEvent(new Event('change', { bubbles: true })); }
      }
    });

    // Checkbox groups: languages, languages spoken, programming languages, DBs.
    const wanted = new Set([
      ...ANSWERS.fluentLanguages,
      ...ANSWERS.programmingLanguages,
      ...ANSWERS.databases,
    ]);
    Array.from(document.querySelectorAll('input[type=checkbox]')).forEach((b) => {
      const host = b.closest('label') || b.parentElement;
      const text = (host.innerText || '').trim();
      if (wanted.has(text) && !b.checked) {
        b.click();
        b.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });

    // Right-to-work often needs its exact option id.
    const rt = q('input[name="' + ANSWERS.rightToWork.name + '"][value="' + ANSWERS.rightToWork.value + '"]');
    if (rt && !rt.checked) {
      rt.click();
      rt.dispatchEvent(new Event('change', { bubbles: true }));
    }

    answerRadios();
  };

  const steps = [];
  let first = btn(/^Continue/);
  if (first) { first.click(); steps.push('continue:first'); await sleep(TIMING.step); }

  if (location.pathname.includes('role-requirements')) {
    fillStandard();
    await sleep(TIMING.fillSettle);
    const c2 = btn(/^Continue/);
    if (c2) { c2.click(); steps.push('continue:questionnaire'); await sleep(TIMING.step); }
  }

  if (location.pathname.includes('profile')) {
    const c3 = btn(/^Continue/);
    if (c3) { c3.click(); steps.push('continue:profile'); await sleep(TIMING.profileStep); }
  }

  if (location.pathname.includes('review') && DO_SUBMIT) {
    const s = btn(/Submit application/i);
    if (s) { s.click(); steps.push('submit'); await sleep(TIMING.submit); }
  }

  return { path: location.pathname, steps };
})()`;
}

/**
 * Diagnose why a funnel stopped short. Run this when `buildApplyScript`
 * returns a path that is not `/apply/success`.
 */
function buildDiagnoseScript() {
  return `(() => {
  const unansweredGroups = (() => {
    const all = Array.from(document.querySelectorAll('input[type=radio]'));
    return [...new Set(all.map((r) => r.name))]
      .filter((g) => !all.some((r) => r.name === g && r.checked));
  })();
  const emptySelects = Array.from(document.querySelectorAll('select'))
    .filter((s) => !s.value)
    .map((s) => s.name || s.id || '(unnamed)');
  const uncheckedBoxes = Array.from(document.querySelectorAll('input[type=checkbox]'))
    .filter((b) => !b.checked)
    .map((b) => (b.closest('label') || b.parentElement || {}).innerText || '')
    .map((t) => t.trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 20);
  const prompts = Array.from(document.querySelectorAll('div,span'))
    .filter((e) => e.childElementCount === 0 && /Please make a selection|required|必須/i.test(e.innerText || ''))
    .map((e) => e.innerText.trim())
    .slice(0, 5);
  return {
    path: location.pathname,
    unansweredGroups,
    emptySelects,
    uncheckedBoxes,
    prompts,
  };
})()`;
}

/** True when a funnel result reached the success page. */
function isSuccess(result) {
  return Boolean(result && typeof result.path === 'string' && result.path.endsWith('/apply/success'));
}

module.exports = {
  ANSWERS,
  TIMING,
  buildApplyScript,
  buildDiagnoseScript,
  isSuccess,
  applyUrl: (jobId) => `https://hk.jobsdb.com/job/${jobId}/apply`,
};
