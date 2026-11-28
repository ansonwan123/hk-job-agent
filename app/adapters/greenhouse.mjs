/** Greenhouse job boards — public JSON, one request per company. */
import { CONFIG, matches, mapLimit, getJson } from './_shared.mjs';

export default {
  id: 'greenhouse',
  label: 'Greenhouse',
  region: 'Global (tech)',
  kind: 'api',
  note: 'Public job-board API; fans out over the company list in config.json',

  async search(q, { limit = 40 } = {}) {
    const boards = await mapLimit(CONFIG.greenhouse.companies, 5, async (co) => {
      const data = await getJson(`https://boards-api.greenhouse.io/v1/boards/${co}/jobs`);
      return (data.jobs || []).map((j) => ({
        sourceId: j.id,
        title: j.title,
        company: j.company_name || co.charAt(0).toUpperCase() + co.slice(1),
        location: j.location?.name || '',
        url: j.absolute_url,
        posted: j.first_published || j.updated_at || '',
        description: '',
        requisitionId: j.requisition_id || null,
      }));
    });
    if (boards.every((b) => !b)) throw new Error('all boards failed');

    const jobs = [];
    for (const board of boards) {
      for (const j of board || []) {
        if (!matches(q, j.title, j.company, j.location)) continue;
        jobs.push(j);
        if (jobs.length >= limit) return jobs;
      }
    }
    return jobs;
  },
};
