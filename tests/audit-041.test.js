// Regression tests for the 0.4.1 audit fixes:
//  1. pinned notes guaranteed a digest slice (lessons truncate instead)
//  2. review + mutate-by-id scoped to the current workspace (+global)
//  3. undo promote/update/pin exactness (snapshots, created-vs-reinforced)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnv } from './helpers.js';
import { NoteStore } from '../lib/notes.js';
import { buildDigest } from '../lib/prompt.js';
import { ReviewScheduler, TranscriptRing } from '../lib/review.js';
import { undoLedgerEntry } from '../lib/skills.js';
import { apply } from '../lib/index.js';

function makeNotes(overrides = {}) {
  const env = makeEnv(overrides);
  return { ...env, notes: new NoteStore(env.store, env.config) };
}
const A = { cwd: '/work/project-a', sessionId: 's1' };
const B = { cwd: '/work/project-b', sessionId: 's2' };

function applyHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-audit-'));
  const tools = new Map();
  const commands = new Map();
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (t) => tools.set(t.name, t) },
    commands: { register: (c) => commands.set(c.name, c) },
    on: () => {},
    get: () => undefined,
    effect: () => {},
  };
  const rt = apply(ctx, { dshHome: root });
  const execFor = (cwd, id = 's1') => ({ agent: { session: { header: { id, cwd } } } });
  return { rt, tools, commands, execFor };
}

// ---- finding 1: pinned notes survive a lesson-heavy digest ----------------

test('audit1: long lessons truncate, pinned note keeps its digest slice', () => {
  const { notes, store, config } = makeNotes();
  notes.add({ title: 'PINNED-MARKER keep visible', body: 'thumb drag root cause pending', pinned: true }, A);
  // Three ~900-char lessons: alone they overflow the 2400-char digest.
  for (let i = 0; i < 3; i += 1) {
    const words = Array.from({ length: 70 }, (_, j) => `topic${i}word${j}`).join(' ');
    store.recordLesson({ kind: 'lesson', text: `Lesson ${i}: ${words}` });
  }
  const digest = buildDigest(store, config, { noteDigest: notes.digestFor(A.cwd) });
  assert.ok(digest.length <= config.digestMaxChars, `digest ${digest.length} > ${config.digestMaxChars}`);
  assert.match(digest, /📌 .*PINNED-MARKER keep visible/);
  assert.match(digest, /Lessons you recorded earlier/);
  assert.match(digest, /…/); // lessons absorbed the truncation
  // At least one lesson lost its tail to truncation (order is by recency,
  // so which one varies) — the pinned note did not.
  assert.ok((digest.match(/word69/g) ?? []).length < 3);
});

test('audit1: notes block itself fits pinned lines into injectChars', () => {
  const { notes } = makeNotes({ notes: { injectChars: 220, injectMax: 10 } });
  notes.add({ title: 'Unpinned filler note with a long title', body: 'x'.repeat(300) }, A);
  notes.add({ title: 'PINNED-SMALL', body: 'y'.repeat(300), pinned: true }, A);
  const digest = notes.digestFor(A.cwd);
  assert.ok(digest.length <= 220, `notes digest ${digest.length} > 220`);
  assert.match(digest, /📌 .*PINNED-SMALL/);
});

// ---- finding 2: scope isolation for review + mutations --------------------

test('audit2: cross-workspace mutate-by-id refused; global + explicit override work', () => {
  const { notes } = makeNotes();
  const { note } = notes.add({ title: 'Project A state', body: 'only A may touch this' }, A);
  for (const mutate of [
    () => notes.done(note.id, B),
    () => notes.update(note.id, { body: 'hijacked' }, B),
    () => notes.pin(note.id, true, B),
    () => notes.remove(note.id, B),
    () => notes.markPromoted(note.id, 'lesson-x', B),
    () => notes.findMutable(note.id, B),
  ]) {
    assert.throws(mutate, /another workspace/);
  }
  assert.equal(notes.list({}, A)[0].status, 'active');
  assert.equal(notes.list({}, A)[0].body, 'only A may touch this');

  // Global notes are mutable from any workspace.
  const g = notes.add({ title: 'Global thing', body: 'shared', scope: 'global' }, A);
  assert.equal(notes.done(g.note.id, B).note.status, 'done');

  // Session notes are not reachable from another session.
  const s = notes.add({ title: 'Scratch', body: 'mine', scope: 'session' }, A);
  assert.throws(() => notes.done(s.note.id, B), /not found|another session/);

  // The explicit override is the deliberate escape hatch.
  const done = notes.done(note.id, { ...B, allowCrossWorkspace: true });
  assert.equal(done.note.status, 'done');
});

test('audit2: background review prompt contains only current-workspace + global notes', async () => {
  const { notes, store, library, config } = makeNotes();
  notes.add({ title: 'A-NOTE-MARKER', body: 'project a state' }, A);
  notes.add({ title: 'B-NOTE-MARKER', body: 'project b state' }, B);
  notes.add({ title: 'GLOBAL-NOTE-MARKER', body: 'shared state', scope: 'global' }, A);
  notes.add({ title: 'SESSION-NOTE-MARKER', body: 'scratch', scope: 'session' }, A);
  let spec = null;
  const scheduler = new ReviewScheduler(config, {
    store, library, notes,
    transcript: new TranscriptRing(),
    getChannel: () => ({
      parent: {},
      startActivation: async (s) => {
        spec = s;
        return { result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }] }), dispose: async () => {} };
      },
    }),
    getNoteCtx: () => A,
    log: () => {},
  });
  assert.equal(scheduler.start('combined'), true);
  await scheduler.running;
  const prompt = spec.prompt[0].text;
  assert.match(prompt, /A-NOTE-MARKER/);
  assert.match(prompt, /GLOBAL-NOTE-MARKER/);
  assert.doesNotMatch(prompt, /B-NOTE-MARKER/);
  assert.doesNotMatch(prompt, /SESSION-NOTE-MARKER/);
});

test('audit2: tool promote from another workspace refuses BEFORE writing a lesson', async () => {
  const { rt, tools, execFor } = applyHarness();
  const noteTool = tools.get('evolve_note');
  const added = await noteTool.execute(
    { action: 'add', title: 'A only fact', body: 'proven in project a' },
    execFor('/work/project-a'),
  );
  await assert.rejects(
    noteTool.execute({ action: 'promote', id: added.note.id }, execFor('/work/project-b', 's2')),
    /another workspace/,
  );
  assert.equal(rt.store.activeLessons().length, 0); // no lesson created/reinforced
  assert.equal(rt.notes.list({}, A).length, 1); // note still active in A
  // Deliberate override promotes successfully.
  const promoted = await noteTool.execute(
    { action: 'promote', id: added.note.id, allowCrossWorkspace: true },
    execFor('/work/project-b', 's2'),
  );
  assert.equal(promoted.note.status, 'promoted');
  assert.equal(rt.store.activeLessons().length, 1);
});

// ---- finding 3: undo exactness ---------------------------------------------

test('audit3: undo promote that deduped leaves the pre-existing lesson active', async () => {
  const { rt, tools, commands, execFor } = applyHarness();
  const noteTool = tools.get('evolve_note');
  const exec = execFor('/work/project-a');
  // Pre-existing lesson the note will near-duplicate.
  const existing = rt.store.recordLesson({
    kind: 'lesson',
    text: 'Gradle cache key must include wrapper version or builds go stale',
  });
  const added = await noteTool.execute(
    { action: 'add', title: 'Gradle cache key', body: 'must include wrapper version or builds go stale' },
    exec,
  );
  const promoted = await noteTool.execute({ action: 'promote', id: added.note.id }, exec);
  assert.equal(promoted.reinforced, true);
  assert.equal(promoted.lesson.id, existing.entry.id);

  const undone = await commands.get('evolve').handler({ rawInput: `undo ${promoted.ledgerId}` });
  assert.match(undone.text, /pre-existed the promote/);
  assert.match(undone.text, /left active/);
  // The pre-existing lesson survives; the note is active again.
  assert.equal(rt.store.activeLessons().length, 1);
  assert.equal(rt.store.activeLessons()[0].id, existing.entry.id);
  assert.equal(rt.notes.list({}, A).length, 1);
});

test('audit3: undo promote archives only the exact lesson it created', () => {
  const { notes, store, library } = makeNotes();
  const keep = store.recordLesson({ kind: 'lesson', text: 'Unrelated durable fact about deploys' });
  const { note } = notes.add({ title: 'New mature fact', body: 'verified twice in CI' }, A);
  const created = store.recordLesson({ kind: 'lesson', text: 'New mature fact: verified twice in CI' });
  const promoted = notes.markPromoted(note.id, created.entry.id, A, { lessonCreated: true });
  const msg = undoLedgerEntry(store, library, promoted.ledgerId, notes);
  assert.match(msg, /archived lesson .* created by the promote/);
  const active = store.activeLessons();
  assert.equal(active.length, 1);
  assert.equal(active[0].id, keep.entry.id);
  assert.equal(notes.list({}, A).length, 1);
});

test('audit3: undo update/pin restores prior title/body/tags/pinned from snapshot', () => {
  const { notes, store, library } = makeNotes();
  const { note } = notes.add(
    { title: 'Original title', body: 'original body', tags: ['one'] }, A,
  );
  const updated = notes.update(note.id, { title: 'Changed title', body: 'changed body', tags: ['two'] }, A);
  const msg = undoLedgerEntry(store, library, updated.ledgerId, notes);
  assert.match(msg, /Undid note-update/);
  let current = notes.list({}, A)[0];
  assert.equal(current.title, 'Original title');
  assert.equal(current.body, 'original body');
  assert.deepEqual(current.tags, ['one']);

  const pinned = notes.pin(note.id, true, A);
  assert.equal(notes.list({}, A)[0].pinned, true);
  undoLedgerEntry(store, library, pinned.ledgerId, notes);
  assert.equal(notes.list({}, A)[0].pinned, false);

  const repin = notes.pin(note.id, true, A);
  const unpinned = notes.pin(note.id, false, A);
  undoLedgerEntry(store, library, unpinned.ledgerId, notes);
  current = notes.list({}, A)[0];
  assert.equal(current.pinned, true);
  assert.ok(repin.ledgerId);
});

test('audit3: legacy update/pin ledger entries report honestly, note unchanged', () => {
  const { notes, store, library } = makeNotes();
  const { note } = notes.add({ title: 'Keep me', body: 'current body', pinned: true }, A);
  // Pre-0.4.1 entries: prevStatus only, no snapshot.
  const legacyUpdate = store.appendLedger({
    action: 'note-update', target: note.id, prevStatus: 'active', detail: '[workspace] Keep me',
  });
  const msg = undoLedgerEntry(store, library, legacyUpdate, notes);
  assert.match(msg, /Could not fully undo note-update/);
  assert.match(msg, /predates note snapshots/);
  assert.doesNotMatch(msg, /^Undid/);
  let current = notes.list({}, A)[0];
  assert.equal(current.title, 'Keep me');
  assert.equal(current.body, 'current body');
  assert.equal(current.pinned, true);

  const legacyPin = store.appendLedger({
    action: 'note-pin', target: note.id, prevStatus: 'active', detail: '[workspace] Keep me',
  });
  assert.match(undoLedgerEntry(store, library, legacyPin, notes), /Could not fully undo note-pin/);
  current = notes.list({}, A)[0];
  assert.equal(current.pinned, true);
});
