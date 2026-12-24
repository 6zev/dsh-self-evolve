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
import { buildReviewPrompt } from './prompt.js';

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
  constructor(config, { store, library, transcript, getChannel, log }) {
    this.config = config;
    this.store = store;
    this.library = library;
    this.transcript = transcript;
    this.getChannel = getChannel;
    this.log = log ?? (() => {});
    this.turnsSinceReview = 0;
    this.toolCallsSinceReview = 0;
    this.running = null; // Promise while a review is in flight
    this.abort = null;
    this.lastReview = null; // { at, result } persisted via store state
    const saved = store.state().lastReview;
    if (saved) this.lastReview = saved;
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

  /** Feed one finished turn; returns true if a background review was started. */
  observeTurn({ toolCalls = 0 } = {}) {
    if (this.mode === 'foreground') return false;
    this.turnsSinceReview += 1;
    this.toolCallsSinceReview += toolCalls;
    if (this.turnsSinceReview < this.config.review.everyTurns) return false;
    if (this.toolCallsSinceReview < this.config.review.minToolCalls) return false;
    if (this.running) return false; // no overlap; debt carries to next turn
    return this.start();
  }

  /** Start a review now (also used by /evolve review bg). Returns started?. */
  start() {
    if (this.running) return false;
    const channel = this.safeChannel();
    if (!channel) {
      this.log('background review skipped: no subagent channel');
      return false;
    }
    this.turnsSinceReview = 0;
    this.toolCallsSinceReview = 0;
    const prompt = buildReviewPrompt({
      transcript: this.transcript.digest(),
      skills: this.library.list(),
      lessons: this.store.activeLessons(),
      candidates: this.store.pendingCandidates(),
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
        this.record('completed', summary);
        try { await activation.dispose(); } catch { /* teardown best-effort */ }
      } catch (error) {
        const aborted = this.abort?.signal.aborted;
        this.record(aborted ? 'timeout/aborted' : 'failed', String(error?.message ?? error));
      } finally {
        clearTimeout(timer);
        this.running = null;
        this.abort = null;
      }
    })();
    this.log('background review started');
    return true;
  }

  record(result, detail) {
    this.lastReview = { at: new Date().toISOString(), result, detail: scrub(detail ?? '', 500) };
    try {
      const state = this.store.state();
      state.lastReview = this.lastReview;
      this.store.saveState(state);
      this.store.appendLedger({ action: 'background-review', target: result, detail: this.lastReview.detail });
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
      ? `last ${this.lastReview.at} ${this.lastReview.result}`
      : 'never run';
    return `review: mode=${this.mode} every=${this.config.review.everyTurns} turns/minTools=${this.config.review.minToolCalls} background=${avail.ok ? 'available' : `unavailable (${avail.reason})`} ${this.running ? 'RUNNING ' : ''}${last}`;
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
