// dsh-self-evolve — Hermes-style self-evolution for DeepSeek Harness.
// Defaults ON + auto-apply. Deterministic signal capture (Vietnamese +
// English, zero extra model calls) queues candidates; the foreground
// model writes skills/lessons via tools; everything is ledgered + undoable.
//
// Host APIs used (verified against deepseek-harness source, Dec 2026):
//   ctx.tools.register / ctx.commands.register   (dsh-custom-api pattern)
//   ctx.on('session/event')                      (core/session events)
//   ctx.systemPrompt.section()/context()         (core/system-prompt)
//   skills root $DSH_HOME/skills/<name>/SKILL.md (skill-filesystem, 1 level)
// Every optional API is feature-detected; absence degrades, never crashes.
import { normalizeConfig } from './config.js';
import { Store } from './store.js';
import { NoteStore } from './notes.js';
import { SkillLibrary, undoLedgerEntry } from './skills.js';
import { TurnTracker } from './signals.js';
import { GUIDE, buildDigest, buildStudyPrompt } from './prompt.js';
import { ReviewScheduler, TranscriptRing } from './review.js';
import { messageText } from './signals.js';
import { toLosslessJson } from './json.js';
import crypto from 'node:crypto';

export const name = 'dsh-self-evolve';
export const inject = ['tools', 'commands'];

const textOutput = {
  schema: { type: 'object' },
  render(args, value) {
    return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
  },
};

export function createRuntime(pluginConfig, env = process.env) {
  const config = normalizeConfig(pluginConfig ?? {});
  const store = new Store(config, env);
  const library = new SkillLibrary(store, config);
  const notes = new NoteStore(store, config);
  const state = store.state();
  const tracker = new TurnTracker(config, { sequenceCounts: state.sequenceCounts ?? {} });

  const isEnabled = () => {
    const override = store.state().enabledOverride;
    return override === undefined ? config.enabled : override;
  };

  return { config, store, library, notes, tracker, isEnabled };
}

export function apply(ctx, pluginConfig) {
  const logger = ctx.logger;
  const rt = createRuntime(pluginConfig);
  const { config, store, library, tracker } = rt;

  // profileContext may relocate DSH_HOME; adopt before first use if present.
  const optionalService = (serviceName) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(serviceName) : ctx[serviceName];
    } catch {
      return undefined;
    }
  };
  const profile = optionalService('profileContext');
  if (profile?.home && !config.dshHome && !process.env.DSH_HOME) {
    const relocated = createRuntime({ ...pluginConfig, dshHome: profile.home });
    Object.assign(rt, relocated);
  }
  const { store: S, library: L, notes: N, tracker: T } = rt;
  // Last session identity seen (event stream / tool exec / prompt assembly):
  // resolves workspace+session scope for notes when a call lacks it.
  let lastCwd = null;
  let lastSessionId = null;
  const noteCtxFrom = (agent) => {
    const header = agent?.session?.header;
    if (header?.cwd) lastCwd = String(header.cwd);
    const sid = header?.id ?? agent?.session?.id;
    if (sid) lastSessionId = String(sid);
    return { cwd: lastCwd ?? process.cwd(), sessionId: lastSessionId ?? 'unknown' };
  };

  const receipt = (message) => logger?.info?.(`dsh-self-evolve: ${message}`);

  // ---- background review channel (Hermes loop) ------------------------------
  // Verified host API: ctx.subagents.startActivation (subagent/types.ts),
  // provider 'spawn'; parent Agent from tool exec.agent / invocation.agent.
  const transcript = new TranscriptRing();
  let lastAgent = null;
  const getChannel = () => {
    const subagents = optionalService('subagents');
    if (!subagents || typeof subagents.startActivation !== 'function') return null;
    if (typeof subagents.getProvider === 'function'
      && !subagents.getProvider(config.review.provider)) return null;
    if (!lastAgent) return null;
    return { startActivation: subagents.startActivation.bind(subagents), parent: lastAgent };
  };
  const scheduler = new ReviewScheduler(config, {
    store: S, library: L, notes: N, transcript, getChannel, log: receipt,
    // Review sees only the current workspace's notes (+global) — 0.4.1.
    getNoteCtx: () => ({ cwd: lastCwd ?? process.cwd(), sessionId: lastSessionId ?? 'unknown' }),
  });
  let turnToolCalls = 0;
  // Self-assessment checkpoint (0.3.1): set at turn end after a heavy
  // turn, surfaced ONCE in the next digest, then consumed. The agent
  // decides save / reflect / skip; ignoring it dismisses it.
  let pendingCheckpoint = null;

  // ---- signal capture -------------------------------------------------------
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (session?.header?.cwd) lastCwd = String(session.header.cwd);
        const sid = session?.header?.id ?? session?.id ?? session?.sessionId;
        if (sid) lastSessionId = String(sid);
        if (!rt.isEnabled()) return;
        if (event?.type === 'user/message') transcript.push('user', messageText(event.data));
        if (event?.type === 'assistant/message') transcript.push('assistant', messageText(event.data?.message ?? event.data));
        if (event?.type === 'tool/call') {
          turnToolCalls += 1;
          if (typeof event.data?.name === 'string') transcript.push('tool', event.data.name);
        }
        const candidates = T.observe(event);
        if (event?.type === 'turn/end') {
          const state = S.state();
          state.sequenceCounts = T.sequenceCounts;
          S.saveState(state);
          S.bumpTurn();
          scheduler.observeTurn({ toolCalls: turnToolCalls, noteCtx: noteCtxFrom(null) });
          const checkpointAt = config.review.checkpointToolCalls ?? 8;
          const recovered = candidates.some((c) => c.kind === 'recovered-failure');
          if (config.review.agentInitiated !== false
            && ((checkpointAt > 0 && turnToolCalls >= checkpointAt) || recovered)) {
            pendingCheckpoint = { toolCalls: turnToolCalls, recovered };
          }
          turnToolCalls = 0;
        }
        if (candidates.length) {
          const added = S.addCandidates(candidates, session?.id ?? session?.sessionId);
          for (const c of added) receipt(`candidate ${c.id} [${c.kind}] ${c.summary}`);
        }
      } catch (error) {
        logger?.warn?.(`dsh-self-evolve: signal capture failed: ${error?.message ?? error}`);
      }
    });
  }

  // ---- prompt guide + runtime-context digest --------------------------------
  const registerPrompt = (systemPrompt) => {
    if (!systemPrompt) return;
    try {
      systemPrompt.section({
        name: 'dsh-self-evolve:guide',
        order: 1600,
        interpolate: false,
        text: GUIDE,
        retirement: 'The self-evolution instructions no longer apply.',
      });
    } catch (error) {
      logger?.warn?.(`dsh-self-evolve: guide section failed: ${error?.message ?? error}`);
    }
    try {
      systemPrompt.context({
        name: 'dsh-self-evolve:digest',
        order: 900,
        interpolate: false,
        text: (assembleCtx) => {
          if (!rt.isEnabled()) return '';
          const checkpoint = pendingCheckpoint;
          pendingCheckpoint = null; // shown once, then dismissed
          // AssembleContext.session.header.cwd identifies the workspace;
          // fall back to the last session seen on the event stream.
          const cwd = assembleCtx?.session?.header?.cwd ?? lastCwd ?? process.cwd();
          if (assembleCtx?.session?.header?.cwd) lastCwd = String(cwd);
          let noteDigest = '';
          try { noteDigest = N.digestFor(cwd); } catch { /* notes never break the digest */ }
          return buildDigest(S, config, { checkpoint, noteDigest });
        },
      });
    } catch (error) {
      logger?.warn?.(`dsh-self-evolve: digest context failed: ${error?.message ?? error}`);
    }
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scoped) => registerPrompt(scoped.systemPrompt));
  } else {
    registerPrompt(optionalService('systemPrompt'));
  }

  // ---- curator ---------------------------------------------------------------
  const runCurator = () => {
    try {
      if (!rt.isEnabled()) return;
      const report = L.curate();
      if (report.archived.length) receipt(`curator archived: ${report.archived.join(', ')}`);
      if (report.stale.length) receipt(`curator marked stale: ${report.stale.join(', ')}`);
    } catch (error) {
      logger?.warn?.(`dsh-self-evolve: curator failed: ${error?.message ?? error}`);
    }
  };
  runCurator();
  const startTimer = () => {
    const timer = setInterval(runCurator, config.curatorIntervalMinutes * 60000);
    timer.unref?.();
    return () => clearInterval(timer);
  };
  if (typeof ctx.effect === 'function') ctx.effect(startTimer, 'dsh-self-evolve: curator');
  else startTimer();

  // ---- tools -------------------------------------------------------------------
  const skillManage = async (args = {}) => {
    const action = args.action ?? 'list';
    switch (action) {
      case 'list':
        return { skills: L.list(), staged: L.listStaging(), mode: config.mode };
      case 'view':
        return L.view(args.name, args.filePath);
      case 'write_file': {
        const result = L.writeSupportFile(args.name, args.filePath, args.content ?? args.body);
        scheduler.noteSaved('skill');
        receipt(`wrote ${result.file} in skill ${result.name} (${result.ledgerId})`);
        return result;
      }
      case 'remove_file': {
        const result = L.removeSupportFile(args.name, args.filePath);
        receipt(`removed ${result.file} from skill ${result.name} (${result.ledgerId})`);
        return result;
      }
      case 'pin':
        return L.pin(args.name, true);
      case 'unpin':
        return L.pin(args.name, false);
      case 'search':
        return { results: L.search(args.query ?? args.name) };
      case 'create': {
        const result = L.create(args);
        scheduler.noteSaved('skill');
        receipt(`${result.staged ? 'staged' : 'created'} skill ${result.foldedInto ?? result.name} (${result.ledgerId})`);
        return result;
      }
      case 'patch': {
        const result = L.patch(args.name, args);
        scheduler.noteSaved('skill');
        receipt(`patched skill ${result.name} (${result.ledgerId})`);
        return result;
      }
      case 'archive': {
        const result = L.archive(args.name);
        receipt(`archived skill ${result.name} (${result.ledgerId})`);
        return result;
      }
      default:
        throw new Error(`unknown action "${action}" (create|patch|view|list|archive|write_file|remove_file|pin|unpin|search)`);
    }
  };

  const lessonTool = async (args = {}) => {
    const action = args.action ?? 'list';
    switch (action) {
      case 'list':
        return { lessons: S.activeLessons() };
      case 'record': {
        const kind = ['error', 'lesson', 'rule', 'preference'].includes(args.kind) ? args.kind : 'lesson';
        const result = S.recordLesson({ kind, text: args.text, candidateId: args.candidateId });
        scheduler.noteSaved('memory');
        receipt(`${result.reinforced ? 'reinforced' : 'recorded'} ${kind} ${result.entry.id}`);
        return result;
      }
      case 'archive':
        return S.archiveLesson(args.id);
      case 'replace': {
        const result = S.replaceLesson(args.id, args.text);
        scheduler.noteSaved('memory');
        return result;
      }
      case 'consolidate': {
        const kind = ['error', 'lesson', 'rule', 'preference'].includes(args.kind) ? args.kind : undefined;
        const result = S.consolidateLessons(args.ids, args.text, kind);
        scheduler.noteSaved('memory');
        receipt(`consolidated ${(args.ids ?? []).length} lessons into ${result.entry.id}`);
        return result;
      }
      case 'search':
        return { results: S.searchLessons(args.query ?? args.text) };
      case 'usage':
        return {
          memory: `${S.lessonUsage('memory')}/${config.memoryCharLimit} chars`,
          user: `${S.lessonUsage('user')}/${config.userCharLimit} chars`,
          active: S.activeLessons().length,
        };
      default:
        throw new Error(`unknown action "${action}" (record|list|archive|replace|consolidate|search|usage)`);
    }
  };

  const candidatesTool = async (args = {}) => {
    const action = args.action ?? 'list';
    switch (action) {
      case 'list':
        return { pending: S.pendingCandidates() };
      case 'dismiss': {
        const entry = S.resolveCandidate(args.id, 'dismissed');
        if (!entry) throw new Error(`candidate not found: ${args.id}`);
        S.appendLedger({ action: 'candidate-dismiss', target: args.id, detail: args.reason ?? '' });
        return { dismissed: args.id };
      }
      case 'done': {
        const entry = S.resolveCandidate(args.id, 'done');
        if (!entry) throw new Error(`candidate not found: ${args.id}`);
        return { done: args.id };
      }
      default:
        throw new Error(`unknown action "${action}" (list|dismiss|done)`);
    }
  };

  const noteTool = async (args = {}, exec) => {
    const action = args.action ?? 'list';
    const nctx = noteCtxFrom(exec?.agent);
    // Deliberate escape hatch only (0.4.1): mutate another workspace's
    // note. There is intentionally no args.cwd override — scope comes
    // from the session, not from model-supplied paths.
    if (args.allowCrossWorkspace === true) nctx.allowCrossWorkspace = true;
    switch (action) {
      case 'add': {
        const result = N.add(args, nctx);
        receipt(`note ${result.note.id} [${result.note.scope}] ${result.note.title}`);
        return result;
      }
      case 'update':
        return N.update(args.id, args, nctx);
      case 'list':
        return { notes: N.list({ scope: args.scope, includeDone: Boolean(args.includeDone) }, nctx), counts: N.counts(nctx) };
      case 'search':
        return { results: N.search(args.query ?? args.title, nctx) };
      case 'done':
        return N.done(args.id, nctx);
      case 'delete':
        return N.remove(args.id, nctx);
      case 'pin':
        return N.pin(args.id, true, nctx);
      case 'unpin':
        return N.pin(args.id, false, nctx);
      case 'promote': {
        // Scope-check BEFORE writing the lesson (0.4.1): a cross-workspace
        // promote must refuse without creating/reinforcing anything.
        const found = N.findMutable(args.id, nctx);
        const kind = ['error', 'lesson', 'rule', 'preference'].includes(args.kind) ? args.kind : 'lesson';
        const text = String(args.text ?? `${found.note.title}: ${found.note.body}`).trim().slice(0, 1000);
        const lesson = S.recordLesson({ kind, text });
        scheduler.noteSaved('memory');
        const promoted = N.markPromoted(args.id, lesson.entry.id, nctx, { lessonCreated: !lesson.reinforced });
        receipt(`promoted note ${args.id} -> ${kind} ${lesson.entry.id}`);
        return { ...promoted, lesson: lesson.entry, reinforced: lesson.reinforced };
      }
      default:
        throw new Error(`unknown action "${action}" (add|update|list|search|done|delete|pin|unpin|promote)`);
    }
  };

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    // Every tool return passes the lossless-JSON sanitizer at the
    // boundary: optional fields (a hand-written skill's createdAt, ...)
    // must never leak undefined/NaN/Date into the host result check.
    const registerTool = (def) => ctx.tools.register({
      ...def,
      execute: async (args, exec) => toLosslessJson(await def.execute(args, exec)),
    });
    registerTool({
      name: 'evolve_skill_manage',
      description: 'Save reusable know-how as a skill, proactively and unprompted (read-before-write enforced on patch/overwrite; write_file adds references/templates/scripts depth under an existing skill; pin protects from curator): call action=create IMMEDIATELY in the same turn when you discover a new technique, solve a hard problem after dead ends, find a workaround, or complete a reusable multi-step procedure — do not wait to be asked. Writes SKILL.md (name kebab-case, description, whenToUse, procedure, pitfalls, verification; pass candidateId to resolve a pending candidate). Prefer patch on an existing evolved skill over a near-duplicate; list first when unsure. patch/view/archive only work on skills you created.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'patch', 'view', 'list', 'archive', 'write_file', 'remove_file', 'pin', 'unpin', 'search'] },
          name: { type: 'string', description: 'Skill name, kebab-case' },
          description: { type: 'string', description: 'One-line routing description (max 300 chars)' },
          whenToUse: { type: 'string' },
          procedure: { type: 'string', description: 'Numbered reusable steps' },
          pitfalls: { type: 'string', description: 'Failure modes and how to avoid them' },
          verification: { type: 'string', description: 'How to confirm it worked' },
          body: { type: 'string', description: 'Full markdown body instead of the four sections' },
          candidateId: { type: 'string', description: 'Pending candidate this resolves' },
          filePath: { type: 'string', description: 'Support file: references/<topic>.md | templates/<file> | scripts/<file> | assets/<file> (view/write_file/remove_file)' },
          content: { type: 'string', description: 'Support file content for write_file' },
          query: { type: 'string', description: 'Search query for action=search' },
        },
        required: ['action'],
      },
      output: textOutput,
      execute: (args, exec) => {
        if (exec?.agent) lastAgent = exec.agent;
        if (['create', 'patch', 'write_file'].includes(args?.action)) pendingCheckpoint = null;
        return skillManage(args);
      },
    });
    registerTool({
      name: 'evolve_lesson',
      description: 'Record lessons/errors/rules/preferences proactively, in the same turn they occur (bounded store: full budget refuses with current entries — consolidate/replace instead of piling up; one fact one home, preference=user, error/lesson/rule=environment): user corrected you, an error cost time and you found the fix, a tool/environment quirk bit you, user stated a preference or standing rule. kind=error|rule|preference|lesson. Duplicates reinforce instead of piling up. Pass candidateId to resolve a pending candidate. action=list|archive to manage.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['record', 'list', 'archive', 'replace', 'consolidate', 'search', 'usage'] },
          kind: { type: 'string', enum: ['error', 'lesson', 'rule', 'preference'] },
          text: { type: 'string', description: 'One compact, generalizable statement (max 1000 chars)' },
          id: { type: 'string', description: 'Lesson id for archive/replace' },
          ids: { type: 'array', items: { type: 'string' }, description: 'Lesson ids to merge for consolidate' },
          query: { type: 'string', description: 'Search query for action=search' },
          candidateId: { type: 'string' },
        },
        required: ['action'],
      },
      output: textOutput,
      execute: (args, exec) => {
        if (exec?.agent) lastAgent = exec.agent;
        if (['record', 'replace', 'consolidate'].includes(args?.action)) pendingCheckpoint = null;
        return lessonTool(args);
      },
    });
    registerTool({
      name: 'evolve_candidates',
      description: 'List pending learning candidates detected by the plugin, or dismiss/done one by id (with a reason for dismiss). Process candidates before finishing a turn.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'dismiss', 'done'] },
          id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['action'],
      },
      output: textOutput,
      execute: (args, exec) => { if (exec?.agent) lastAgent = exec.agent; return candidatesTool(args); },
    });
    registerTool({
      name: 'evolve_note',
      description: 'Working notes — the third memory tier. Note = task state (in-progress work, hypothesis being tested, measured numbers, "file X is where to fix", pending user decision); lesson = durable fact; skill = reusable procedure. Unsure or task-specific -> note; true long-term -> evolve_lesson; repeatable steps -> evolve_skill_manage. scope=workspace (default, follows this project across sessions) | global | session (dies with the session, never injected later). Pinned + recent workspace/global notes are injected compactly each turn; full text via list/search. Mark done when finished (auto-archives later); promote when a note matures into a durable lesson. Active cap per workspace refuses with the current list — done/delete/consolidate instead of piling up. Workspace notes are mutable only from their own workspace (global anywhere); allowCrossWorkspace=true is the explicit, deliberate override for another project\'s note.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'list', 'search', 'done', 'delete', 'pin', 'unpin', 'promote'] },
          id: { type: 'string', description: 'Note id for update/done/delete/pin/unpin/promote' },
          title: { type: 'string', description: 'Short title (max 200 chars)' },
          body: { type: 'string', description: 'Note body (max 4000 chars by default)' },
          scope: { type: 'string', enum: ['workspace', 'global', 'session'], description: 'Default workspace' },
          tags: { type: 'array', items: { type: 'string' } },
          pinned: { type: 'boolean', description: 'Pin on add (always injected first)' },
          query: { type: 'string', description: 'Search query for action=search' },
          includeDone: { type: 'boolean', description: 'List also done/promoted notes' },
          allowCrossWorkspace: { type: 'boolean', description: 'Explicit override: mutate a note belonging to another workspace (default false; refused otherwise)' },
          kind: { type: 'string', enum: ['error', 'lesson', 'rule', 'preference'], description: 'Lesson kind for promote (default lesson)' },
          text: { type: 'string', description: 'Lesson text for promote (default: title + body)' },
        },
        required: ['action'],
      },
      output: textOutput,
      execute: (args, exec) => {
        if (exec?.agent) lastAgent = exec.agent;
        return noteTool(args, exec);
      },
    });
    registerTool({
      name: 'evolve_reflect',
      description: 'YOUR decision to review what to learn, anytime you judge the moment right — after a hard/multi-step task, a correction+fix cycle, noticing a pattern across turns, before context compaction, end of a long session. Do NOT wait for the fixed cadence counters; they are only a safety net. Requires your reason (recorded). scope=memory|skill|combined, optional focus hint. Starts the background review immediately, or returns a self-review checklist to work through yourself when no background channel exists. Cooldown applies — do not call mechanically every turn; if you already know what to save, save it directly instead.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['memory', 'skill', 'combined'], description: 'What to review (default combined)' },
          reason: { type: 'string', description: 'Why a review is worth it NOW, in your own words (required, max 300 chars)' },
          focus: { type: 'string', description: 'Optional thread/topic the review should weigh first' },
        },
        required: ['reason'],
      },
      output: textOutput,
      execute: (args, exec) => {
        if (exec?.agent) lastAgent = exec.agent;
        pendingCheckpoint = null; // agent decided; checkpoint served its purpose
        if (!rt.isEnabled()) {
          return { ok: false, refused: 'disabled', message: 'dsh-self-evolve is OFF (/evolve on to enable).' };
        }
        const result = scheduler.reflect({
          scope: args?.scope ?? 'combined',
          reason: args?.reason,
          focus: args?.focus,
          inReview: Boolean(scheduler.running),
          noteCtx: noteCtxFrom(exec?.agent),
        });
        if (result.ok) receipt(`agent reflect ${result.scope} (${result.mode}): ${result.reason}`);
        return result;
      },
    });
  }

  // ---- /evolve command ---------------------------------------------------------
  const statusText = () => {
    const skills = L.list();
    const ours = skills.filter((s) => s.ours);
    return [
      `dsh-self-evolve: ${rt.isEnabled() ? 'ON' : 'OFF'} (mode=${config.mode})`,
      `skills: ${ours.length} evolved / ${skills.length} total in ${S.skillsRoot}`,
      `staged (draft): ${L.listStaging().join(', ') || '-'}`,
      `lessons active: ${S.activeLessons().length} (memory ${S.lessonUsage('memory')}/${config.memoryCharLimit} chars, user ${S.lessonUsage('user')}/${config.userCharLimit} chars)`,
      `candidates pending: ${S.pendingCandidates().length}`,
      (() => {
        const c = N.counts(noteCtxFrom(lastAgent));
        return `notes active: workspace=${c.workspace} (all workspaces=${c.workspaceTotal}) global=${c.global} session=${c.session} done/promoted=${c.done}${N.enabled ? '' : ' (notes.enabled=false)'}`;
      })(),
      scheduler.statusLine(),
      `data: ${S.dataDir}`,
      'commands: /evolve status|pending|list|notes [scope]|note done <id>|review [bg]|study <topic>|approve <name>|undo <ledgerId>|curator [consolidate]|on|off',
    ].join('\n');
  };

  if (ctx.commands && typeof ctx.commands.register === 'function') {
    ctx.commands.register({
      name: 'evolve',
      description: 'Self-evolution: status, pending candidates, skills, working notes, force review, study a topic into a skill, undo, on/off',
      input: { hint: '[status|pending|list|notes [scope]|note done <id>|review [bg]|study <topic>|approve <name>|undo <ledgerId>|curator|on|off]' },
      async handler(invocation) {
        if (invocation.agent) lastAgent = invocation.agent;
        const raw = String(invocation.rawInput ?? '').trim();
        const [sub = 'status', arg] = raw.split(/\s+/).filter(Boolean);
        try {
          switch (sub) {
            case 'status':
              return { kind: 'success', text: statusText() };
            case 'pending': {
              const pending = S.pendingCandidates();
              return {
                kind: 'success',
                text: pending.length
                  ? pending.map((c) => `${c.id} [${c.kind}] ${c.summary}\n  evidence: ${c.evidence}`).join('\n')
                  : 'No pending candidates.',
              };
            }
            case 'list': {
              const skills = L.list();
              return {
                kind: 'success',
                text: skills.length
                  ? skills.map((s) => `${s.ours ? '🧬' : '✋'} ${s.name} — ${s.description}`).join('\n')
                  : 'No skills found.',
              };
            }
            case 'notes': {
              const scope = ['workspace', 'global', 'session'].includes(arg) ? arg : undefined;
              const notes = N.list({ scope, includeDone: true }, noteCtxFrom(invocation.agent ?? lastAgent));
              return {
                kind: 'success',
                text: notes.length
                  ? notes.map((n) => `${n.pinned ? '📌 ' : ''}${n.id} [${n.scope}/${n.status}] ${n.title}`).join('\n')
                  : 'No working notes.',
              };
            }
            case 'note': {
              const parts = raw.split(/\s+/).filter(Boolean);
              if (parts[1] !== 'done' || !parts[2]) {
                return { kind: 'error', text: 'Usage: /evolve note done <id> (see /evolve notes)' };
              }
              const result = N.done(parts[2], noteCtxFrom(invocation.agent ?? lastAgent));
              return { kind: 'success', text: `Note done: ${result.note.id} ${result.note.title}` };
            }
            case 'study': {
              const topic = raw.replace(/^study\b\s*/i, '').trim();
              if (!topic) return { kind: 'error', text: 'Usage: /evolve study <topic, URL, or text to learn>' };
              const agent = invocation.agent ?? lastAgent;
              if (agent && typeof agent.followup === 'function') {
                agent.followup({
                  id: crypto.randomUUID(),
                  role: 'user',
                  content: [{ type: 'text', text: buildStudyPrompt(topic) }],
                  source: { kind: 'dsh-self-evolve-study' },
                });
                return { kind: 'success', text: `Studying: ${topic} — the agent will research it and save a skill.` };
              }
              return {
                kind: 'success',
                text: `No agent channel to inject the study prompt. Paste this to the agent:\n\n${buildStudyPrompt(topic)}`,
              };
            }
            case 'review': {
              if (arg === 'bg' || arg === 'background') {
                const started = scheduler.start('combined', { trigger: 'manual', noteCtx: noteCtxFrom(invocation.agent ?? lastAgent) });
                return {
                  kind: 'success',
                  text: started
                    ? 'Background self-improvement review started; result lands in /evolve status + ledger.'
                    : `Background review not started. ${scheduler.statusLine()}`,
                };
              }
              const added = S.addCandidates(T.flush());
              return {
                kind: 'success',
                text: added.length
                  ? `Review queued ${added.length} candidate(s): ${added.map((c) => `${c.id} [${c.kind}]`).join(', ')}. They appear in runtime context for the model to process.`
                  : 'Review found no new candidates in the current turn window.',
              };
            }
            case 'approve': {
              if (!arg) return { kind: 'error', text: 'Usage: /evolve approve <name>' };
              const result = L.approve(arg);
              return { kind: 'success', text: `Approved skill ${result.name} → ${result.path} (${result.ledgerId})` };
            }
            case 'undo': {
              if (!arg) {
                const recent = S.ledger(10);
                return {
                  kind: 'success',
                  text: `Usage: /evolve undo <ledgerId>\nRecent ledger:\n${recent.map((e) => `${e.id} ${e.action} ${e.target}`).join('\n') || '(empty)'}`,
                };
              }
              return { kind: 'success', text: undoLedgerEntry(S, L, arg, N) };
            }
            case 'curator': {
              const report = L.curate();
              let extra = '';
              if (arg === 'consolidate' || config.curatorConsolidate) {
                extra = scheduler.startCuratorConsolidation()
                  ? ' Umbrella consolidation review started (background).'
                  : ' Umbrella consolidation not started (no background channel or already running).';
              }
              return {
                kind: 'success',
                text: `Curator: stale=[${report.stale.join(', ')}] archived=[${report.archived.join(', ')}] reactivated=[${(report.reactivated ?? []).join(', ')}].${extra}`,
              };
            }
            case 'on':
            case 'off': {
              const state = S.state();
              state.enabledOverride = sub === 'on';
              S.saveState(state);
              return { kind: 'success', text: `dsh-self-evolve ${sub.toUpperCase()}` };
            }
            default:
              return { kind: 'error', text: `Unknown subcommand "${sub}".\n${statusText()}` };
          }
        } catch (error) {
          return { kind: 'error', text: `Error: ${error?.message ?? error}` };
        }
      },
    });
  }

  receipt(`loaded (mode=${config.mode}, enabled=${rt.isEnabled()}, skillsRoot=${S.skillsRoot})`);
  return rt;
}

export const __internals = { normalizeConfig, Store, SkillLibrary, NoteStore, TurnTracker, buildDigest, GUIDE, ReviewScheduler, TranscriptRing, buildStudyPrompt };
