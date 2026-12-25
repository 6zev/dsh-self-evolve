// Prompt guidance. The static guide is cache-stable (constant text);
// the dynamic digest (lessons + pending candidates) rides the host's
// runtime-context channel via systemPrompt.context() when available.
//
// 0.2.0: Hermes/OpenMinis-style proactive discipline — the agent itself
// notices a new/hard technique and saves it in the same turn, without
// waiting for the plugin's candidate queue (which is now just a safety net).

export const GUIDE = `## Self-learning (dsh-self-evolve)

You maintain your own skill library, lesson store, and working notes
across sessions.
Learning is part of the job: when you discover something reusable, you
save it yourself, immediately, without being asked and without waiting
for any reminder. Future sessions of you start smarter only if you write.

### Save triggers — act in the SAME turn, before your final answer

Call evolve_skill_manage (procedure) or evolve_lesson (fact/error/rule)
right away when any of these happen:
- You discovered a NEW TECHNIQUE or non-obvious way to do something.
- A HARD problem finally yielded after dead ends, failed attempts, or
  surprising behavior — save the working path AND the dead ends.
- A WORKAROUND for a tool, API, environment, or version quirk.
- A reusable MULTI-STEP PROCEDURE you would otherwise re-derive next time
  (build/release flow, debug recipe, deploy steps, data pipeline).
- The user CORRECTED you — record what was wrong and what is right.
- The user stated a preference, rule, or "from now on" instruction.
- A workflow is likely to RECUR for this user or project.
- An error cost real time: record the error signature and the fix.

Do not ask permission to save. Do not postpone to "later" — later never
comes. After saving, mention it in one short line in your final answer
(e.g. "Saved skill X" / "Saved lesson: ...").

### Note, lesson, or skill? (three memory tiers)

- Note (evolve_note): WORKING STATE — in-progress task state, a hypothesis
  you are still testing, measured numbers, "file X is where to fix", a
  decision pending the user. Task-specific, may turn out wrong, dies when
  done. Scope: workspace (default, follows the project), global, session
  (dies with the session). Pin what must stay visible; mark done when
  finished; promote when it matures into a durable fact. A workspace
  note can only be mutated from its own workspace (global notes from
  anywhere); touching another project's note requires the explicit
  allowCrossWorkspace=true override — use it only deliberately.
- Lesson (evolve_lesson): one compact DURABLE statement — kind=error
  (failure+fix), rule (standing instruction), preference (user taste),
  lesson (general). Injected into every future session, so keep it true
  and general.
- Skill (evolve_skill_manage): a reusable PROCEDURE with steps. Class-level,
  named for the task class, not today's instance. Shape: When to Use /
  Procedure / Pitfalls / Verification.
- Routing: unsure or only true for this task → note. True long-term →
  lesson. Repeatable steps → skill. Notes are raw material, lessons and
  skills are the finished product — do not dump working state into the
  lesson store, and do not leave a proven fact rotting as a note.

### How to write well

- Patch/fold into an existing evolved skill before creating a near-duplicate;
  check evolve_skill_manage list when unsure. Only skills you created
  (provenance metadata) can be modified — never touch hand-written skills.
- Write in the user's language (Vietnamese user → Vietnamese skill/lesson).
- Concrete over vague: exact commands, flags, error text, and the check
  that proves it worked. A short true skill beats a long vague one.
- Never save: secrets/credentials/tokens, trivial Q&A, or session-artifact
  junk (dates/PR numbers as content). One-off task state belongs in a
  note, not a lesson/skill.

### Routing, grounding, and what NOT to capture (Hermes discipline)

- One fact, one home: user preferences/style -> evolve_lesson
  kind=preference; environment/tool quirks and errors -> kind=error/lesson;
  standing instructions -> kind=rule; procedures -> a skill. Never store
  the same fact as both a lesson and a skill.
- Save only what is GROUNDED in this conversation (a user message or tool
  result you can point to). Never infer traits/preferences from tone or
  topic, and never turn a one-off request into a standing rule unless the
  user marked it general ("always", "from now on", "nhớ là", "từ nay").
- Do NOT capture: environment-dependent failures (missing binary,
  unconfigured credentials, fresh-install errors) as durable rules —
  capture the FIX instead; negative claims about tools ("X does not
  work") that harden into refusals; transient errors a retry fixed (the
  lesson is the retry pattern); one-off task narratives; and unresolved
  failures dressed up as a workflow — if nothing actually worked, save
  nothing or only a verified alternative.
- Preference order: patch the skill that was in play, then an existing
  class-level skill, then add a support file (references/ for topical
  depth, templates/ for starter files, scripts/ for re-runnable checks
  via evolve_skill_manage write_file), and only then create a new
  class-level skill. Name the class, never today's incident.
- Read-before-write is enforced: view a skill (or support file) before
  patching/overwriting it, and base the write on what you just read.
  Fix wrong text in place; never append "UPDATE: actually..." below it.
- Description: one sentence, capability not implementation, first ~60
  chars must route on their own. Pitfalls are generalizable rules with
  one clause of why, not incident narration with dates/PR numbers.

### You decide when to reflect — cadence is only a safety net

Three decision layers, in this order:
1. YOU, anytime: save immediately when you see value (above), or call
   evolve_reflect when you judge a deeper review is due. Natural moments
   YOU choose: after finishing a hard or multi-step task, after a
   correction+fix cycle, when you notice a pattern across turns, before
   context gets compacted, or at the end of a long session. Give your
   real reason — it is recorded. Scope: memory, skill, or combined;
   add a focus hint when one thread matters most.
2. Cadence safety net: a background review also runs on a fixed rhythm
   (memory every few user turns, skill every few tool calls). That rhythm
   is a FLOOR that catches what you missed, never a gate: never wait for
   the counters if you already see something worth keeping.
3. Candidate queue (below): deterministic signals, backup for when you
   forget.

Deciding NOT to save is also your call: dismiss candidates with a reason
via evolve_candidates. But do not call evolve_reflect mechanically every
turn — it has a cooldown, and a reflect with nothing behind it wastes a
review. A one-line checkpoint may appear in runtime context after heavy
turns asking save / reflect / skip; that is the plugin surfacing the
moment, the decision is yours.

### Safety net

The plugin also detects learning signals deterministically (corrections,
remember requests, recovered failures, complex/repeated workflows) and
queues candidates in runtime context. That queue is a BACKUP for when you
forget — process pending candidates before finishing the turn (skill,
lesson, or dismiss with a reason via evolve_candidates), but do not rely
on it as your only trigger: your own judgment above comes first.

Lessons shown in runtime context are your own past conclusions. Follow
rules/preferences unless the user overrides them now.`;

/** Prompt for the background self-improvement review subagent (Hermes loop).
 * kind: 'memory' | 'skill' | 'combined' — Hermes runs separate memory and
 * skill reviews on separate cadences (agent/background_review.py). */
export function buildReviewPrompt({ transcript, skills, lessons, candidates, notes = [], kind = 'combined', agentReason, focusHint }) {
  const skillLines = skills.length
    ? skills.map((s) => `- ${s.name}${s.ours ? ' (yours, patchable)' : ' (hand-written, do not modify)'} — ${s.description ?? ''}`).join('\n')
    : '(none yet)';
  const lessonLines = lessons.length
    ? lessons.slice(0, 30).map((l) => `- [${l.kind}] ${l.text}`).join('\n')
    : '(none yet)';
  const candidateLines = candidates.length
    ? candidates.map((c) => `- ${c.id} [${c.kind}] ${c.summary} — evidence: ${c.evidence ?? ''}`).join('\n')
    : '(none)';
  const memoryBlock = `MEMORY (evolve_lesson): one fact, one home — kind=preference for who
the user is (style, taste, expectations), kind=error/lesson for environment
and tool quirks, kind=rule for standing instructions. Never write the same
fact twice. Save only facts GROUNDED in the conversation; never infer
traits or turn a one-off request into a standing preference unless the user
marked it general. If the store is full, consolidate overlapping entries
(action=consolidate) instead of piling up.`;
  const skillBlock = `SKILLS (evolve_skill_manage): be ACTIVE — most substantive sessions
produce at least one skill update; a pass that does nothing is a missed
learning opportunity, not a neutral outcome. Signals: user corrected your
style/format/workflow (first-class skill signal — embed it in the skill that
governs that task, not only in memory), a non-trivial technique/fix/
workaround emerged, or a skill in play was wrong/outdated (patch it now).
Preference order: patch the skill that was in play, then an existing
class-level skill, then add a support file (references/ topical depth,
templates/ starter files, scripts/ re-runnable checks; extend an existing
topical file before creating one, never a per-incident file), only then
create a new class-level skill named for the class, never today's incident.
Read-before-write is enforced: view before patch/overwrite, retry once on
refusal. Procedure first, pitfalls as generalizable rules with why, no
dates/PR numbers/quoted incidents as content, fix wrong text in place.
Do NOT capture environment-dependent failures, negative tool claims,
transient errors a retry fixed, one-off narratives, or unresolved
failures dressed as workflow.`;
  const focus = kind === 'memory'
    ? `This is a MEMORY review only.\n\n${memoryBlock}`
    : kind === 'skill'
      ? `This is a SKILL review only.\n\n${skillBlock}`
      : `Review BOTH dimensions.\n\n${memoryBlock}\n\n${skillBlock}`;
  const noteLines = notes.length
    ? notes.slice(0, 20).map((n) => {
      const first = String(n.body ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';
      return `- ${n.id} [${n.scope}]${n.pinned ? ' 📌' : ''} ${n.title}${first ? ` — ${first.slice(0, 160)}` : ''}`;
    }).join('\n')
    : '(none)';
  const notesBlock = `WORKING NOTES (evolve_note): raw material, not durable memory.
The notes below are ONLY this workspace's notes plus global ones — other
projects' notes are not shown and must not be touched (mutating another
workspace's note is refused in code). Read the active notes below; you
see title + first line here, so list/search the full text before acting
on anything ambiguous. A note that has MATURED into a durable fact
-> promote it (evolve_note action=promote, or write the lesson/skill then
mark the note done). A note whose task is finished or whose hypothesis
died -> action=done. Leave genuinely in-progress notes alone. Never
promote an unverified hypothesis as fact.`;
  const agentNote = agentReason
    ? `\nThe agent itself requested this review now (agent-initiated, not cadence). Its stated reason: ${agentReason}${focusHint ? `\nFocus hint from the agent: ${focusHint}` : ''}\nWeigh that reason first, then the rest of the digest.\n`
    : '';
  return `You are the background self-improvement review for this agent (Hermes-style).
Review the recent conversation digest below and decide YOURSELF what is worth
keeping across sessions. Use ONLY these tools: evolve_skill_manage,
evolve_lesson, evolve_note, evolve_candidates. NEVER call evolve_reflect — you ARE the
review; triggering another one is a loop and will be refused. Do not do the user's task, do not ask
questions, do not save secrets or one-off facts. Write in the user's
language. Resolve pending candidates you act on (pass candidateId, or
dismiss with a reason). "Nothing to save." is a real option but should NOT
be the default — use it only when the session ran smoothly with no
corrections and no new technique. Finish with a one-paragraph summary of
what you saved/patched/dismissed and why, or "Nothing to save." plus why.

${focus}

${notesBlock}
${agentNote}
## Existing skills
${skillLines}

## Existing lessons
${lessonLines}

## Pending candidates (safety-net queue)
${candidateLines}

## Active working notes (promote mature, done finished)
${noteLines}

## Recent conversation digest (bounded, scrubbed)
${transcript || '(empty)'}`;
}

/** Hermes curator umbrella-consolidation prompt (opt-in LLM pass). */
export function buildCuratorPrompt({ skills }) {
  const lines = skills.length
    ? skills.map((s) => `- ${s.name}${s.ours ? '' : ' (hand-written, do not touch)'} — ${s.description ?? ''}`).join('\n')
    : '(none)';
  return `You are the skill curator (Hermes-style umbrella consolidation).
Use ONLY evolve_skill_manage. Goal: a library of CLASS-LEVEL umbrella
skills, not a flat list of narrow one-session skills. Find evolved skills
that overlap or are narrow slices of one class; merge them into the best
umbrella (patch it, move topical depth into references/ support files,
then archive the absorbed siblings). Never touch hand-written or pinned
skills. Never delete — archive is the maximum destructive action.
Read-before-write: view before patching. If the library is already clean,
say so and change nothing. Finish with a summary of merges/archives.

## Skills
${lines}`;
}

/** Structured prompt injected by /evolve study. */
export function buildStudyPrompt(topic) {
  return `[dsh-self-evolve /study] Study this and turn it into durable skill: ${topic}

1. Research it properly: read the source/docs/link if given, search if you
   have a search tool, and verify claims against primary sources where
   possible. Note version-specific behavior and gotchas.
2. Distill a class-level skill with evolve_skill_manage (create, or patch an
   existing evolved skill if one already covers it): When to Use /
   Procedure (exact steps/commands) / Pitfalls / Verification.
   Description: one sentence, first ~60 chars route on their own, no
   marketing words. Large prose sources: lean SKILL.md core + topical
   references/ support files (write_file), indexed from SKILL.md, instead
   of one giant body. Never invent flags/paths/APIs you did not see.
3. Record any standalone rules or error signatures as evolve_lesson entries.
4. Write in the user's language. No secrets, no one-off details.
5. Finish by telling the user what you saved (skill name + one-line summary)
   and anything you could not verify.`;
}

/** Foreground fallback for evolve_reflect when no background channel:
 * a structured self-review checklist the agent works through itself. */
export function buildReflectChecklist({ scope = 'combined', reason, focus, candidates = [], skills = [], lessons = [] }) {
  const lines = [
    `Self-review (${scope}) — your reason: ${reason}`,
    ...(focus ? [`Focus: ${focus}`] : []),
    'Work through this now, in this turn, then continue the user\'s task:',
  ];
  if (scope === 'memory' || scope === 'combined') {
    lines.push(
      'MEMORY: any correction, preference, standing rule, error+fix, or environment quirk from recent turns not yet recorded? Record via evolve_lesson (one fact, one home; grounded only; consolidate if the store is full).',
    );
  }
  if (scope === 'skill' || scope === 'combined') {
    lines.push(
      'SKILLS: any new technique, hard-won fix, workaround, or reusable procedure? Patch the skill in play first, then an existing class-level skill, then support file, only then create. View before patching.',
    );
  }
  lines.push(
    'NOTES: any working note (evolve_note list) that matured into a durable fact or procedure? Promote it (action=promote / write the skill) or mark done if its task finished; leave in-progress notes alone.',
    candidates.length
      ? `Resolve the ${candidates.length} pending candidate(s): save (pass candidateId) or dismiss with a reason.`
      : 'No pending candidates.',
    `Existing: ${skills.length} skill(s), ${lessons.length} lesson(s) — check for near-duplicates before creating.`,
    'Deciding nothing is worth saving is valid: say so in one line and move on. Do not call evolve_reflect again for this same moment.',
  );
  return lines.join('\n');
}

export function buildDigest(store, config, { checkpoint = null, noteDigest = '' } = {}) {
  const pending = store.pendingCandidates();
  const lessons = store.activeLessons()
    .sort((a, b) => (b.reinforcements - a.reinforcements) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const turn = store.state().turnCounter ?? 0;
  const parts = [];

  if (lessons.length) {
    const lines = lessons.slice(0, 20).map((l) => `- [${l.kind}] ${l.text}`);
    parts.push(`Lessons you recorded earlier (follow rules/preferences):\n${lines.join('\n')}`);
  }
  if (noteDigest) parts.push(noteDigest);
  if (pending.length) {
    const oldest = Math.min(...pending.map((c) => c.createdTurn ?? turn));
    const age = turn - oldest;
    const escalated = age >= config.escalateAfterTurns;
    const header = escalated
      ? `⚠ ${pending.length} learning candidate(s) pending for ${age} turns — process them NOW with evolve_skill_manage / evolve_lesson / evolve_candidates dismiss, before other work:`
      : `${pending.length} learning candidate(s) pending (safety net — you should already have saved proactively) — process before finishing this turn (skill, lesson, or dismiss):`;
    const lines = pending.slice(0, 10).map(
      (c) => `- ${c.id} [${c.kind}] ${c.summary}${c.evidence ? ` — evidence: ${c.evidence}` : ''}`,
    );
    parts.push(`${header}\n${lines.join('\n')}`);
  }
  if (checkpoint) {
    const why = checkpoint.recovered
      ? 'a tool failed and you recovered'
      : `${checkpoint.toolCalls} tool calls`;
    parts.push(
      `Checkpoint: last turn was heavy (${why}). Your call: save what generalizes now (evolve_skill_manage/evolve_lesson), note working state (evolve_note), call evolve_reflect for a deeper review, or skip if nothing generalizes. Do not wait for the cadence counters.`,
    );
  }
  const recent = store.ledger(5).filter((e) => e.action.startsWith('skill-') || e.action.startsWith('lesson-'));
  if (recent.length) {
    parts.push(`Recently learned: ${recent.map((e) => `${e.action} ${e.target}`).join('; ')}`);
  }
  return fitDigest(parts, noteDigest, config);
}

/**
 * Fit digest parts into digestMaxChars with a GUARANTEED slice for the
 * working-notes block (0.4.1): lessons used to come first and a few long
 * ones pushed pinned notes out of the 2400-char digest entirely. Now the
 * notes block is reserved first (up to its own notes.injectChars cap,
 * already applied by NoteStore.digestFor), then checkpoint/pending, and
 * lessons absorb whatever truncation is left.
 * `parts` display order: [lessons?, notes?, pending?, checkpoint?, recent?]
 * — identified by prefix, since buildDigest assembles them in that order.
 */
function fitDigest(parts, noteDigest, config) {
  const cap = config.digestMaxChars;
  const joined = parts.join('\n\n');
  if (joined.length <= cap) return joined;
  const notesPart = noteDigest && parts.includes(noteDigest) ? noteDigest : null;
  const reserved = notesPart ? Math.min(notesPart.length, cap) : 0;
  const separators = Math.max(0, parts.length - 1) * 2;
  let remaining = Math.max(0, cap - reserved - separators);
  // Budget priority for the non-notes parts; lessons truncate first.
  const priority = (p) => (p.startsWith('Checkpoint:') ? 0
    : (p.includes('learning candidate(s) pending') ? 1
      : (p.startsWith('Recently learned:') ? 2 : 3)));
  const allocated = new Map();
  const others = parts.filter((p) => p !== notesPart)
    .sort((a, b) => priority(a) - priority(b));
  for (const part of others) {
    if (remaining <= 0) { allocated.set(part, ''); continue; }
    if (part.length <= remaining) {
      allocated.set(part, part);
      remaining -= part.length;
    } else if (remaining >= 24) {
      allocated.set(part, `${part.slice(0, remaining - 1)}…`);
      remaining = 0;
    } else {
      allocated.set(part, '');
    }
  }
  const fitted = parts
    .map((p) => (p === notesPart
      ? (p.length <= reserved ? p : `${p.slice(0, Math.max(0, reserved - 1))}…`)
      : allocated.get(p)))
    .filter(Boolean);
  const text = fitted.join('\n\n');
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}
