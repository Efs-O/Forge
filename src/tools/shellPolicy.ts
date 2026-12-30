import { getBuiltinDenyList, type ShellTokenRule } from './DenyList';
import { extractHeredocs, feedsHeredocToShell, openHeredocRule } from './shellHeredoc';
import { baseProgram, type ShellKind } from './shellCommandTokens';
import { parseCommand } from './shellCommandParse';
import { commandIsAllReadOnly } from './shellReadOnlyRules';
import { commandOpensSubstitution } from './shellCommandSubstitution';
import {
  executableStatements,
  expandLiteralBashAssignments,
  extractCommandStrings,
  isBashAssignmentOnly,
  isPurePwshExpression,
  maskBashAssignmentSubstitutions,
} from './shellCommandStrings';
import { commandMentionsCdpath, firstOwnerOnlyRedirect } from './ownerPathsShell';
import { ownerOnlySetForGuard } from './shellOwnerRule';
import { commandStartsElevation, scriptNestedCommands } from './shellScriptFiles';
import { redirectReachesHost } from './shellNetworkPrograms';
import { persistenceRedirectRule } from './shellPersistenceRules';
import { nestedShellCommands } from './shellNestedBlocks';
import {
  applyPolicyRewrites,
  assembleClassification,
  folderContextFor,
  scanStatements,
  secretReadsFor,
  takesOverStrongest,
} from './shellPolicyVerdict';
import type { ForgeConfig } from '../config/types';

export type ShellClass = 'read_only' | 'normal' | 'dangerous' | 'refused';

/** One parsed statement — its tokens, as `parseCommand` split them — and the list
 *  of them, so the phases below can name what they read without re-deriving it. */
export type ParsedStatements = ReturnType<typeof parseCommand>['statements'];
export type ParsedStatement = ParsedStatements[number];

/** What the gates need to judge a command: the config's extra secret patterns,
 *  the home folder `~` expands against, the folder the command's relative paths
 *  resolve against, and the owner-only roots (injectable throughout, so tests do
 *  not depend on who is logged in or on which window loaded which config). */
export interface ShellSecretCheck {
  getConfig?: () => ForgeConfig;
  home?: string;
  platform?: NodeJS.Platform;
  /** The shell tool's cwd. Without it a relative token cannot be judged, and
   *  only absolute paths in the command are checked — which is what a window
   *  with no folder open gets. */
  cwd?: string;
  /** The normalised absolute roots an agent may not change (`ownerPaths.ts`).
   *  Absent or empty: the owner guard is inert, so a wiring that never supplies
   *  it keeps the classifications it always had. */
  ownerOnly?: readonly string[];
  /** Injectable script reader so classification tests do not need filesystem fixtures. */
  readScript?: (absPath: string) => string | { error: string };
}

export interface ShellClassification {
  classification: ShellClass;
  rule?: ShellTokenRule;
  elevatedProcess?: boolean;
  /** The secret path this command reads even though the owner put that exact
   *  path in `permissions.secret_paths_allow`: the allow list may skip the card,
   *  never the chat's taint, so the tool marks the chat from this field. */
  readSecretIgnoringAllowList?: string;
  /**
   * True when something in this command reaches a host outside this machine:
   * `curl`, `wget`, `Invoke-WebRequest`, `ssh`, `scp`, a `git push`, a package
   * install or publish. Additive — it never changes the classification, only
   * what the card rule does with it: `src/sidebar/approval/untrustedExitPolicy.ts` puts a
   * card on a network-reaching command only in a chat that has outside content
   * or a secret in it, and lets a clean chat run it asking nothing, because a
   * clean chat has nothing there for an outside page to have chosen to send.
   */
  networkReaching?: boolean;
  /**
   * The one program this command reaches a host through, when there is exactly one
   * and it did not reach there through a nested shell: `curl`, `git-push`,
   * `npm-install`. Set alongside `networkReaching` and read only to build the key
   * `net:prog:<program>` (`shellTool.ts`), which is what lets a chat that has taken
   * in outside content be asked once about `curl` instead of once about every
   * command that runs `curl`.
   *
   * Two programs in one command (`curl x && npm install y`), or a network-reaching
   * block inside `$(…)`, `\`…\``, an `iex` string or a here-doc a shell reads, and
   * this stays unset: the card would name a program the owner cannot see the whole
   * of, and a key that only covers half a card is a card half-answered.
   */
  networkProgram?: string;
  /** The approval key this call's own gate knows: `rdelete:<folder>` for a
   *  recursive delete whose targets can be read out of the command, `secret:<file>`
   *  for a read of one file this matcher can locate. Set only when the gate knows
   *  the answer, and read only by `approvalKey.ts`; a dangerous call whose gate names
   *  nothing gets no key and asks every time.
   */
  approvalKey?: string;
  /** The resolved targets behind an `rdelete:` key. Every one must lie inside the
   *  key's folder, or the key is wider than the card and `approvalKeysFor` refuses
   *  it rather than trusting the gate that made it.
   */
  approvalTargets?: readonly string[];
}

export function classifyShellCommand(
  command: string,
  shell: ShellKind,
  check: ShellSecretCheck = {},
): ShellClassification {
  return classifyShellCommandAtDepth(command, shell, check, 0, new Set());
}

/** One command, cut open: the parse, the two shapes of its statements (the
 *  expanded ones the owner guard reads, the executable ones the deny list reads),
 *  and whether the whole line is nothing but a bash assignment. */
function openShellCommand(
  command: string,
  shell: ShellKind,
): {
  parsed: ReturnType<typeof parseCommand>;
  assignmentOnly: boolean;
  sourceStatements: ParsedStatements;
  statements: ParsedStatements;
} {
  const parsed = parseCommand(
    shell === 'bash' ? maskBashAssignmentSubstitutions(command) : command,
    shell,
  );
  const assignmentOnly = shell === 'bash' && isBashAssignmentOnly(command);
  const expanded =
    shell === 'bash'
      ? expandLiteralBashAssignments(parsed.statements, parsed.redirects)
      : { statements: parsed.statements, redirects: parsed.redirects };
  return {
    parsed: { ...parsed, redirects: expanded.redirects },
    assignmentOnly,
    sourceStatements: expanded.statements,
    statements: executableStatements(expanded.statements),
  };
}

/** `curl … | sh` in any of its shapes: a downloaded script handed to a shell,
 *  refused whatever the statements themselves say. */
function downloadPipedToShellRule(
  parsed: ReturnType<typeof parseCommand>,
  rules: ShellTokenRule[],
): ShellTokenRule | undefined {
  const downloaders = new Set(['curl', 'wget', 'iwr', 'invoke-webrequest']);
  const shellPrograms = new Set(['sh', 'bash', 'iex', 'invoke-expression']);
  const downloadPipe = parsed.separators.some(
    (separator, index) =>
      separator === 'pipe' &&
      downloaders.has(baseProgram(parsed.statements[index]?.[0] ?? '')) &&
      shellPrograms.has(baseProgram(parsed.statements[index + 1]?.[0] ?? '')),
  );
  if (!downloadPipe) return undefined;
  return rules.find(
    (candidate) =>
      candidate.class === 'refused' && candidate.description === 'download piped to a shell',
  );
}

/** The blocks this command hides commands in: a script a program reads, a here-doc
 *  body a shell reads or bash expands, `$(…)`, a backtick, an `iex` string, and any
 *  command string the parse lifted out. Each entry carries what the fold below needs
 *  to judge it: the text, the shell it runs in, and, for a script, the path that
 *  stops the same file being read twice. */
function nestedCommandBlocks(input: {
  command: string;
  shell: ShellKind;
  check: ShellSecretCheck;
  heredocs: ReturnType<typeof extractHeredocs>;
  parsed: ReturnType<typeof parseCommand>;
  scriptDepth: number;
  scriptPaths: ReadonlySet<string>;
  commentsInert: boolean;
}) {
  const shellReadsHeredoc = input.parsed.statements.some((statement) =>
    feedsHeredocToShell(statement),
  );
  return [
    ...scriptNestedCommands(
      input.command,
      input.shell,
      {
        platform: input.check.platform ?? process.platform,
        ...(input.check.cwd ? { cwd: input.check.cwd } : {}),
        ...(input.check.home ? { home: input.check.home } : {}),
        ...(input.check.readScript ? { readScript: input.check.readScript } : {}),
      },
      { bodies: input.heredocs.bodies, redirects: input.parsed.redirects },
      input.scriptDepth,
      input.scriptPaths,
    ),
    ...input.heredocs.bodies
      .filter((body) => shellReadsHeredoc || body.expands)
      .map((body) => ({
        command: body.text,
        shell: 'bash' as const,
        // A body bash expands and feeds to a program keeps `#` as data (B11); a body
        // a shell reads is a script, where `#` is a comment.
        commentsInert: !shellReadsHeredoc,
      })),
    ...nestedShellCommands(input.command, input.shell, input.commentsInert),
    ...extractCommandStrings(input.parsed.statements),
  ];
}

/** A here-doc body entry carries `commentsInert`; no other nested block does. A type
 *  predicate reads it back without a cast, which eslint's no-unsafe-type-assertion
 *  refuses when narrowing a union down to one of its members. */
function carriesCommentsInert(entry: object): entry is { commentsInert: boolean } {
  return 'commentsInert' in entry;
}

/**
 * The fold over every hidden block: the strongest classification any of them
 * earned, and the network and elevation flags that travel up with it.
 */
function foldNestedCommands(input: {
  nestedCommands: ReturnType<typeof nestedCommandBlocks>;
  shell: ShellKind;
  check: ShellSecretCheck;
  scriptDepth: number;
  scriptPaths: ReadonlySet<string>;
  elevationSeen: boolean;
}): {
  strongest: ShellClassification;
  networkSeen: boolean;
  networkThroughNestedShell: boolean;
  elevationSeen: boolean;
} {
  let strongest: ShellClassification = { classification: 'read_only' };
  let networkSeen = false;
  /** True when a `$(…)`, a backtick, an `iex` string or a here-doc a shell reads
   *  reached a host: the bytes still left, but the program that sent them is inside
   *  a block this card cannot show the owner the whole of, so no program is named. */
  let networkThroughNestedShell = false;
  let { elevationSeen } = input;
  for (const nestedCommand of input.nestedCommands) {
    if (typeof nestedCommand !== 'string' && 'rule' in nestedCommand) {
      const candidate: ShellClassification = {
        classification: nestedCommand.rule.class,
        rule: nestedCommand.rule,
      };
      if (takesOverStrongest(candidate, strongest)) strongest = candidate;
      continue;
    }
    const nestedText = typeof nestedCommand === 'string' ? nestedCommand : nestedCommand.command;
    // A block that only compares `$_` properties stays read-only; any other
    // nested command (a call, an assignment) ranks like a top-level one.
    if (input.shell !== 'bash' && isPurePwshExpression(nestedText)) continue;
    const nestedIsScript =
      typeof nestedCommand !== 'string' && 'script' in nestedCommand && nestedCommand.script;
    const nestedPaths = nestedIsScript
      ? new Set([...input.scriptPaths, nestedCommand.path])
      : input.scriptPaths;
    // A here-doc body bash expands and feeds to a program keeps `#` as data (B11).
    const commentsInert =
      typeof nestedCommand !== 'string' && carriesCommentsInert(nestedCommand)
        ? nestedCommand.commentsInert
        : false;
    const nested = classifyShellCommandAtDepth(
      nestedText,
      typeof nestedCommand === 'string' ? input.shell : nestedCommand.shell,
      input.check,
      input.scriptDepth + (nestedIsScript ? 1 : 0),
      nestedPaths,
      commentsInert,
    );
    if (takesOverStrongest(nested, strongest)) {
      // The nested block's OWN approval key is dropped rather than inherited. The
      // outer command cannot show the owner the targets a nested shell worked out, so
      // a key from inside `$(…)`, a backtick or an `iex` string would name a folder
      // the card never displayed — which is the one thing a key may not do.
      strongest = {
        classification: nested.classification,
        ...(nested.rule ? { rule: nested.rule } : {}),
        ...(nested.readSecretIgnoringAllowList
          ? { readSecretIgnoringAllowList: nested.readSecretIgnoringAllowList }
          : {}),
      };
    }
    // A nested command's network reach travels up: `$(curl -d @notes.txt https://x)`
    // sends bytes out even though the outer program is `echo`. It travels up WITHOUT
    // a program name, because the program is inside a block the owner cannot see the
    // whole of on this card, and a key for half a card is a card half-answered.
    if (nested.networkReaching) {
      networkSeen = true;
      networkThroughNestedShell = true;
    }
    if (nested.elevatedProcess) elevationSeen = true;
  }
  return { strongest, networkSeen, networkThroughNestedShell, elevationSeen };
}

function isCommandCdReadOnly(
  statements: ParsedStatements,
  shell: ShellKind,
  substitutionSeen: boolean,
  redirectHit: ReturnType<typeof firstOwnerOnlyRedirect>,
): boolean {
  return (
    !commandMentionsCdpath(statements) &&
    commandIsAllReadOnly(statements, shell, substitutionSeen) &&
    redirectHit === undefined
  );
}

/** A redirect into a startup file or a git hook is a stop the statement scan cannot see,
 *  since its target is not a statement token. It ranks like any other stop. */
function withRedirectStop(
  redirectStop: ShellTokenRule | undefined,
  strongest: ShellClassification,
): ShellClassification {
  if (
    redirectStop &&
    takesOverStrongest({ classification: 'dangerous', rule: redirectStop }, strongest)
  )
    return { classification: 'dangerous', rule: redirectStop };
  return strongest;
}

/** The key this call's own gate knows, if it knows one. A deny-list key names everything
 *  the card would gate, so it exists only when the keyed statement is the ONE deny-list
 *  stop in the whole command and nothing dangerous hides in a nested block or a redirect. */
function gateKeyFor(
  scan: ReturnType<typeof scanStatements>,
  strongest: ShellClassification,
  nestedStrongest: ShellClassification,
  redirected: boolean,
  secretApprovalFile: string | undefined,
): { key: string; targets?: readonly string[] } | undefined {
  const denyListKeyClean =
    scan.denyListStops === 1 && nestedStrongest.rule === undefined && !redirected;
  if (denyListKeyClean && strongest.rule?.keyKind === 'rdelete' && scan.rdeleteKey)
    return scan.rdeleteKey;
  if (denyListKeyClean && strongest.rule?.keyKind === 'gitpush' && scan.gitpushKey)
    return scan.gitpushKey;
  return secretApprovalFile !== undefined ? { key: `secret:${secretApprovalFile}` } : undefined;
}

function classifyShellCommandAtDepth(
  command: string,
  shell: ShellKind,
  check: ShellSecretCheck,
  scriptDepth: number,
  scriptPaths: ReadonlySet<string>,
  commentsInert = false,
): ShellClassification {
  // A here-document body is stdin, not commands, unless a shell reads it or bash expands `$(` in it.
  const heredocs = extractHeredocs(command, shell);
  // `<<'PY` with the quote never closed is bash's own parse error, refused here
  // so no rule below can mistake a path in the body for a write to Forge's files.
  if (heredocs.unterminated)
    return { classification: 'refused', rule: openHeredocRule(heredocs.unterminated) };
  command = heredocs.command;
  const { parsed, assignmentOnly, sourceStatements, statements } = openShellCommand(command, shell);
  const rules = getBuiltinDenyList();
  const downloadRule = downloadPipedToShellRule(parsed, rules);
  if (downloadRule) return { classification: 'refused', rule: downloadRule };
  const elevationSeen = commandStartsElevation(command, shell, check.platform ?? process.platform);
  const nestedFold = foldNestedCommands({
    nestedCommands: nestedCommandBlocks({
      command,
      shell,
      check,
      heredocs,
      parsed,
      scriptDepth,
      scriptPaths,
      commentsInert,
    }),
    shell,
    check,
    scriptDepth,
    scriptPaths,
    elevationSeen,
  });
  let strongest = nestedFold.strongest;
  // A `cd` writes nothing, so it may count as a read — but only when nothing in
  // the same command writes INTO Forge's own files. A redirection is the trap:
  // `cd ~/.forge && echo hi > notes.txt` is made of two read-only programs and
  // still creates a file, and its target is relative, so it lands in the folder
  // the `cd` just moved to. It is now judged there, by `firstOwnerOnlyRedirect`,
  // rather than refusing every command that contains a `>`: `cd ~/.forge/sessions
  // && ls > /tmp/out.txt` writes outside Forge's files and used to be refused as
  // if it wrote inside them.
  const ownerSet = ownerOnlySetForGuard(check);
  const redirectHit =
    ownerSet && parsed.redirection
      ? firstOwnerOnlyRedirect(sourceStatements, parsed.redirects, ownerSet, check.cwd)
      : undefined;
  // Whether this command opened a command substitution anywhere. The tokeniser
  // strips quotes, so a token ending in `)` cannot be told apart from a quoted
  // regex by looking at the tokens alone; only the raw command can say whether a
  // `)` has anything to close (BL-073). `scriptDepth` is not the fact: it counts
  // script FILES (`bash foo.sh`), not the inside of a `$( … )`.
  const substitutionSeen = commandOpensSubstitution(command);
  const cdReadonly = isCommandCdReadOnly(statements, shell, substitutionSeen, redirectHit);
  const scan = scanStatements({
    statements,
    shell,
    parsed,
    rules,
    check,
    folderContext: folderContextFor(check),
    assignmentOnly,
    cdReadonly,
    substitutionSeen,
    strongest,
  });
  strongest = withRedirectStop(persistenceRedirectRule(parsed.redirects), scan.strongest);
  const networkSeen =
    nestedFold.networkSeen || scan.networkSeen || redirectReachesHost(parsed.redirects);
  const secretReads = secretReadsFor({
    statements,
    separators: parsed.separators,
    shell,
    check,
    strongest,
  });
  const rewrites = applyPolicyRewrites({
    strongest,
    redirectCount: parsed.redirects.length,
    heredocCount: heredocs.bodies.length,
    statements,
    separators: parsed.separators,
    assignmentOnly,
    shell,
    check,
    ownerSet,
    cdReadonly,
    substitutionSeen,
    redirectHit,
    redirectStatements: new Set(parsed.redirects.map((redirect) => redirect.statementIndex)),
    cardSecretRead: secretReads.cardSecretRead,
  });
  strongest = rewrites.strongest;
  const gateKey = gateKeyFor(
    scan,
    strongest,
    nestedFold.strongest,
    persistenceRedirectRule(parsed.redirects) !== undefined,
    rewrites.secretApprovalFile,
  );
  return assembleClassification({
    strongest,
    elevationSeen: nestedFold.elevationSeen,
    readSecret: secretReads.readSecret,
    networkSeen,
    networkThroughNestedShell: nestedFold.networkThroughNestedShell,
    networkPrograms: scan.networkPrograms,
    gateKey,
  });
}
