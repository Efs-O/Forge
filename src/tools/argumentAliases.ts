/**
 * Argument names a model reaches for that the tool it called does not declare.
 *
 * Two kinds, and they are treated differently, because guessing wrong about one
 * of them runs the wrong thing.
 *
 * A name that means exactly a declared argument, and carries the same shape of
 * value, is rewritten before validation and the call simply runs — the same
 * precedent as the quoted-boolean coercion in `ToolRegistry.invalidArgs`. The
 * session log still records the raw arguments, so the habit stays measurable
 * after the refusal disappears.
 *
 * A name whose value could not be that argument — an array of command names
 * where a command string is wanted, a label where a path is wanted — is never
 * rewritten. The refusal just names the argument the model meant, and stays
 * silent when that argument is already in the call.
 *
 * Measured 2026-11-16: 9 of the day's 21 tool refusals were a wrong argument
 * name, and every one of them cost a round.
 */

/** Declared argument a wrong name stands for, per tool. */
const ARG_REWRITES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // `path` is what every other Forge file tool names its target and `glob` is
  // ripgrep's own flag; both carry exactly what `include` carries — a glob, a
  // file or a folder. `include` accepts a path outside the workspace too, so a
  // rewrite cannot mean something the tool would not otherwise have done.
  grep_search: { path: 'include', glob: 'include' },
};

/**
 * A tool whose arguments were renamed outright, with the exact refusal its old
 * shape gets. `docs/plans/STANDARD_TOOL_SHAPES_PLAN.md` § "Old-shape refusals":
 * one table, checked in `toolCallPreflight` before `invalidArgs`, approval and
 * the handler, and again in `ToolRegistry.dispatch` for the callers that skip
 * preflight (`benchmark/toolHost.ts`, `contactWebTools.ts`). No old shape runs
 * by any route, so a handler never has to accept two names.
 *
 * `keys` are matched wherever they sit: registry validation does not look at
 * keys inside array items (`ToolRegistry.ts:102`), and the later rows in that
 * table (`update_plan` `text`, `ask_user` `prompt`) only appear inside an
 * entry. A row for a tool still carries its own refusal line, so the model
 * that copied an old call out of its history gets the shape it needs back.
 */
const RETIRED_SHAPES: Readonly<
  Record<
    string,
    {
      readonly keys: readonly string[];
      readonly refusal: string;
      /**
       * A KEPT key whose VALUE this tool no longer accepts, and the retired
       * values it is refused for. Checked wherever the key sits, and inside an
       * array under it, so `plan: [{status: "done"}]` is caught as surely as a
       * top-level one. Only the value of the named key is judged: free text
       * elsewhere may hold the same word (a step called "mark done items" is a
       * perfectly good step).
       */
      readonly values?: Readonly<Record<string, readonly string[]>>;
      /**
       * Old keys judged at the TOP LEVEL only, because the same name is still
       * legal deeper down: `ask_user` retired its top-level `options` list but a
       * question still carries its own.
       */
      readonly topLevelKeys?: readonly string[];
      /**
       * `parent[].child`: an array under `child` inside each entry of the array
       * at `parent` whose ENTRIES this tool stopped accepting in that plain
       * form. `ask_user` took an option as the bare string `"Fast"` and now
       * takes only `{"label": "Fast"}`, which no key name can tell.
       */
      readonly noStringEntries?: readonly string[];
    }
  >
> = {
  edit_file: {
    keys: ['path', 'old_str', 'new_str', 'edits'],
    refusal:
      'Error: edit_file takes file_path, old_string and new_string; path, old_str, new_str and edits are gone. Make several edits with several calls.',
  },
  read_file: {
    keys: ['path', 'start_line', 'end_line', 'numbered', 'reads'],
    refusal:
      'Error: read_file takes file_path, offset (first line) and limit (line count); path, start_line, end_line, numbered and reads are gone. Read several files with several calls.',
  },
  write_file: {
    keys: ['path'],
    refusal: 'Error: write_file takes file_path and content; path is now file_path.',
  },
  // `path` itself is still the one argument `delete_file` takes, so only the
  // batch form is retired here.
  delete_file: {
    keys: ['paths'],
    refusal:
      'Error: delete_file takes one path per call; paths is gone. Delete several targets with several calls.',
  },
  shell: {
    keys: ['timeout_ms', 'background'],
    refusal:
      'Error: shell takes timeout (ms) and run_in_background; timeout_ms and background are gone.',
  },
  // `text` sits only inside an entry, and `items` was the whole list, so the
  // two old keys plus the two old status words cover every way the old call
  // could be written. `active` and `done` are still the STORED words; only the
  // input stops accepting them (note D), which is why the value check lives
  // here rather than in the handler's schema.
  update_plan: {
    keys: ['items', 'text'],
    values: { status: ['active', 'done'] },
    refusal:
      'Error: update_plan takes plan: [{step, status}] with status pending, in_progress or completed; items, text, active and done are gone.',
  },
  // `prompt` was both the shared preamble and the question's own text, and
  // `placeholder` only ever sat at the top level, so both are refused wherever
  // they sit. `options` was the single-question choice list but is still a legal
  // key inside a question, so only a top-level one is refused. A question's
  // options used to take bare strings, which the key walk cannot see.
  ask_user: {
    keys: ['prompt', 'placeholder'],
    topLevelKeys: ['options'],
    noStringEntries: ['questions[].options'],
    refusal:
      'Error: ask_user takes questions: [{question, options: [{label}]}]; prompt, placeholder, top-level options and string options are gone.',
  },
};

/** Every key name a call carries, at the top level and inside every entry. */
function collectKeyNames(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeyNames(entry, into);
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    into.add(key);
    collectKeyNames(child, into);
  }
}

/**
 * True when an array listed by `paths` (in `parent[].child` form) holds an entry
 * of a plain form the tool stopped accepting: here, a string where an option
 * object is required. A `questions` entry that is not an object at all is left
 * alone — the schema names that one in its own line.
 */
function holdsPlainStringEntry(value: unknown, paths: readonly string[]): boolean {
  if (!plainObject(value)) return false;
  for (const spec of paths) {
    const parts = /^([^.[\]]+)\[\]\.(.+)$/.exec(spec);
    if (!parts) continue;
    const parent = value[parts[1]!];
    if (!Array.isArray(parent)) continue;
    for (const entry of parent) {
      if (!plainObject(entry)) continue;
      const list = entry[parts[2]!];
      if (Array.isArray(list) && list.some((item) => typeof item === 'string')) return true;
    }
  }
  return false;
}

/**
 * True when a kept key somewhere in the call holds a value the tool stopped
 * accepting: the value itself is one of the retired strings, or an array under
 * that key contains one. Everything else in the tree is walked, because the
 * retired value usually sits inside an entry the top level only lists.
 */
function holdsRetiredValue(
  value: unknown,
  retired: Readonly<Record<string, readonly string[]>>,
): boolean {
  if (Array.isArray(value)) return value.some((entry) => holdsRetiredValue(entry, retired));
  if (!plainObject(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    const values = retired[key];
    if (values) {
      const isRetired = (candidate: unknown): boolean =>
        typeof candidate === 'string' && values.includes(candidate);
      if (isRetired(child)) return true;
      if (Array.isArray(child) && child.some(isRetired)) return true;
    }
    if (holdsRetiredValue(child, retired)) return true;
  }
  return false;
}

/**
 * The refusal for a call still written in a shape this tool no longer takes.
 * Any old key present refuses, even when the new keys are there too: a call
 * that carries both is the model copying an old call and adding the new ones,
 * and running it would mean guessing which half it meant.
 */
export function retiredShapeRefusal(
  name: string,
  args: Record<string, unknown> | undefined,
): string | undefined {
  const row = RETIRED_SHAPES[name];
  if (!row || args === undefined) return undefined;
  const present = new Set<string>();
  collectKeyNames(args, present);
  for (const key of row.keys) {
    if (present.has(key)) return row.refusal;
  }
  if (row.topLevelKeys) {
    for (const key of row.topLevelKeys) {
      if (Object.hasOwn(args, key)) return row.refusal;
    }
  }
  if (row.noStringEntries && holdsPlainStringEntry(args, row.noStringEntries)) return row.refusal;
  if (row.values && holdsRetiredValue(args, row.values)) return row.refusal;
  return undefined;
}

/** The arguments a wrong key was reaching for, per tool and wrong key. Never rewrites. */
const ARG_HINTS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  // Claude Code's Bash tool fields: `command_names` is an array of names and
  // `subject` is a label, so neither can become `command`.
  shell: { command_names: ['command'], subject: ['command'] },
  // read_file has no length argument at all; a caller wanting one wants a
  // range, so both ends are named. A hint that reads as one quoted key is one
  // a weak model sends back verbatim, and the round is spent again.
  read_file: { max_chars: ['offset', 'limit'] },
  // The result returns suggested_next_wait_ms and a model echoes that name back as
  // an argument. The row was keyed `monitor_execution` until 2026-12-01 merged that
  // tool into `execution` (AGENT_HANDOFF_SIMPLIFY_PLAN.md G).
  execution: { suggested_next_wait_ms: ['wait_ms'] },
};

/** `"a"`, or `"a" or "b"` — the arguments a refusal points at, quoted. */
function quoteAlternatives(items: readonly string[]): string {
  const quoted = items.map((item) => `"${item}"`);
  if (quoted.length < 3) return quoted.join(' or ');
  return `${quoted.slice(0, -1).join(', ')} or ${quoted[quoted.length - 1]}`;
}

/**
 * A folder `find_files` was given as `path`, in the form its `pattern` can take.
 * Empty means the workspace root. Undefined means this folder cannot become a
 * pattern prefix — an absolute path or a `..` segment, where the fold would
 * invent a search the tool was never asked to run.
 */
function findFilesFolder(value: string): string | undefined {
  const folder = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (folder === '' || folder === '.') return '';
  if (folder.startsWith('/') || /^[A-Za-z]:/.test(folder)) return undefined;
  if (folder.split('/').includes('..')) return undefined;
  return folder;
}

/**
 * Fold a `find_files` folder argument into the glob pattern instead of refusing
 * it. `find_files` has no folder argument — its `pattern` is anchored at the
 * workspace root — and a folder is a prefix of the pattern that means the same
 * search. Measured 2026-11-18: a laptop test on 0.17.195 sent
 * `{"pattern":"*","path":"."}` and spent a round resending a call that had
 * already been understood; most agent tool sets give a find tool a folder
 * argument, so models keep sending one. Only fires while the advertised schema
 * has `pattern` and no `path`, so it switches itself off if the tool ever gains
 * a real folder argument.
 */
function foldFindFilesPath(
  properties: Record<string, unknown>,
  present: Record<string, unknown>,
): void {
  if (!Object.hasOwn(properties, 'pattern') || Object.hasOwn(properties, 'path')) return;
  const value = present['path'];
  if (typeof value !== 'string') return;
  const folder = findFilesFolder(value);
  if (folder === undefined) return;
  const pattern = present['pattern'];
  if (typeof pattern === 'string' && pattern.trim().length > 0) {
    present['pattern'] = folder === '' ? pattern : `${folder}/${pattern}`;
  } else {
    present['pattern'] = folder === '' ? '**/*' : `${folder}/**`;
  }
  delete present['path'];
}

/**
 * Rename every wrong-but-equivalent key onto its declared argument, in place on
 * the live `args` object, so the handler and the schema checks both see the real
 * name. A key is rewritten only when its value is a string, the target is a
 * declared argument, and the target is absent: a call that sends both `include`
 * and `path` is ambiguous, and stays a refusal. `find_files` gets the one
 * non-renaming repair here, `foldFindFilesPath`, which folds a folder into a
 * pattern rather than moving a key.
 */
export function applyArgumentRewrites(
  name: string,
  properties: unknown,
  present: Record<string, unknown>,
): void {
  if (typeof properties !== 'object' || properties === null) return;
  if (name === 'find_files') foldFindFilesPath(properties as Record<string, unknown>, present);
  const rewrites = ARG_REWRITES[name];
  if (!rewrites) return;
  for (const [wrong, target] of Object.entries(rewrites)) {
    const value = present[wrong];
    if (typeof value !== 'string') continue;
    if (!Object.hasOwn(properties, target)) continue;
    if (present[target] !== undefined) continue;
    present[target] = value;
    delete present[wrong];
  }
}

/** The arguments this wrong key was reaching for, unless the first is already in the call. */
function intendedArguments(
  name: string,
  key: string,
  present: Record<string, unknown>,
): readonly string[] | undefined {
  const hint = ARG_HINTS[name]?.[key];
  if (!hint) return undefined;
  const first = hint[0];
  if (!first || present[first] !== undefined) return undefined;
  return hint;
}

/** True only for a plain object — never an array or a class instance. */
function plainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The refusal for keys this tool does not declare.
 *
 * Three answers, in the order the model needs them. A single unknown key whose
 * value is the tool's own arguments wrapped in an object says where they belong;
 * a single unknown key the model was reaching for something else with names that
 * something; anything else lists the declared keys and says nothing ran.
 */
export function unknownArgumentRefusal(
  name: string,
  unknown: readonly string[],
  declaredKeys: readonly string[],
  advertisedProperties: Record<string, unknown>,
  present: Record<string, unknown>,
): string {
  const takes = `this tool takes: ${declaredKeys.join(', ')}.`;
  if (unknown.length === 1) {
    const key = unknown[0];
    const value = present[key];
    if (plainObject(value)) {
      const innerKeys = Object.keys(value);
      if (
        innerKeys.length > 0 &&
        innerKeys.every((innerKey) => Object.hasOwn(advertisedProperties, innerKey)) &&
        innerKeys.every((innerKey) => !Object.hasOwn(present, innerKey))
      ) {
        const inner = innerKeys.join(', ');
        return (
          `Error: ${name}: unknown argument "${key}"; its value holds this tool's own arguments (${inner}), ` +
          `which go at the top level, not inside "${key}". This tool takes: ${declaredKeys.join(', ')}. ` +
          `Nothing ran. Resend the call with ${inner} moved out of "${key}".`
        );
      }
    }
    const intended = intendedArguments(name, key, present);
    if (intended) {
      const named = quoteAlternatives(intended);
      return (
        `Error: ${name}: unknown argument "${key}"; did you mean ${named}? ${takes} ` +
        `Nothing ran. Resend the call with ${named} instead.`
      );
    }
    return (
      `Error: ${name}: unknown argument "${key}"; ${takes} Nothing ran. ` +
      'Resend the call without it, or use the argument that means what you intended.'
    );
  }
  const quoted = unknown.map((key) => `"${key}"`).join(', ');
  return (
    `Error: ${name}: unknown arguments ${quoted}; ${takes} Nothing ran. ` +
    'Resend the call without them, or use the arguments that mean what you intended.'
  );
}
