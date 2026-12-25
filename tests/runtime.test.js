import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { userEvent, toolCall, toolResult, turnEnd } from './helpers.js';

function mockCtx() {
  const tools = new Map();
  const commands = new Map();
  const listeners = new Map();
  const sections = [];
  const contexts = [];
  const logs = [];
  const ctx = {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(`warn:${m}`) },
    tools: { register: (t) => tools.set(t.name, t) },
    commands: { register: (c) => commands.set(c.name, c) },
    on: (event, fn) => listeners.set(event, fn),
    get: (name) => (name === 'systemPrompt' ? ctx.systemPrompt : undefined),
    inject: (deps, fn) => {
      if (deps.includes('systemPrompt')) fn({ systemPrompt: ctx.systemPrompt });
    },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    effect: () => {},
  };
  return { ctx, tools, commands, listeners, sections, contexts, logs };
}

test('smoke: apply() registers tools, command, guide, digest; event flow queues candidate', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-rt-'));
  const { ctx, tools, commands, listeners, sections, contexts } = mockCtx();
  const rt = apply(ctx, { dshHome: root });

  assert.deepEqual([...tools.keys()].sort(), ['evolve_candidates', 'evolve_lesson', 'evolve_note', 'evolve_reflect', 'evolve_skill_manage']);
  assert.ok(commands.has('evolve'));
  assert.equal(sections[0].name, 'dsh-self-evolve:guide');
  assert.match(sections[0].text, /NEW TECHNIQUE/);
  assert.equal(contexts[0].name, 'dsh-self-evolve:digest');

  // Vietnamese correction turn -> candidate queued + visible in digest.
  const onEvent = listeners.get('session/event');
  onEvent({ id: 's1' }, userEvent('Sai rồi, đừng merge khi CI chưa xanh'));
  onEvent({ id: 's1' }, toolCall('bash'));
  onEvent({ id: 's1' }, toolResult(false, 'ok'));
  onEvent({ id: 's1' }, turnEnd());
  const pending = rt.store.pendingCandidates();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, 'user-correction');
  assert.match(contexts[0].text(), /learning candidate/);

  // Model processes it: record lesson resolving the candidate.
  const lesson = await tools.get('evolve_lesson').execute({
    action: 'record', kind: 'rule',
    text: 'Never merge before CI is green',
    candidateId: pending[0].id,
  });
  assert.equal(lesson.entry.kind, 'rule');
  assert.equal(rt.store.pendingCandidates().length, 0);
  assert.match(contexts[0].text(), /Never merge before CI/);

  // Model creates a skill; file lands in host skills root.
  const created = await tools.get('evolve_skill_manage').execute({
    action: 'create', name: 'merge-checklist',
    description: 'Checklist before merging a PR',
    whenToUse: 'Before merging any PR',
    procedure: '1. CI green. 2. Review diff. 3. Merge.',
    pitfalls: 'Merging on red CI breaks main.',
    verification: 'Main builds after merge.',
  });
  assert.ok(fs.existsSync(path.join(root, 'skills', 'merge-checklist', 'SKILL.md')));
  assert.ok(created.ledgerId);

  // /evolve status + undo via command handler.
  const evolve = commands.get('evolve');
  const status = await evolve.handler({ rawInput: 'status' });
  assert.match(status.text, /ON \(mode=apply\)/);
  assert.match(status.text, /1 evolved/);
  const undone = await evolve.handler({ rawInput: `undo ${created.ledgerId}` });
  assert.match(undone.text, /Undid skill-create/);
  assert.ok(!fs.existsSync(path.join(root, 'skills', 'merge-checklist', 'SKILL.md')));

  // on/off toggle persists.
  await evolve.handler({ rawInput: 'off' });
  assert.equal(rt.isEnabled(), false);
  await evolve.handler({ rawInput: 'on' });
  assert.equal(rt.isEnabled(), true);
});

test('smoke: apply() survives a bare ctx (no optional APIs)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-bare-'));
  const rt = apply({ logger: { info() {}, warn() {} } }, { dshHome: root });
  assert.equal(rt.isEnabled(), true);
  assert.equal(rt.config.mode, 'apply');
});
