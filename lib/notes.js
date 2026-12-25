// Working notes (0.4.0) — the third memory tier.
//
//   note   = working state: in-progress task state, a hypothesis being
//            tested, measured numbers, "file X is where to fix", a pending
//            user decision. Task-specific, may be wrong, dies when done.
//   lesson = durable preference/error/rule (bounded store, store.js).
//   skill  = reusable procedure (skills.js).
//
// Notes are raw material: the background review (or the agent itself, via
// action=promote) graduates mature notes into lessons/skills, then the
// note is archived. Storage: $DSH_HOME/self-evolve/notes/notes.json,
// atomic writes like the other stores. Session-scoped notes live ONLY in
// memory, keyed by session id — they die with the session and are never
// injected into a later one.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { newId } from './store.js';
import { similarity, findSecret, capText } from './text.js';

export const NOTE_SCOPES = new Set(['workspace', 'global', 'session']);
export const MAX_TITLE_CHARS = 200;

/** Stable workspace key from the session cwd (path recorded alongside). */
export function workspaceIdFor(cwd) {
  const clean = String(cwd ?? '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(path.resolve(clean)).digest('hex').slice(0, 16);
}

export class NoteCapReached extends Error {
  constructor(scope, active) {
    super(
      `Active ${scope} notes are at the cap (${active.length}). `
      + 'Finish (action=done), delete, or consolidate old notes before adding more. '
      + 'Current active notes are in .entries.',
    );
    this.name = 'NoteCapReached';
    this.code = 'note_cap_reached';
    this.scope = scope;
    this.entries = active.map((n) => ({ id: n.id, title: n.title, pinned: Boolean(n.pinned), updatedAt: n.updatedAt }));
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const byPinThenRecent = (a, b) =>
  (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
  || String(b.updatedAt).localeCompare(String(a.updatedAt))
  || String(b.createdAt).localeCompare(String(a.createdAt));

/** Pin-first, most-recent-first; insertion order breaks same-ms ties. */
function sortNotes(notes) {
  return notes
    .map((note, i) => ({ note, i }))
    .sort((x, y) => byPinThenRecent(x.note, y.note) || (y.i - x.i))
    .map(({ note }) => note);
}

export class NoteStore {
  /**
   * @param store main Store (dataDir + ledger)
   * @param config normalized config (config.notes)
   */
  constructor(store, config) {
    this.store = store;
    this.config = config;
    this.notesDir = path.join(store.dataDir, 'notes');
    this.notesFile = path.join(this.notesDir, 'notes.json');
    this.sessionNotes = new Map(); // sessionId -> note[] (never persisted)
  }

  get enabled() {
    return this.config.notes?.enabled !== false;
  }

  assertEnabled() {
    if (!this.enabled) throw new Error('Working notes are disabled (notes.enabled=false).');
  }

  // ---- persistence ---------------------------------------------------------
  /** Persisted notes (workspace + global). Lazy sweep: done notes older
   * than notes.archiveDoneDays become archived on load. */
  all(now = Date.now()) {
    const list = readJson(this.notesFile, []);
    const notes = Array.isArray(list) ? list : [];
    const cutoff = now - (this.config.notes?.archiveDoneDays ?? 7) * 86400000;
    let swept = 0;
    for (const note of notes) {
      if (note.status === 'done' && note.doneAt && Date.parse(note.doneAt) < cutoff) {
        note.status = 'archived';
        note.archivedAt = new Date(now).toISOString();
        swept += 1;
      }
    }
    if (swept) this.save(notes);
    return notes;
  }

  save(list) {
    writeJsonAtomic(this.notesFile, list);
  }

  sessionList(sessionId) {
    const key = String(sessionId ?? 'unknown');
    if (!this.sessionNotes.has(key)) this.sessionNotes.set(key, []);
    return this.sessionNotes.get(key);
  }

  // ---- validation ------------------------------------------------------------
  cleanFields({ title, body, tags }) {
    const cleanTitle = capText(String(title ?? '').trim(), MAX_TITLE_CHARS, 'note title');
    if (!cleanTitle) throw new Error('note title is empty');
    const cleanBody = capText(
      String(body ?? '').trim(),
      this.config.notes?.maxBodyChars ?? 4000,
      'note body',
    );
    const cleanTags = (Array.isArray(tags) ? tags : [])
      .map((t) => String(t).trim().toLowerCase().slice(0, 40))
      .filter(Boolean)
      .slice(0, 8);
    if (findSecret(`${cleanTitle}\n${cleanBody}\n${cleanTags.join(' ')}`)) {
      throw new Error('Refusing to store a note that looks like it contains a credential.');
    }
    return { title: cleanTitle, body: cleanBody, tags: cleanTags };
  }

  // ---- CRUD ------------------------------------------------------------------
  /**
   * Add a note. ctx: { cwd, sessionId } resolves workspace/session scope.
   * Returns { note, warning?, ledgerId } — near-identical titles warn
   * (dedup) but still save; the cap refuses WITH the inventory.
   */
  add({ title, body, scope = 'workspace', tags, pinned = false } = {}, ctx = {}) {
    this.assertEnabled();
    if (!NOTE_SCOPES.has(scope)) throw new Error(`scope must be workspace|global|session, got "${scope}"`);
    const fields = this.cleanFields({ title, body, tags });
    const now = new Date().toISOString();
    const note = {
      id: newId('note'),
      ...fields,
      scope,
      pinned: Boolean(pinned),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    if (scope === 'workspace') {
      note.workspaceId = workspaceIdFor(ctx.cwd);
      note.workspacePath = ctx.cwd ? path.resolve(String(ctx.cwd)) : null;
      if (!note.workspaceId) {
        throw new Error('workspace-scoped note needs a session cwd; use scope=global if there is no workspace.');
      }
    }
    if (scope === 'session') {
      note.sessionId = String(ctx.sessionId ?? 'unknown');
      const list = this.sessionList(note.sessionId);
      const warning = this.dedupWarning(list, note);
      list.push(note);
      return { note, ...(warning ? { warning } : {}) };
    }
    const list = this.all();
    const bucket = list.filter((n) => n.status === 'active' && this.sameBucket(n, note));
    const cap = this.config.notes?.maxActivePerWorkspace ?? 50;
    if (bucket.length >= cap) throw new NoteCapReached(scope, sortNotes(bucket));
    const warning = this.dedupWarning(bucket, note);
    list.push(note);
    this.save(list);
    const ledgerId = this.store.appendLedger({
      action: 'note-add', target: note.id,
      detail: `[${scope}] ${note.title.slice(0, 120)}`,
    });
    return { note, ledgerId, ...(warning ? { warning } : {}) };
  }

  sameBucket(a, b) {
    if (a.scope !== b.scope) return false;
    return a.scope !== 'workspace' || a.workspaceId === b.workspaceId;
  }

  dedupWarning(bucket, note) {
    const dup = bucket.find((n) => n.status === 'active' && similarity(n.title, note.title) >= 0.6);
    return dup
      ? `Near-identical active note exists: ${dup.id} "${dup.title}" — consider update/done on that one instead of piling up.`
      : undefined;
  }

  /** Find a note by id across persisted + this session's notes. */
  find(id, ctx = {}) {
    const persisted = this.all().find((n) => n.id === id);
    if (persisted) return { note: persisted, persisted: true };
    const session = this.sessionList(ctx.sessionId).find((n) => n.id === id);
    if (session) return { note: session, persisted: false };
    return undefined;
  }

  /** Mutate one note in place, persist if needed, ledger the action. */
  mutate(id, ctx, action, apply) {
    this.assertEnabled();
    const found = this.find(id, ctx);
    if (!found) throw new Error(`note not found: ${id}`);
    const prevStatus = found.note.status;
    const extra = apply(found.note) ?? {};
    found.note.updatedAt = new Date().toISOString();
    let ledgerId;
    if (found.persisted) {
      const list = this.all();
      const entry = list.find((n) => n.id === id);
      Object.assign(entry, found.note);
      this.save(list);
      ledgerId = this.store.appendLedger({
        action, target: id, prevStatus,
        detail: `[${found.note.scope}] ${found.note.title.slice(0, 120)}`,
        ...extra.ledger,
      });
    }
    return { note: found.note, ...(ledgerId ? { ledgerId } : {}), ...extra.result };
  }

  update(id, { title, body, tags } = {}, ctx = {}) {
    return this.mutate(id, ctx, 'note-update', (note) => {
      const fields = this.cleanFields({
        title: title ?? note.title,
        body: body ?? note.body,
        tags: tags ?? note.tags,
      });
      Object.assign(note, fields);
    });
  }

  done(id, ctx = {}) {
    return this.mutate(id, ctx, 'note-done', (note) => {
      note.status = 'done';
      note.doneAt = new Date().toISOString();
    });
  }

  /** Delete = archive immediately (never hard-delete; undoable via ledger). */
  remove(id, ctx = {}) {
    return this.mutate(id, ctx, 'note-delete', (note) => {
      note.status = 'archived';
      note.archivedAt = new Date().toISOString();
    });
  }

  pin(id, pinned, ctx = {}) {
    return this.mutate(id, ctx, pinned ? 'note-pin' : 'note-unpin', (note) => {
      note.pinned = Boolean(pinned);
    });
  }

  /** Mark promoted after the lesson write succeeded (index.js does that). */
  markPromoted(id, lessonId, ctx = {}) {
    return this.mutate(id, ctx, 'note-promote', (note) => {
      note.status = 'promoted';
      note.doneAt = new Date().toISOString();
      note.promotedTo = lessonId;
      return { ledger: { lessonId }, result: { lessonId } };
    });
  }

  /** Undo helper: restore a note's status (used by /evolve undo). */
  restoreStatus(id, status) {
    const list = this.all();
    const note = list.find((n) => n.id === id);
    if (!note) return false;
    note.status = status;
    if (status === 'active') { delete note.doneAt; delete note.archivedAt; delete note.promotedTo; }
    note.updatedAt = new Date().toISOString();
    this.save(list);
    return true;
  }

  // ---- queries ---------------------------------------------------------------
  /**
   * List notes. scope omitted = workspace (ctx.cwd) + global + session;
   * a given scope narrows. includeDone adds done/promoted (not archived).
   */
  list({ scope, includeDone = false } = {}, ctx = {}) {
    if (!this.enabled) return [];
    const wanted = (n) => includeDone ? n.status !== 'archived' : n.status === 'active';
    let notes = this.all().filter(wanted);
    if (scope === 'workspace') {
      const wid = workspaceIdFor(ctx.cwd);
      notes = notes.filter((n) => n.scope === 'workspace' && n.workspaceId === wid);
    } else if (scope === 'global') {
      notes = notes.filter((n) => n.scope === 'global');
    } else if (scope === 'session') {
      notes = this.sessionList(ctx.sessionId).filter(wanted);
    } else {
      const wid = workspaceIdFor(ctx.cwd);
      notes = notes.filter((n) => n.scope === 'global' || (n.scope === 'workspace' && n.workspaceId === wid));
      notes = [...notes, ...this.sessionList(ctx.sessionId).filter(wanted)];
    }
    return sortNotes(notes);
  }

  search(query, ctx = {}, limit = 10) {
    const q = String(query ?? '').trim();
    if (!q) throw new Error('search query is empty');
    return this.list({}, ctx)
      .map((n) => ({ note: n, score: similarity(q, `${n.title} ${n.body} ${(n.tags ?? []).join(' ')}`) }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((r) => ({ ...r.note, score: Number(r.score.toFixed(2)) }));
  }

  counts(ctx = {}) {
    const persisted = this.all();
    const wid = workspaceIdFor(ctx.cwd);
    const active = (pred) => persisted.filter((n) => n.status === 'active' && pred(n)).length;
    return {
      workspace: active((n) => n.scope === 'workspace' && n.workspaceId === wid),
      workspaceTotal: active((n) => n.scope === 'workspace'),
      global: active((n) => n.scope === 'global'),
      session: this.sessionList(ctx.sessionId).filter((n) => n.status === 'active').length,
      done: persisted.filter((n) => n.status === 'done' || n.status === 'promoted').length,
    };
  }

  /**
   * Compact injection digest: pinned first, then recent active notes for
   * THIS workspace + global — title + first body line only, capped by
   * notes.injectMax / notes.injectChars. Session notes never inject.
   */
  digestFor(cwd) {
    if (!this.enabled) return '';
    const wid = workspaceIdFor(cwd);
    const notes = sortNotes(this.all()
      .filter((n) => n.status === 'active'
        && (n.scope === 'global' || (n.scope === 'workspace' && n.workspaceId === wid))))
      .slice(0, this.config.notes?.injectMax ?? 10);
    if (!notes.length) return '';
    const lines = notes.map((n) => {
      const first = String(n.body ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';
      const head = `- ${n.pinned ? '📌 ' : ''}[${n.scope}] ${n.title} (${n.id})`;
      return first ? `${head} — ${first.slice(0, 160)}` : head;
    });
    let text = `Working notes (your own, task state — full text via evolve_note list/search; done/promote when finished):\n${lines.join('\n')}`;
    const cap = this.config.notes?.injectChars ?? 1200;
    if (text.length > cap) text = `${text.slice(0, cap)}…`;
    return text;
  }
}
