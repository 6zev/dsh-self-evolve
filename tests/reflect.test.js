import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { normalizeConfig } from '../lib/config.js';
import { GUIDE, buildDigest, buildReflectChecklist } from '../lib/prompt.js';
import { ReviewScheduler, TranscriptRing } from '../lib/review.js';
import { makeEnv, userEvent, toolCall, toolResult, turnEnd } from './helpers.js';

test('config: agent-initiated defaults on/60s/8, parsing + clamping', () => {
  const d = normalizeConfig({});
  assert.equal(d.review.agentInitiated, true);
  assert.equal(d.review.reflectCooldownSeconds, 60);
  assert.equal(d.review.checkpointToolCalls, 8);
  const c = normalizeConfig({ review: { agentInitiated: false, reflectCooldownSeconds: -5, checkpointToolCalls: 0 } });
  assert.equal(c.review.agentInitiated, false);
  assert.equal(c.review.reflectCooldownSeconds, 0);
  assert.equal(c.review.checkpointToolCalls, 0);
});

test('guide: agent decides, cadence is a floor not a gate', () => {
  for (const needle of [
    'evolve_reflect', 'You decide when to reflect', 'never a gate',
    'never wait for', 'correction+fix', 'compacted',
    'Deciding NOT to save', 'mechanically every', 'save / reflect / skip',
  ]) {
    assert.ok(GUIDE.includes(needle), `guide missing: ${needle}`);
  }
});

function schedulerWith(channel, configOverrides = {}) {
  const { config, store, library } = makeEnv(configOverrides);
  const transcript = new TranscriptRing();
  transcript.push('user', 'fix the flaky build');
  const scheduler = new ReviewScheduler(config, {
    store, library, transcript, getChannel: () => channel, log: () => {},
  });
  return { scheduler, store };
}

function okChannel(capture = {}) {
  return {
    parent: { id: 'agent-1' },
    startActivation: async (spec) => {
      capture.spec = spec;
      return {
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'saved lesson' }] }),
        dispose: async () => {},
      };
    },
  };
}

test('reflect: agent triggers background review immediately, resets counters, ledger trigger=agent', async () => {
  const capture = {};
  const { scheduler, store } = schedulerWith(okChannel(capture));
  scheduler.turnsSinceMemory = 2;
  scheduler.toolCallsSinceSkill = 4;
  const res = scheduler.reflect({
    scope: 'skill', reason: 'vừa gỡ xong lỗi build khó, đáng đóng gói', focus: 'flaky build',
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'background');
  assert.equal(scheduler.toolCallsSinceSkill, 0); // skill counter reset
  assert.equal(scheduler.turnsSinceMemory, 2); // memory untouched
  await scheduler.running;
  assert.match(capture.spec.prompt[0].text, /agent itself requested this review/);
  assert.match(capture.spec.prompt[0].text, /vừa gỡ xong lỗi build khó/);
  assert.match(capture.spec.prompt[0].text, /NEVER call evolve_reflect/);
  const ledger = store.ledger(10);
  assert.ok(ledger.some((e) => e.action === 'agent-reflect' && e.trigger === 'agent'));
  assert.ok(ledger.some((e) => e.action === 'background-review' && e.trigger === 'agent' && /lỗi build/.test(e.reason)));
  assert.equal(scheduler.lastReview.trigger, 'agent');
  assert.match(scheduler.statusLine(), /lastAgentReflect .*skill\/background/);
  assert.match(scheduler.statusLine(), /agentReflect=on cooldown=60s checkpoint>=8/);
});

test('reflect: cooldown refuses mechanical repeats, expires after window', async () => {
  const { scheduler } = schedulerWith(okChannel());
  const t0 = 1_000_000;
  assert.equal(scheduler.reflect({ reason: 'hard task done', now: t0 }).ok, true);
  await scheduler.running;
  const again = scheduler.reflect({ reason: 'again', now: t0 + 30_000 });
  assert.equal(again.ok, false);
  assert.equal(again.refused, 'cooldown');
  assert.equal(again.retryAfterSeconds, 30);
  assert.equal(scheduler.reflect({ reason: 'later, new pattern', now: t0 + 61_000 }).ok, true);
  await scheduler.running;
});

test('reflect: loop prevention while review in flight; reason required; scope validated', async () => {
  let release;
  const channel = {
    parent: {},
    startActivation: async () => ({
      result: new Promise((r) => { release = r; }),
      dispose: async () => {},
    }),
  };
  const { scheduler } = schedulerWith(channel);
  assert.equal(scheduler.reflect({ reason: 'first' }).ok, true);
  await new Promise((r) => setImmediate(r));
  const loop = scheduler.reflect({ reason: 'child trying to reflect', inReview: true });
  assert.equal(loop.ok, false);
  assert.equal(loop.refused, 'review-in-flight');
  const overlap = scheduler.reflect({ reason: 'foreground overlap' });
  assert.equal(overlap.refused, 'review-in-flight');
  release({ stopReason: 'completed', output: [] });
  await scheduler.running;

  assert.equal(scheduler.reflect({ reason: '   ' }).refused, 'reason-required');
  assert.equal(scheduler.reflect({}).refused, 'reason-required');
  assert.equal(scheduler.reflect({ scope: 'everything', reason: 'x' }).refused, 'bad-scope');
});

test('reflect: foreground fallback returns checklist + candidates, resets counters', () => {
  const { scheduler, store } = schedulerWith(null);
  store.addCandidates([{ kind: 'complex-turn', summary: 'distill it', evidence: 'tools: bash' }]);
  scheduler.turnsSinceMemory = 3;
  scheduler.toolCallsSinceSkill = 7;
  const res = scheduler.reflect({ scope: 'combined', reason: 'pattern lặp 3 lần rồi' });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'foreground');
  assert.match(res.checklist, /Self-review \(combined\)/);
  assert.match(res.checklist, /MEMORY:/);
  assert.match(res.checklist, /SKILLS:/);
  assert.match(res.checklist, /pending candidate/);
  assert.equal(res.pendingCandidates.length, 1);
  assert.equal(scheduler.turnsSinceMemory, 0);
  assert.equal(scheduler.toolCallsSinceSkill, 0);
  assert.ok(store.ledger(5).some((e) => e.action === 'agent-reflect' && e.trigger === 'agent'));
});

test('reflect: config agentInitiated=false disables; reason capped at 300 chars', async () => {
  const off = schedulerWith(okChannel(), { review: { agentInitiated: false } });
  const res = off.scheduler.reflect({ reason: 'want review' });
  assert.equal(res.ok, false);
  assert.equal(res.refused, 'disabled');
  assert.match(off.scheduler.statusLine(), /agentReflect=off/);

  const { scheduler } = schedulerWith(okChannel());
  const long = scheduler.reflect({ reason: 'x'.repeat(500) });
  assert.equal(long.ok, true);
  assert.ok(long.reason.length <= 300);
  await scheduler.running;
});

test('checklist builder: scope filtering', () => {
  const mem = buildReflectChecklist({ scope: 'memory', reason: 'r' });
  assert.match(mem, /MEMORY:/);
  assert.doesNotMatch(mem, /SKILLS:/);
  const skill = buildReflectChecklist({ scope: 'skill', reason: 'r', focus: 'build' });
  assert.match(skill, /SKILLS:/);
  assert.match(skill, /Focus: build/);
  assert.doesNotMatch(skill, /MEMORY:/);
});

function mockCtx() {
  const tools = new Map(); const commands = new Map(); const listeners = new Map();
  const contexts = [];
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    tools: { register: (t) => tools.set(t.name, t) },
    commands: { register: (c) => commands.set(c.name, c) },
    on: (e, fn) => listeners.set(e, fn),
    get: (name) => (name === 'systemPrompt' ? ctx.systemPrompt : undefined),
    inject: (deps, fn) => { if (deps.includes('systemPrompt')) fn({ systemPrompt: ctx.systemPrompt }); },
    systemPrompt: { section: () => {}, context: (c) => contexts.push(c) },
    effect: () => {},
  };
  return { ctx, tools, commands, listeners, contexts };
}

test('runtime: evolve_reflect tool registered; foreground fallback; status shows agent decision', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-reflect-'));
  const { ctx, tools, commands } = mockCtx();
  apply(ctx, { dshHome: root });
  const reflect = tools.get('evolve_reflect');
  assert.ok(reflect);
  assert.match(reflect.description, /YOUR decision/);
  assert.match(reflect.description, /Do NOT wait for the fixed cadence/);

  const res = await reflect.execute(
    { scope: 'combined', reason: 'vừa xong việc khó' },
    { agent: { id: 'a1' } },
  );
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'foreground'); // no subagents in mock
  assert.match(res.checklist, /Self-review/);

  const status = await commands.get('evolve').handler({ rawInput: 'status', agent: { id: 'a1' } });
  assert.match(status.text, /agentReflect=on/);
  assert.match(status.text, /lastAgentReflect .*vừa xong việc khó/);

  // cooldown: immediate second call refused
  const again = await reflect.execute({ reason: 'nữa' }, { agent: { id: 'a1' } });
  assert.equal(again.refused, 'cooldown');
});

test('runtime: checkpoint digest after heavy turn, shown exactly once; recovered failure too; 0=off', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-checkpoint-'));
  const { ctx, listeners, contexts } = mockCtx();
  apply(ctx, { dshHome: root });
  const onEvent = listeners.get('session/event');
  const digest = () => contexts[0].text();

  // light turn: no checkpoint
  onEvent({ id: 's1' }, userEvent('hi'));
  onEvent({ id: 's1' }, toolCall('bash'));
  onEvent({ id: 's1' }, turnEnd());
  assert.doesNotMatch(digest(), /Checkpoint:/);

  // heavy turn: 8 tool calls -> checkpoint once
  onEvent({ id: 's1' }, userEvent('build everything'));
  for (let i = 0; i < 8; i += 1) onEvent({ id: 's1' }, toolCall('bash'));
  onEvent({ id: 's1' }, turnEnd());
  assert.match(digest(), /Checkpoint: last turn was heavy \(8 tool calls\)/);
  assert.doesNotMatch(digest(), /Checkpoint:/); // consumed, non-repeating

  // recovered failure with few calls -> checkpoint
  onEvent({ id: 's1' }, userEvent('fix it'));
  onEvent({ id: 's1' }, toolCall('bash'));
  onEvent({ id: 's1' }, toolResult(true, 'boom'));
  onEvent({ id: 's1' }, toolCall('bash'));
  onEvent({ id: 's1' }, toolResult(false, 'ok'));
  onEvent({ id: 's1' }, turnEnd());
  assert.match(digest(), /Checkpoint: last turn was heavy \(a tool failed and you recovered\)/);

  // checkpointToolCalls=0 disables the heavy-turn checkpoint
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-checkpoint-off-'));
  const off = mockCtx();
  apply(off.ctx, { dshHome: root2, review: { checkpointToolCalls: 0 } });
  const onEvent2 = off.listeners.get('session/event');
  onEvent2({ id: 's1' }, userEvent('build everything'));
  for (let i = 0; i < 12; i += 1) onEvent2({ id: 's1' }, toolCall('bash'));
  onEvent2({ id: 's1' }, turnEnd());
  assert.doesNotMatch(off.contexts[0].text(), /Checkpoint:/);
});

test('digest: checkpoint line only when provided', () => {
  const { config, store } = makeEnv();
  assert.doesNotMatch(buildDigest(store, config), /Checkpoint:/);
  assert.match(
    buildDigest(store, config, { checkpoint: { toolCalls: 9, recovered: false } }),
    /Checkpoint: last turn was heavy \(9 tool calls\)\. Your call:/,
  );
});
