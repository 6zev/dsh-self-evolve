# dsh-self-evolve — Self-learning for DeepSeek Harness

A Hermes/OpenMinis-style self-evolution plugin for dsh: **the agent notices
new techniques, hard-won fixes, and workarounds itself and saves them as
skills, remembers errors/lessons across sessions, and keeps working notes
for in-progress task state** — without being asked. Defaults: **ON +
auto-apply** (no staging queue waiting for approval, no silent accumulation
threshold).

## Why not an existing plugin?

| | lmzhen/dsh-evolution | veritaswiki/dsh-evolution | xiex16070/dsh-learn | **dsh-self-evolve** |
|---|---|---|---|---|
| Defaults | background review, cadence threshold 10, model may silently skip | `enabled: false`, draft pending approval | on, auto-apply | **on, auto-apply** |
| Vietnamese signals | unclear | Chinese briefing | Chinese/English regex | **yes, incl. no-diacritics** |
| Extra model calls | yes (background review) | yes (subagent review) | 0 | **background review only (can disable)** |
| Visibility | hard | workbench/PWA | end-of-turn receipt | **candidates in runtime context + escalating reminders + `/evolve status` + log** |
| Undo | yes | SHA-256 ledger | ledger | **JSONL ledger + backups, `/evolve undo <id>`** |
| dsh support | newest build only 0.3.0-rc.2 | <0.3.0 | >=0.2.0-rc.1 | **>=0.2.0-rc.1, API feature-detected** |

## How it works

**0. Proactive self-learning (primary, Hermes/OpenMinis style).** A static
guide in the system prompt teaches the agent: on a **new technique**, a
**hard problem solved after dead ends**, a **workaround**, a **reusable
multi-step procedure**, a **user correction**, or a **workflow about to
recur**, call `evolve_skill_manage`/`evolve_lesson` **in that same turn,
before the final answer** — no asking permission, no waiting for a
candidate; then report it in one short line. Skills are written in the
user's language, existing skills are patched before new ones are created,
and secrets/one-off facts are never saved.

**0b. The agent decides when to review (0.3.1).** Beyond the fixed cadence,
the agent calls **`evolve_reflect`** whenever *it* judges the moment right:
after a hard/multi-step task, a correction+fix cycle, noticing a pattern
across turns, before context compaction, at the end of a long session. A
`reason` (the agent's own justification, recorded in the ledger with
`trigger=agent`) is required; `scope` is memory/skill/combined with an
optional `focus`. With a background channel the review starts immediately;
without one the tool returns a self-review checklist for foreground work in
the same turn. A 60s cooldown (`review.reflectCooldownSeconds`) prevents
mechanical every-turn calls, the review child cannot trigger another
review (loop prevention), and `review.agentInitiated: false` disables it
entirely. A **self-assessment checkpoint** also surfaces once after a heavy
turn (≥8 tool calls, `review.checkpointToolCalls`, 0 = off) or a recovered
tool failure — a one-line *save / reflect / skip* prompt. The plugin only
surfaces the moment; the decision (including skipping) is the agent's.
`/evolve status` shows the last agent-initiated reflect and its reason.

**0c. Cadence background review (the Hermes loop) — a safety net, not a
gate.** Split cadence like Hermes (`agent/review_signals.py`): memory
review counts user turns (`review.memoryEveryTurns`, default 5; Hermes
10), skill review counts tool iterations (`review.skillEveryToolCalls`,
default 10, as in Hermes); the counters reset independently, and a
foreground save or agent-initiated reflect resets the matching counter.
The cadence is only a **floor** catching what the agent missed — the guide
states plainly: never wait for the counters when you already see something
worth keeping. When due, the plugin forks a review subagent via
`ctx.subagents.startActivation` (provider `spawn`, a real host API): it
reads a digest of recent conversation plus the skill/lesson/candidate
lists and **decides itself** what to save/patch/dismiss/skip; results land
in the ledger and `/evolve status`. This is the only part that costs extra
model calls — disable with `review.mode: foreground` (agent-initiated
reflect then returns a foreground checklist, 0 extra calls). If the host
lacks the subagents service/provider, or no parent agent has been captured
yet, it degrades to foreground-only and `/evolve status` says why. Force a
run now: `/evolve review bg`.

Three decision layers, in order: **(1) the agent decides anytime** (save
immediately / `evolve_reflect` / skip with a reason) → **(2) the 5/10
background-review cadence** as a safety net → **(3) the candidate queue**
catching deterministic signals.

1. **Signal detection (safety net)** from `session/event` (regex + turn
   shape, 0 model calls):
   - user corrections ("sai rồi", "đừng…", "không phải", "that's wrong", "don't…")
   - remember requests ("nhớ là", "từ nay", "remember that", "from now on")
   - preferences ("anh thích", "luôn dùng", "I prefer", "always use")
   - a tool failed and was recovered within the same turn
   - a successful complex turn (≥5 tool calls, configurable)
   - the same tool sequence repeated ≥3 times
2. Signals become **candidates** stored in
   `$DSH_HOME/self-evolve/candidates.json`, surfaced in the session's
   runtime context. A candidate left unprocessed for more than 3 turns is
   escalated (⚠) — it never silently disappears.
3. **The main model** processes them via tools:
   - `evolve_skill_manage` — create/patch/view/list/archive skills. A
     skill is a plain `SKILL.md` at `$DSH_HOME/skills/<name>/` (exactly
     where the host scans, one level deep), shaped as When to Use /
     Procedure / Pitfalls / Verification. Near-duplicates fold into the
     existing skill. Only plugin-created skills can be modified
     (provenance `metadata.createdBy`); hand-written skills are never
     touched.
   - `evolve_lesson` — record error/lesson/rule/preference. Duplicates
     reinforce (counted) instead of piling up. Character budgets are split
     into two stores as in Hermes (preference = user store, the rest =
     memory store; Hermes 1375/2200, here 3000/8000 by default because the
     digest only injects the top-ranked subset): a full budget refuses
     **with the current entries listed** so the model can
     `consolidate`/`replace` instead of old lessons being silently evicted.
     Also `search`/`usage`.
   - `evolve_candidates` — list/dismiss candidates with a reason.
   - `evolve_reflect` — the agent's own decision to review now (with its
     reason), not waiting for the 5/10 cadence; see 0b.
   - `evolve_note` — working notes, the third memory tier (0.4.0); see 3b.
3b. **Working notes (`evolve_note`)** — task state that is not yet (or
   never will be) a durable lesson/skill: in-progress work, a hypothesis
   being tested, measured numbers, "file X is where to fix", a decision
   pending the user. Routing the guide teaches: **unsure/task-specific →
   note; true long-term → lesson; repeatable steps → skill.** Notes are
   raw material; lessons/skills are the finished product.

   | Tier | Holds | Lifetime | Injected |
   |---|---|---|---|
   | note | working state, may be wrong | until done (+7d archive) | pinned + recent, title + first line |
   | lesson | durable fact/rule/preference | bounded store, consolidated | top-ranked subset |
   | skill | reusable procedure | curator stale/archive | host skill catalog |

   Actions: `add|update|list|search|done|delete|pin|unpin|promote`.
   Scope: `workspace` (default, keyed by session cwd, follows the project
   across sessions), `global`, or `session` (in-memory only, dies with the
   session, never injected later). Only pinned + recent workspace/global
   notes inject, compactly (title + first line, `notes.injectMax` /
   `notes.injectChars` caps); full text via `list`/`search`. Caps refuse
   with the current inventory (Hermes-style): 4000 chars/note, 50 active
   per workspace. Near-identical titles warn. `done` notes archive after
   `notes.archiveDoneDays` (7). `promote` graduates a mature note into a
   lesson and archives the note; the background review also reads active
   notes and promotes/dones them. Storage:
   `$DSH_HOME/self-evolve/notes/notes.json`, ledgered + undoable, same
   credential hygiene as lessons. Scope is enforced in code (0.4.1): the
   review only sees the current workspace's notes (+global), a workspace
   note is mutable only from its own workspace (`allowCrossWorkspace=true`
   is the explicit override), pinned notes hold a guaranteed slice of
   the runtime digest (lessons truncate first), and undo restores exact
   note snapshots — undoing a promote archives only a lesson that
   promote created, never a pre-existing lesson it merely reinforced.
   All tool outputs pass a lossless-JSON sanitizer at the boundary
   (0.4.2): optional fields such as a hand-written skill's missing
   `createdAt` are omitted instead of leaking `undefined`, which the
   host rejects ("value is not lossless JSON").
4. **Lessons are injected back** into later sessions via runtime context
   (character-capped), so old errors do not repeat.
5. **Hermes-style support files**: a skill may carry `references/` (topical
   depth), `templates/`, `scripts/`, `assets/` via
   `evolve_skill_manage write_file/remove_file` (host discovery reads only
   `SKILL.md` one level deep, so support files cannot break discovery —
   verified against `skill-filesystem/discover.ts`). **Read-before-write is
   enforced in code**: patching a skill or overwriting a support file
   requires viewing that exact item first, locked to its content hash.
   Session-artifact skill names (`fix-pr-123-today`) are rejected; lint
   warns on long/marketing descriptions and missing sections. `pin/unpin`
   exempts from the curator; `search` finds skills by keyword.
6. Every write goes to the **ledger** (`ledger.jsonl`) with a content
   backup; `/evolve undo <ledgerId>` reverts individual entries. Archiving
   moves the directory, never deletes. The **curator** marks stale/archives
   unused skills (used ≥3 times → stale only, `pinned` exempt, a stale
   skill used again revives to active). `/evolve curator consolidate` runs
   the LLM umbrella-merge pass like Hermes' curator (opt-in via
   `curatorConsolidate: true`, off by default as in Hermes).
7. Content hygiene: anything resembling a credential (API key, token,
   private key…) is refused, skill/lesson size caps apply, and evidence is
   secret-scrubbed.

## Install

From GitHub:

```sh
dsh plugin --profile web add github:6zev/dsh-self-evolve
```

Or from a local checkout: `dsh plugin --profile web add ~/workspace/dsh-self-evolve`.

Restart dsh, open a new session, run `/evolve status` to verify. Quick
test: correct the agent in plain words ("That's wrong, don't do that again,
remember…"), end the turn, then `/evolve pending` — a candidate should be
waiting. Vietnamese corrections work too, with or without diacritics.

## Commands

```
/evolve status            state, skill/lesson/note/candidate counts
/evolve pending           pending candidates
/evolve list              skill list (🧬 = self-evolved, ✋ = hand-written)
/evolve notes [scope]     working notes (workspace|global|session)
/evolve note done <id>    mark a working note done
/evolve review            force-scan the current turn into candidates
/evolve review bg         force a background review now
/evolve study <topic>     have the agent research a topic/link and save it as a skill
/evolve approve <name>    approve a staged skill (mode=draft)
/evolve undo [ledgerId]   revert (no argument = show recent ledger)
/evolve curator [consolidate]  run curator now (+ LLM umbrella merge pass)
/evolve on|off            enable/disable (persisted across restarts)
```

## Configuration

In the profile's `cordis.patch.yml` (every field optional):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `mode` | `apply` | `apply` writes directly · `draft` stages for `/evolve approve` · `off` disables |
| `minToolCalls` | `5` | Complex-turn threshold |
| `repeatThreshold` | `3` | Workflow repeats before a candidate |
| `maxCandidates` | `50` | Candidate queue cap |
| `maxLessons` | `200` | Active lesson cap |
| `digestMaxChars` | `2400` | Injected digest character cap per turn |
| `escalateAfterTurns` | `3` | Turns before a pending candidate escalates |
| `staleDays` / `archiveDays` | `30` / `90` | Curator thresholds |
| `curatorIntervalMinutes` | `60` | Background curator period |
| `review.mode` | `both` | `foreground` agent saves in-turn only (0 extra calls) · `background` background review only · `both` |
| `review.memoryEveryTurns` | `5` | User turns between memory reviews (Hermes: 10) |
| `review.skillEveryToolCalls` | `10` | Tool iterations between skill reviews (Hermes: 10) |
| `review.everyTurns` / `review.minToolCalls` | `5` / `3` | Legacy 0.2.0 keys, still read (`everyTurns` → `memoryEveryTurns`) |
| `review.agentInitiated` | `true` | Let the agent call `evolve_reflect` whenever it decides |
| `review.reflectCooldownSeconds` | `60` | Cooldown between agent-initiated reflects (anti-mechanical) |
| `review.checkpointToolCalls` | `8` | Turns with ≥ this many tool calls (or a recovered failure) surface a save/reflect/skip checkpoint once; `0` = off |
| `memoryCharLimit` / `userCharLimit` | `8000` / `3000` | Lesson-store character budgets (Hermes: 2200/1375) |
| `curatorConsolidate` | `false` | Run the LLM umbrella-merge pass on each curator run |
| `review.timeoutMinutes` | `10` | Timeout for one background review |
| `review.provider` | `spawn` | `ctx.subagents` provider |
| `notes.enabled` | `true` | Working-notes tier on/off |
| `notes.injectMax` / `notes.injectChars` | `10` / `1200` | Notes in the injected digest / its character cap |
| `notes.maxBodyChars` | `4000` | Per-note body cap |
| `notes.maxActivePerWorkspace` | `50` | Active-note cap per workspace (and the global bucket); refusal lists current notes |
| `notes.archiveDoneDays` | `7` | Done/promoted notes archive after this many days (lazy sweep) |

Data lives in `$DSH_HOME/self-evolve/` (candidates, lessons, notes/,
ledger, backups, archive, staging, state). Skills live in
`$DSH_HOME/skills/<name>/SKILL.md`.

## What was taken from Hermes Agent (0.3.0)

Read from the [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)
source (commit `6640608`, 2026-12-24, MIT — see Hermes' `LICENSE`; what is
here re-expresses the mechanisms, it does not copy long prompts verbatim):

- `agent/background_review.py` — memory/skill/combined review prompts,
  one-fact-one-home routing, grounding, the *do-not-capture* list,
  patch-in-play-skill → umbrella → support file → create-new preference
  order, "Nothing to save" is not the default.
- `agent/review_signals.py` — split review cadence + reset on self-save.
- `tools/skill_manager_tool.py` — `references/templates/scripts/assets`
  support files, code-enforced read-before-write, name/description caps,
  class-level naming discipline.
- `tools/memory_tool.py` + `memory_tool_store.py` — bounded two-target
  store; full budget refuses with an inventory for model consolidation.
- `agent/curator.py` — pinned exemption, stale revival, opt-in umbrella
  merge pass.
- `agent/learn_prompt.py` — authoring standard for `/evolve study`
  (description's first ~60 chars must route on their own; large sources get
  a thin SKILL.md + `references/`).

Not taken: Hermes' 14/30-day stale/archive thresholds (kept 30/90 so skills
survive infrequent dsh use), the 2200/1375 default memory budgets (our
digest injects only a subset, so defaults are roomier; configurable back to
Hermes' numbers), and Hermes letting review edit hand-written skills —
here hand-written skills are still never touched. Migration from 0.2.0:
none needed; old config still reads, data is preserved; note that patching
a skill now requires `view` first.

## Honest limitations

- No eval/benchmark loop: skill quality depends on whether the model
  actually saves and writes well. The guide, tool descriptions, and
  background review make learning visible and prompted, but cannot force
  the model.
- Background review costs extra model calls (one subagent per due
  memory/skill review) and the child is not tool-restricted in code (the
  host spec has no allowlist) — it is bounded by prompt plus the tools'
  provenance/hygiene gates.
- Regex signal detection can miss unusual phrasing; `/evolve review`
  force-scans manually, and the model can record a lesson/skill anytime
  via the tools.
- No Settings UI/client yet — state is visible via `/evolve status` and
  the log.
- Not yet verified on a real dsh install (smoke-tested with a mock ctx);
  host APIs are feature-detected, so a missing API disables that feature
  quietly instead of crashing the host.

## Development

```sh
npm test   # node --test, 55 tests: VN/EN signals, dedup, provenance,
           # ledger undo, curator, proactive guide, background review
           # scheduling/throttle/timeout/degrade, study, mock-ctx smoke,
           # agent-initiated reflect (cooldown/loop/fallback), checkpoint,
           # working notes (scope isolation, caps, sweep, promote, undo)
```

MIT © 6zev
