// Deterministic signal capture. Zero extra model calls: regex patterns
// (Vietnamese + English) and turn-shape heuristics produce candidates;
// the foreground model decides what to write via the evolve_* tools.
import { scrub, normalizeText } from './text.js';

// Patterns run against diacritic-stripped lowercase text so Vietnamese
// typed with or without diacritics both match ("sai rồi" / "sai roi").
const USER_PATTERNS = [
  {
    kind: 'remember-request',
    re: /\b(nho la|nho nhe|nho rang|ghi nho|luu lai|tu nay|tu gio|lan sau nho|remember (that|this|to)|note that|from now on|keep in mind|don'?t forget)\b/,
  },
  {
    kind: 'user-correction',
    re: /\b(sai roi|sai het|khong phai|khong dung|dung lam|dung co|dung dung|dung viet|dung xoa|dung sua|dung chay|dung push|dung merge|ngung lai|stop doing|that'?s wrong|that is wrong|not like that|don'?t do|do not do|never do|actually,? (it|the|you)|no,? (that|it|you))\b/,
  },
  {
    kind: 'user-preference',
    re: /\b(toi thich|anh thich|minh thich|toi muon|anh muon|uu tien|prefer|i like|i want you to always|always use|never use|luon dung|khong bao gio dung)\b/,
  },
];

export function classifyUserText(text) {
  const norm = ` ${normalizeText(text)} `;
  const kinds = [];
  for (const { kind, re } of USER_PATTERNS) {
    if (re.test(norm)) kinds.push(kind);
  }
  return kinds;
}

/** Extract plain text from a message content-block array (defensive). */
export function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function isRealUserMessage(data) {
  if (!data || typeof data !== 'object') return false;
  const kind = data.source?.kind;
  // Skip plugin/runtime-context snapshots; only genuine user turns teach.
  if (kind && !['user', 'human', 'cli', 'web'].includes(kind)) return false;
  return true;
}

function turnSucceeded(data) {
  const reason = data?.reason;
  if (!reason) return true;
  const kind = typeof reason === 'string' ? reason : reason.kind ?? reason.type;
  return !['error', 'cancelled', 'canceled', 'aborted', 'failed'].includes(String(kind).toLowerCase());
}

/**
 * Tracks one session's turn shape and emits learning candidates at turn end.
 * Candidate: { kind, summary, evidence }
 */
export class TurnTracker {
  constructor(config, { sequenceCounts = {} } = {}) {
    this.config = config;
    this.sequenceCounts = sequenceCounts; // persisted by store, mutated here
    this.reset();
  }

  reset() {
    this.userTexts = [];
    this.toolCalls = [];
    this.toolErrors = []; // { name, message }
    this.recoveredAfterError = false;
    this.assistantText = '';
  }

  /** Feed one session event; returns candidates when a turn ends. */
  observe(event) {
    if (!event || typeof event.type !== 'string') return [];
    const data = event.data ?? {};
    switch (event.type) {
      case 'user/message': {
        if (isRealUserMessage(data)) {
          const text = messageText(data);
          if (text.trim()) this.userTexts.push(text);
        }
        return [];
      }
      case 'tool/call': {
        if (typeof data.name === 'string') this.toolCalls.push(data.name);
        return [];
      }
      case 'tool/result': {
        const isError = data.message?.isError === true || Boolean(data.error);
        if (isError) {
          this.toolErrors.push({
            name: this.toolCalls[this.toolCalls.length - 1] ?? 'tool',
            message: scrub(data.error?.reason ?? data.error?.message ?? messageText(data.message), 300),
          });
        } else if (this.toolErrors.length > 0) {
          this.recoveredAfterError = true;
        }
        return [];
      }
      case 'assistant/message': {
        const text = messageText(data.message ?? data);
        if (text) this.assistantText = text;
        return [];
      }
      case 'turn/end': {
        const candidates = this.finishTurn(turnSucceeded(data));
        this.reset();
        return candidates;
      }
      default:
        return [];
    }
  }

  /** Force-evaluate the current (unfinished) turn window. Used by /evolve review. */
  flush() {
    const candidates = this.finishTurn(true);
    this.reset();
    return candidates;
  }

  finishTurn(succeeded) {
    const out = [];
    const userText = this.userTexts.join('\n');
    for (const kind of classifyUserText(userText)) {
      out.push({
        kind,
        summary: {
          'remember-request': 'User explicitly asked to remember something',
          'user-correction': 'User corrected the agent — record what was wrong and the right way',
          'user-preference': 'User stated a preference — record it',
        }[kind],
        evidence: scrub(userText, 500),
      });
    }
    if (this.toolErrors.length > 0 && this.recoveredAfterError && succeeded) {
      const first = this.toolErrors[0];
      out.push({
        kind: 'recovered-failure',
        summary: `Tool ${first.name} failed then the turn recovered — record the error and the fix`,
        evidence: scrub(`${first.name}: ${first.message} | tools: ${this.toolCalls.join(' → ')}`, 500),
      });
    }
    if (succeeded && this.toolCalls.length >= this.config.minToolCalls) {
      out.push({
        kind: 'complex-turn',
        summary: `Complex successful turn (${this.toolCalls.length} tool calls) — distill the reusable procedure into a skill if it generalizes`,
        evidence: scrub(`tools: ${this.toolCalls.join(' → ')}${userText ? ` | ask: ${userText}` : ''}`, 500),
      });
    }
    if (succeeded && this.toolCalls.length >= 2) {
      const signature = this.toolCalls.join('>');
      this.sequenceCounts[signature] = (this.sequenceCounts[signature] ?? 0) + 1;
      if (this.sequenceCounts[signature] === this.config.repeatThreshold) {
        out.push({
          kind: 'repeated-workflow',
          summary: `Same tool workflow repeated ${this.config.repeatThreshold} times — crystallize it into a skill`,
          evidence: scrub(`tools: ${this.toolCalls.join(' → ')}`, 500),
        });
      }
    }
    return out;
  }
}
