/** Meituan 招聘 — public JSON list API (Chinese). */
import { getJson, matches } from './_shared.mjs';

export default {
  id: 'meituan',
  label: '美团招聘',
  region: 'CN',
  kind: 'api',
  note: 'zhaopin.meituan.com official job list API, keyword search',

  async search(q, { limit = 40 } = {}) {
    const data = await getJson(
      'https://zhaopin.meituan.com/api/official/job/getJobList',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keyword: q || '', pageNum: 1, pageSize: Math.min(limit, 50) }),
      },
      3
    );
    const list = (data?.data?.list || []).filter((j) => matches(q, j.name, j.jobDuty, j.jobRequirement));
    return list.map((j) => ({
      sourceId: j.jobUnionId,
      title: j.name || '',
      company: '美团 Meituan',
      location: (j.cityList || []).map((c) => c.name).filter(Boolean).join(' · '),
      salary: '',
      url: `https://zhaopin.meituan.com/web/position/detail?jobUnionId=${j.jobUnionId}`,
      posted: '',
      description: [j.workYear, j.jobFamily, j.jobDuty, j.jobRequirement].filter(Boolean).join(' | ').slice(0, 1200),
      requisitionId: String(j.jobUnionId),
    }));
  },
};
