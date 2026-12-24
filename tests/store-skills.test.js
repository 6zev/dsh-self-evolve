import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv } from './helpers.js';
import { undoLedgerEntry, parseSkill } from '../lib/skills.js';
import { buildDigest } from '../lib/prompt.js';

const skillInput = {
  name: 'fix-eaddrinuse',
  description: 'Fix EADDRINUSE when restarting dsh plugin host',
  whenToUse: 'Restart fails with EADDRINUSE on the mux port',
  procedure: '1. Find orphan process. 2. Kill process group. 3. Wait for port free. 4. Restart.',
  pitfalls: 'Killing only the parent leaves the orphan holding the port.',
  verification: 'Port listens and UI reconnects.',
};

test('skill create writes ordinary SKILL.md at skills root with provenance', () => {
  const { config, library } = makeEnv();
  const result = library.create(skillInput);
  assert.equal(result.staged, false);
  const file = path.join(config.skillsRoot, 'fix-eaddrinuse', 'SKILL.md');
  const content = fs.readFileSync(file, 'utf8');
  const parsed = parseSkill(content);
  assert.equal(parsed.name, 'fix-eaddrinuse');
  assert.equal(parsed.createdBy, 'dsh-self-evolve');
  assert.match(content, /## When to Use/);
  assert.match(content, /## Pitfalls/);
  assert.deepEqual(library.list().map((s) => [s.name, s.ours]), [['fix-eaddrinuse', true]]);
});

test('hand-written skills are never modified or overwritten', () => {
  const { config, library } = makeEnv();
  const dir = path.join(config.skillsRoot, 'my-skill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: my-skill\ndescription: hand written\n---\n\n# my-skill\n');
  assert.throws(() => library.create({ ...skillInput, name: 'my-skill' }), /hand-written/);
  assert.throws(() => library.patch('my-skill', skillInput), /hand-written/);
  assert.throws(() => library.archive('my-skill'), /hand-written/);
});

test('near-duplicate create folds into existing skill', () => {
  const { library } = makeEnv();
  library.create(skillInput);
  const result = library.create({
    ...skillInput,
    name: 'eaddrinuse-restart-fix',
    procedure: '1. Find orphan process holding port. 2. Kill process group. 3. Wait port free then restart host.',
  });
  assert.equal(result.foldedInto, 'fix-eaddrinuse');
  assert.equal(library.list().length, 1);
  assert.match(library.view('fix-eaddrinuse').content, /## Update/);
});

test('patch + archive + ledger undo restores content and location', () => {
  const { store, library } = makeEnv();
  const created = library.create(skillInput);
  const patched = library.patch('fix-eaddrinuse', { ...skillInput, procedure: 'New procedure steps here.' });
  assert.match(library.view('fix-eaddrinuse').content, /New procedure/);
  undoLedgerEntry(store, library, patched.ledgerId);
  assert.match(library.view('fix-eaddrinuse').content, /Find orphan/);

  const archived = library.archive('fix-eaddrinuse');
  assert.equal(library.list().length, 0);
  assert.ok(fs.existsSync(archived.archivePath));
  undoLedgerEntry(store, library, archived.ledgerId);
  assert.equal(library.list().length, 1);

  undoLedgerEntry(store, library, created.ledgerId);
  assert.equal(library.list().length, 0);
});

test('draft mode stages, approve promotes', () => {
  const { library } = makeEnv({ mode: 'draft' });
  const result = library.create(skillInput);
  assert.equal(result.staged, true);
  assert.equal(library.list().length, 0);
  assert.deepEqual(library.listStaging(), ['fix-eaddrinuse']);
  library.approve('fix-eaddrinuse');
  assert.equal(library.list().length, 1);
  assert.deepEqual(library.listStaging(), []);
});

test('hygiene: credentials and oversized bodies refused', () => {
  const { library, store } = makeEnv();
  assert.throws(
    () => library.create({ ...skillInput, name: 'leak', procedure: 'use api_key = abcdef123456' }),
    /credential/,
  );
  assert.throws(
    () => library.create({ ...skillInput, name: 'big', body: 'x'.repeat(20000) }),
    /too long/,
  );
  assert.throws(() => store.recordLesson({ kind: 'lesson', text: 'token: Bearer abcdefghijklmnop1234' }), /credential/);
});

test('lessons dedup with reinforcement, archive not delete, cap enforced', () => {
  const { store } = makeEnv({ maxLessons: 2 });
  const a = store.recordLesson({ kind: 'error', text: 'Restart dsh fails when orphan process holds port 3079; kill process group first' });
  const b = store.recordLesson({ kind: 'error', text: 'Restart dsh fails when orphan holds port 3079, kill the process group first' });
  assert.equal(b.reinforced, true);
  assert.equal(b.entry.id, a.entry.id);
  assert.equal(b.entry.reinforcements, 2);
  store.recordLesson({ kind: 'rule', text: 'Always verify on the real device before claiming fixed' });
  store.recordLesson({ kind: 'preference', text: 'Answer in Vietnamese, terse' });
  assert.equal(store.activeLessons().length, 2);
  assert.equal(store.lessons().length, 3); // archived, not deleted
});

test('candidates dedup, resolve, digest escalation', () => {
  const { store, config } = makeEnv();
  const cand = { kind: 'user-correction', summary: 'User corrected the agent', evidence: 'sai rồi đừng push' };
  assert.equal(store.addCandidates([cand]).length, 1);
  assert.equal(store.addCandidates([cand]).length, 0); // dedup
  assert.match(buildDigest(store, config), /learning candidate/);
  for (let i = 0; i < 4; i += 1) store.bumpTurn();
  assert.match(buildDigest(store, config), /⚠/); // escalated
  const [pending] = store.pendingCandidates();
  store.resolveCandidate(pending.id, 'dismissed');
  assert.equal(store.pendingCandidates().length, 0);
});

test('curator archives old unused, keeps used and hand-written', () => {
  const { config, store, library } = makeEnv({ staleDays: 30, archiveDays: 90 });
  library.create(skillInput);
  library.create({
    name: 'used-skill', description: 'Cook rice in a rice cooker',
    whenToUse: 'Dinner time', procedure: 'Wash rice, add water to finger line, press cook, rest ten minutes.',
    pitfalls: 'Too much water makes mush.', verification: 'Grains separate and fluffy.',
  });
  // Backdate createdAt in frontmatter + mark used-skill as used 5 times.
  for (const name of ['fix-eaddrinuse', 'used-skill']) {
    const file = path.join(config.skillsRoot, name, 'SKILL.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/createdAt: ".*"/, 'createdAt: "2026-01-01T00:00:00.000Z"'));
  }
  const state = store.state();
  state.skillUsage['used-skill'] = { uses: 5, lastUsedAt: '2026-01-02T00:00:00.000Z' };
  store.saveState(state);
  const report = library.curate(Date.parse('2026-12-24T00:00:00.000Z'));
  assert.deepEqual(report.archived, ['fix-eaddrinuse']);
  assert.deepEqual(report.stale, ['used-skill']);
  assert.deepEqual(library.list().map((s) => s.name), ['used-skill']);
});
