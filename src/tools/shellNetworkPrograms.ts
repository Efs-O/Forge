/**
 * Which shell program reaches a host, and what it is called.
 *
 * Split out of `shellPolicy.ts` because the two change for different reasons: the
 * classifier changes when a rule or a parse changes, this table changes when someone
 * finds a program that talks to another machine under a name this file does not
 * know. It is also the half `docs/plans/ASK_ONCE_APPROVALS_PLAN.md` §2 turns into an
 * approval key (`net:prog:curl`), so a key is read out of one table rather than
 * assembled from a set that a classifier happens to have consulted first.
 *
 * The distinction between the two halves of the table is what keeps a build free:
 * `npm run build`, `npm test` and `git status` touch no host, while `npm install`,
 * `git push` and `docker pull` always do. A table that called every `npm` and `git`
 * invocation network-reaching would put a card on the very builds the plan wants
 * uncarded, and a table that called them safe would let `git push` out of a flagged
 * chat unasked.
 */
import { baseProgram } from './shellCommandTokens';

/**
 * Programs that talk to another host on their own, whatever their arguments: a
 * downloader, an interactive remote shell, or a copy to a remote host. Spelled as
 * the plan names them (`curl`, `wget`, `Invoke-WebRequest`, `ssh`, `scp`), plus the
 * PowerShell aliases of the same cmdlet and `sftp`/`rsync`, which do the same job by
 * another name.
 */
const ALWAYS_NETWORK_PROGRAMS = new Set([
  'curl',
  'wget',
  'iwr',
  'irm',
  'invoke-webrequest',
  'invoke-restmethod',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  // Downloaders and transfer cmdlets under their other names.
  'start-bitstransfer',
  'bunx',
  'uvx',
  // Raw sockets and name lookups: each one talks to a host by its own argument.
  'nc',
  'ncat',
  'netcat',
  'telnet',
  'socat',
  'ftp',
  'nslookup',
  'dig',
  'host',
  'whois',
  'resolve-dnsname',
]);

/** PowerShell's alias for a cmdlet, folded to the cmdlet's own name so one program
 *  has one key. `iwr` and `Invoke-WebRequest` are the same thing typed two ways, and
 *  two keys for one program is how a chat gets asked about the same `curl` twice. */
const NETWORK_PROGRAM_NAMES: Readonly<Record<string, string>> = {
  iwr: 'invoke-webrequest',
  irm: 'invoke-restmethod',
};

/** pip's install and download verbs. `pip3` is the same program under its other name. */
const PIP_VERBS = new Set(['install', 'download', 'upload']);

/**
 * Programs that reach the network only for some of their verbs, and those verbs.
 */
const VERB_NETWORK_PROGRAMS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    git: new Set(['push', 'pull', 'clone', 'fetch', 'ls-remote', 'remote', 'submodule']),
    npm: new Set([
      'install',
      'ci',
      'add',
      'remove',
      'uninstall',
      'update',
      'publish',
      'login',
      'outdated',
      'search',
      // npm's short aliases: `npm i` is install, `npm up` update, `npm un` uninstall,
      // `npm it` install-test; `npm exec` fetches the package it is handed.
      'i',
      'it',
      'install-test',
      'install-ci-test',
      'up',
      'un',
      'exec',
    ]),
    pnpm: new Set(['install', 'i', 'ci', 'add', 'remove', 'update', 'publish', 'dlx']),
    yarn: new Set(['install', 'add', 'remove', 'update', 'publish', 'dlx']),
    npx: new Set(['npx']),
    pip: PIP_VERBS,
    pip3: PIP_VERBS,
    pipx: new Set(['install', 'run', 'inject', 'upgrade']),
    poetry: new Set(['add', 'install', 'update', 'publish']),
    cargo: new Set(['install', 'publish']),
    bun: new Set(['add', 'install', 'i', 'x']),
    uv: new Set(['add', 'sync']),
    twine: new Set(['upload', 'check']),
    docker: new Set(['pull', 'push', 'build']),
    podman: new Set(['pull', 'push', 'build']),
    gh: new Set(['api', 'release']),
  }),
);

/**
 * Verbs that are two words, matched as an ordered pair of the program's non-flag
 * tokens (`gh pr create`, `uv pip install`, `python -m pip install`). One word is
 * too loose for these: `create` is the verb of many `gh` subcommands, and `gh repo
 * view` must stay free while `gh repo clone` reaches. `python -m pip` names the
 * module after a flag, so the pair is read past the `-m`.
 */
const SEQUENCE_NETWORK_VERBS: ReadonlyMap<string, readonly (readonly string[])[]> = new Map([
  [
    'gh',
    [
      ['gist', 'create'],
      ['pr', 'create'],
      ['issue', 'create'],
      ['repo', 'create'],
      ['repo', 'clone'],
    ],
  ],
  [
    'uv',
    [
      ['pip', 'install'],
      ['pip', 'sync'],
      ['tool', 'install'],
    ],
  ],
  [
    'py',
    [
      ['pip', 'install'],
      ['pip', 'download'],
    ],
  ],
  [
    'python',
    [
      ['pip', 'install'],
      ['pip', 'download'],
    ],
  ],
  [
    'python3',
    [
      ['pip', 'install'],
      ['pip', 'download'],
    ],
  ],
]);

/**
 * Tools whose network verb is a switch rather than a word: `certutil -urlcache -f
 * <url>` and `bitsadmin /transfer <job> <url>` download with a flag, and a flag is
 * what the word matcher skips. Keyed by program, then by the switch (lower case).
 */
const FLAG_NETWORK_VERBS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    'certutil',
    new Map([
      ['-urlcache', 'urlcache'],
      ['/urlcache', 'urlcache'],
    ]),
  ],
  [
    'bitsadmin',
    new Map([
      ['/transfer', 'transfer'],
      ['/addfile', 'addfile'],
    ]),
  ],
]);

/** `yarn --version`, `-v`, `--help`, `-h`: print and exit, so a bare yarn with one of
 *  these is not an install. */
const YARN_PRINT_FLAGS = new Set(['--version', '-v', '--help', '-h']);

/** `yarn` with no verb installs the project's dependencies; with a verb, the verb is
 *  what the matcher reads. A flag-only line is an install unless it only prints. */
function isBareYarnInstall(statement: readonly string[]): boolean {
  const args = statement.slice(1);
  if (args.some((token) => !token.startsWith('-'))) return false;
  return !args.some((token) => YARN_PRINT_FLAGS.has(token.toLowerCase()));
}

/** Whether `sequence` appears in `words` in order, not necessarily next to each other:
 *  an option with a value between the two words (`gh -R owner/repo pr create`) does
 *  not hide the verb. */
function hasWordSequence(words: readonly string[], sequence: readonly string[]): boolean {
  let at = 0;
  for (const word of words) {
    if (word === sequence[at]) at += 1;
    if (at === sequence.length) return true;
  }
  return false;
}

/** A bash redirect to `/dev/tcp/…` or `/dev/udp/…` opens a socket to a host, and the
 *  bytes leave with no program name the card could show. */
export function redirectReachesHost(redirects: readonly { target: string }[]): boolean {
  return redirects.some((redirect) => /^\/dev\/(?:tcp|udp)\//iu.test(redirect.target));
}

/**
 * Does this statement name a program that reaches a host, and which one?
 *
 * Whole tokens only, resolved the way the deny list resolves them, so a quoted
 * commit message that merely contains the word `push` is not a network command.
 * The name is the program for a downloader or a remote shell, and `program-verb`
 * for the ones that reach a host only for some verbs (`git push` is `git-push`,
 * `npm publish` is `npm-publish`), because the verb is the half that says whether
 * bytes left: a key for `git` as a whole would have allowed the wrong thing by
 * accident. `git remote` stays in the verb set even though most of its verbs are
 * local, because `git remote update` fetches.
 *
 * Every token after the program that is not a flag is tested, not just the first,
 * and this is fail-closed on purpose. The value of an option that takes one sits
 * in the same slot as a verb (`git -C <dir> push`, `npm --registry <url> install`),
 * and telling the two apart takes an option table per program: git has one
 * (`splitGitGlobals` in `shellCommandTokens.ts`), npm has none, and a rule exact for
 * one program and blind for the rest would still let `npm install` out of a flagged
 * chat unasked. So the first known verb anywhere wins, and the cost is a false
 * positive on a statement that names a verb only as an option value
 * (`git commit -m push`): one extra card in a flagged chat, against `git push`
 * leaving that chat unasked.
 */
export function statementNetworkProgram(statement: readonly string[]): string | undefined {
  const program = baseProgram(statement[0] ?? '');
  if (ALWAYS_NETWORK_PROGRAMS.has(program)) return NETWORK_PROGRAM_NAMES[program] ?? program;
  if (program === 'yarn' && isBareYarnInstall(statement)) return 'yarn-install';
  const flags = FLAG_NETWORK_VERBS.get(program);
  if (flags) {
    for (const token of statement.slice(1)) {
      const verb = flags.get(token.toLowerCase());
      if (verb) return `${program}-${verb}`;
    }
  }
  const verbs = VERB_NETWORK_PROGRAMS.get(program);
  const sequences = SEQUENCE_NETWORK_VERBS.get(program) ?? [];
  if (!verbs && sequences.length === 0) return undefined;
  // `npx` runs whatever it is handed, and running it means fetching it.
  if (program === 'npx') return 'npx';
  const words = statement
    .slice(1)
    .filter((token) => !token.startsWith('-'))
    .map((token) => token.toLowerCase());
  for (const verb of words) {
    if (verbs?.has(verb)) return `${program}-${verb}`;
  }
  for (const sequence of sequences) {
    if (hasWordSequence(words, sequence)) return `${program}-${sequence.join('-')}`;
  }
  return undefined;
}
