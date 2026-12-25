// Background self-improvement review (Hermes loop).
//
// Host channel verified in deepseek-harness source (Dec 2026):
//   ctx.subagents.startActivation({ provider:'spawn', label, delivery:'caller',
//     signal, parent, prompt:[{type:'text',text}] }) -> { result, dispose() }
//   packages/subagent/subagent/src/types.ts (SubagentActivationSpec),
//   provider 'spawn' from subagent-spawn-in-process, parent Agent obtained
//   from tool exec.agent (core/tools contracts) or command invocation.agent
//   (compaction/command-compact). No per-child tool allowlist exists in the
//   spec, so the review prompt restricts tools by instruction and our own
//   tools' provenance/hygiene gates bound the damage.
// Absent service/provider/parent -> background disabled, foreground only.
import { scrub } from './text.js';
import { buildReviewPrompt, buildCuratorPrompt, buildReflectChecklist } from './prompt.js';

export const REFLECT_SCOPES = new Set(['memory', 'skill', 'combined']);
const MAX_REASON_CHARS = 300;

const MAX_TRANSCRIPT_LINES = 120;
const MAX_TRANSCRIPT_CHARS = 12000;

/** Bounded, scrubbed ring of recent conversation for the review digest. */
export class TranscriptRing {
  constructor() {
    this.lines = [];
  }

  push(role, text) {
    const clean = scrub(String(text ?? ''), 600).trim();
    if (!clean) return;
    this.lines.push(`${role}: ${clean}`);
    if (this.lines.length > MAX_TRANSCRIPT_LINES) {
      this.lines.splice(0, this.lines.length - MAX_TRANSCRIPT_LINES);
    }
  }

  digest() {
    let text = this.lines.join('\n');
    if (text.length > MAX_TRANSCRIPT_CHARS) text = `…${text.slice(-MAX_TRANSCRIPT_CHARS)}`;
    return text;
  }

  clear() {
    this.lines = [];
  }
}

export class ReviewScheduler {
  /**
   * @param config normalized config (config.review)
   * @param deps { store, library, transcript, getChannel, log }
   *   getChannel() -> { startActivation, parent } | null  (feature-detected)
   */
  constructor(config, { store, library, notes, transcript, getChannel, getNoteCtx, log }) {
    this.config = config;
    this.store = store;
    this.library = library;
    this.notes = notes ?? null; // NoteStore (0.4.0), optional
    this.getNoteCtx = getNoteCtx ?? null; // () -> { cwd, sessionId } of the reviewed session
    this.transcript = transcript;
    this.getChannel = getChannel;
    this.log = log ?? (() => {});
    // Hermes split cadence (agent/review_signals.py): memory counts user
    // turns, skill counts tool-calling iterations, counters reset
    // independently on their own review or a foreground save.
    this.turnsSinceMemory = 0;
    this.toolCallsSinceSkill = 0;
    this.turnsSinceReview = 0; // legacy aliases kept for status/tests
    this.toolCallsSinceReview = 0;
    this.running = null; // Promise while a review is in flight
    this.abort = null;
    this.lastReview = null; // { at, result } persisted via store state
    const saved = store.state().lastReview;
    if (saved) this.lastReview = saved;
    // Agent-initiated reflect (0.3.1): last decision + cooldown clock.
    this.lastAgentReflect = store.state().lastAgentReflect ?? null;
    this.lastReflectAtMs = this.lastAgentReflect?.atMs ?? 0;
  }

  get mode() {
    return this.config.review.mode;
  }

  /** Why background review can/cannot run right now (for /evolve status). */
  availability() {
    if (this.mode === 'foreground') return { ok: false, reason: 'review.mode=foreground' };
    const channel = this.safeChannel();
    if (!channel) {
      return { ok: false, reason: 'host subagents service/provider/parent agent not available yet' };
    }
    return { ok: true, reason: `provider=${this.config.review.provider}` };
  }

  safeChannel() {
    try {
      return this.getChannel() ?? null;
    } catch {
      return null;
    }
  }

  /** Which review dimensions are due right now (Hermes due flags). */
  dueKind() {
    const memoryDue = this.turnsSinceMemory >= this.config.review.memoryEveryTurns;
    const skillDue = this.toolCallsSinceSkill >= this.config.review.skillEveryToolCalls;
    if (memoryDue && skillDue) return 'combined';
    if (memoryDue) return 'memory';
    if (skillDue) return 'skill';
    return null;
  }

  /** Foreground save resets its own counter (Hermes nudge behaviour). */
  noteSaved(kind) {
    if (kind === 'memory') this.turnsSinceMemory = 0;
    if (kind === 'skill') this.toolCallsSinceSkill = 0;
  }

  /** Feed one finished turn; returns true if a background review was started. */
  observeTurn({ toolCalls = 0, noteCtx } = {}) {
    if (this.mode === 'foreground') return false;
    this.turnsSinceMemory += 1;
    this.toolCallsSinceSkill += toolCalls;
    this.turnsSinceReview = this.turnsSinceMemory;
    this.toolCallsSinceReview = this.toolCallsSinceSkill;
    const kind = this.dueKind();
    if (!kind) return false;
    if (this.running) return false; // no overlap; debt carries to next turn
    return this.start(kind, { noteCtx });
  }

  /**
   * Notes the review may see/act on: active notes of the CURRENT
   * workspace plus global ones. Session notes are excluded (they die
   * with their session; the review child is a different session and
   * could not mutate them anyway). No cwd known -> global only, never
   * every workspace.
   */
  reviewNotes(opts = {}) {
    if (!this.notes) return [];
    let ctx = opts.noteCtx ?? null;
    if (!ctx && (opts.cwd || opts.sessionId)) ctx = { cwd: opts.cwd, sessionId: opts.sessionId };
    if (!ctx && this.getNoteCtx) {
      try { ctx = this.getNoteCtx(); } catch { ctx = null; }
    }
    ctx = ctx ?? {};
    try {
      return this.notes.list({}, ctx).filter((n) => n.scope !== 'session');
    } catch {
      return [];
    }
  }

  /** Start a review now (also used by /evolve review bg). Returns started?.
   * opts: { trigger: 'cadence'|'agent'|'manual', reason, focus } */
  start(kind = 'combined', opts = {}) {
    if (this.running) return false;
    const channel = this.safeChannel();
    if (!channel) {
      this.log('background review skipped: no subagent channel');
      return false;
    }
    if (kind === 'memory' || kind === 'combined') this.turnsSinceMemory = 0;
    if (kind === 'skill' || kind === 'combined') this.toolCallsSinceSkill = 0;
    this.turnsSinceReview = this.turnsSinceMemory;
    this.toolCallsSinceReview = this.toolCallsSinceSkill;
    const meta = {
      trigger: opts.trigger ?? 'cadence',
      ...(opts.reason ? { reason: scrub(opts.reason, MAX_REASON_CHARS) } : {}),
      scope: kind,
    };
    const prompt = buildReviewPrompt({
      transcript: this.transcript.digest(),
      skills: this.library.list(),
      lessons: this.store.activeLessons(),
      candidates: this.store.pendingCandidates(),
      notes: this.reviewNotes(opts),
      // ^ 0.4.1: only the reviewed workspace's notes (+global). Review
      // used to receive EVERY workspace's active notes and could
      // done/promote another project's note from its first line.
      kind,
      agentReason: meta.trigger === 'agent' ? meta.reason : undefined,
      focusHint: opts.focus ? scrub(opts.focus, MAX_REASON_CHARS) : undefined,
    });
    this.abort = new AbortController();
    const timeoutMs = this.config.review.timeoutMinutes * 60000;
    const timer = setTimeout(() => this.abort?.abort(new Error('review timeout')), timeoutMs);
    timer.unref?.();
    this.running = (async () => {
      try {
        const activation = await channel.startActivation({
          provider: this.config.review.provider,
          label: 'self-evolution review',
          delivery: 'caller',
          signal: this.abort.signal,
          parent: channel.parent,
          prompt: [{ type: 'text', text: prompt }],
        });
        const result = await activation.result;
        const summary = extractResultText(result);
        this.record('completed', summary, meta);
        try { await activation.dispose(); } catch { /* teardown best-effort */ }
      } catch (error) {
        const aborted = this.abort?.signal.aborted;
        this.record(aborted ? 'timeout/aborted' : 'failed', String(error?.message ?? error), meta);
      } finally {
        clearTimeout(timer);
        this.running = null;
        this.abort = null;
      }
    })();
    this.log('background review started');
    return true;
  }

  /**
   * Agent-initiated reflect (0.3.1): the agent itself decides a review is
   * due, anytime — cadence counters are a floor, not a gate. Returns a
   * structured result the tool hands back to the agent; refusals are
   * values, not throws, so the agent sees why and moves on.
   */
  reflect({ scope = 'combined', reason, focus, inReview = false, now = Date.now(), noteCtx } = {}) {
    const cleanReason = scrub(String(reason ?? ''), MAX_REASON_CHARS).slice(0, MAX_REASON_CHARS).trim();
    if (!REFLECT_SCOPES.has(scope)) {
      return { ok: false, refused: 'bad-scope', message: `scope must be memory|skill|combined, got "${scope}"` };
    }
    if (!cleanReason) {
      return { ok: false, refused: 'reason-required', message: 'evolve_reflect needs your reason: what did you notice that makes a review worth it now?' };
    }
    if (this.config.review.agentInitiated === false) {
      return { ok: false, refused: 'disabled', message: 'Agent-initiated reflect is disabled (review.agentInitiated=false). Save directly via evolve_skill_manage/evolve_lesson, or wait for cadence.' };
    }
    // Loop prevention: the review child must never trigger another review.
    // A reflect arriving while a review is in flight is either that child
    // or an overlap — both are refused.
    if (inReview || this.running) {
      return { ok: false, refused: 'review-in-flight', message: 'A background review is already running; evolve_reflect from inside a review is a loop and is refused. Save directly via evolve_skill_manage/evolve_lesson instead.' };
    }
    const cooldownMs = (this.config.review.reflectCooldownSeconds ?? 60) * 1000;
    const sinceLast = now - this.lastReflectAtMs;
    if (this.lastReflectAtMs && sinceLast < cooldownMs) {
      const retryAfterSeconds = Math.ceil((cooldownMs - sinceLast) / 1000);
      return {
        ok: false, refused: 'cooldown', retryAfterSeconds,
        message: `Reflect cooldown: last agent-initiated reflect was ${Math.floor(sinceLast / 1000)}s ago; retry in ~${retryAfterSeconds}s, or just save directly if you already know what to keep.`,
      };
    }

    const cleanFocus = focus ? scrub(String(focus), MAX_REASON_CHARS).slice(0, MAX_REASON_CHARS).trim() : undefined;
    this.lastReflectAtMs = now;
    const started = this.mode !== 'foreground'
      && this.start(scope, { trigger: 'agent', reason: cleanReason, focus: cleanFocus, noteCtx });

    // Counters reset for the reviewed dimensions either way: background
    // start() already reset them; foreground fallback resets here because
    // the agent is doing the review itself from the checklist.
    if (!started) {
      if (scope === 'memory' || scope === 'combined') this.turnsSinceMemory = 0;
      if (scope === 'skill' || scope === 'combined') this.toolCallsSinceSkill = 0;
      this.turnsSinceReview = this.turnsSinceMemory;
      this.toolCallsSinceReview = this.toolCallsSinceSkill;
    }

    this.lastAgentReflect = {
      at: new Date(now).toISOString(), atMs: now, scope,
      reason: cleanReason, mode: started ? 'background' : 'foreground',
    };
    try {
      const state = this.store.state();
      state.lastAgentReflect = this.lastAgentReflect;
      this.store.saveState(state);
      this.store.appendLedger({
        action: 'agent-reflect', target: scope, trigger: 'agent',
        detail: `${this.lastAgentReflect.mode}: ${cleanReason}`,
      });
    } catch { /* ledger best-effort */ }
    this.log(`agent-initiated reflect (${scope}, ${this.lastAgentReflect.mode}): ${cleanReason}`);

    if (started) {
      return {
        ok: true, mode: 'background', scope, reason: cleanReason,
        message: 'Background review started on your decision; result lands in /evolve status + ledger. Continue the user\'s task.',
      };
    }
    return {
      ok: true, mode: 'foreground', scope, reason: cleanReason,
      message: 'No background review channel — do this self-review yourself, now:',
      checklist: buildReflectChecklist({
        scope, reason: cleanReason, focus: cleanFocus,
        candidates: this.store.pendingCandidates(),
        skills: this.library.list(),
        lessons: this.store.activeLessons(),
      }),
      pendingCandidates: this.store.pendingCandidates(),
    };
  }

  /** Hermes curator LLM umbrella pass (opt-in; deterministic prune is separate). */
  startCuratorConsolidation() {
    if (this.running) return false;
    const channel = this.safeChannel();
    if (!channel) {
      this.log('curator consolidation skipped: no subagent channel');
      return false;
    }
    const prompt = buildCuratorPrompt({ skills: this.library.list() });
    this.abort = new AbortController();
    const timer = setTimeout(
      () => this.abort?.abort(new Error('curator timeout')),
      this.config.review.timeoutMinutes * 60000,
    );
    timer.unref?.();
    this.running = (async () => {
      try {
        const activation = await channel.startActivation({
          provider: this.config.review.provider,
          label: 'skill curator consolidation',
          delivery: 'caller',
          signal: this.abort.signal,
          parent: channel.parent,
          prompt: [{ type: 'text', text: prompt }],
        });
        const result = await activation.result;
        this.record('curator-completed', extractResultText(result));
        try { await activation.dispose(); } catch { /* best-effort */ }
      } catch (error) {
        this.record(this.abort?.signal.aborted ? 'curator-timeout/aborted' : 'curator-failed',
          String(error?.message ?? error));
      } finally {
        clearTimeout(timer);
        this.running = null;
        this.abort = null;
      }
    })();
    this.log('curator consolidation started');
    return true;
  }

  record(result, detail, meta = {}) {
    this.lastReview = {
      at: new Date().toISOString(), result, detail: scrub(detail ?? '', 500),
      ...(meta.trigger ? { trigger: meta.trigger } : {}),
      ...(meta.reason ? { reason: meta.reason } : {}),
      ...(meta.scope ? { scope: meta.scope } : {}),
    };
    try {
      const state = this.store.state();
      state.lastReview = this.lastReview;
      this.store.saveState(state);
      this.store.appendLedger({
        action: 'background-review', target: result, detail: this.lastReview.detail,
        ...(meta.trigger ? { trigger: meta.trigger } : {}),
        ...(meta.reason ? { reason: meta.reason } : {}),
      });
    } catch { /* ledger best-effort */ }
    this.log(`background review ${result}: ${this.lastReview.detail}`);
  }

  /** New user turn: do not kill a running review (it writes only via gates),
   *  but expose cancel for shutdown/tests. */
  cancel() {
    this.abort?.abort(new Error('cancelled'));
  }

  statusLine() {
    const avail = this.availability();
    const last = this.lastReview
      ? `last ${this.lastReview.at} ${this.lastReview.result}${this.lastReview.trigger ? ` trigger=${this.lastReview.trigger}` : ''}`
      : 'never run';
    const agent = this.config.review.agentInitiated === false
      ? 'agentReflect=off'
      : `agentReflect=on cooldown=${this.config.review.reflectCooldownSeconds ?? 60}s checkpoint>=${this.config.review.checkpointToolCalls ?? 8} toolCalls`
        + (this.lastAgentReflect
          ? ` lastAgentReflect ${this.lastAgentReflect.at} ${this.lastAgentReflect.scope}/${this.lastAgentReflect.mode} reason="${this.lastAgentReflect.reason}"`
          : ' lastAgentReflect never');
    return `review: mode=${this.mode} memoryEvery=${this.config.review.memoryEveryTurns} turns skillEvery=${this.config.review.skillEveryToolCalls} toolCalls (counters ${this.turnsSinceMemory}/${this.toolCallsSinceSkill}) background=${avail.ok ? 'available' : `unavailable (${avail.reason})`} ${this.running ? 'RUNNING ' : ''}${last} | ${agent}`;
  }
}

function extractResultText(result) {
  if (!result || typeof result !== 'object') return String(result ?? '');
  const blocks = result.output ?? result.lastAssistantMessage ?? [];
  if (Array.isArray(blocks)) {
    const text = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return result.stopReason ? `stopReason=${result.stopReason}` : 'completed';
}
