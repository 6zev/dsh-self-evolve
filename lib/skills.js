// Skill writing: ordinary DSH SKILL.md files at $DSH_HOME/skills/<name>/.
// Only skills carrying our provenance frontmatter are mutable; hand-written
// skills are never touched. Archive moves, never deletes.
import fs from 'node:fs';
import path from 'node:path';
import { slugify, similarity, findSecret, capText, SKILL_NAME_RE } from './text.js';

export const PROVENANCE = 'dsh-self-evolve';
const MAX_BODY = 12000;
const MAX_DESCRIPTION = 300;

function yamlString(value) {
  return JSON.stringify(String(value ?? ''));
}

export function renderSkill({ name, description, whenToUse, procedure, pitfalls, verification, body, createdAt, updatedAt }) {
  const sections = body && body.trim()
    ? body.trim()
    : [
        '## When to Use',
        whenToUse?.trim() || description,
        '',
        '## Procedure',
        procedure?.trim() || '(fill in the steps)',
        '',
        '## Pitfalls',
        pitfalls?.trim() || '(known failure modes and how to avoid them)',
        '',
        '## Verification',
        verification?.trim() || '(how to confirm it worked)',
      ].join('\n');
  return [
    '---',
    `name: ${name}`,
    `description: ${yamlString(description)}`,
    'metadata:',
    `  createdBy: ${PROVENANCE}`,
    `  createdAt: ${yamlString(createdAt)}`,
    `  updatedAt: ${yamlString(updatedAt)}`,
    '---',
    '',
    `# ${name}`,
    '',
    sections,
    '',
  ].join('\n');
}

/** Minimal frontmatter reader for the fields we (and the host) care about. */
export function parseSkill(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(content ?? ''));
  if (!match) return undefined;
  const fm = match[1];
  const field = (key) => {
    const m = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(fm);
    if (!m) return undefined;
    const raw = m[1].trim();
    try { return JSON.parse(raw); } catch { return raw; }
  };
  const createdBy = /^\s+createdBy:\s*(.+)$/m.exec(fm)?.[1]?.trim();
  const metaField = (key) => {
    const m = new RegExp(`^\\s+${key}:\\s*(.+)$`, 'm').exec(fm);
    if (!m) return undefined;
    try { return JSON.parse(m[1].trim()); } catch { return m[1].trim(); }
  };
  return {
    name: field('name'),
    description: field('description'),
    createdBy,
    createdAt: metaField('createdAt'),
    body: String(content).slice(match[0].length),
  };
}

export class SkillLibrary {
  constructor(store, config) {
    this.store = store;
    this.config = config;
  }

  skillDir(name, { staging = false } = {}) {
    return path.join(staging ? this.store.stagingDir : this.store.skillsRoot, name);
  }

  skillFile(name, opts) {
    return path.join(this.skillDir(name, opts), 'SKILL.md');
  }

  read(name, opts) {
    try {
      const content = fs.readFileSync(this.skillFile(name, opts), 'utf8');
      return { name, content, parsed: parseSkill(content) };
    } catch {
      return undefined;
    }
  }

  /** All skills in the host root, ours and hand-written. */
  list() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.store.skillsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.system') continue;
      const found = this.read(entry.name);
      if (!found?.parsed?.name) continue;
      out.push({
        name: found.parsed.name,
        description: found.parsed.description ?? '',
        ours: found.parsed.createdBy === PROVENANCE,
        createdAt: found.parsed.createdAt,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  listStaging() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.store.stagingDir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  }

  assertOurs(name) {
    const found = this.read(name);
    if (!found) throw new Error(`skill not found: ${name}`);
    if (found.parsed?.createdBy !== PROVENANCE) {
      throw new Error(`Refusing to modify hand-written skill "${name}" (no ${PROVENANCE} provenance). Create a new skill instead.`);
    }
    return found;
  }

  hygiene({ name, description, body }) {
    if (!SKILL_NAME_RE.test(name)) throw new Error(`invalid skill name "${name}" (kebab-case a-z0-9)`);
    capText(description, MAX_DESCRIPTION, 'description');
    capText(body, MAX_BODY, 'skill body');
    const secret = findSecret(`${description}\n${body}`);
    if (secret) throw new Error('Refusing to write a skill that looks like it contains a credential.');
  }

  /**
   * Create a skill, or fold into a near-duplicate evolved skill.
   * In draft mode writes to staging instead of the host skills root.
   */
  create(input) {
    const name = slugify(input.name ?? '');
    const description = String(input.description ?? '').trim();
    if (!description) throw new Error('description is required (it is how the skill gets routed)');
    const now = new Date().toISOString();
    const content = renderSkill({ ...input, name, description, createdAt: now, updatedAt: now });
    this.hygiene({ name, description, body: content });

    const existing = this.read(name);
    if (existing && existing.parsed?.createdBy !== PROVENANCE) {
      throw new Error(`A hand-written skill named "${name}" already exists; pick another name.`);
    }
    if (existing) {
      return { ...this.patch(name, input), foldedInto: name, note: 'name already existed; patched instead of duplicating' };
    }

    // Dedup: fold into a similar evolved skill instead of a near-duplicate.
    for (const skill of this.list().filter((s) => s.ours)) {
      const other = this.read(skill.name);
      const score = similarity(
        `${description} ${input.whenToUse ?? ''} ${input.procedure ?? ''}`,
        `${skill.description} ${other?.parsed?.body ?? ''}`,
      );
      if (score >= 0.6) {
        const note = `\n\n## Update ${now.slice(0, 10)}\n${input.procedure?.trim() || description}\n`;
        const result = this.appendToSkill(skill.name, note);
        return { ...result, foldedInto: skill.name, similarity: Number(score.toFixed(2)) };
      }
    }

    const staging = this.config.mode === 'draft';
    const file = this.skillFile(name, { staging });
    const backup = this.store.backupFile(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const ledgerId = this.store.appendLedger({
      action: staging ? 'skill-stage' : 'skill-create',
      target: name,
      detail: description.slice(0, 120),
      backup,
    });
    if (input.candidateId) this.store.resolveCandidate(input.candidateId, 'done');
    return { name, path: file, staged: staging, ledgerId };
  }

  appendToSkill(name, note) {
    const found = this.assertOurs(name);
    const file = this.skillFile(name);
    const backup = this.store.backupFile(file);
    const content = `${found.content.trimEnd()}${note}`;
    this.hygiene({ name, description: found.parsed.description ?? '', body: content });
    fs.writeFileSync(file, content);
    const ledgerId = this.store.appendLedger({ action: 'skill-patch', target: name, detail: 'appended update', backup });
    return { name, path: file, ledgerId };
  }

  patch(name, input) {
    const found = this.assertOurs(name);
    const description = String(input.description ?? found.parsed.description ?? '').trim();
    const now = new Date().toISOString();
    const content = renderSkill({
      ...input,
      name,
      description,
      createdAt: found.parsed.createdAt ?? now,
      updatedAt: now,
      body: input.body ?? (input.procedure || input.whenToUse ? undefined : found.parsed.body.replace(/^#.*\n/, '').trim()),
    });
    this.hygiene({ name, description, body: content });
    const file = this.skillFile(name);
    const backup = this.store.backupFile(file);
    fs.writeFileSync(file, content);
    const ledgerId = this.store.appendLedger({
      action: 'skill-patch', target: name, detail: description.slice(0, 120), backup,
    });
    if (input.candidateId) this.store.resolveCandidate(input.candidateId, 'done');
    return { name, path: file, ledgerId };
  }

  archive(name) {
    this.assertOurs(name);
    const from = this.skillDir(name);
    fs.mkdirSync(this.store.archiveDir, { recursive: true });
    const dest = path.join(this.store.archiveDir, `${name}-${Date.now().toString(36)}`);
    fs.renameSync(from, dest);
    const ledgerId = this.store.appendLedger({
      action: 'skill-archive', target: name, detail: `moved to ${dest}`, archivePath: dest,
    });
    return { name, archivePath: dest, ledgerId };
  }

  /** Promote a staged (draft-mode) skill into the host skills root. */
  approve(name) {
    const staged = this.read(name, { staging: true });
    if (!staged) throw new Error(`no staged skill named "${name}"`);
    const existing = this.read(name);
    if (existing && existing.parsed?.createdBy !== PROVENANCE) {
      throw new Error(`A hand-written skill named "${name}" already exists; refusing to overwrite.`);
    }
    const file = this.skillFile(name);
    const backup = this.store.backupFile(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, staged.content);
    fs.rmSync(this.skillDir(name, { staging: true }), { recursive: true, force: true });
    const ledgerId = this.store.appendLedger({ action: 'skill-approve', target: name, detail: 'promoted from staging', backup });
    return { name, path: file, ledgerId };
  }

  view(name) {
    const found = this.read(name) ?? this.read(name, { staging: true });
    if (!found) throw new Error(`skill not found: ${name}`);
    // Usage telemetry feeds the curator.
    const state = this.store.state();
    const usage = state.skillUsage[name] ?? { uses: 0 };
    usage.uses += 1;
    usage.lastUsedAt = new Date().toISOString();
    state.skillUsage[name] = usage;
    this.store.saveState(state);
    return { name, ours: found.parsed?.createdBy === PROVENANCE, content: found.content };
  }

  /**
   * Curator: mark stale, archive old+unused evolved skills. Never deletes,
   * never touches hand-written or pinned skills, skills used >=3 times are
   * only marked stale.
   */
  curate(now = Date.now()) {
    const state = this.store.state();
    const report = { stale: [], archived: [] };
    for (const skill of this.list().filter((s) => s.ours)) {
      const usage = state.skillUsage[skill.name] ?? { uses: 0 };
      if (usage.pinned) continue;
      const born = Date.parse(skill.createdAt ?? '') || now;
      const lastActive = Date.parse(usage.lastUsedAt ?? '') || born;
      const ageDays = (now - lastActive) / 86400000;
      if (ageDays >= this.config.archiveDays && (usage.uses ?? 0) < 3) {
        this.archive(skill.name);
        report.archived.push(skill.name);
      } else if (ageDays >= this.config.staleDays && !usage.stale) {
        usage.stale = true;
        state.skillUsage[skill.name] = usage;
        report.stale.push(skill.name);
      }
    }
    this.store.saveState(state);
    if (report.stale.length || report.archived.length) {
      this.store.appendLedger({
        action: 'curator', target: 'skills',
        detail: `stale: ${report.stale.join(',') || '-'} archived: ${report.archived.join(',') || '-'}`,
      });
    }
    return report;
  }
}

/** Undo one ledger entry by id. Returns a human-readable result. */
export function undoLedgerEntry(store, library, ledgerId) {
  const entry = store.ledger(500).find((e) => e.id === ledgerId);
  if (!entry) throw new Error(`ledger entry not found: ${ledgerId}`);
  if (entry.backup) {
    store.restoreBackup(entry.backup);
  } else if (entry.action === 'skill-archive' && entry.archivePath) {
    const dest = library.skillDir(entry.target);
    if (fs.existsSync(dest)) throw new Error(`cannot restore: ${dest} already exists`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(entry.archivePath, dest);
  } else if (entry.action === 'lesson-record' || entry.action === 'lesson-archive') {
    const list = store.lessons();
    const lesson = list.find((l) => l.id === entry.target);
    if (lesson) {
      lesson.status = entry.action === 'lesson-record' ? 'archived' : 'active';
      store.saveLessons(list);
    }
  } else {
    throw new Error(`ledger entry ${ledgerId} (${entry.action}) is not undoable`);
  }
  store.appendLedger({ action: 'undo', target: entry.target, detail: `undid ${entry.id} (${entry.action})` });
  return `Undid ${entry.action} on ${entry.target} (${entry.id})`;
}
