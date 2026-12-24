// Text utilities: normalization (Vietnamese-aware), similarity, hygiene.

export function stripDiacritics(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

export function normalizeText(s) {
  return stripDiacritics(s).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

const STOP = new Set(('the a an and or of to in for on with is are was were be this that it as at by from ' +
  'la cua va trong cho voi khong co duoc mot cac nay do khi thi da se').split(' '));

export function tokens(s) {
  return new Set(normalizeText(s).split(' ').filter((w) => w.length > 2 && !STOP.has(w)));
}

/** Jaccard similarity over word tokens, diacritic-insensitive. */
export function similarity(a, b) {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit += 1;
  return hit / (ta.size + tb.size - hit);
}

export function slugify(name) {
  return normalizeText(name).replace(/\s+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Content hygiene: refuse to persist anything that looks like a credential.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /\b(api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*\S{6,}/i,
  /\b\d{3}-\d{2}-\d{4}\b/, // SSN-shaped
];

export function findSecret(text) {
  const s = String(text ?? '');
  for (const re of SECRET_PATTERNS) {
    if (re.test(s)) return re.source;
  }
  return undefined;
}

/** Scrub obvious secrets out of evidence snippets before persisting. */
export function scrub(text, maxChars = 500) {
  let s = String(text ?? '');
  for (const re of SECRET_PATTERNS) s = s.replace(new RegExp(re.source, 'gi'), '[redacted]');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

export function capText(text, maxChars, label) {
  const s = String(text ?? '');
  if (s.length > maxChars) {
    throw new Error(`${label} too long: ${s.length} chars (max ${maxChars}). Shorten it; skills must stay class-level and compact.`);
  }
  return s;
}
