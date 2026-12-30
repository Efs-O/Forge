/**
 * How a `shell` command's verdict is built from the parts the classifier found:
 * the per-statement scan, the two secret questions, the rewrites that can raise
 * or lower the verdict, and the record the gates read.
 *
 * Split out of `shellPolicy.ts` for its line cap. The seam is real: that file
 * opens a command and folds the blocks it hides commands in, and needs the
 * recursion back into itself; this file takes what it found and decides what it
 * means, and never calls back. `precedence` lives here because both sides combine
 * classifications and there must be one order, not two.
 */
import * as os from 'os';
import { type ShellTokenRule } from './DenyList';
import { gitPushKeysFor } from './shellGitPushKey';
import { rdeleteTargetsFor } from './shellRdeleteKey';
import { argumentLooksComputed, secretDeclineHint, secretPatternsFor } from './secretPaths';
import { recursiveSearchTaint } from './recursiveSecretSearch';
import { secretReadInStatements } from './shellSecretReads';
import { isReadOnly, pipeTargetReadsContents } from './shellReadOnlyRules';
import { statementNetworkProgram } from './shellNetworkPrograms';
import { firstOwnerOnlyRedirect } from './ownerPathsShell';
import { commonFolderOf } from '../approval/approvalKeyGrammar';
import { ownerOnlySetForGuard, ownerOnlyShellRule } from './shellOwnerRule';
import type { parseCommand } from './shellCommandParse';
import type { ShellKind } from './shellCommandTokens';
import type { ForgeConfig } from '../config/types';
import type {
  ParsedStatement,
  ParsedStatements,
  ShellClass,
  ShellClassification,
  ShellSecretCheck,
} from './shellPolicy';

function precedence(classification: ShellClass): number {
  return { read_only: 0, normal: 1, dangerous: 2, refused: 3 }[classification];
}

/** Whether a candidate classification takes over the running `strongest`: it
 *  ranks higher, or it ties at `dangerous` and its rule carries a `gateKind`
 *  where the current one carries none. The tie is the deny-list verdict's guard
 *  in a compound (`APPROVAL_EASE_PLAN.md` item 4): `git rebase main && git push`
 *  must keep the push rule's card, because the rebase rule has no `gateKind` and
 *  Clanker answering only the rebase half would approve the push unasked. */
export function takesOverStrongest(
  candidate: ShellClassification,
  current: ShellClassification,
): boolean {
  if (precedence(candidate.classification) > precedence(current.classification)) return true;
  return (
    candidate.classification === 'dangerous' &&
    current.classification === 'dangerous' &&
    candidate.rule?.gateKind !== undefined &&
    current.rule?.gateKind === undefined
  );
}

/**
 * The two facts `commonFolderOf` needs to name the folder a recursive delete sits
 * in. The rest of the key context — the owner-only roots, `extra_file_roots`, the
 * workspace root — belongs to the window, not to a command, and it arrives in
 * `approvalKeysFor`, which is where every key this file proposes is finally
 * validated. So this file resolves the folder and that function decides whether a
 * chat may be asked to allow it.
 */
export function folderContextFor(check: ShellSecretCheck) {
  return {
    platform: check.platform ?? process.platform,
    home: check.home ?? os.homedir(),
    workspaceRoot: undefined,
    ownerOnly: [] as readonly string[],
    extraFileRoots: [] as readonly string[],
  };
}

/** The `rdelete:` key for one statement: the folder every one of its targets sits
 *  inside, when the targets can be read out of the command and share a folder. */
function rdeleteKeyFor(
  statement: ParsedStatement,
  check: ShellSecretCheck,
  folderContext: ReturnType<typeof folderContextFor>,
): { key: string; targets: readonly string[] } | undefined {
  const targets = rdeleteTargetsFor(statement, check);
  if (!targets) return undefined;
  const folder = commonFolderOf(targets, folderContext);
  if (!folder) return undefined;
  return { key: `rdelete:${folder}`, targets };
}

/** The per-statement scan: the strongest classification the deny list and the
 *  read-only rules give the top-level statements, the network programs they name,
 *  and the keyed rules' keys. A key names everything the card would gate, so it
 *  exists only when the keyed statement is the ONE statement in the whole command
 *  that matched a dangerous deny-list rule (`denyListStops === 1`): a second stop
 *  — another delete, another push, a `git reset --hard` — means a stored rule for
 *  this key would answer stops the key never named. */
export function scanStatements(input: {
  statements: ParsedStatements;
  shell: ShellKind;
  parsed: ReturnType<typeof parseCommand>;
  rules: ShellTokenRule[];
  check: ShellSecretCheck;
  folderContext: ReturnType<typeof folderContextFor>;
  assignmentOnly: boolean;
  cdReadonly: boolean;
  /** Whether this command opened a `$( … )` anywhere; decides the
   *  closed-substitution pass (`shellCommandSubstitution.ts`, BL-073). */
  substitutionSeen: boolean;
  strongest: ShellClassification;
}): {
  strongest: ShellClassification;
  networkSeen: boolean;
  networkPrograms: Set<string>;
  denyListStops: number;
  rdeleteKey: { key: string; targets: readonly string[] } | undefined;
  gitpushKey: { key: string } | undefined;
} {
  let { strongest } = input;
  let networkSeen = false;
  /** Every distinct network-reaching program this command names. More than one means
   *  no key, so the set stays small and the answer is a name or nothing. */
  const networkPrograms = new Set<string>();
  /** How many top-level statements matched a deny-list rule. One shared counter
   *  serves every `keyKind`: a key exists only when this is 1, so the keyed
   *  statement is the whole of what the card would gate. */
  let denyListStops = 0;
  let rdeleteKey: { key: string; targets: readonly string[] } | undefined;
  let gitpushKey: { key: string } | undefined;
  for (const statement of input.statements) {
    const networkProgram = statementNetworkProgram(statement);
    if (networkProgram !== undefined) {
      networkSeen = true;
      networkPrograms.add(networkProgram);
    }
    const rule = input.rules.find((candidate) => candidate.match(statement));
    // Every DANGEROUS rule counts as a stop, with or without a `gateKind`: the
    // rebase rule carries none (Clanker may answer it), but in a compound like
    // `git rebase main && git push` a stored push rule must not cover a call that
    // also rewrites history, and a key names everything the card gates.
    if (rule && (rule.gateKind === 'denyList' || rule.class === 'dangerous')) {
      const firstStop = denyListStops === 0;
      denyListStops += 1;
      if (firstStop && rule.keyKind === 'rdelete') {
        rdeleteKey = rdeleteKeyFor(statement, input.check, input.folderContext);
      } else if (firstStop && rule.keyKind === 'gitpush') {
        // One key per refspec, joined the way `approvalKeysText` joins them: the
        // card asks for all of them, and every one must be covered by a rule.
        const keys = gitPushKeysFor(statement);
        if (keys !== undefined && keys.length > 0) gitpushKey = { key: keys.join(',') };
      }
    }
    const current: ShellClassification = rule
      ? { classification: rule.class, rule }
      : {
          classification:
            (input.parsed.disqualifiesReadOnly && !input.assignmentOnly) ||
            input.parsed.redirects.length > 0 ||
            (!input.assignmentOnly &&
              !isReadOnly(statement, input.shell, input.cdReadonly, input.substitutionSeen))
              ? 'normal'
              : 'read_only',
        };
    if (takesOverStrongest(current, strongest)) strongest = current;
  }
  return {
    strongest,
    networkSeen,
    networkPrograms,
    denyListStops,
    rdeleteKey,
    gitpushKey,
  };
}

/** The two secret questions asked of one command, and the answers are not the same:
 *  `honorAllowList` false is the TAINT question (an owner-allowed `.env` still costs
 *  this chat its next fetch), true is the CARD question (that same path asks for
 *  nothing). Both are read before the rewrites below, because a path inside `$(…)`
 *  or a here-document only surfaces in a nested classification. A pipe stage that
 *  reads its input's contents (`wc -l`, `grep`) is not a read of that file, so the
 *  stages that do are named to the scanner and skipped. */
export function secretReadsFor(input: {
  statements: ParsedStatements;
  separators: ReturnType<typeof parseCommand>['separators'];
  shell: ShellKind;
  check: ShellSecretCheck;
  strongest: ShellClassification;
}): {
  cardSecretRead: ReturnType<typeof secretReadInStatements>;
  readSecret: string | undefined;
} {
  const readsMetadataTargets = new Set<number>();
  for (let index = 0; index < input.separators.length; index += 1) {
    if (input.separators[index] !== 'pipe') continue;
    for (let stage = index + 1; stage < input.statements.length; stage += 1) {
      if (pipeTargetReadsContents(input.statements[stage] ?? [], input.shell)) {
        readsMetadataTargets.add(index);
        break;
      }
      if (input.separators[stage] !== 'pipe') break;
    }
  }
  return {
    cardSecretRead: secretReadInStatements(
      input.statements,
      secretScan(input.check, true, readsMetadataTargets, input.shell),
    ),
    readSecret:
      secretReadInStatements(
        input.statements,
        secretScan(input.check, false, readsMetadataTargets, input.shell),
      )?.pattern ??
      input.strongest.readSecretIgnoringAllowList ??
      recursiveSearchTaint(input.statements, input.separators, {
        patterns: secretPatternsFor(input.check.getConfig?.()),
        home: input.check.home ?? os.homedir(),
        platform: input.check.platform ?? process.platform,
        ...(input.check.cwd ? { cwd: input.check.cwd } : {}),
        shell: input.shell,
      }),
  };
}

/** The rewrites that can move the strongest classification after the statements and
 *  the hidden blocks have been judged: a redirection or a here-doc body makes a
 *  read-only command a normal one, the owner guard can refuse it, a secret read can
 *  make it dangerous (and names the one file the card can be keyed on), and an
 *  argument that could only have been computed means nothing here was judgeable as
 *  read-only. */
export function applyPolicyRewrites(input: {
  strongest: ShellClassification;
  redirectCount: number;
  heredocCount: number;
  statements: ParsedStatements;
  separators?: readonly ('pipe' | 'and' | 'other')[];
  assignmentOnly: boolean;
  shell: ShellKind;
  check: ShellSecretCheck;
  ownerSet: ReturnType<typeof ownerOnlySetForGuard>;
  cdReadonly: boolean;
  /** Whether this command opened a `$( … )` anywhere; the owner guard needs it to
   *  judge a statement whose `)` may be a substitution close (BL-073). */
  substitutionSeen: boolean;
  redirectHit: ReturnType<typeof firstOwnerOnlyRedirect>;
  redirectStatements?: ReadonlySet<number>;
  cardSecretRead: ReturnType<typeof secretReadInStatements>;
}): { strongest: ShellClassification; secretApprovalFile: string | undefined } {
  let { strongest } = input;
  let secretApprovalFile: string | undefined;
  if (
    (input.redirectCount > 0 || input.heredocCount > 0) &&
    strongest.classification === 'read_only'
  )
    strongest = { classification: 'normal' };
  const ownerRule = input.ownerSet
    ? ownerOnlyShellRule({
        statements: input.assignmentOnly ? [] : input.statements,
        ...(input.separators ? { separators: input.separators } : {}),
        shell: input.shell,
        ...(input.check.cwd ? { cwd: input.check.cwd } : {}),
        cdReadonly: input.cdReadonly,
        substitutionSeen: input.substitutionSeen,
        set: input.ownerSet,
        ...(input.redirectHit ? { redirectHit: input.redirectHit } : {}),
        ...(input.redirectStatements ? { redirectStatements: input.redirectStatements } : {}),
      })
    : undefined;
  if (ownerRule && precedence('refused') > precedence(strongest.classification))
    strongest = { classification: 'refused', rule: ownerRule };
  const secretRule = secretRuleFor(input.cardSecretRead?.pattern);
  if (secretRule && precedence('dangerous') > precedence(strongest.classification)) {
    strongest = { classification: 'dangerous', rule: secretRule };
    // The key is the file, not the pattern: `*.pem` says which rule matched, and a
    // chat rule has to name the one file the owner is agreeing to let this chat read.
    // When the command reads two secret files, or reads one whose path it builds at
    // run time, there is no file to name and the card stays unkeyable.
    secretApprovalFile = input.cardSecretRead?.file;
  }
  if (
    strongest.classification === 'read_only' &&
    input.statements.some((statement) => argumentLooksComputed(statement))
  )
    strongest = { classification: 'normal' };
  return { strongest, secretApprovalFile };
}

/** The record a classification leaves the gates with: the strongest result, plus the
 *  elevation, taint, network and approval-key facts gathered beside it. Each is
 *  optional, and the rule is the same every time — say it only when it is true.
 *  One program, reached directly, is a network key; two programs, or a host reached
 *  from inside a nested shell, is not: see `networkProgram` above. */
export function assembleClassification(input: {
  strongest: ShellClassification;
  elevationSeen: boolean;
  readSecret: string | undefined;
  networkSeen: boolean;
  networkThroughNestedShell: boolean;
  networkPrograms: Set<string>;
  gateKey: { key: string; targets?: readonly string[] } | undefined;
}): ShellClassification {
  const singleNetworkProgram =
    input.networkSeen && !input.networkThroughNestedShell && input.networkPrograms.size === 1
      ? [...input.networkPrograms][0]
      : undefined;
  return {
    ...input.strongest,
    ...(input.elevationSeen ? { elevatedProcess: true } : {}),
    ...(input.readSecret ? { readSecretIgnoringAllowList: input.readSecret } : {}),
    ...(input.networkSeen && !input.strongest.networkReaching ? { networkReaching: true } : {}),
    ...(singleNetworkProgram ? { networkProgram: singleNetworkProgram } : {}),
    ...(input.gateKey
      ? {
          approvalKey: input.gateKey.key,
          ...(input.gateKey.targets ? { approvalTargets: input.gateKey.targets } : {}),
        }
      : {}),
  };
}

/**
 * The secret scan's options for one command: its config, the home `~` expands
 * against, the platform being judged, the folder the command's relative paths
 * resolve against, and which of the two questions is being asked. Built here rather
 * than inside the scanner so `shellPolicy.ts` stays the place that knows what a
 * command's environment is, and the scanner stays the place that knows what a
 * secret path is.
 */
function secretScan(
  check: ShellSecretCheck,
  honorAllowList: boolean,
  readsMetadataTargets?: ReadonlySet<number>,
  shell?: ShellKind,
): {
  config?: ForgeConfig;
  home?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
  honorAllowList: boolean;
  shell?: ShellKind;
  readsMetadataTargets?: ReadonlySet<number>;
} {
  return {
    ...(check.getConfig ? { config: check.getConfig() } : {}),
    ...(check.home ? { home: check.home } : {}),
    ...(check.platform ? { platform: check.platform } : {}),
    ...(check.cwd ? { cwd: check.cwd } : {}),
    honorAllowList,
    ...(shell ? { shell } : {}),
    ...(readsMetadataTargets ? { readsMetadataTargets } : {}),
  };
}

/**
 * The rule for a secret path the owner has not allowed. The command is dangerous
 * so unattended policy denies it instead of allowing a job to read the file.
 */
function secretRuleFor(pattern: string | undefined): ShellTokenRule | undefined {
  if (!pattern) return undefined;
  return {
    match: () => true,
    description: `reads a secret path (${pattern})`,
    alternative: secretDeclineHint(pattern),
    class: 'dangerous',
    gateKind: 'ownerGate',
  };
}
