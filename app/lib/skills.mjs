/**
 * Skill library: markdown files the agent can read on demand.
 *
 * Default location is the DSH skill folder (~/.dsh/skills), plus any repo
 * docs/skills/<name>/SKILL.md. Override with SKILLS_DIR (colon-separated).
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_SKILLS = join(HERE, '..', '..', 'docs', 'skills');
const PACKAGED_SKILLS = join(HERE, '..', '..', 'skills');

function dirs() {
  const env = process.env.SKILLS_DIR;
  const user = env ? env.split(/[;:]/).filter(Boolean) : [join(homedir(), '.dsh', 'skills')];
  // Packaged skills win: they ship with the app, so a fresh download works.
  return [PACKAGED_SKILLS, ...user, REPO_SKILLS].filter((d) => existsSync(d));
}

function parseFrontmatter(text) {
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
  const meta = {};
  if (m) {
    for (const line of m[1].split('\n')) {
      const kv = line.match(/^([a-zA-Z_]+):\s*(.*)$/);
      if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return meta;
}

/** [{name, description, path}] */
export function listSkills() {
  const out = [];
  const seen = new Set();
  for (const dir of dirs()) {
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e);
      let file = null;
      try {
        if (statSync(full).isFile() && e.endsWith('.md')) file = full;
        else if (statSync(full).isDirectory() && existsSync(join(full, 'SKILL.md'))) file = join(full, 'SKILL.md');
      } catch {
        continue;
      }
      if (!file) continue;
      const text = readFileSync(file, 'utf8');
      const meta = parseFrontmatter(text);
      const name = meta.name || e.replace(/\.md$/, '').replace(/\/SKILL$/, '');
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, description: meta.description || '', path: file });
    }
  }
  return out;
}

export function readSkill(name, { maxChars = 9000 } = {}) {
  const hit = listSkills().find((s) => s.name === name);
  if (!hit) return null;
  const text = readFileSync(hit.path, 'utf8');
  return { name: hit.name, description: hit.description, text: text.slice(0, maxChars), truncated: text.length > maxChars };
}
