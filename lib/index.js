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
import { SkillLibrary, undoLedgerEntry } from './skills.js';
import { TurnTracker } from './signals.js';
import { GUIDE, buildDigest } from './prompt.js';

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
  const state = store.state();
  const tracker = new TurnTracker(config, { sequenceCounts: state.sequenceCounts ?? {} });

  const isEnabled = () => {
    const override = store.state().enabledOverride;
    return override === undefined ? config.enabled : override;
  };

  return { config, store, library, tracker, isEnabled };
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
  const { store: S, library: L, tracker: T } = rt;

  const receipt = (message) => logger?.info?.(`dsh-self-evolve: ${message}`);

  // ---- signal capture -------------------------------------------------------
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (!rt.isEnabled()) return;
        const candidates = T.observe(event);
        if (event?.type === 'turn/end') {
          const state = S.state();
          state.sequenceCounts = T.sequenceCounts;
          S.saveState(state);
          S.bumpTurn();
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
        text: () => (rt.isEnabled() ? buildDigest(S, config) : ''),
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
        return L.view(args.name);
      case 'create': {
        const result = L.create(args);
        receipt(`${result.staged ? 'staged' : 'created'} skill ${result.foldedInto ?? result.name} (${result.ledgerId})`);
        return result;
      }
      case 'patch': {
        const result = L.patch(args.name, args);
        receipt(`patched skill ${result.name} (${result.ledgerId})`);
        return result;
      }
      case 'archive': {
        const result = L.archive(args.name);
        receipt(`archived skill ${result.name} (${result.ledgerId})`);
        return result;
      }
      default:
        throw new Error(`unknown action "${action}" (create|patch|view|list|archive)`);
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
        receipt(`${result.reinforced ? 'reinforced' : 'recorded'} ${kind} ${result.entry.id}`);
        return result;
      }
      case 'archive':
        return S.archiveLesson(args.id);
      default:
        throw new Error(`unknown action "${action}" (record|list|archive)`);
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

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'evolve_skill_manage',
      description: 'Manage your self-evolved skill library. action=create writes a reusable SKILL.md (name kebab-case, description, whenToUse, procedure, pitfalls, verification; pass candidateId to resolve a pending candidate). Near-duplicates fold into the existing skill. patch/view/archive only work on skills you created. list shows all skills and which are yours.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'patch', 'view', 'list', 'archive'] },
          name: { type: 'string', description: 'Skill name, kebab-case' },
          description: { type: 'string', description: 'One-line routing description (max 300 chars)' },
          whenToUse: { type: 'string' },
          procedure: { type: 'string', description: 'Numbered reusable steps' },
          pitfalls: { type: 'string', description: 'Failure modes and how to avoid them' },
          verification: { type: 'string', description: 'How to confirm it worked' },
          body: { type: 'string', description: 'Full markdown body instead of the four sections' },
          candidateId: { type: 'string', description: 'Pending candidate this resolves' },
        },
        required: ['action'],
      },
      output: textOutput,
      execute: skillManage,
    });
    ctx.tools.register({
      name: 'evolve_lesson',
      description: 'Record/list/archive lessons, errors, rules and user preferences that must survive across sessions. kind=error for a failure + fix, rule for a standing instruction, preference for user taste, lesson otherwise. Duplicates reinforce instead of piling up. Pass candidateId to resolve a pending candidate.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['record', 'list', 'archive'] },
          kind: { type: 'string', enum: ['error', 'lesson', 'rule', 'preference'] },
          text: { type: 'string', description: 'One compact, generalizable statement (max 1000 chars)' },
          id: { type: 'string', description: 'Lesson id for archive' },
          candidateId: { type: 'string' },
        },
        required: ['action'],
      },
      output: textOutput,
      execute: lessonTool,
    });
    ctx.tools.register({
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
      execute: candidatesTool,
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
      `lessons active: ${S.activeLessons().length}`,
      `candidates pending: ${S.pendingCandidates().length}`,
      `data: ${S.dataDir}`,
      'commands: /evolve status|pending|list|review|approve <name>|undo <ledgerId>|curator|on|off',
    ].join('\n');
  };

  if (ctx.commands && typeof ctx.commands.register === 'function') {
    ctx.commands.register({
      name: 'evolve',
      description: 'Self-evolution: status, pending candidates, skills, force review, undo, on/off',
      input: { hint: '[status|pending|list|review|approve <name>|undo <ledgerId>|curator|on|off]' },
      async handler(invocation) {
        const [sub = 'status', arg] = String(invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean);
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
            case 'review': {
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
              return { kind: 'success', text: undoLedgerEntry(S, L, arg) };
            }
            case 'curator': {
              const report = L.curate();
              return { kind: 'success', text: `Curator: stale=[${report.stale.join(', ')}] archived=[${report.archived.join(', ')}]` };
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

export const __internals = { normalizeConfig, Store, SkillLibrary, TurnTracker, buildDigest, GUIDE };
