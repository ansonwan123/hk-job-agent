/**
 * Boss 直聘 (zhipin.com) — 仅浏览器。
 *
 * 没有 HTTP 路：搜索 API 在缺少浏览器生成的 `__zp_stoken__` 时返回 `code:37`，
 * 未登录时页面只显示「立即登录」。
 *
 * 和 JobsDB 一样，这个适配器会等人：遇到登录墙或验证码时，最多轮询 2 分钟，
 * 而不是立刻失败——用户在窗口里操作完，搜索自己继续。
 *
 * 2026-11 对已登录账号实测（深圳）。列表页的薪资数字是字体混淆的
 * （innerText 只有 "-K"），所以只在含真实数字时保留。
 */
import { CONFIG, matches } from './_shared.mjs';

const PROBE = `(() => {
  const t = document.body ? document.body.innerText : '';
  return {
    url: location.href,
    cards: document.querySelectorAll('.job-card-box').length,
    login: document.querySelectorAll('.job-card-box').length === 0 && /立即登录|登录\\/注册|扫码登录/.test(t),
    challenge: /安全验证|拖动滑块|请完成验证/.test(t),
  };
})()`;

/**
 * Boss 是中文站：英文关键词只在标题里恰好有英文时命中。
 * 这里给常见 AI/工程词做中英映射，搜索用中文词，本地过滤时中英都认。
 */
const ALIASES = {
  'software engineer': ['软件工程师', '软件研发'],
  'software development': ['软件开发'],
  'machine learning': ['机器学习'],
  'deep learning': ['深度学习'],
  'reinforcement learning': ['强化学习'],
  'computer vision': ['计算机视觉', '视觉'],
  'data scientist': ['数据科学', '数据分析'],
  'data engineer': ['数据开发', '数据工程'],
  'data analyst': ['数据分析'],
  'backend': ['后端'],
  'frontend': ['前端'],
  'full stack': ['全栈'],
  'embedded': ['嵌入式'],
  'robot': ['机器人'],
  'robotics': ['机器人'],
  'embodied': ['具身'],
  'llm': ['大模型'],
  'large language model': ['大模型'],
  'algorithm': ['算法'],
  'nlp': ['自然语言'],
  'intern': ['实习'],
  'internship': ['实习'],
};

function expand(q) {
  const key = String(q || '').trim().toLowerCase();
  return [q, ...(ALIASES[key] || [])].filter(Boolean);
}

const EXTRACT = `(() => {
  const cards = document.querySelectorAll('.job-card-box');
  const out = [];
  for (const c of cards) {
    const link = c.querySelector('a.job-name');
    const href = link && link.getAttribute('href');
    const m = href && href.match(/job_detail\\/([^.?]+?)(?:\\.html)?(?:\\?|$)/);
    const pick = (sel) => {
      const e = c.querySelector(sel);
      return e ? (e.innerText || '').trim() : '';
    };
    const salary = pick('.job-salary');
    out.push({
      id: m ? m[1] : '',
      title: pick('.job-name'),
      company: pick('.boss-name'),
      area: pick('.company-location'),
      salary: /[0-9]/.test(salary) ? salary : '',
      tags: [...c.querySelectorAll('.tag-list li')].map((x) => x.innerText.trim()).filter(Boolean).join(' · '),
      url: href ? new URL(href, location.origin).toString() : '',
    });
  }
  return out;
})()`;

export default {
  id: 'boss',
  label: 'Boss直聘',
  region: 'CN',
  kind: 'browser',
  note: '需要已登录的 Chrome（手机号+实名）；登录/验证时最多等你 2 分钟，不用重新搜索',

  async search(q, { cdp, limit = 40, onWait, waitMs = 110000 } = {}) {
    const city = CONFIG.boss?.city || '101280600';
    const terms = expand(q);
    // 有中文别名时用中文查——Boss 的检索引擎是中文优先的
    const query = terms.length > 1 ? terms[1] : q;
    const url = `https://www.zhipin.com/web/geek/jobs?query=${encodeURIComponent(query || '')}&city=${city}`;

    return cdp.withTab(
      async (session) => {
        const ready = async (s) => {
          const st = await s.evaluate(PROBE);
          if (st.challenge) return { challenge: true };
          if (st.cards > 0) return { cards: st.cards };
          if (st.login) return { login: true };
          return null;
        };

        let hit = await cdp.navigate(session, url, ready, { timeoutMs: 18000 });

        if (hit && (hit.login || hit.challenge)) {
          const reason = hit.login ? 'login-required' : 'challenge';
          await cdp.focusTab('boss').catch(() => {});
          onWait?.({ reason, url });
          hit = await cdp.waitFor(
            session,
            async (s) => {
              const st = await s.evaluate(PROBE);
              if (st.cards > 0) return { cards: st.cards };
              return null;
            },
            { timeoutMs: waitMs, pollMs: 1500 }
          );
          onWait?.(null);
          if (!hit) return { jobs: [], needsHuman: { reason, url } };
        }

        if (!hit) return { jobs: [], needsHuman: { reason: 'no-cards-timeout', url } };

        const rows = await session.evaluate(EXTRACT);
        const jobs = rows
          .filter((r) => r.id && terms.some((t) => matches(t, r.title, r.company, r.area, r.tags)))
          .slice(0, limit)
          .map((r) => ({
            sourceId: r.id,
            title: r.title,
            company: r.company,
            location: r.area,
            salary: r.salary,
            url: r.url,
            posted: '',
            description: r.tags,
            requisitionId: null,
          }));
        return jobs;
      },
      // 直接在目标地址上开标签页，别再开 about:blank 再导航——那一步会 race
      url,
      'boss',
      'zhipin.com'
    );
  },
};
