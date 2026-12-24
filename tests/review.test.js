import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, __internals } from '../lib/index.js';
import { normalizeConfig } from '../lib/config.js';
import { GUIDE, buildReviewPrompt, buildStudyPrompt } from '../lib/prompt.js';
import { ReviewScheduler, TranscriptRing } from '../lib/review.js';
import { makeEnv, userEvent, toolCall, turnEnd } from './helpers.js';

test('guide: proactive Hermes-style save triggers, same-turn, no waiting', () => {
  for (const needle of [
    'NEW TECHNIQUE', 'HARD problem', 'WORKAROUND', 'MULTI-STEP PROCEDURE',
    'CORRECTED', 'RECUR', 'SAME turn', 'without being asked',
    'Do not ask permission', 'BACKUP', "user's language", 'Never save: secrets',
  ]) {
    assert.ok(GUIDE.includes(needle), `guide missing: ${needle}`);
  }
});

test('config: review defaults both/5/3, parsing + clamping', () => {
  const d = normalizeConfig({});
  assert.equal(d.review.mode, 'both');
  assert.equal(d.review.everyTurns, 5);
  assert.equal(d.review.minToolCalls, 3);
  const c = normalizeConfig({ review: { mode: 'foreground', everyTurns: 0, minToolCalls: -1, provider: ' fork ' } });
  assert.equal(c.review.mode, 'foreground');
  assert.equal(c.review.everyTurns, 1);
  assert.equal(c.review.minToolCalls, 0);
  assert.equal(c.review.provider, 'fork');
  assert.equal(normalizeConfig({ review: { mode: 'bogus' } }).review.mode, 'both');
});

function schedulerWith(channel, configOverrides = {}) {
  const { config, store, library } = makeEnv(configOverrides);
  const transcript = new TranscriptRing();
  transcript.push('user', 'fix the build');
  const scheduler = new ReviewScheduler(config, {
    store, library, transcript, getChannel: () => channel, log: () => {},
  });
  return { scheduler, store, transcript };
}

test('background review: fires after everyTurns substantive turns, ledger + lastReview', async () => {
  let spec = null;
  const channel = {
    parent: { id: 'agent-1' },
    startActivation: async (s) => {
      spec = s;
      return {
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'saved skill build-fix' }] }),
        dispose: async () => {},
      };
    },
  };
  const { scheduler, store } = schedulerWith(channel, { review: { mode: 'both', everyTurns: 2, minToolCalls: 3 } });
  assert.equal(scheduler.observeTurn({ toolCalls: 2 }), false);
  assert.equal(scheduler.observeTurn({ toolCalls: 2 }), true);
  await scheduler.running;
  assert.equal(spec.provider, 'spawn');
  assert.equal(spec.delivery, 'caller');
  assert.equal(spec.parent.id, 'agent-1');
  assert.match(spec.prompt[0].text, /background self-improvement review/);
  assert.match(spec.prompt[0].text, /fix the build/);
  assert.equal(scheduler.lastReview.result, 'completed');
  assert.match(scheduler.lastReview.detail, /saved skill build-fix/);
  assert.ok(store.ledger(5).some((e) => e.action === 'background-review'));
  assert.match(scheduler.statusLine(), /background=available/);
});

test('background review: no overlap, foreground mode never fires, absent channel degrades', async () => {
  let release;
  const channel = {
    parent: {},
    startActivation: async () => ({
      result: new Promise((r) => { release = r; }),
      dispose: async () => {},
    }),
  };
  const { scheduler } = schedulerWith(channel, { review: { mode: 'both', everyTurns: 1, minToolCalls: 0 } });
  assert.equal(scheduler.observeTurn({ toolCalls: 0 }), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.observeTurn({ toolCalls: 0 }), false); // running, no overlap
  release({ stopReason: 'completed', output: [] });
  await scheduler.running;

  const fg = schedulerWith(channel, { review: { mode: 'foreground', everyTurns: 1, minToolCalls: 0 } });
  assert.equal(fg.scheduler.observeTurn({ toolCalls: 99 }), false);
  assert.match(fg.scheduler.statusLine(), /mode=foreground/);

  const none = schedulerWith(null, { review: { mode: 'both', everyTurns: 1, minToolCalls: 0 } });
  assert.equal(none.scheduler.observeTurn({ toolCalls: 99 }), false);
  assert.match(none.scheduler.statusLine(), /background=unavailable/);
});

test('background review: timeout aborts and records', async () => {
  const channel = {
    parent: {},
    startActivation: async (spec) => ({
      result: new Promise((_, reject) => {
        spec.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
      dispose: async () => {},
    }),
  };
  const { scheduler } = schedulerWith(channel, { review: { mode: 'both', everyTurns: 1, minToolCalls: 0, timeoutMinutes: 1 } });
  // shrink timeout via direct abort to keep test fast
  assert.equal(scheduler.start(), true);
  await new Promise((r) => setImmediate(r));
  scheduler.cancel();
  await scheduler.running;
  assert.equal(scheduler.lastReview.result, 'timeout/aborted');
});

test('review/study prompt builders carry triggers + tool restriction', () => {
  const rp = buildReviewPrompt({ transcript: 'user: hi', skills: [], lessons: [], candidates: [] });
  assert.match(rp, /decide YOURSELF/);
  assert.match(rp, /ONLY these tools/);
  assert.match(rp, /nothing is worth/);
  const sp = buildStudyPrompt('https://example.com/docs');
  assert.match(sp, /example\.com/);
  assert.match(sp, /evolve_skill_manage/);
});

test('runtime: study command injects via agent.followup; status shows review', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-study-'));
  const tools = new Map(); const commands = new Map(); const listeners = new Map();
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    tools: { register: (t) => tools.set(t.name, t) },
    commands: { register: (c) => commands.set(c.name, c) },
    on: (e, fn) => listeners.set(e, fn),
    get: () => undefined,
    effect: () => {},
  };
  apply(ctx, { dshHome: root });
  // proactive wording in tool descriptions
  assert.match(tools.get('evolve_skill_manage').description, /proactively and unprompted/);
  assert.match(tools.get('evolve_skill_manage').description, /new technique/);
  assert.match(tools.get('evolve_lesson').description, /same turn/);

  const injected = [];
  const agent = { id: 'a1', followup: (m) => injected.push(m) };
  const evolve = commands.get('evolve');
  const res = await evolve.handler({ rawInput: 'study sing-box routing rules', agent });
  assert.equal(res.kind, 'success');
  assert.equal(injected.length, 1);
  assert.match(injected[0].content[0].text, /sing-box routing/);
  assert.match(injected[0].content[0].text, /evolve_skill_manage/);

  const status = await evolve.handler({ rawInput: 'status', agent });
  assert.match(status.text, /review: mode=both/);
  assert.match(status.text, /background=unavailable/); // no subagents in mock

  const bg = await evolve.handler({ rawInput: 'review bg', agent });
  assert.match(bg.text, /not started/);
});
