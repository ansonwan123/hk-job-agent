/** Ashby job boards — public posting API, one request per org. */
import { CONFIG, matches, mapLimit, getJson } from './_shared.mjs';

export default {
  id: 'ashby',
  label: 'Ashby',
  region: 'Global (tech)',
  kind: 'api',
  note: 'Public posting API; fans out over the org list in config.json',

  async search(q, { limit = 40 } = {}) {
    const boards = await mapLimit(CONFIG.ashby.orgs, 5, async (org) => {
      const data = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${org}`);
      return (data.jobs || [])
        .filter((j) => j.isListed !== false)
        .map((j) => ({
          sourceId: j.id,
          title: j.title,
          company: org.charAt(0).toUpperCase() + org.slice(1),
          location: j.location || j.address?.postalAddress?.addressCountry || '',
          url: j.jobUrl || j.applyUrl,
          posted: j.publishedAt || '',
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
