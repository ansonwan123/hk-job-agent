/** Shared adapter helpers: config loading, token matching, bounded fan-out. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CONFIG = JSON.parse(readFileSync(join(HERE, '..', 'config.json'), 'utf8'));

export const norm = (s) => String(s || '').toLowerCase();

/**
 * All query tokens must appear in the haystack.
 * ASCII tokens match on word boundaries ("AI" must not match "Chai");
 * CJK tokens match as substrings (no word separators in Chinese).
 */
export function matches(query, ...fields) {
  const tokens = norm(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = norm(fields.filter(Boolean).join(' '));
  return tokens.every((t) => {
    if (/^[a-z0-9+#./-]+$/.test(t)) {
      const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(hay);
    }
    return hay.includes(t);
  });
}

/** Run async mapper over items with at most `limit` in flight; failures become null. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch {
        out[idx] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

export async function getJson(url, init = {}, tries = 2, timeoutMs = 9000) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      return await res.json();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw last;
}

export const strip = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
