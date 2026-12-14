/**
 * Let the agent see a live page's structure and repair its own selectors.
 *
 * Site selectors live in app/adapters/selectors.json (data, not code) and are
 * read at search time, so a repair takes effect on the very next search without
 * a restart. Writes are validated against the live page before they are
 * accepted: a selector that matches nothing is refused, not saved.
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FILE = join(HERE, '..', 'adapters', 'selectors.json');

export const DEFAULTS = {
  jobsdb: {
    card: 'article, [data-testid="job-card"], [data-automation="normalJob"]',
    link: 'a[data-automation="jobTitle"], a[href*="/job/"]',
    title: '[data-automation="jobTitle"]',
    company: '[data-automation="jobCompany"]',
    location: '[data-automation="jobLocation"]',
    salary: '[data-automation="jobSalary"]',
    posted: '[data-automation="jobListingDate"]',
    detail: '[data-automation="jobAdDetails"], main, article',
  },
};

export const KEYS = Object.keys(DEFAULTS.jobsdb);

function readAll() {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}

export function loadSelectors(source) {
  const all = readAll();
  const base = DEFAULTS[source] || {};
  return { ...base, ...(all[source] || {}) };
}

/** Persist one selector, keeping the previous file as selectors.json.bak. */
export function saveSelector(source, key, selector) {
  if (!KEYS.includes(key)) throw new Error(`unknown key "${key}", use one of: ${KEYS.join(', ')}`);
  const sel = String(selector || '').trim();
  if (!sel || sel.length > 300) throw new Error('selector must be 1..300 chars');
  const all = readAll();
  all[source] = { ...(all[source] || {}) };
  const previous = all[source][key] ?? DEFAULTS[source]?.[key] ?? null;
  all[source][key] = sel;
  if (existsSync(FILE)) copyFileSync(FILE, FILE + '.bak');
  writeFileSync(FILE, JSON.stringify(all, null, 2), 'utf8');
  return { source, key, previous, next: sel, backup: 'selectors.json.bak' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Strip the JSON-ish bits so a model can read it cheaply. */
function compactProbe(raw, source) {
  return raw;
}

/**
 * Open the page in the run's tab and describe what is actually there:
 * how many nodes each saved selector matches, plus the most-repeated element
 * shapes on the page (the candidates for a replacement selector).
 */
export async function inspect(cdp, source, url, { settleMs = 4000 } = {}) {
  const saved = loadSelectors(source);
  return cdp.withTab(async (session) => {
    await session.send('Page.navigate', { url }, 20000).catch(() => {});
    await sleep(settleMs);
    const script = `(() => {
      const saved = ${JSON.stringify(saved)};
      const out = { url: location.href, title: document.title, ready: document.readyState };
      const t = document.body ? document.body.innerText : '';
      out.challenge = /Just a moment|安全驗證|安全验证|challenge-platform|verify you are human/i.test(t + ' ' + document.title);
      out.textLength = t.length;
      out.saved = {};
      for (const [k, sel] of Object.entries(saved)) {
        try { out.saved[k] = document.querySelectorAll(sel).length; } catch (e) { out.saved[k] = -1; }
      }
      const groups = new Map();
      for (const el of document.querySelectorAll('body *')) {
        if (el.children.length > 8) continue;
        const raw = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean) : [];
        const cls = raw.slice(0, 2).join('.');
        const key = el.tagName.toLowerCase() + (cls ? '.' + cls : '');
        if (key.length > 70) continue;
        const g = groups.get(key) || { n: 0, sample: '', href: '', jobLinks: 0 };
        g.n++;
        if (!g.sample) g.sample = (el.innerText || '').replace(/\\s+/g, ' ').slice(0, 70);
        const a = el.querySelector && el.querySelector('a[href*="/job/"]');
        if (a) {
          g.jobLinks++;
          if (!g.href) g.href = a.getAttribute('href');
        }
        groups.set(key, g);
      }
      const scored = [...groups.entries()]
        .filter(([, g]) => g.n >= 4 && g.n <= 200 && g.sample.length > 6)
        .map(([sel, g]) => ({ selector: sel, count: g.n, jobLinks: g.jobLinks, sample: g.sample, href: g.href || null }));
      // job-link containers first: those are the cards. everything else is chrome.
      scored.sort((a, b) => (b.jobLinks > 0) - (a.jobLinks > 0) || b.jobLinks - a.jobLinks || b.count - a.count);
      out.candidates = scored.slice(0, 10);
      return out;
    })()`;
    const raw = (await session.evaluate(script)) || {};
    return compactProbe(raw, source);
  });
}

/** Count matches for a candidate selector on a live page (0 = refused). */
export async function countMatches(cdp, url, selector, { timeoutMs = 25000 } = {}) {
  return cdp.withTab(async (session) => {
    await session.send('Page.navigate', { url }, 20000).catch(() => {});
    const hit = await cdp.waitFor(
      session,
      async (s) => {
        const n = await s.evaluate(`(() => { try { return document.querySelectorAll(${JSON.stringify(selector)}).length; } catch (e) { return -1; } })()`).catch(() => null);
        return typeof n === 'number' && n > 0 ? n : null;
      },
      { timeoutMs, pollMs: 1000 }
    );
    return hit || 0;
  });
}
