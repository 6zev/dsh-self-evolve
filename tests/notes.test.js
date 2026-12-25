import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnv } from './helpers.js';
import { NoteStore, NoteCapReached, workspaceIdFor } from '../lib/notes.js';
import { apply } from '../lib/index.js';
import { buildReviewPrompt } from '../lib/prompt.js';
import { undoLedgerEntry } from '../lib/skills.js';

function makeNotes(overrides = {}) {
  const env = makeEnv(overrides);
  return { ...env, notes: new NoteStore(env.store, env.config) };
}
const A = { cwd: '/work/project-a', sessionId: 's1' };
const B = { cwd: '/work/project-b', sessionId: 's2' };

test('notes: CRUD + scope isolation (workspace A not injected/listed in B)', () => {
  const { notes } = makeNotes();
  const added = notes.add({ title: 'Fix thumb drag', body: 'edit mode thumb lags\ncheck scroll handler', tags: ['GitNote'] }, A);
  assert.ok(added.note.id.startsWith('note-'));
  assert.equal(added.note.scope, 'workspace');
  assert.equal(added.note.workspaceId, workspaceIdFor(A.cwd));
  assert.equal(added.note.workspacePath, '/work/project-a');
  assert.deepEqual(added.note.tags, ['gitnote']);
  assert.ok(added.ledgerId);
  notes.add({ title: 'Global reminder', body: 'rotate keys monthly', scope: 'global' }, A);

  assert.equal(notes.list({}, A).length, 2);
  const inB = notes.list({}, B);
  assert.equal(inB.length, 1); // global only
  assert.equal(inB[0].title, 'Global reminder');
  assert.match(notes.digestFor(A.cwd), /Fix thumb drag/);
  assert.doesNotMatch(notes.digestFor(B.cwd), /Fix thumb drag/);
  assert.match(notes.digestFor(B.cwd), /Global reminder/);

  const updated = notes.update(added.note.id, { body: 'root cause: gesture arena' }, A);
  assert.equal(updated.note.body, 'root cause: gesture arena');
  assert.equal(notes.search('gesture arena', A).length, 1);
  assert.equal(notes.search('gesture arena', B).length, 0);

  const done = notes.done(added.note.id, A);
  assert.equal(done.note.status, 'done');
  assert.equal(notes.list({}, A).length, 1);
  assert.equal(notes.list({ includeDone: true }, A).length, 2);
  const removed = notes.remove(inB[0].id, B);
  assert.equal(removed.note.status, 'archived');
  assert.equal(notes.list({ includeDone: true }, A).length, 1);
});

test('notes: session scope lives in memory only, never injected/persisted', () => {
  const { notes, store, config } = makeNotes();
  const added = notes.add({ title: 'Scratch hypothesis', body: 'maybe cache', scope: 'session' }, A);
  assert.equal(added.ledgerId, undefined);
  assert.equal(notes.list({ scope: 'session' }, A).length, 1);
  assert.equal(notes.list({ scope: 'session' }, B).length, 0);
  assert.doesNotMatch(notes.digestFor(A.cwd), /Scratch hypothesis/);
  // A fresh store over the same data dir (new session) sees nothing.
  const fresh = new NoteStore(store, config);
  assert.equal(fresh.list({ scope: 'session' }, A).length, 0);
  assert.equal(fresh.all().length, 0);
});

test('notes: caps refuse with inventory; body/title caps; dedup warning', () => {
  const { notes } = makeNotes({ notes: { maxActivePerWorkspace: 2, maxBodyChars: 50 } });
  notes.add({ title: 'First task state', body: 'x' }, A);
  const dup = notes.add({ title: 'First task state again', body: 'y' }, A);
  assert.match(dup.warning, /Near-identical/);
  assert.throws(
    () => notes.add({ title: 'Third', body: 'z' }, A),
    (e) => e instanceof NoteCapReached && e.entries.length === 2,
  );
  // Other workspace has its own bucket.
  notes.add({ title: 'Third', body: 'z' }, B);
  assert.throws(() => notes.add({ title: 'Long', body: 'x'.repeat(51) }, B), /too long/);
  assert.throws(() => notes.add({ title: '  ', body: 'x' }, B), /title is empty/);
  // Done frees a slot.
  const first = notes.list({}, A)[0];
  notes.done(first.id, A);
  notes.add({ title: 'Now fits', body: 'ok' }, A);
});

test('notes: done -> archived lazy sweep after archiveDoneDays', () => {
  const { notes } = makeNotes({ notes: { archiveDoneDays: 7 } });
  const { note } = notes.add({ title: 'Old finished thing', body: 'done long ago' }, A);
  notes.done(note.id, A);
  // Backdate doneAt in the file, then load: sweep archives it.
  const list = JSON.parse(fs.readFileSync(notes.notesFile, 'utf8'));
  list[0].doneAt = new Date(Date.now() - 8 * 86400000).toISOString();
  fs.writeFileSync(notes.notesFile, JSON.stringify(list));
  assert.equal(notes.all()[0].status, 'archived');
  assert.equal(notes.list({ includeDone: true }, A).length, 0);
});

test('notes: pin ordering + digest caps (count and chars)', () => {
  const { notes } = makeNotes({ notes: { injectMax: 2, injectChars: 400 } });
  notes.add({ title: 'Recent unpinned', body: 'a'.repeat(200) }, A);
  notes.add({ title: 'Older pinned', body: 'keep visible', pinned: true }, A);
  notes.add({ title: 'Newest unpinned', body: 'fresh' }, A);
  const digest = notes.digestFor(A.cwd);
  assert.ok(digest.length <= 401);
  const lines = digest.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /📌 .*Older pinned/);
  // Unpin -> no pin marker; touching a note makes it most recent.
  const pinned = notes.list({}, A).find((n) => n.pinned);
  notes.pin(pinned.id, false, A);
  assert.doesNotMatch(notes.digestFor(A.cwd), /📌/);
  const newest = notes.list({}, A).find((n) => n.title === 'Newest unpinned');
  notes.update(newest.id, { body: 'fresh, updated' }, A);
  assert.match(notes.digestFor(A.cwd).split('\n')[1], /Newest unpinned/);
});

test('notes: secret rejection + config off', () => {
  const { notes } = makeNotes();
  assert.throws(
    () => notes.add({ title: 'Key', body: 'api_key=supersecretvalue123' }, A),
    /credential/,
  );
  const off = makeNotes({ notes: { enabled: false } });
  assert.throws(() => off.notes.add({ title: 'x', body: 'y' }, A), /disabled/);
  assert.equal(off.notes.list({}, A).length, 0);
  assert.equal(off.notes.digestFor(A.cwd), '');
});

test('notes: promote -> lesson + note promoted; undo restores both', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-self-evolve-notes-'));
  const tools = new Map();
  const commands = new Map();
  const contexts = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (t) => tools.set(t.name, t) },
    commands: { register: (c) => commands.set(c.name, c) },
    on: () => {},
    get: (name) => (name === 'systemPrompt' ? ctx.systemPrompt : undefined),
    inject: (deps, fn) => fn({ systemPrompt: ctx.systemPrompt }),
    systemPrompt: { section: () => {}, context: (c) => contexts.push(c) },
    effect: () => {},
  };
  const rt = apply(ctx, { dshHome: root });
  const exec = { agent: { session: { header: { id: 's1', cwd: '/work/project-a' } } } };
  const noteTool = tools.get('evolve_note');
  const added = await noteTool.execute(
    { action: 'add', title: 'CI cache quirk', body: 'Gradle cache key must include wrapper version or builds go stale' },
    exec,
  );
  // Digest injection for this workspace, not another.
  assert.match(contexts[0].text({ session: { header: { cwd: '/work/project-a' } } }), /CI cache quirk/);
  assert.doesNotMatch(contexts[0].text({ session: { header: { cwd: '/work/project-b' } } }), /CI cache quirk/);

  const promoted = await noteTool.execute(
    { action: 'promote', id: added.note.id, kind: 'error' },
    exec,
  );
  assert.equal(promoted.note.status, 'promoted');
  assert.equal(rt.store.activeLessons().length, 1);
  assert.match(rt.store.activeLessons()[0].text, /Gradle cache key/);
  assert.equal(rt.notes.list({}, { cwd: '/work/project-a' }).length, 0);

  // /evolve notes + status counts; undo the promotion.
  const evolve = commands.get('evolve');
  assert.match((await evolve.handler({ rawInput: 'notes' })).text, /promoted/);
  assert.match((await evolve.handler({ rawInput: 'status' })).text, /notes active: workspace=0/);
  const undone = await evolve.handler({ rawInput: `undo ${promoted.ledgerId}` });
  assert.match(undone.text, /Undid note-promote/);
  assert.equal(rt.notes.list({}, { cwd: '/work/project-a' }).length, 1);
  assert.equal(rt.store.activeLessons().length, 0);

  // /evolve note done <id>
  const doneRes = await evolve.handler({ rawInput: `note done ${added.note.id}` });
  assert.match(doneRes.text, /Note done/);
});

test('notes: review prompt carries active notes + promote guidance', () => {
  const prompt = buildReviewPrompt({
    transcript: 'user: hi', skills: [], lessons: [], candidates: [],
    notes: [{ id: 'note-1', scope: 'workspace', pinned: true, title: 'Mature fact', body: 'proven twice' }],
  });
  assert.match(prompt, /WORKING NOTES \(evolve_note\)/);
  assert.match(prompt, /note-1 \[workspace\] 📌 Mature fact — proven twice/);
  assert.match(prompt, /evolve_note action=promote/);
});

test('notes: undo note-add archives; undo note-done reactivates', () => {
  const { notes, store, library } = makeNotes();
  const added = notes.add({ title: 'Undo me', body: 'x' }, A);
  undoLedgerEntry(store, library, added.ledgerId, notes);
  assert.equal(notes.list({ includeDone: true }, A).length, 0);
  const second = notes.add({ title: 'Finish me', body: 'y' }, A);
  const done = notes.done(second.note.id, A);
  undoLedgerEntry(store, library, done.ledgerId, notes);
  assert.equal(notes.list({}, A).length, 1);
  assert.equal(notes.list({}, A)[0].status, 'active');
});
