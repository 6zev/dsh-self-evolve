import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyUserText, TurnTracker } from '../lib/signals.js';
import { normalizeConfig } from '../lib/config.js';
import { userEvent, toolCall, toolResult, turnEnd } from './helpers.js';

test('config defaults are ON and auto-apply (no silent traps)', () => {
  const cfg = normalizeConfig();
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.mode, 'apply');
  assert.equal(normalizeConfig({ mode: 'off' }).enabled, false);
  assert.equal(normalizeConfig({ mode: 'bogus' }).mode, 'apply');
});

test('Vietnamese correction / remember / preference signals', () => {
  assert.ok(classifyUserText('Sai rồi, đừng push thẳng lên main').includes('user-correction'));
  assert.ok(classifyUserText('sai roi dung lam vay nua').includes('user-correction')); // no diacritics
  assert.ok(classifyUserText('Không phải vậy, phải build trước').includes('user-correction'));
  assert.ok(classifyUserText('Nhớ là từ nay luôn chạy test trước khi merge').includes('remember-request'));
  assert.ok(classifyUserText('Từ giờ đừng hỏi lại chuyện này').includes('remember-request'));
  assert.ok(classifyUserText('Anh thích trả lời ngắn gọn thôi').includes('user-preference'));
  assert.ok(classifyUserText('luôn dùng pnpm, không bao giờ dùng npm').includes('user-preference'));
});

test('English signals', () => {
  assert.ok(classifyUserText("No, that's wrong — don't do that").includes('user-correction'));
  assert.ok(classifyUserText('Remember that the gateway needs a restart after sync').includes('remember-request'));
  assert.ok(classifyUserText('From now on always verify on the real device').includes('remember-request'));
  assert.ok(classifyUserText('I prefer terse answers').includes('user-preference'));
});

test('ordinary messages produce no signal', () => {
  assert.deepEqual(classifyUserText('build giúp anh bản mới'), []);
  assert.deepEqual(classifyUserText('ok merge đi'), []);
});

test('tracker: recovered tool failure becomes a candidate', () => {
  const tracker = new TurnTracker(normalizeConfig());
  tracker.observe(userEvent('fix the build'));
  tracker.observe(toolCall('bash'));
  tracker.observe(toolResult(true, 'EADDRINUSE 3079'));
  tracker.observe(toolCall('bash'));
  tracker.observe(toolResult(false, 'ok'));
  const candidates = tracker.observe(turnEnd());
  assert.ok(candidates.some((c) => c.kind === 'recovered-failure'));
});

test('tracker: complex successful turn (>=5 tool calls)', () => {
  const tracker = new TurnTracker(normalizeConfig());
  tracker.observe(userEvent('do the thing'));
  for (let i = 0; i < 5; i += 1) {
    tracker.observe(toolCall(`tool${i}`));
    tracker.observe(toolResult(false));
  }
  const candidates = tracker.observe(turnEnd());
  assert.ok(candidates.some((c) => c.kind === 'complex-turn'));
});

test('tracker: short turn stays quiet; runtime-context messages ignored', () => {
  const tracker = new TurnTracker(normalizeConfig());
  tracker.observe({
    type: 'user/message',
    data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'sai rồi đừng làm' }] },
  });
  tracker.observe(toolCall('bash'));
  tracker.observe(toolResult(false));
  assert.deepEqual(tracker.observe(turnEnd()), []);
});

test('tracker: repeated workflow fires at threshold once', () => {
  const tracker = new TurnTracker(normalizeConfig());
  const runTurn = () => {
    tracker.observe(toolCall('grep'));
    tracker.observe(toolCall('edit'));
    tracker.observe(toolResult(false));
    return tracker.observe(turnEnd());
  };
  assert.ok(!runTurn().some((c) => c.kind === 'repeated-workflow'));
  assert.ok(!runTurn().some((c) => c.kind === 'repeated-workflow'));
  assert.ok(runTurn().some((c) => c.kind === 'repeated-workflow'));
  assert.ok(!runTurn().some((c) => c.kind === 'repeated-workflow'));
});
