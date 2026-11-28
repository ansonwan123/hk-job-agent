/** Lever job boards — public postings API, one request per org. */
import { CONFIG, matches, mapLimit, getJson } from './_shared.mjs';

export default {
  id: 'lever',
  label: 'Lever',
  region: 'Global (tech)',
  kind: 'api',
  note: 'Public postings API. Real orgs moved away; config ships a demo board so the shape stays tested.',

  async search(q, { limit = 40 } = {}) {
    const boards = await mapLimit(CONFIG.lever.orgs, 5, async (org) => {
      const data = await getJson(`https://api.lever.co/v0/postings/${org}?mode=json`);
      return (Array.isArray(data) ? data : []).map((j) => ({
        sourceId: j.id,
        title: j.text,
        company: org.charAt(0).toUpperCase() + org.slice(1),
        location: j.categories?.location || '',
        url: j.hostedUrl,
        posted: j.createdAt ? new Date(j.createdAt).toISOString() : '',
        description: '',
        requisitionId: null,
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
