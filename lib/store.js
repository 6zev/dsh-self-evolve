// Persistent store under $DSH_HOME/self-evolve/:
//   candidates.json  pending learning candidates (deterministic queue)
//   lessons.json     bounded lessons/errors/rules/preferences
//   ledger.jsonl     append-only audit log; every mutation undoable
//   backups/<sha>    content-addressed snapshots for undo
//   archive/         archived skills (moved, never deleted)
//   staging/         draft-mode skills awaiting approval
//   state.json       enabled override, turn counter, sequence counts, usage
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { homedir } from 'node:os';
import { similarity, findSecret, capText } from './text.js';

export function resolveDshHome(config = {}, env = process.env) {
  if (config.dshHome) return path.resolve(config.dshHome);
  const fromEnv = env.DSH_HOME;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(homedir(), '.dsh');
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

let counter = 0;
export function newId(prefix) {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}${counter.toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

/** Hermes routing: preference = who the user is (USER.md there);
 * error/lesson/rule = environment + how to work (MEMORY.md there). */
export function lessonTarget(kind) {
  return kind === 'preference' ? 'user' : 'memory';
}

export class ConsolidationRequired extends Error {
  constructor(target, usage, limit, entries) {
    super(
      `Lesson store "${target}" is at ${usage}/${limit} chars. Consolidate before adding: `
      + 'merge overlapping entries with evolve_lesson action=consolidate (ids + merged text), '
      + 'replace one with action=replace, or archive stale ones. Current entries are in .entries.',
    );
    this.name = 'ConsolidationRequired';
    this.code = 'consolidation_required';
    this.target = target;
    this.usage = usage;
    this.limit = limit;
    this.entries = entries;
  }
}

export class Store {
  constructor(config, env = process.env) {
    this.config = config;
    this.dshHome = resolveDshHome(config, env);
    this.dataDir = config.dataDir ? path.resolve(config.dataDir) : path.join(this.dshHome, 'self-evolve');
    // Host discovery scans exactly one level: $DSH_HOME/skills/<name>/SKILL.md
    // (verified in dsh skill-filesystem discover.ts), so evolved skills live
    // directly there with provenance frontmatter, not in a nested subdir.
    this.skillsRoot = config.skillsRoot ? path.resolve(config.skillsRoot) : path.join(this.dshHome, 'skills');
    this.candidatesFile = path.join(this.dataDir, 'candidates.json');
    this.lessonsFile = path.join(this.dataDir, 'lessons.json');
    this.ledgerFile = path.join(this.dataDir, 'ledger.jsonl');
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.backupsDir = path.join(this.dataDir, 'backups');
    this.archiveDir = path.join(this.dataDir, 'archive');
    this.stagingDir = path.join(this.dataDir, 'staging');
  }

  // ---- state -------------------------------------------------------------
  state() {
    return readJson(this.stateFile, {
      enabledOverride: undefined,
      turnCounter: 0,
      sequenceCounts: {},
      skillUsage: {}, // name -> { uses, lastUsedAt, pinned, stale }
    });
  }

  saveState(state) {
    writeJsonAtomic(this.stateFile, state);
  }

  bumpTurn() {
    const state = this.state();
    state.turnCounter = (state.turnCounter ?? 0) + 1;
    this.saveState(state);
    return state.turnCounter;
  }

  // ---- candidates ----------------------------------------------------------
  candidates() {
    const list = readJson(this.candidatesFile, []);
    return Array.isArray(list) ? list : [];
  }

  saveCandidates(list) {
    writeJsonAtomic(this.candidatesFile, list.slice(-this.config.maxCandidates));
  }

  /** Add candidates, deduping near-identical pending ones. Returns added. */
  addCandidates(incoming, sessionId) {
    const pending = this.candidates();
    const turn = this.state().turnCounter ?? 0;
    const added = [];
    for (const cand of incoming) {
      const dup = pending.some(
        (p) => p.status === 'pending' && p.kind === cand.kind &&
          similarity(`${p.summary} ${p.evidence}`, `${cand.summary} ${cand.evidence}`) >= 0.6,
      );
      if (dup) continue;
      const entry = {
        id: newId('cand'),
        kind: cand.kind,
        summary: cand.summary,
        evidence: cand.evidence ?? '',
        sessionId: sessionId ?? null,
        createdAt: new Date().toISOString(),
        createdTurn: turn,
        status: 'pending',
      };
      pending.push(entry);
      added.push(entry);
    }
    if (added.length) this.saveCandidates(pending);
    return added;
  }

  pendingCandidates() {
    return this.candidates().filter((c) => c.status === 'pending');
  }

  resolveCandidate(id, resolution) {
    const list = this.candidates();
    const entry = list.find((c) => c.id === id);
    if (!entry) return undefined;
    entry.status = resolution; // 'done' | 'dismissed'
    entry.resolvedAt = new Date().toISOString();
    this.saveCandidates(list);
    return entry;
  }

  // ---- lessons -------------------------------------------------------------
  lessons() {
    const list = readJson(this.lessonsFile, []);
    return Array.isArray(list) ? list : [];
  }

  saveLessons(list) {
    writeJsonAtomic(this.lessonsFile, list);
  }

  /**
   * Record a lesson/error/rule/preference. Near-duplicates reinforce the
   * existing entry (count + timestamp) instead of piling up copies.
   */
  recordLesson({ kind, text, candidateId }) {
    const clean = capText(String(text ?? '').trim(), 1000, 'lesson text');
    if (!clean) throw new Error('lesson text is empty');
    const secret = findSecret(clean);
    if (secret) throw new Error('Refusing to store a lesson that looks like it contains a credential.');
    const list = this.lessons();
    const existing = list.find(
      (l) => l.status === 'active' && l.kind === kind && similarity(l.text, clean) >= 0.6,
    );
    let entry;
    let reinforced = false;
    if (existing) {
      existing.reinforcements = (existing.reinforcements ?? 1) + 1;
      existing.updatedAt = new Date().toISOString();
      entry = existing;
      reinforced = true;
    } else {
      // Bounded store (Hermes): refuse WITH the inventory so the model
      // consolidates, instead of silently evicting someone's lesson.
      const target = lessonTarget(kind);
      const limit = target === 'user' ? this.config.userCharLimit : this.config.memoryCharLimit;
      const usage = this.lessonUsage(target, list);
      if (usage + clean.length > limit) {
        throw new ConsolidationRequired(
          target, usage, limit,
          list.filter((l) => l.status === 'active' && lessonTarget(l.kind) === target)
            .map((l) => ({ id: l.id, kind: l.kind, text: l.text, reinforcements: l.reinforcements ?? 1 })),
        );
      }
      entry = {
        id: newId('lesson'),
        kind,
        text: clean,
        reinforcements: 1,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      list.push(entry);
      // Bounded store: archive (never delete) the least-reinforced oldest.
      const active = list.filter((l) => l.status === 'active');
      if (active.length > this.config.maxLessons) {
        const victim = [...active].sort(
          (a, b) => (a.reinforcements - b.reinforcements) || String(a.updatedAt).localeCompare(String(b.updatedAt)),
        )[0];
        if (victim && victim.id !== entry.id) victim.status = 'archived';
      }
    }
    this.saveLessons(list);
    const ledgerId = this.appendLedger({
      action: reinforced ? 'lesson-reinforce' : 'lesson-record',
      target: entry.id,
      detail: `${kind}: ${clean.slice(0, 120)}`,
    });
    if (candidateId) this.resolveCandidate(candidateId, 'done');
    return { entry, reinforced, ledgerId };
  }

  lessonUsage(target, list = this.lessons()) {
    return list
      .filter((l) => l.status === 'active' && lessonTarget(l.kind) === target)
      .reduce((sum, l) => sum + String(l.text ?? '').length, 0);
  }

  /** Replace one lesson's text in place (Hermes memory replace). */
  replaceLesson(id, text) {
    const clean = capText(String(text ?? '').trim(), 1000, 'lesson text');
    if (!clean) throw new Error('lesson text is empty');
    if (findSecret(clean)) throw new Error('Refusing to store a lesson that looks like it contains a credential.');
    const list = this.lessons();
    const entry = list.find((l) => l.id === id);
    if (!entry) throw new Error(`lesson not found: ${id}`);
    entry.text = clean;
    entry.status = 'active';
    entry.updatedAt = new Date().toISOString();
    this.saveLessons(list);
    const ledgerId = this.appendLedger({ action: 'lesson-replace', target: id, detail: clean.slice(0, 120) });
    return { entry, ledgerId };
  }

  /** Merge several lessons into one (the consolidation escape hatch). */
  consolidateLessons(ids, text, kind) {
    const wanted = [...new Set(Array.isArray(ids) ? ids : [])];
    if (wanted.length < 2) throw new Error('consolidate needs at least 2 lesson ids');
    const clean = capText(String(text ?? '').trim(), 1000, 'lesson text');
    if (!clean) throw new Error('lesson text is empty');
    if (findSecret(clean)) throw new Error('Refusing to store a lesson that looks like it contains a credential.');
    const list = this.lessons();
    const sources = wanted.map((id) => list.find((l) => l.id === id));
    if (sources.some((l) => !l)) throw new Error('consolidate: unknown lesson id');
    const entry = {
      id: newId('lesson'),
      kind: kind ?? sources[0].kind,
      text: clean,
      reinforcements: sources.reduce((sum, l) => sum + (l.reinforcements ?? 1), 0),
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      consolidatedFrom: wanted,
    };
    for (const source of sources) source.status = 'archived';
    list.push(entry);
    this.saveLessons(list);
    const ledgerId = this.appendLedger({
      action: 'lesson-consolidate', target: entry.id,
      detail: `${wanted.length} lessons -> ${clean.slice(0, 100)}`,
    });
    return { entry, ledgerId };
  }

  /** Keyword search over lessons (Hermes session_search analogue, local). */
  searchLessons(query, limit = 10) {
    const q = String(query ?? '').trim();
    if (!q) throw new Error('search query is empty');
    return this.activeLessons()
      .map((l) => ({ lesson: l, score: similarity(q, l.text) }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((r) => ({ ...r.lesson, score: Number(r.score.toFixed(2)) }));
  }

  archiveLesson(id) {
    const list = this.lessons();
    const entry = list.find((l) => l.id === id);
    if (!entry) throw new Error(`lesson not found: ${id}`);
    entry.status = 'archived';
    entry.updatedAt = new Date().toISOString();
    this.saveLessons(list);
    const ledgerId = this.appendLedger({ action: 'lesson-archive', target: id, detail: entry.text.slice(0, 120) });
    return { entry, ledgerId };
  }

  activeLessons() {
    return this.lessons().filter((l) => l.status === 'active');
  }

  // ---- ledger + backups ------------------------------------------------------
  appendLedger(entry) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const record = { id: newId('led'), at: new Date().toISOString(), ...entry };
    fs.appendFileSync(this.ledgerFile, `${JSON.stringify(record)}\n`);
    return record.id;
  }

  ledger(limit = 50) {
    let raw;
    try {
      raw = fs.readFileSync(this.ledgerFile, 'utf8');
    } catch {
      return [];
    }
    const lines = raw.trim().split('\n').filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try { parsed.push(JSON.parse(line)); } catch { /* skip torn line */ }
    }
    return parsed.slice(-limit);
  }

  /** Snapshot file content (or absence) so a mutation can be undone. */
  backupFile(file) {
    let content = null;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch { /* absent */ }
    if (content === null) return { file, sha: null };
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    fs.mkdirSync(this.backupsDir, { recursive: true });
    const dest = path.join(this.backupsDir, sha);
    if (!fs.existsSync(dest)) fs.writeFileSync(dest, content);
    return { file, sha };
  }

  restoreBackup({ file, sha }) {
    if (sha === null) {
      fs.rmSync(file, { force: true });
      // Remove the now-empty skill dir if we created it.
      try { fs.rmdirSync(path.dirname(file)); } catch { /* not empty / gone */ }
      return;
    }
    const content = fs.readFileSync(path.join(this.backupsDir, sha), 'utf8');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}
