/**
 * STOPGAP — the author's adapters/ctgoodjobs.mjs was not committed, but
 * server.mjs does `(await import('./adapters/ctgoodjobs.mjs')).default`, so
 * without this file the whole server fails to boot.
 *
 * It fails loudly on purpose: reporting 0 jobs would look like "CTgoodjobs has
 * nothing for you" instead of "this adapter is missing".
 */
export default {
  id: 'ctgoodjobs',
  label: 'CTgoodjobs',
  region: 'HK',
  kind: 'api',
  note: 'adapter missing from the branch — replace with the real one',

  async search() {
    throw new Error('ctgoodjobs adapter not implemented yet (file was not committed upstream)');
  },
};
