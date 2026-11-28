/** Tencent careers — public JSON search API (Chinese). */
import { getJson, matches } from './_shared.mjs';

export default {
  id: 'tencent',
  label: '腾讯招聘',
  region: 'CN',
  kind: 'api',
  note: 'careers.tencent.com public Query API, keyword search',

  async search(q, { limit = 40 } = {}) {
    const keyword = encodeURIComponent(q || '');
    const url =
      `https://careers.tencent.com/tencentcareer/api/post/Query?keyword=${keyword}` +
      `&pageIndex=1&pageSize=${Math.min(limit, 50)}&language=zh-cn`;
    // Mainland TLS handshake alone can take ~6s; 12s single try beats 2x short tries.
    const data = await getJson(url, {}, 1, 12000);
    const posts = (data?.Data?.Posts || []).filter((p) => matches(q, p.RecruitPostName, p.Responsibility));
    return posts.map((p) => ({
      sourceId: p.PostId,
      title: p.RecruitPostName || '',
      company: '腾讯 Tencent',
      location: [p.CountryName, p.LocationName].filter(Boolean).join(' · '),
      salary: '',
      url: p.PostURL || `https://careers.tencent.com/jobdesc.html?postId=${p.PostId}`,
      posted: p.LastUpdateTime || '',
      description: [p.RequireWorkYearsName, p.CategoryName, p.Responsibility].filter(Boolean).join(' | ').slice(0, 1200),
      requisitionId: p.RecruitPostId ? String(p.RecruitPostId) : null,
    }));
  },
};
