// Regression: host rejects tool results that are not lossless JSON
// ("value is not lossless JSON"). evolve_skill_manage list/search used
// to return createdAt: undefined for hand-written/other-plugin skills
// (no metadata.createdAt in frontmatter) — same bug class as dsh-ssh
// ssh_hosts. Every evolve tool output must round-trip losslessly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { toLosslessJson } from '../lib/json.js';

function assertLossless(value, where = 'value') {
  const walk = (v, at) => {
    assert.notEqual(v, undefined, `${at} is undefined`);
    if (typeof v === 'number') assert.ok(Number.isFinite(v), `${at} is ${v}`);
    assert.notEqual(typeof v, 'bigint', `${at} is BigInt`);
    assert.ok(!(v instanceof Date), `${at} is a Date`);
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
    }
  };
  walk(value, where);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${where} does not round-trip`);
}

function mockCtx() {
  const tools = new Map();
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    tools: { register: (t) => tools.set(t.name, t) },
    commands: { register: () => {} },
    on: () => {},
    get: (name) => (name === 'systemPrompt' ? ctx.systemPrompt : undefined),
    inject: (deps, fn) => { if (deps.includes('systemPrompt')) fn({ systemPrompt: ctx.systemPrompt }); },
    systemPrompt: { section: () => {}, context: () => {} },
    effect: () => {},
  };
  return { ctx, tools };
}

function seedSkill(root, dir, frontmatter, body = '# Skill\n\nDo the thing.\n') {
  const d = path.join(root, 'skills', dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), `---\n${frontmatter}\n---\n${body}`);
}

test('lossless: skill list/search omit createdAt for hand-written skills', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-lossless-'));
  // Hand-written: no metadata block at all.
  seedSkill(root, 'hand-written', 'name: hand-written\ndescription: A hand written skill for testing');
  // Partial frontmatter: metadata present, createdAt absent.
  seedSkill(root, 'partial-meta', 'name: partial-meta\ndescription: Partial metadata skill\nmetadata:\n  createdBy: someone-else');
  const { ctx, tools } = mockCtx();
  apply(ctx, { dshHome: root });
  const manage = tools.get('evolve_skill_manage');

  const listed = await manage.execute({ action: 'list' });
  assertLossless(listed, 'skill list');
  const hand = listed.skills.find((s) => s.name === 'hand-written');
  assert.ok(hand, 'hand-written skill listed');
  assert.equal(hand.ours, false);
  assert.ok(!('createdAt' in hand), 'createdAt key omitted, not undefined');
  const partial = listed.skills.find((s) => s.name === 'partial-meta');
  assert.ok(partial && !('createdAt' in partial), 'partial-meta createdAt omitted');

  const searched = await manage.execute({ action: 'search', query: 'hand written skill' });
  assertLossless(searched, 'skill search');
  assert.ok(searched.results.length >= 1);
  for (const r of searched.results) assert.ok(!('createdAt' in r) || r.createdAt !== undefined);

  const viewed = await manage.execute({ action: 'view', name: 'hand-written' });
  assertLossless(viewed, 'skill view');
});

test('lossless: every evolve tool output round-trips on edge fixtures', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-lossless-'));
  seedSkill(root, 'hand-written', 'name: hand-written\ndescription: A hand written skill');
  const { ctx, tools } = mockCtx();
  const rt = apply(ctx, { dshHome: root });
  const call = async (name, args) => {
    const out = await tools.get(name).execute(args);
    assertLossless(out, `${name} ${args.action ?? ''}`);
    return out;
  };

  // Empty stores first.
  await call('evolve_lesson', { action: 'list' });
  await call('evolve_lesson', { action: 'search', query: 'nothing' });
  await call('evolve_lesson', { action: 'usage' });
  await call('evolve_candidates', { action: 'list' });
  await call('evolve_note', { action: 'list' });
  await call('evolve_note', { action: 'search', query: 'nothing' });
  await call('evolve_skill_manage', { action: 'list' });

  // Pending candidate (no optional fields filled).
  rt.store.addCandidates([{ kind: 'lesson', text: 'pending thing', signal: 'correction' }]);
  const cands = await call('evolve_candidates', { action: 'list' });
  assert.equal(cands.pending.length, 1);

  // Lesson + note without tags, then promote.
  await call('evolve_lesson', { action: 'record', kind: 'lesson', text: 'A durable fact for lossless testing' });
  await call('evolve_lesson', { action: 'list' });
  const note = await call('evolve_note', { action: 'add', title: 'No tags note', body: 'body without tags' });
  const noteId = note.note?.id ?? note.id;
  assert.ok(noteId, 'note id returned');
  await call('evolve_note', { action: 'list' });
  await call('evolve_note', { action: 'pin', id: noteId });
  await call('evolve_note', { action: 'promote', id: noteId });
  await call('evolve_note', { action: 'list', includeDone: true });

  // Skill create/list/search/view/pin (ours: createdAt present).
  await call('evolve_skill_manage', {
    action: 'create', name: 'lossless-skill', description: 'Lossless test skill',
    procedure: '1. Do it', verification: 'Check it',
  });
  const listed = await call('evolve_skill_manage', { action: 'list' });
  const ours = listed.skills.find((s) => s.name === 'lossless-skill');
  assert.equal(typeof ours.createdAt, 'string', 'evolved skill keeps createdAt');
  await call('evolve_skill_manage', { action: 'search', query: 'lossless' });
  await call('evolve_skill_manage', { action: 'view', name: 'lossless-skill' });
  await call('evolve_skill_manage', { action: 'pin', name: 'lossless-skill' });

  // Reflect: checklist or background result, either must be lossless.
  await call('evolve_reflect', { scope: 'combined', reason: 'lossless regression check' });
});

test('lossless: sanitizer drops undefined/NaN/Date/BigInt/cycles', () => {
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const out = toLosslessJson({
    gone: undefined, nan: NaN, inf: Infinity, negZero: -0,
    when: new Date('2026-01-01T00:00:00.000Z'), big: 10n,
    fn: () => 1, cyclic, list: [undefined, 1],
  });
  assertLossless(out, 'sanitized');
  assert.ok(!('gone' in out) && !('fn' in out));
  assert.equal(out.nan, null);
  assert.equal(out.when, '2026-01-01T00:00:00.000Z');
  assert.equal(out.cyclic.self, null);
});
