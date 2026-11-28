/**
 * JobsDB (HK) — 通过 CDP 驱动用户自己的 Chrome。
 *
 * 这里不硬刚 Cloudflare：检测到验证页就等最多两分钟，让用户在窗口里点一下，
 * 然后**同一个搜索继续跑**——不用重新点搜索。
 */
import { CONFIG, matches } from './_shared.mjs';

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
  const list = [];
  if (CONFIG.jobsdb.searchUrl) list.push(CONFIG.jobsdb.searchUrl.replace('{q}', enc));
  if (slug && CONFIG.jobsdb.fallbackUrl) list.push(CONFIG.jobsdb.fallbackUrl.replace('{slug}', slug));
  return list;
}

export default {
  id: 'jobsdb',
  label: 'JobsDB',
  region: 'HK',
  kind: 'browser',
  note: '经 CDP 驱动你自己的 Chrome；验证页出现时会等你手动过一次（最多 2 分钟），通过后自动继续',

  async search(q, { cdp, limit = 40, onWait, waitMs = 110000 } = {}) {
    let lastHuman = null;

    for (const url of urlsFor(q)) {
      const res = await cdp.withTab(
        async (session) => {
          const ready = async (s) => {
            const st = await s.evaluate(PROBE);
            if (st.challenge) return { challenge: true, url: st.url };
            if (st.cards > 0) return { cards: st.cards };
            return null;
          };

          let hit = await cdp.navigate(session, url, ready, { timeoutMs: 18000 });

          if (hit && hit.challenge) {
            // 把这张标签页切到前台，用户才知道要点哪——然后等最多 110 秒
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
            if (!hit) return { jobs: [], needsHuman: { reason: 'challenge-timeout', url } };
          }

          if (!hit) return { jobs: [], needsHuman: { reason: 'no-cards-timeout', url } };

          const rows = await session.evaluate(EXTRACT);
          return { jobs: rows };
        },
        // 直接在目标地址上开标签页；about:blank + navigate 会 race，留下空白页
        url,
        'jobsdb',
        'hk.jobsdb.com'
      );

      if (res.needsHuman) {
        lastHuman = res.needsHuman;
        continue;
      }

      const jobs = res.jobs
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
