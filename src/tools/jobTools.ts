/**
 * `manage_jobs` is the single persistent-job tool (B2, D4), one action per
 * call. It is advertised in every conversation when `jobs.enabled`, with read
 * for `list`/`get`, write for changes, and dangerous delete (Clanker approves it
 * only in an attended chat). `run_now` marks the next tick; `discuss` opens and
 * seeds the job chat (B.6).
 */

import * as path from 'path';
import type { ForgeConfig } from '../config/types';
import type { JobStore } from '../jobs/JobStore';
import { JOB_SCHEDULE_KINDS } from '../jobs/jobSchema';
import { jobSlug } from '../jobs/jobId';
import type { JobDiscussionHost } from '../jobs/jobDiscuss';
import { CLI_AGENT_CONSENT_DETAIL, needsCliConsent } from '../jobs/cliAgentGate';
import { JOB_DELETE_KEY } from '../approval/approvalKeyGrammar';
import { jobDefaultModel } from '../config/jobsSchema';
import type { RegisteredTool } from './ToolRegistry';
import { ACTIONS, runManageJobs, type Action } from './jobToolActions';
import { parseJsonValue } from '../util/jsonInput';

export interface ManageJobsDeps {
  store: JobStore;
  getConfig: () => ForgeConfig;
  /** Host facade for `discuss`. A lazy getter (the sidebar provider is created
   * after the tool registry); undefined until wired, in which case `discuss`
   * degrades to a clear error and the other actions still work. */
  hostFacade?: () => JobDiscussionHost | undefined;
  /** Injectable for tests. */
  now?: () => Date;
  /** Writes `jobs.allow_cli_agents: true` (the user approved the consent card). */
  allowCliAgents?: () => void;
  /** Injectable platform boundary for the Windows-only `wake` option. */
  platform?: NodeJS.Platform;
}

/** The actions that mutate a job (need `write`). */
const WRITE_ACTIONS: ReadonlySet<Action> = new Set([
  'create',
  'update',
  'pause',
  'resume',
  'run_now',
  'discuss',
]);

/** `delete` is the only action that removes a job. */
const DELETE_ACTION: Action = 'delete';

function jobAdditionalPermissions(args: Record<string, unknown>): Array<'write' | 'delete'> {
  const action = args['action'];
  if (action === DELETE_ACTION) return ['delete'];
  if (typeof action === 'string' && (WRITE_ACTIONS as ReadonlySet<string>).has(action)) {
    return ['write'];
  }
  return [];
}

function jobMutationPaths(deps: ManageJobsDeps, args: Record<string, unknown>): string[] {
  const action = args['action'];
  const mutates =
    action === DELETE_ACTION ||
    (typeof action === 'string' && (WRITE_ACTIONS as ReadonlySet<string>).has(action));
  if (!mutates) return []; // Undo copies the files the action writes or removes
  if (action === 'create') {
    const definition = args['definition'];
    const name =
      definition !== null &&
      typeof definition === 'object' &&
      !Array.isArray(definition) &&
      'name' in definition
        ? definition.name
        : undefined;
    if (typeof name !== 'string' || !name.trim()) return [];
    const slug = jobSlug(name); // a collision may add a suffix; both files stay here
    return [
      path.join(deps.store.root, `${slug}.json`),
      path.join(deps.store.root, 'state', `${slug}.json`),
    ];
  }
  const id = typeof args['job'] === 'string' ? args['job'] : undefined;
  if (!id) return [];
  return [
    path.join(deps.store.root, `${id}.json`),
    path.join(deps.store.root, 'state', `${id}.json`),
    ...(action === DELETE_ACTION ? [path.join(deps.store.root, 'runs', `${id}.jsonl`)] : []),
  ];
}

async function jobApproval(
  deps: ManageJobsDeps,
  args: Record<string, unknown>,
): Promise<Awaited<ReturnType<NonNullable<RegisteredTool['approval']>>>> {
  // The CLI-consent branch stays dangerous, so the turn cannot consent for itself.
  if (needsCliConsent(deps.getConfig(), jobModelOf(deps, args))) {
    return { dangerous: true, detail: CLI_AGENT_CONSENT_DETAIL };
  }
  if (args['action'] !== DELETE_ACTION) return undefined;
  const ref = args['job'];
  if (typeof ref === 'string' && ref.trim()) {
    const exact = (await deps.store.loadAll()).find((jf) => jf.job.id === ref);
    if (exact) {
      const { id, name } = exact.job;
      return {
        dangerous: true,
        detail: `Delete job "${name}" (${id}). Its definition, state, and run log are removed.`,
        approvalKey: `${JOB_DELETE_KEY}${id}`,
      };
    }
  }
  return {
    dangerous: true,
    detail: `Delete job "${String(args['job'] ?? '')}". Its definition, state, and run log are removed.`,
  };
}

function refuseNonObjectDefinition(
  action: 'create' | 'update',
  args: Record<string, unknown>,
): string {
  const definition = args['definition'];
  // A text definition that IS valid JSON was already read as the object
  // the schema declares (`repairDeclaredJsonArguments`, upstream of this
  // check), so a string reaching here is one that did not parse. Say what
  // broke: the old refusal blamed the string shape, which Forge accepts,
  // and the model resent the same broken text.
  if (typeof definition === 'string' && definition.trim().startsWith('{')) {
    try {
      parseJsonValue(definition);
    } catch (error) {
      const parserMessage = error instanceof Error ? error.message : String(error);
      return `Error: manage_jobs: \`${action}\`: \`definition\` arrived as text that is not valid JSON (${parserMessage}), so it could not be read as the job definition. Nothing ran. Send \`definition\` as a JSON object.`;
    }
  }
  // "not a string" only when it is one; a missing definition is simply missing.
  const asString = typeof definition === 'string' ? ', not a string' : '';
  const job = args['job'];
  if (typeof job === 'string' && job.trim().startsWith('{')) {
    return `Error: manage_jobs: \`${action}\` needs \`definition\`, the job definition as a JSON object${asString}. The definition was sent in \`job\`, which names an existing job (id or name). Nothing ran. Resend it as \`definition\`.`;
  }
  return `Error: manage_jobs: \`${action}\` needs \`definition\`, the job definition as a JSON object${asString}. Nothing ran.`;
}

function refuseInvalidJobDefinition(
  action: 'create' | 'update',
  args: Record<string, unknown>,
): string | undefined {
  const definition = args['definition'];
  if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
    return refuseNonObjectDefinition(action, args);
  }
  const schedule = 'schedule' in definition ? definition.schedule : undefined;
  if (schedule === null || typeof schedule !== 'object' || Array.isArray(schedule)) {
    return undefined;
  }
  const kind = 'kind' in schedule ? schedule.kind : undefined;
  if (kind !== undefined && !JOB_SCHEDULE_KINDS.some((accepted) => accepted === kind)) {
    return (
      `Error: manage_jobs: schedule.kind must be one of ${JOB_SCHEDULE_KINDS.join(', ')} ` +
      `(received ${JSON.stringify(kind)}).`
    );
  }
  return undefined;
}

function refuseBeforeJobApproval(args: Record<string, unknown>): string | undefined {
  const action = args['action'];
  if (action === 'create' || action === 'update') {
    const definitionIssue = refuseInvalidJobDefinition(action, args);
    if (definitionIssue) return definitionIssue;
  }
  if (
    typeof action === 'string' &&
    ACTIONS.some((accepted) => accepted === action) &&
    action !== 'list' &&
    action !== 'create' &&
    (typeof args['job'] !== 'string' || !args['job'].trim())
  ) {
    return `Error: manage_jobs: \`${String(action)}\` needs \`job\`, the id or name of an existing job (list them with {action:"list"}). Nothing ran.`;
  }
  return undefined;
}

function runManageJobsHandler(
  deps: ManageJobsDeps,
  args: Record<string, unknown>,
): Promise<string> {
  // Reached only past the approval card above, so a CLI model here was consented to.
  if (needsCliConsent(deps.getConfig(), jobModelOf(deps, args))) {
    if (!deps.allowCliAgents) {
      throw new Error('manage_jobs: set `jobs.allow_cli_agents: true` in config.yaml first.');
    }
    deps.allowCliAgents();
  }
  return runManageJobs(deps, args);
}

export function makeManageJobsTool(deps: ManageJobsDeps): RegisteredTool {
  const tool: RegisteredTool = {
    // Inline literal: the tool-audit catalog extracts this statically, so it
    // must be an object literal, not a reference to a const.
    definition: {
      type: 'function',
      function: {
        name: 'manage_jobs',
        description:
          'Manage persistent agent jobs: list, inspect, create, update, pause, resume, delete, run now, ' +
          "or open a job's discuss chat. Available in every chat when jobs are enabled. " +
          'For recurring work or work that must survive a restart; for one process exiting, use ' +
          "shell's `notify_on_exit` instead. " +
          '`update` takes a partial definition (for example only `schedule`), so "check at 08:00 instead" ' +
          'is one call. `delete` needs approval; an unattended run cannot approve it for itself. ' +
          '`run_now` runs the job soon, even when another VS Code window owns the job scheduler.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: [
                'list',
                'get',
                'create',
                'update',
                'pause',
                'resume',
                'delete',
                'run_now',
                'discuss',
              ],
              description:
                'What to do. `list` lists all jobs; `get` inspects one; `create` adds one; `update` ' +
                'changes one (partial definition); `pause`/`resume` toggle it; `delete` removes it ' +
                '(asks for approval); `run_now` runs it on the next tick; `discuss` opens its ' +
                'discuss chat.',
            },
            job: {
              type: 'string',
              description:
                'Required for every action except `list` and `create`. Pass the job id exactly as ' +
                '`list` shows it; `get` also accepts the name or a unique part of it. Never the ' +
                'job definition: that goes in `definition`.',
            },
            definition: {
              type: 'object',
              description:
                'For `create` and `update` only: the job definition (a partial for `update`). `create` requires `name`, `schedule`, `check` and `on_change`; `enabled` defaults to true, `wake` to false, `after` to stay_awake and `action` to null. Fields: ' +
                '`name` (string), `enabled` (bool), `wake` (bool), ' +
                '`after` (stay_awake: the machine stays awake; sleep_if_idle: after a scheduled wake, ' +
                'if nothing is busy and no keyboard or mouse input has happened since the resume, it sleeps again), ' +
                '`schedule` ({kind:interval,minutes} | {kind:daily,at:"HH:MM"} | {kind:weekly,days,at}), ' +
                '`check` ({kind:github_release,repo,asset_pattern?} | {kind:github_issue,repo,issue_number} ' +
                '| {kind:hf_discussion,repo,repo_type?,discussion_number} (needs huggingface.co in jobs.allowed_hosts) ' +
                '| {kind:disk_space,path,min_free_gb} | {kind:tool_usage} (writes daily tool-usage files, never notifies) | {kind:none} (no observation, so on_change delivers nothing; configured actions still run and may report)), `on_change` ({kind:notify} | {kind:summarize,focus[]}) — it has no mute value. To stop the whole job, including action reports, pause it with `enabled: false`, ' +
                '`action` (null | {kind:llamacpp_update,mode,asset_pattern} | {kind:agent_task,task,model?,max_minutes?,report?}). `report` defaults to failures_and_changes: a run that finds nothing new delivers nothing; set always when every run must report.',
            },
          },
          required: ['action'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    // `list`/`get` need only `read`; the mutating actions add `write`, and `delete` adds `delete`.
    // Derived from the validated `action` arg, never used for advertisement.
    additionalPermissionsForArgs: (args) => jobAdditionalPermissions(args),
    mutation: {
      paths: (args) => jobMutationPaths(deps, args),
      showDiff: false, // job files live outside the workspace, so there is no editor diff
    },
    // Advertised only when a `jobs:` block is present.
    advertise: () => deps.getConfig().jobs?.enabled === true,
    // Attended Clanker approves job deletion. Dangerous keeps an unattended or job
    // turn from consenting for itself unless a rule names its job-delete: key.
    approval: (args) => jobApproval(deps, args),
    refuseBeforeApproval: (args) => refuseBeforeJobApproval(args),
    handler: (args) => runManageJobsHandler(deps, args),
  };
  return tool;
}

/** The agent_task model a create/update would run on (an unset model takes the job default).
 *  A `jobs.default_model` naming a removed model is NOT reported here: this runs
 *  in the approval-card builder, where a throw would fail the tool call before
 *  the user sees anything. The runner reports it at the job start that actually
 *  needs the model (`AgentTaskRunner.run`), naming the field to fix. */
function jobModelOf(deps: ManageJobsDeps, args: Record<string, unknown>): string | undefined {
  if (args['action'] !== 'create' && args['action'] !== 'update') return undefined;
  const def = args['definition'];
  if (def === null || typeof def !== 'object' || Array.isArray(def) || !('action' in def)) {
    return undefined;
  }
  const action = def.action;
  if (
    action === null ||
    typeof action !== 'object' ||
    Array.isArray(action) ||
    !('kind' in action) ||
    action.kind !== 'agent_task'
  ) {
    return undefined;
  }
  const model = 'model' in action ? action.model : undefined;
  if (typeof model === 'string') return model;
  try {
    return jobDefaultModel(deps.getConfig());
  } catch {
    return undefined;
  }
}
