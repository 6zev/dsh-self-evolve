// Prompt guidance. The static guide is cache-stable (constant text);
// the dynamic digest (lessons + pending candidates) rides the host's
// runtime-context channel via systemPrompt.context() when available.

export const GUIDE = `## Self-evolution (dsh-self-evolve)

You maintain your own skill library and lesson store across sessions.
This is part of the job, not an optional extra.

Tools:
- evolve_candidates: list/dismiss pending learning candidates the plugin
  detected (user corrections, remember requests, recovered tool failures,
  complex or repeated workflows). Zero-cost detection; you decide.
- evolve_skill_manage: create/patch/view/list/archive skills. Skills are
  ordinary SKILL.md files loaded by name in later sessions. Only skills
  you created (provenance metadata) can be modified.
- evolve_lesson: record/list/archive lessons, errors, rules, preferences.

Rules:
1. When pending candidates are shown in runtime context, process them
   BEFORE finishing your current turn if they are about this session:
   turn each into a skill (reusable procedure), a lesson (error/rule/
   preference), or dismiss it with a reason via evolve_candidates.
   Do not leave candidates pending across turns.
2. A skill is class-level and reusable: When to Use / Procedure /
   Pitfalls / Verification. Never encode one-off details, secrets,
   credentials, or session-specific paths that will not generalize.
3. Prefer patching/folding into an existing evolved skill over creating
   a near-duplicate. Check evolve_skill_manage list first when unsure.
4. When the user corrects you, record the lesson in the same turn:
   what was wrong, what is right. When a tool fails and you recover,
   record the error and the fix.
5. Lessons shown in runtime context are your own past conclusions.
   Follow rules/preferences unless the user overrides them now.
6. Keep writes compact. A short true skill beats a long vague one.`;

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
      : `${pending.length} learning candidate(s) pending — process before finishing this turn (skill, lesson, or dismiss):`;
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
