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
  // Hermes bounded memory (tools/memory_tool.py: 2200/1375 chars there).
  // Ours are larger because the digest injects a ranked subset, not the
  // whole store; set them to 2200/1375 for strict Hermes parity. Hitting a
  // budget refuses the write WITH the current entries so the model
  // consolidates instead of the store silently evicting (Hermes behaviour).
  memoryCharLimit: 8000, // error/lesson/rule entries
  userCharLimit: 3000, // preference entries (who the user is)
  curatorConsolidate: false, // Hermes: LLM umbrella pass is opt-in
  digestMaxChars: 2400, // runtime-context digest cap
  escalateAfterTurns: 3, // pending candidate age (turns) before stronger reminder
  staleDays: 30,
  archiveDays: 90,
  curatorIntervalMinutes: 60,
  // Hermes-style background self-improvement review. 'both' = agent saves
  // proactively in-turn AND a background subagent periodically reviews.
  // Background needs the host subagents service; absent -> foreground only.
  review: Object.freeze({
    mode: 'both', // 'foreground' | 'background' | 'both'
    everyTurns: 5, // legacy combined cadence (maps to memoryEveryTurns)
    minToolCalls: 3, // legacy floor, kept for 0.2.0 configs
    // Hermes split cadence (agent/review_signals.py): memory review counts
    // user turns, skill review counts tool-calling iterations; each counter
    // resets on its own review AND on a foreground save of that kind.
    // Hermes defaults are 10/10; memory stays at 5 here (anti-silence).
    memoryEveryTurns: 5,
    skillEveryToolCalls: 10,
    // Agent-initiated decisions (0.3.1): cadence is a floor/safety net,
    // never a gate. The agent may call evolve_reflect whenever IT judges
    // the moment right; cooldown only stops mechanical every-turn loops.
    agentInitiated: true,
    reflectCooldownSeconds: 60,
    // Self-assessment checkpoint: after a turn with >= this many tool
    // calls (or a recovered failure), the digest surfaces a one-line
    // save/reflect/skip prompt. 0 = off. The decision stays the agent's.
    checkpointToolCalls: 8,
    timeoutMinutes: 10,
    provider: 'spawn', // ctx.subagents provider name
  }),
  // Working notes (0.4.0): third memory tier between context and lessons.
  // note = task state (may be wrong, dies when done); lesson = durable;
  // skill = reusable procedure. Digest injects pinned+recent, compact.
  notes: Object.freeze({
    enabled: true,
    injectMax: 10, // notes in the runtime-context digest
    injectChars: 1200, // digest cap for the notes block
    maxBodyChars: 4000, // per-note body cap
    maxActivePerWorkspace: 50, // active cap per workspace (and global bucket)
    archiveDoneDays: 7, // done/promoted notes archive after this many days
  }),
  // Test/override hooks (also useful for non-standard installs):
  dshHome: undefined,
  dataDir: undefined,
  skillsRoot: undefined,
});

const MODES = new Set(['apply', 'draft', 'off']);
const REVIEW_MODES = new Set(['foreground', 'background', 'both']);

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
    cfg.memoryCharLimit = num(raw.memoryCharLimit, cfg.memoryCharLimit, 50, 200000);
    cfg.userCharLimit = num(raw.userCharLimit, cfg.userCharLimit, 50, 200000);
    if (typeof raw.curatorConsolidate === 'boolean') cfg.curatorConsolidate = raw.curatorConsolidate;
    cfg.digestMaxChars = num(raw.digestMaxChars, cfg.digestMaxChars, 200, 20000);
    cfg.escalateAfterTurns = num(raw.escalateAfterTurns, cfg.escalateAfterTurns, 1, 100);
    cfg.staleDays = num(raw.staleDays, cfg.staleDays, 1, 3650);
    cfg.archiveDays = num(raw.archiveDays, cfg.archiveDays, cfg.staleDays, 3650);
    cfg.curatorIntervalMinutes = num(raw.curatorIntervalMinutes, cfg.curatorIntervalMinutes, 1, 10080);
    if (raw.review && typeof raw.review === 'object') {
      const r = { ...cfg.review };
      if (REVIEW_MODES.has(raw.review.mode)) r.mode = raw.review.mode;
      r.everyTurns = num(raw.review.everyTurns, r.everyTurns, 1, 100);
      r.minToolCalls = num(raw.review.minToolCalls, r.minToolCalls, 0, 1000);
      r.memoryEveryTurns = num(raw.review.memoryEveryTurns, r.everyTurns, 1, 100);
      r.skillEveryToolCalls = num(raw.review.skillEveryToolCalls, r.skillEveryToolCalls, 1, 1000);
      if (typeof raw.review.agentInitiated === 'boolean') r.agentInitiated = raw.review.agentInitiated;
      r.reflectCooldownSeconds = num(raw.review.reflectCooldownSeconds, r.reflectCooldownSeconds, 0, 86400);
      r.checkpointToolCalls = num(raw.review.checkpointToolCalls, r.checkpointToolCalls, 0, 1000);
      r.timeoutMinutes = num(raw.review.timeoutMinutes, r.timeoutMinutes, 1, 120);
      if (typeof raw.review.provider === 'string' && raw.review.provider.trim()) {
        r.provider = raw.review.provider.trim();
      }
      cfg.review = Object.freeze(r);
    }
    if (raw.notes && typeof raw.notes === 'object') {
      const n = { ...cfg.notes };
      if (typeof raw.notes.enabled === 'boolean') n.enabled = raw.notes.enabled;
      n.injectMax = num(raw.notes.injectMax, n.injectMax, 0, 100);
      n.injectChars = num(raw.notes.injectChars, n.injectChars, 100, 20000);
      n.maxBodyChars = num(raw.notes.maxBodyChars, n.maxBodyChars, 10, 100000);
      n.maxActivePerWorkspace = num(raw.notes.maxActivePerWorkspace, n.maxActivePerWorkspace, 1, 1000);
      n.archiveDoneDays = num(raw.notes.archiveDoneDays, n.archiveDoneDays, 0, 3650);
      cfg.notes = Object.freeze(n);
    }
    for (const key of ['dshHome', 'dataDir', 'skillsRoot']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) cfg[key] = raw[key].trim();
    }
  }
  if (cfg.mode === 'off') cfg.enabled = false;
  return cfg;
}
