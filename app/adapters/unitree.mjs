/**
 * 宇树科技 Unitree — public job list API.
 *
 * Discovered by capturing XHRs while the careers page rendered:
 *   https://api.unitree.com/website/job/list?perPage=50
 * No auth, no cookies, ~26 items, title/duty/ability/cityId/salary/postTime.
 */
import { matches } from './_shared.mjs';

const CITIES = {
  '010': '北京', '021': '上海', '022': '天津', '023': '重庆', '024': '沈阳',
  '025': '南京', '027': '武汉', '028': '成都', '029': '西安',
  '0571': '杭州', '0573': '嘉兴', '0574': '宁波', '0577': '温州',
  '0755': '深圳', '020': '广州', '0769': '东莞', '0756': '珠海',
  '0512': '苏州', '0510': '无锡', '0551': '合肥', '0731': '长沙',
};

export default {
  id: 'unitree',
  label: '宇树科技',
  region: 'CN',
  kind: 'api',
  note: 'api.unitree.com 公开职位列表；杭州为主，含研发/算法岗',

  async search(q, { limit = 40 } = {}) {
    const res = await fetch('https://api.unitree.com/website/job/list?perPage=50', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const items = body?.data?.items || [];

    return items
      .filter((j) => matches(q, j.title, j.duty, j.ability))
      .slice(0, limit)
      .map((j) => ({
        sourceId: j.id,
        title: j.title || '',
        company: '宇树科技 Unitree',
        location: CITIES[j.cityId] || j.cityId || '',
        salary: j.salary || '',
        url: `https://www.unitree.com/cn/position/${j.id}/`,
        posted: j.postTime || '',
        description: [j.duty, j.ability].filter(Boolean).join('\n').slice(0, 1500),
        requisitionId: j.id,
      }));
  },
};
