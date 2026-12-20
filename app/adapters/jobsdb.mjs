/**
 * JobsDB (HK) — 通过 CDP 驱动用户自己的 Chrome。
 *
 * 这里不硬刚 Cloudflare：检测到验证页就等最多两分钟，让用户在窗口里点一下，
 * 然后**同一个搜索继续跑**——不用重新点搜索。
 */
import { CONFIG, matches } from './_shared.mjs';

const JDB = CONFIG.jobsdb || {};
const DEFAULT_SEARCH_URL = 'https://hk.jobsdb.com/jobs?keywords={q}';
const DEFAULT_FALLBACK_URL = 'https://hk.jobsdb.com/{slug}-jobs';

const CHALLENGE = /安全驗證|安全验证|Just a moment|challenge-platform|verify you are human|Checking your browser|正在執行安全驗證/i;

const PROBE = `(() => {
  const t = document.body ? document.body.innerText : '';
  return {
    url: location.href,
    cards: document.querySelectorAll('article, [data-testid="job-card"]').length,
    challenge: ${CHALLENGE.toString()}.test(t + ' ' + document.title),
  };
})()`;

const EXTRACT = `(() => {
  const cards = document.querySelectorAll('article, [data-testid="job-card"], [data-automation="normalJob"]');
  const out = [];
  for (const a of cards) {
    const link = a.querySelector('a[data-automation="jobTitle"], a[href*="/job/"]');
    const href = link && link.getAttribute('href');
    const m = href && href.match(/\\/job\\/(\\d+)/);
    if (!m) continue;
    const pick = (sel) => {
      const e = a.querySelector(sel);
      return e ? (e.innerText || '').trim() : '';
    };
    out.push({
      id: m[1],
      title: pick('[data-automation="jobTitle"]') || (link.innerText || '').trim(),
      company: pick('[data-automation="jobCompany"]'),
      location: pick('[data-automation="jobLocation"]'),
      salary: pick('[data-automation="jobSalary"]'),
      posted: pick('[data-automation="jobListingDate"]'),
      url: new URL(href, location.origin).toString(),
      text: (a.innerText || '').replace(/\\s+/g, ' ').slice(0, 400),
    });
  }
  return out;
})()`;

function urlsFor(q) {
  const enc = encodeURIComponent(q || '');
  const slug = String(q || '').trim().toLowerCase().replace(/\s+/g, '-');
  const searchUrl = JDB.searchUrl || DEFAULT_SEARCH_URL;
  const fallbackUrl = JDB.fallbackUrl || DEFAULT_FALLBACK_URL;
  const list = [searchUrl.replace('{q}', enc)];
  if (slug) list.push(fallbackUrl.replace('{slug}', slug));
  return [...new Set(list)];
}

const DETAIL_TEXT = `(() => {
  const el = document.querySelector('[data-automation="jobAdDetails"], main, article') || document.body;
  return el ? (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 4000) : '';
})()`;

function pageUrl(base, page) {
  if (page <= 1) return base;
  const u = new URL(base);
  u.searchParams.set('page', String(page));
  return u.toString();
}

export default {
  id: 'jobsdb',
  label: 'JobsDB',
  region: 'HK',
  kind: 'browser',
  note: 'Drives Chrome via CDP; waits if verification appears, supports multi-page scraping and detail page reading',

  async search(q, { cdp, limit = 60, onWait, waitMs = 110000, settings = {}, signal = null } = {}) {
    let lastHuman = null;
    const maxPages = Math.max(1, Math.min(10, Number(settings.filters?.maxPages || 1)));
    const readDetails = Boolean(settings.filters?.fetchJobDetails);
    const maxDetails = Math.max(1, Math.min(25, Number(settings.filters?.maxCardsPerPage || 10)));

    for (const baseUrl of urlsFor(q)) {
      if (signal?.aborted) break;
      const seenIds = new Set();
      const collected = [];

      const res = await cdp.withTab(
        async (session) => {
          for (let page = 1; page <= maxPages; page++) {
            if (signal?.aborted || collected.length >= limit) break;
            const url = pageUrl(baseUrl, page);

            const ready = async (s) => {
              const st = await s.evaluate(PROBE);
              if (st.challenge) return { challenge: true, url: st.url };
              if (st.cards > 0) return { cards: st.cards };
              return null;
            };

            let hit = await cdp.navigate(session, url, ready, { timeoutMs: 18000 });

            if (hit && hit.challenge) {
              await cdp.focusTab('jobsdb').catch(() => {});
              onWait?.({ reason: 'challenge', url });
              hit = await cdp.waitFor(
                session,
                async (s) => {
                  const st = await s.evaluate(PROBE);
                  if (st.challenge) return null;
                  if (st.cards > 0) return { cards: st.cards };
                  return null;
                },
                { timeoutMs: waitMs, pollMs: 1500 }
              );
              onWait?.(null);
              if (!hit) return { jobs: collected, needsHuman: { reason: 'challenge-timeout', url } };
            }

            if (!hit) {
              if (page === 1) return { jobs: [], needsHuman: { reason: 'no-cards-timeout', url } };
              break;
            }

            const rows = (await session.evaluate(EXTRACT)) || [];
            const pageRows = rows.filter((r) => {
              if (seenIds.has(r.id)) return false;
              seenIds.add(r.id);
              return true;
            });
            if (!pageRows.length) break;

            if (readDetails) {
              for (const row of pageRows.slice(0, maxDetails)) {
                if (signal?.aborted || !row.url) break;
                try {
                  await session.send('Page.navigate', { url: row.url }, 15000).catch(() => {});
                  const loaded = await cdp.waitFor(
                    session,
                    async (s) => {
                      const info = await s.evaluate('({ href: location.href, len: document.body ? document.body.innerText.length : 0 })');
                      return info && info.href.includes('/job/' + row.id) && info.len > 400 ? true : null;
                    },
                    { timeoutMs: 9000, pollMs: 600 }
                  );
                  if (loaded) {
                    const detail = await session.evaluate(DETAIL_TEXT).catch(() => '');
                    if (detail && detail.length > row.text.length) row.text = detail;
                  }
                } catch {
                  /* keep card summary */
                }
              }
            }

            collected.push(...pageRows);
          }

          return { jobs: collected };
        },
        baseUrl,
        'jobsdb',
        'hk.jobsdb.com'
      );

      if (res.needsHuman) {
        lastHuman = res.needsHuman;
        if (!res.jobs || !res.jobs.length) continue;
      }

      const jobs = (res.jobs || [])
        .filter((r) => matches(q, r.title, r.company, r.location, r.salary, r.text))
        .slice(0, limit)
        .map((r) => ({
          sourceId: r.id,
          title: r.title,
          company: r.company,
          location: r.location,
          salary: r.salary,
          url: r.url,
          posted: r.posted,
          description: r.text,
          requisitionId: null,
        }));
      if (jobs.length) return jobs;
    }

    return { jobs: [], needsHuman: lastHuman || { reason: 'empty' } };
  },
};
