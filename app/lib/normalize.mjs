import { createHash } from 'node:crypto';

/** Lowercase, collapse punctuation/whitespace, keep letters+digits (CJK included). */
export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function fingerprint({ company, title, location }) {
  return createHash('sha1')
    .update([norm(company), norm(title), norm(location)].join('|'))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Adapters return only what they know; this fills the rest.
 * `raw` keeps the provider payload for later debugging (not stored by default).
 */
export function makeJob(adapter, j) {
  const sourceId = String(j.sourceId ?? j.id ?? '');
  if (!sourceId) throw new Error(`${adapter.id}: job without sourceId`);
  const job = {
    id: `${adapter.id}:${sourceId}`,
    source: adapter.id,
    sourceId,
    title: (j.title || '').trim(),
    company: (j.company || '').trim(),
    location: (j.location || '').trim(),
    salary: (j.salary || '').trim(),
    url: j.url || '',
    posted: (j.posted || '').trim(),
    description: (j.description || '').slice(0, 4000),
    requisitionId: j.requisitionId || null,
  };
  job.cluster = j.cluster || fingerprint(job);
  return job;
}
