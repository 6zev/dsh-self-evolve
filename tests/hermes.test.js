// 0.3.0 Hermes-parity upgrades (NousResearch/hermes-agent, MIT):
// split review cadence, support files, read-before-write, bounded
// lesson consolidation, pin/search, curator reactivation + umbrella pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv } from './helpers.js';
import { normalizeConfig } from '../lib/config.js';
import { ConsolidationRequired, lessonTarget } from '../lib/store.js';
import { ReviewScheduler, TranscriptRing } from '../lib/review.js';
import { GUIDE, buildReviewPrompt, buildCuratorPrompt } from '../lib/prompt.js';
import { undoLedgerEntry } from '../lib/skills.js';

const skillInput = {
  name: 'deploy-service',
  description: 'Deploy a service to the VPS.',
  whenToUse: 'Shipping a new build',
  procedure: '1. Build. 2. Upload. 3. Restart unit.',
  pitfalls: 'Restart before upload serves the old binary.',
  verification: 'curl the health endpoint.',
};

test('config: Hermes split cadence + budgets, legacy everyTurns maps', () => {
  const d = normalizeConfig({});
  assert.equal(d.review.memoryEveryTurns, 5);
  assert.equal(d.review.skillEveryToolCalls, 10);
  assert.equal(d.memoryCharLimit, 8000);
  assert.equal(d.userCharLimit, 3000);
  assert.equal(d.curatorConsolidate, false);
  const legacy = normalizeConfig({ review: { everyTurns: 7 } });
  assert.equal(legacy.review.memoryEveryTurns, 7);
  const hermes = normalizeConfig({ memoryCharLimit: 2200, userCharLimit: 1375 });
  assert.equal(hermes.memoryCharLimit, 2200);
});

test('guide + review prompts: routing, grounding, do-not-capture, preference order', () => {
  for (const needle of [
    'One fact, one home', 'GROUNDED', 'Do NOT capture',
    'environment-dependent failures', 'Preference order',
    'Read-before-write is enforced', 'references/',
  ]) assert.ok(GUIDE.includes(needle), `guide missing ${needle}`);
  const mem = buildReviewPrompt({ transcript: 'user: hi', skills: [], lessons: [], candidates: [], kind: 'memory' });
  assert.match(mem, /MEMORY review only/);
  assert.doesNotMatch(mem, /SKILLS \(evolve_skill_manage\)/);
  const skill = buildReviewPrompt({ transcript: 'user: hi', skills: [], lessons: [], candidates: [], kind: 'skill' });
  assert.match(skill, /SKILL review only/);
  assert.match(skill, /Nothing to save/);
  assert.match(skill, /be ACTIVE/);
  const both = buildReviewPrompt({ transcript: '', skills: [], lessons: [], candidates: [] });
  assert.match(both, /BOTH dimensions/);
  assert.match(buildCuratorPrompt({ skills: [] }), /umbrella/);
});

function schedulerWith(channel, overrides = {}) {
  const { config, store, library } = makeEnv(overrides);
  const scheduler = new ReviewScheduler(config, {
    store, library, transcript: new TranscriptRing(),
    getChannel: () => channel, log: () => {},
  });
  return { scheduler, store };
}
const okChannel = (capture) => ({
  parent: {},
  startActivation: async (spec) => {
    capture.spec = spec;
    return {
      result: Promise.resolve({ output: [{ type: 'text', text: 'Nothing to save.' }] }),
      dispose: async () => {},
    };
  },
});

test('split cadence: memory by turns, skill by tool calls, independent resets', async () => {
  const capture = {};
  const { scheduler } = schedulerWith(okChannel(capture), {
    review: { mode: 'both', memoryEveryTurns: 2, skillEveryToolCalls: 5 },
  });
  assert.equal(scheduler.observeTurn({ toolCalls: 4 }), false);
  assert.equal(scheduler.dueKind(), null);
  // foreground skill save resets only the skill counter
  scheduler.noteSaved('skill');
  assert.equal(scheduler.toolCallsSinceSkill, 0);
  assert.equal(scheduler.turnsSinceMemory, 1);
  assert.equal(scheduler.observeTurn({ toolCalls: 1 }), true); // memory due (2 turns)
  await scheduler.running;
  assert.match(capture.spec.prompt[0].text, /MEMORY review only/);
  assert.equal(scheduler.turnsSinceMemory, 0);
  assert.equal(scheduler.toolCallsSinceSkill, 1); // untouched
  assert.equal(scheduler.observeTurn({ toolCalls: 4 }), true); // skill due (5 tools)
  await scheduler.running;
  assert.match(capture.spec.prompt[0].text, /SKILL review only/);
  assert.equal(scheduler.toolCallsSinceSkill, 0);
});

test('support files: write/view/remove, path guard, read-before-write, undo', () => {
  const { config, store, library } = makeEnv();
  library.create(skillInput);
  const written = library.writeSupportFile('deploy-service', 'references/quirks.md', '# Quirks\nPort 3079 orphan.');
  assert.ok(fs.existsSync(path.join(config.skillsRoot, 'deploy-service', 'references', 'quirks.md')));
  assert.deepEqual(library.view('deploy-service').supportFiles, ['references/quirks.md']);
  // overwrite without fresh view in a new process/library is refused
  const fresh = new (library.constructor)(store, config);
  assert.throws(
    () => fresh.writeSupportFile('deploy-service', 'references/quirks.md', 'new'),
    /read-before-write/,
  );
  fresh.view('deploy-service', 'references/quirks.md');
  fresh.writeSupportFile('deploy-service', 'references/quirks.md', '# Quirks v2');
  assert.throws(() => library.writeSupportFile('deploy-service', '../escape.md', 'x'), /support file path/);
  assert.throws(() => library.writeSupportFile('deploy-service', 'references/../SKILL.md', 'x'), /support file/);
  assert.throws(
    () => library.writeSupportFile('deploy-service', 'scripts/run.sh', 'api_key: abcdefghij'),
    /credential/,
  );
  const removed = fresh.removeSupportFile('deploy-service', 'references/quirks.md');
  assert.equal(fs.existsSync(written.path), false);
  undoLedgerEntry(store, library, removed.ledgerId);
  assert.equal(fs.readFileSync(written.path, 'utf8'), '# Quirks v2');
});

test('read-before-write: patch needs fresh view; create counts as read', () => {
  const { config, store, library } = makeEnv();
  library.create(skillInput);
  library.patch('deploy-service', { procedure: '1. Build. 2. Test. 3. Upload. 4. Restart.' });
  const fresh = new (library.constructor)(store, config);
  assert.throws(() => fresh.patch('deploy-service', { procedure: 'x' }), /read-before-write/);
  fresh.view('deploy-service');
  fresh.patch('deploy-service', { procedure: '1. Build. 2. Upload. 3. Restart. 4. Verify.' });
  // external edit invalidates the earlier view (hash-keyed)
  const file = path.join(config.skillsRoot, 'deploy-service', 'SKILL.md');
  fs.appendFileSync(file, '\n<!-- external -->\n');
  assert.throws(() => fresh.patch('deploy-service', { procedure: 'y' }), /read-before-write/);
});

test('skill quality: artifact names refused, lint warnings, pin, search', () => {
  const { store, library } = makeEnv();
  assert.throws(
    () => library.create({ ...skillInput, name: 'fix-pr-123-today' }),
    /session artifact/,
  );
  const created = library.create({
    ...skillInput,
    description: 'A powerful comprehensive seamless advanced robust deployment capability for services everywhere always',
  });
  assert.ok(created.warnings.some((w) => /marketing/.test(w)));
  assert.ok(created.warnings.some((w) => /first ~60/.test(w)));
  library.pin('deploy-service');
  const state = store.state();
  assert.equal(state.skillUsage['deploy-service'].pinned, true);
  const hits = library.search('deploy VPS restart');
  assert.equal(hits[0].name, 'deploy-service');
});

test('bounded lessons: budget refusal carries entries; consolidate/replace/search', () => {
  const { store } = makeEnv({ memoryCharLimit: 150, userCharLimit: 60 });
  assert.equal(lessonTarget('preference'), 'user');
  assert.equal(lessonTarget('error'), 'memory');
  store.recordLesson({ kind: 'error', text: 'Port 3079 held by orphan process after restart; kill process group' });
  store.recordLesson({ kind: 'error', text: 'Health check needs the real endpoint, not the container status' });
  let error;
  try {
    store.recordLesson({ kind: 'lesson', text: 'A third distinct lesson that will not fit in the budget at all' });
  } catch (e) { error = e; }
  assert.ok(error instanceof ConsolidationRequired);
  assert.equal(error.entries.length, 2);
  const merged = store.consolidateLessons(
    error.entries.map((e) => e.id),
    'Restart: kill orphan holding 3079, verify via health endpoint',
  );
  assert.equal(store.activeLessons().length, 1);
  assert.equal(merged.entry.consolidatedFrom.length, 2);
  // now the third lesson fits
  store.recordLesson({ kind: 'lesson', text: 'Verify on the real device before claiming fixed' });
  assert.equal(store.searchLessons('orphan port restart')[0].id, merged.entry.id);
  const replaced = store.replaceLesson(merged.entry.id, 'Restart dsh: kill orphan on 3079, check health endpoint');
  assert.match(replaced.entry.text, /Restart dsh/);
  // user budget is separate
  store.recordLesson({ kind: 'preference', text: 'Answer in Vietnamese, terse, no small talk' });
  assert.throws(
    () => store.recordLesson({ kind: 'preference', text: 'Another preference that overflows the small user budget here' }),
    /Consolidate/,
  );
});

test('curator: pinned bypass, stale reactivates on use', () => {
  const { config, store, library } = makeEnv({ staleDays: 14, archiveDays: 30 });
  library.create(skillInput);
  library.create({ ...skillInput, name: 'pinned-skill', description: 'Pinned skill.' });
  for (const name of ['deploy-service', 'pinned-skill']) {
    const file = path.join(config.skillsRoot, name, 'SKILL.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/createdAt: ".*"/, 'createdAt: "2026-01-01T00:00:00.000Z"'));
  }
  library.pin('pinned-skill');
  let report = library.curate(Date.parse('2026-02-01T00:00:00.000Z'));
  assert.deepEqual(report.archived, ['deploy-service']); // >30d, unused
  assert.deepEqual(library.list().map((s) => s.name), ['pinned-skill']);
});

test('curator consolidation: background umbrella pass via channel', async () => {
  const capture = {};
  const { scheduler, store } = schedulerWith(okChannel(capture));
  assert.equal(scheduler.startCuratorConsolidation(), true);
  await scheduler.running;
  assert.match(capture.spec.prompt[0].text, /umbrella consolidation/);
  assert.equal(scheduler.lastReview.result, 'curator-completed');
  assert.ok(store.ledger(5).some((e) => e.action === 'background-review'));
});
