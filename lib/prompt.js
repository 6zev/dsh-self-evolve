// Prompt guidance. The static guide is cache-stable (constant text);
// the dynamic digest (lessons + pending candidates) rides the host's
// runtime-context channel via systemPrompt.context() when available.
//
// 0.2.0: Hermes/OpenMinis-style proactive discipline — the agent itself
// notices a new/hard technique and saves it in the same turn, without
// waiting for the plugin's candidate queue (which is now just a safety net).

export const GUIDE = `## Self-learning (dsh-self-evolve)

You maintain your own skill library and lesson store across sessions.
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
(e.g. "Đã lưu skill X" / "Saved lesson: ...").

### Skill or lesson?

- Skill (evolve_skill_manage): a reusable procedure with steps. Class-level,
  named for the task class, not today's instance. Shape: When to Use /
  Procedure / Pitfalls / Verification.
- Lesson (evolve_lesson): one compact statement — kind=error (failure+fix),
  rule (standing instruction), preference (user taste), lesson (general).
- If it has steps, it is a skill. If it is one sentence, it is a lesson.

### How to write well

- Patch/fold into an existing evolved skill before creating a near-duplicate;
  check evolve_skill_manage list when unsure. Only skills you created
  (provenance metadata) can be modified — never touch hand-written skills.
- Write in the user's language (Vietnamese user → Vietnamese skill/lesson).
- Concrete over vague: exact commands, flags, error text, and the check
  that proves it worked. A short true skill beats a long vague one.
- Never save: secrets/credentials/tokens, one-off facts, trivial Q&A, or
  anything that will not generalize beyond this session.

### Safety net

The plugin also detects learning signals deterministically (corrections,
remember requests, recovered failures, complex/repeated workflows) and
queues candidates in runtime context. That queue is a BACKUP for when you
forget — process pending candidates before finishing the turn (skill,
lesson, or dismiss with a reason via evolve_candidates), but do not rely
on it as your only trigger: your own judgment above comes first.

Lessons shown in runtime context are your own past conclusions. Follow
rules/preferences unless the user overrides them now.`;

/** Prompt for the background self-improvement review subagent (Hermes loop). */
export function buildReviewPrompt({ transcript, skills, lessons, candidates }) {
  const skillLines = skills.length
    ? skills.map((s) => `- ${s.name}${s.ours ? ' (yours, patchable)' : ' (hand-written, do not modify)'} — ${s.description ?? ''}`).join('\n')
    : '(none yet)';
  const lessonLines = lessons.length
    ? lessons.slice(0, 30).map((l) => `- [${l.kind}] ${l.text}`).join('\n')
    : '(none yet)';
  const candidateLines = candidates.length
    ? candidates.map((c) => `- ${c.id} [${c.kind}] ${c.summary} — evidence: ${c.evidence ?? ''}`).join('\n')
    : '(none)';
  return `You are the background self-improvement review for this agent (Hermes-style).
Review the recent conversation digest below and decide YOURSELF what is worth
keeping across sessions. Use ONLY these tools: evolve_skill_manage,
evolve_lesson, evolve_candidates. Do not do the user's task, do not ask
questions, do not save secrets or one-off facts.

Save when you see: a new technique, a hard problem solved after dead ends,
a non-obvious workaround, a user correction, a reusable multi-step
procedure, an environment/tool quirk, or a workflow likely to recur.
Prefer patching an existing evolved skill over creating a near-duplicate.
Write skills/lessons in the user's language. Resolve pending candidates you
act on (pass candidateId, or dismiss with a reason). If nothing is worth
saving, save nothing — that is a valid outcome. Finish with a one-paragraph
summary of what you saved/patched/dismissed and why, or why nothing.

## Existing skills
${skillLines}

## Existing lessons
${lessonLines}

## Pending candidates (safety-net queue)
${candidateLines}

## Recent conversation digest (bounded, scrubbed)
${transcript || '(empty)'}`;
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
3. Record any standalone rules or error signatures as evolve_lesson entries.
4. Write in the user's language. No secrets, no one-off details.
5. Finish by telling the user what you saved (skill name + one-line summary)
   and anything you could not verify.`;
}

export function buildDigest(store, config) {
  const pending = store.pendingCandidates();
  const lessons = store.activeLessons()
    .sort((a, b) => (b.reinforcements - a.reinforcements) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const turn = store.state().turnCounter ?? 0;
  const parts = [];

  if (lessons.length) {
    const lines = lessons.slice(0, 20).map((l) => `- [${l.kind}] ${l.text}`);
    parts.push(`Lessons you recorded earlier (follow rules/preferences):\n${lines.join('\n')}`);
  }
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
  const recent = store.ledger(5).filter((e) => e.action.startsWith('skill-') || e.action.startsWith('lesson-'));
  if (recent.length) {
    parts.push(`Recently learned: ${recent.map((e) => `${e.action} ${e.target}`).join('; ')}`);
  }
  const text = parts.join('\n\n');
  return text.length > config.digestMaxChars ? `${text.slice(0, config.digestMaxChars)}…` : text;
}
