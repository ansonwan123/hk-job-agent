/**
 * Job screening used by runSearch() when "apply filters" is on.
 *
 * NOTE: server.mjs imports this module but the file was missing from the
 * feat/agent-ui-proto commit. This is a compatibility implementation built from
 * the settings contract in server.mjs (`cfg.filters` + `cfg.profile`) and the
 * call site `evaluateJob(job, cfg) -> { pass }`. Replace it with the author's
 * version if it differs.
 */

const MONTHLY_HOURS = 22 * 8;

/** "HK$20,000 – $30,000 per month" | "$70 – $100 per hour" | "20-40" | "15K" */
export function parseSalaryHkd(salary) {
  const s = String(salary || '');
  if (!s) return null;
  const nums = [...s.matchAll(/(\d[\d,]*)\s*([kK])?/g)].map((m) => {
    const n = Number(m[1].replace(/,/g, ''));
    return m[2] ? n * 1000 : n;
  });
  if (!nums.length) return null;
  const low = Math.min(...nums);
  const high = Math.max(...nums);
  const perHour = /per\s*hour|\/\s*hr|hourly/i.test(s);
  const perDay = /per\s*day|daily/i.test(s);
  const perYear = /per\s*(year|annum)|\/\s*yr|annual/i.test(s);
  const scale = perHour ? MONTHLY_HOURS : perDay ? 22 : perYear ? 1 / 12 : 1;
  return { min: Math.round(low * scale), max: Math.round(high * scale), raw: s.trim() };
}

/** "3 years experience" | "3年以上" | "2+ years" */
export function parseRequiredYears(text) {
  const t = String(text || '');
  const m = t.match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)/i) || t.match(/(\d+)\s*年(?:以上)?/);
  return m ? Number(m[1]) : null;
}

/** "2h ago" | "3d ago" | "30d+ ago" | "2026/06/01" | "2026年11月09日" */
export function parseAgeDays(posted, now = Date.now()) {
  const s = String(posted || '').toLowerCase();
  if (!s) return null;
  const rel = s.match(/(\d+)\s*(h|d|w|mo|m|y)\b/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2];
    const days = unit === 'h' ? n / 24 : unit === 'd' ? n : unit === 'w' ? n * 7 : unit === 'mo' || unit === 'm' ? n * 30 : n * 365;
    return Math.floor(days);
  }
  const iso = Date.parse(posted);
  if (!Number.isNaN(iso)) return Math.floor((now - iso) / 86400000);
  const ymd = String(posted).match(/(\d{4})[/年-](\d{1,2})[/月-](\d{1,2})/);
  if (ymd) {
    const t = Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
    return Math.floor((now - t) / 86400000);
  }
  return null;
}

/**
 * @param {object} job normalized job (title/company/location/salary/description/posted)
 * @param {object} cfg merged settings: { filters, profile }
 * @returns {{pass: boolean, reasons: string[], salary: object|null, years: number|null, ageDays: number|null}}
 */
export function evaluateJob(job, cfg = {}) {
  const f = cfg.filters || {};
  const profile = cfg.profile || {};
  const reasons = [];

  const title = String(job.title || '');
  const text = `${title} ${job.description || ''}`;

  for (const kw of f.disallowedTitleKeywords || []) {
    const k = String(kw || '').trim();
    if (k && title.toLowerCase().includes(k.toLowerCase())) reasons.push(`title contains "${k}"`);
  }

  const salary = parseSalaryHkd(job.salary);
  if (salary) {
    const min = Number(f.minSalaryHkd) || 0;
    const max = Number(f.maxSalaryHkd) || 0;
    if (min > 0 && salary.max < min) reasons.push(`salary below ${min}`);
    if (max > 0 && salary.min > max) reasons.push(`salary above ${max}`);
  }

  const years = parseRequiredYears(text);
  const maxYears = Number(f.maxRequiredExperienceYears) || 0;
  if (years !== null && maxYears > 0 && years > maxYears) reasons.push(`needs ${years}y > ${maxYears}y`);

  const ageDays = parseAgeDays(job.posted);
  const maxAge = Number(f.maxJobAgeDays) || 0;
  if (ageDays !== null && maxAge > 0 && ageDays > maxAge) reasons.push(`posted ${ageDays}d ago`);

  const minOverlap = Number(f.minSkillOverlap) || 0;
  if (minOverlap > 0) {
    const skills = (profile.skills || []).map((s) => String(s).toLowerCase());
    const hay = text.toLowerCase();
    const hits = skills.filter((s) => s && hay.includes(s)).length;
    if (hits < minOverlap) reasons.push(`skill overlap ${hits} < ${minOverlap}`);
  }

  return { pass: reasons.length === 0, reasons, salary, years, ageDays };
}
