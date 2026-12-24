// Config normalization. Defaults are ON and auto-apply on purpose:
// the failure mode this plugin exists to fix is silent inaction
// (enabled:false / draft-only / high cadence thresholds in other plugins).

export const DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'apply', // 'apply' | 'draft' | 'off'
  minToolCalls: 5, // complex-turn signal threshold
  repeatThreshold: 3, // same tool sequence seen this many times
  maxCandidates: 50,
  maxLessons: 200,
  digestMaxChars: 2400, // runtime-context digest cap
  escalateAfterTurns: 3, // pending candidate age (turns) before stronger reminder
  staleDays: 30,
  archiveDays: 90,
  curatorIntervalMinutes: 60,
  // Test/override hooks (also useful for non-standard installs):
  dshHome: undefined,
  dataDir: undefined,
  skillsRoot: undefined,
});

const MODES = new Set(['apply', 'draft', 'off']);

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeConfig(raw = {}) {
  const cfg = { ...DEFAULTS };
  if (raw && typeof raw === 'object') {
    if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
    if (MODES.has(raw.mode)) cfg.mode = raw.mode;
    cfg.minToolCalls = num(raw.minToolCalls, cfg.minToolCalls, 1, 100);
    cfg.repeatThreshold = num(raw.repeatThreshold, cfg.repeatThreshold, 2, 20);
    cfg.maxCandidates = num(raw.maxCandidates, cfg.maxCandidates, 1, 500);
    cfg.maxLessons = num(raw.maxLessons, cfg.maxLessons, 1, 2000);
    cfg.digestMaxChars = num(raw.digestMaxChars, cfg.digestMaxChars, 200, 20000);
    cfg.escalateAfterTurns = num(raw.escalateAfterTurns, cfg.escalateAfterTurns, 1, 100);
    cfg.staleDays = num(raw.staleDays, cfg.staleDays, 1, 3650);
    cfg.archiveDays = num(raw.archiveDays, cfg.archiveDays, cfg.staleDays, 3650);
    cfg.curatorIntervalMinutes = num(raw.curatorIntervalMinutes, cfg.curatorIntervalMinutes, 1, 10080);
    for (const key of ['dshHome', 'dataDir', 'skillsRoot']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) cfg[key] = raw[key].trim();
    }
  }
  if (cfg.mode === 'off') cfg.enabled = false;
  return cfg;
}
