#!/usr/bin/env node
/**
 * The push gate. Refuses a push whose range does not read as a professional
 * repository to a stranger: message shape, process-noise subjects, release
 * commits that are only releases, a tag for every version, no merge commits,
 * only `main`/`standalone-app`/`v*` refs, no non-fast-forward of a long-lived branch, no machine identity in
 * the pushed text, and a recorded green CI for the exact tree being pushed.
 *
 * Nothing here is grandfathered: a commit that predates the rule gets a real
 * subject, because a stranger cannot tell a grandfathered subject from a lazy
 * one.
 *
 * Usage:
 *   node scripts/check-push.mjs                       # the upstream range
 *   node scripts/check-push.mjs origin/main..HEAD     # an explicit range
 *   node scripts/check-push.mjs --pre-push            # from .githooks/pre-push
 *   node scripts/check-push.mjs --commit-msg <file>   # from .githooks/commit-msg
 *   node scripts/check-push.mjs --record-ci           # report whether a green run is recorded
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMarker } from './record-ci-pass.mjs';

const TYPES = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore'];
const TYPE_RE = new RegExp(`^(?:${TYPES.join('|')})(\\([^()]{1,24}\\))?: \\S`);
const RELEASE_RE = /^chore\(release\): v\d+\.\d+\.\d+$/;
const VERSION_FILE = 'package.json';
const RELEASE_FILES = new Set(['package.json', 'package-lock.json', 'CHANGES.md']);
/**
 * Commits already built on that cannot be reworded without rewriting history
 * other sessions and tags depend on. Each is named with its reason and warned
 * about on every push, like a `Push-Hygiene-Exempt:` trailer. This list only
 * shrinks; a new entry needs the owner's say-so.
 */
const HISTORICAL_EXEMPT = new Map([
  [
    '2f8865afb8c8f1bc57daa705f49fce3fcfb30564',
    'plain `git revert` of the first v0.17.186 release (9a16d20c), re-released at 039a6181; 19 commits and two tags were built on it before the push check ran (owner, 2026-11-17)',
  ],
  [
    '93650483da62694e16b4bb9a1eb8c26a0579c94f',
    'feat commit that also bumped the version to 0.17.235 (never tagged); 20 commits and tags v0.17.236-239 were built on it before the push check ran (owner, 2026-12-01)',
  ],
]);
const BANNED = [
  [/^fixup!/i, 'fixup! subject — fold it with `git rebase --autosquash` before pushing'],
  [/^squash!/i, 'squash! subject — fold it before pushing'],
  [/\bwip\b/i, 'work-in-progress subject — say what the commit does'],
  [
    /\breview fix(es)?\b/i,
    'a review-fix subject names the process, not the change — name the defect',
  ],
  [/\baddress(es)? review\b/i, 'a review-response subject names the process, not the change'],
];
const CO_AUTHOR = /^Co-Authored-By: Forge <forge@evolvlabs\.dev>$/u;
const SCRIB_FILE = '.secrets-patterns.txt';

const args = process.argv.slice(2);
const prePush = args.includes('--pre-push');
const commitMsg = args.includes('--commit-msg');
const recordCi = args.includes('--record-ci');
const rangeArg = args.find((a) => a.includes('..'));

function git(...cmd) {
  // A first push of standalone-app checks its whole history: the record for
  // 3555 commits is over 2 MB, past execFileSync's 1 MB default buffer.
  return execFileSync('git', cmd, { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });
}

// --- The Fix-level rule (CLAUDE.md § "Tool errors: fix the cause") ---
// A `fix(tools)` or `fix(prompt)` commit must name the level that removed the
// cause, so a commit whose only change is refusal wording cannot pass as a fix
// (measured 2026-11-09 to 2026-11-24: about two thirds of them did exactly
// that and the failure rate did not drop). One rule, used by `--commit-msg`
// before the commit is made and by the pushed-range check below.
const FIX_LEVEL_SCOPES = new Set(['tools', 'prompt']);
const FIX_LEVEL_ALLOWED = 'shape|description|prompt|forge-bug|safety-net';
const FIX_LEVEL_RE = /^Fix-level: (?:shape|description|prompt|forge-bug|safety-net)$/u;
const CAUSE_FIX_RE = /^Cause-fix: ([0-9a-f]{7,40})$/u;
const FIX_LEVEL_WHY = 'CLAUDE.md § Tool errors: fix the cause';
const FIX_LEVEL_RULE =
  'fix(tools)/fix(prompt): the commit body must hold exactly one ' +
  `\`Fix-level: ${FIX_LEVEL_ALLOWED}\` line, plus \`Cause-fix: <sha>\` naming an existing commit ` +
  `when the level is safety-net (${FIX_LEVEL_WHY})`;

/** True for `fix(tools): …`, `fix(prompt): …`, `fix(tools,sidebar): …` only. */
function isFixLevelSubject(subject) {
  const scope = /^fix\(([^()]*)\): /u.exec(subject);
  if (!scope) return false;
  return scope[1].split(',').some((s) => FIX_LEVEL_SCOPES.has(s.trim()));
}

/**
 * The verdict for one commit message. Returns null when the rule does not
 * apply or the message satisfies it, otherwise the refusal text (no sha
 * prefix: the caller adds one where it names a commit).
 */
function fixLevelProblems(subject, body, shaExists) {
  if (!isFixLevelSubject(subject)) return null;
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  const levelLines = lines.filter((l) => /^Fix-level:/u.test(l));
  if (levelLines.length !== 1) {
    return `${FIX_LEVEL_RULE} — found ${String(levelLines.length)} Fix-level lines`;
  }
  const level = levelLines[0];
  if (!FIX_LEVEL_RE.test(level)) {
    const value = level.replace(/^Fix-level:\s*/u, '');
    return `${FIX_LEVEL_RULE} — Fix-level value "${value}" is not one of ${FIX_LEVEL_ALLOWED}`;
  }
  if (!level.endsWith('safety-net')) return null;
  const causeLines = lines.filter((l) => /^Cause-fix:/u.test(l));
  if (causeLines.length !== 1) {
    return `${FIX_LEVEL_RULE} — Fix-level: safety-net needs exactly one Cause-fix line (found ${String(causeLines.length)})`;
  }
  const cause = causeLines[0];
  const match = CAUSE_FIX_RE.exec(cause);
  if (!match) {
    return `${FIX_LEVEL_RULE} — Cause-fix value "${cause.replace(/^Cause-fix:\s*/u, '')}" is not a 7-40 character lowercase commit sha`;
  }
  if (!shaExists(match[1])) {
    return `${FIX_LEVEL_RULE} — Cause-fix ${match[1]} is not a commit that exists in this repository`;
  }
  return null;
}

function shaExists(sha) {
  try {
    // stdio: ignore, so git's own complaint does not land in the refusal text.
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// `--commit-msg <file>` is the whole gate for a new commit: the Fix-level rule
// and nothing else, so it stays fast and cannot fail for a reason the author
// is about to fix (an untagged version, an unrecorded CI pass).
if (commitMsg) {
  const msgPath = args[args.indexOf('--commit-msg') + 1];
  if (!msgPath || msgPath.startsWith('-')) {
    console.error('check-push: --commit-msg needs the message file path as its next argument');
    process.exit(2);
  }
  const raw = readFileSync(msgPath, 'utf8');
  const visible = raw.split(/\r?\n/).filter((l) => !l.startsWith('#'));
  const at = visible.findIndex((l) => l.trim() !== '');
  const subject = at === -1 ? '' : visible[at].trim();
  const body = at === -1 ? '' : visible.slice(at + 1).join('\n');
  const refusal = fixLevelProblems(subject, body, shaExists);
  if (refusal) {
    console.error(`check-push: ${refusal}`);
    process.exit(1);
  }
  process.exit(0);
}

/**
 * A new remote branch only adds what the remote does not already carry. Floor
 * the check at origin/main: re-auditing 3500 already-accepted commits would
 * fail hundreds of pre-rule messages a second time, and their log record alone
 * overflows the default buffer. With no origin/main yet the whole history is
 * new and gets checked in full.
 */
function newBranchRange(localSha) {
  try {
    return `${git('rev-parse', 'origin/main').trim()}..${localSha}`;
  } catch {
    return localSha;
  }
}

// The pre-push hook tells us on stdin exactly what is being pushed:
// "<local_ref> <local_sha> <remote_ref> <remote_sha>" per line. Checking the
// pushed commits themselves, and not HEAD's upstream, is what makes
// `git push origin other:main` get the gate it deserves.
function prePushTargets() {
  const input = readFileSync(0, 'utf8').trim();
  const targets = [];
  for (const line of input.split('\n').filter(Boolean)) {
    const [, localSha, remoteRef, remoteSha] = line.split(/\s+/);
    if (!/^refs\/(heads\/(main|standalone-app)|tags\/v.+)/u.test(remoteRef)) {
      targets.push({
        remoteRef,
        error: `refusing to push ${remoteRef} — only main, standalone-app and v* tags go to the remote`,
      });
      continue;
    }
    const absent = !remoteSha || /^0+$/u.test(remoteSha);
    if (!absent) {
      try {
        git('merge-base', '--is-ancestor', remoteSha, localSha);
      } catch {
        targets.push({
          remoteRef,
          error: `${remoteRef} is not a fast-forward — pull or rebase, do not force`,
        });
        continue;
      }
    }
    targets.push({
      remoteRef,
      localSha,
      range: absent ? newBranchRange(localSha) : `${remoteSha}..${localSha}`,
    });
  }
  return targets;
}

const targets = prePush ? prePushTargets() : [];
const mainTarget = targets.find((t) => t.remoteRef === 'refs/heads/main' && !t.error);
const activeTarget = mainTarget ?? targets.find((t) => !t.error);
const pushSha = activeTarget ? activeTarget.localSha : git('rev-parse', 'HEAD').trim();
const treeHash = git('rev-parse', `${pushSha}^{tree}`).trim();
const markerDir = join('.forge', 'ci-pass');

if (recordCi) {
  // Report-only since 0.17.167. This block used to write the marker without running anything,
  // and on 2026-11-12 a green pass was recorded over a red suite, which the gate could not see.
  // The proof is now written by `npm run ci` (scripts/ci-lock.mjs --ci-pass, see
  // scripts/record-ci-pass.mjs), and only after the full chain exited 0.
  const recorded = readMarker(markerDir, treeHash);
  if (recorded) {
    console.log(
      `check-push: a green CI run is recorded for tree ${treeHash.slice(0, 12)} (at ${recorded.at}) — nothing to record`,
    );
    process.exit(0);
  }
  console.error(
    `check-push: no recorded CI pass for tree ${treeHash.slice(0, 12)} — \`npm run ci\` records it itself; --record-ci no longer creates one`,
  );
  process.exit(1);
}

function upstreamRange() {
  try {
    return git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}').trim() + '..HEAD';
  } catch {
    return null;
  }
}

const problems = [];
const warnings = [];

const range = rangeArg ?? (activeTarget ? activeTarget.range : upstreamRange());
if (!range) {
  if (targets.length > 0 && targets.every((t) => t.error)) {
    for (const t of targets) console.error(`check-push: ${t.error}`);
    process.exit(1);
  }
  console.error('check-push: no upstream configured; pass a range, e.g. origin/main..HEAD');
  process.exit(1);
}

const commits = git('rev-list', range).trim().split('\n').filter(Boolean);
if (commits.length === 0) {
  console.log(`check-push: ${range} is empty — nothing to check`);
  process.exit(0);
}

// 1. Message shape, process-noise subjects, authorship trailer.
const records = git('log', '--format=%H%x1f%s%x1f%b%x1f%an%x1e', range)
  .trim()
  .split('\x1e')
  .map((r) => r.trim())
  .filter(Boolean)
  .map((r) => {
    const [sha, subject, body, author] = r.split('\x1f');
    return {
      sha: sha ?? '',
      subject: (subject ?? '').trim(),
      body: body ?? '',
      author: (author ?? '').trim(),
    };
  });

let configuredEmail = '';
try {
  configuredEmail = git('config', 'user.email').trim();
} catch {
  /* no configured identity */
}

for (const { sha, subject, body, author } of records) {
  const short = sha.slice(0, 8);
  if (HISTORICAL_EXEMPT.has(sha)) {
    warnings.push(
      `${short}: message checks skipped by historical exemption — ${HISTORICAL_EXEMPT.get(sha)}`,
    );
    continue;
  }
  const isRelease = RELEASE_RE.test(subject);
  if (!isRelease) {
    if (!TYPE_RE.test(subject)) {
      problems.push(`${short}: subject must be \`type(scope): summary\` — got "${subject}"`);
    }
    if (subject.length > 100) {
      problems.push(`${short}: subject is ${String(subject.length)} chars, max 100 — "${subject}"`);
    }
    if (/[.]$/.test(subject)) problems.push(`${short}: subject ends with a period`);
  }
  for (const [re, why] of BANNED) {
    if (re.test(subject)) problems.push(`${short}: ${why} — "${subject}"`);
  }
  if (/^Release /.test(subject) && !isRelease) {
    problems.push(
      `${short}: "Release ..." must be the release spelling \`chore(release): vX.Y.Z\`, or name the change — "${subject}"`,
    );
  }
  // The owner's rule: every commit message ends with exactly one Forge
  // co-author trailer, on its own after a blank line.
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const trailers = lines.filter((l) => CO_AUTHOR.test(l));
  if (trailers.length !== 1) {
    problems.push(
      `${short}: expected exactly one \`Co-Authored-By: Forge <forge@evolvlabs.dev>\` trailer, found ${String(trailers.length)}`,
    );
  } else if (!CO_AUTHOR.test(lines[lines.length - 1] ?? '')) {
    problems.push(`${short}: the Forge co-author trailer must be the last line of the message`);
  }
  const fixLevel = fixLevelProblems(subject, body, shaExists);
  if (fixLevel) problems.push(`${short}: ${fixLevel}`);
  if (/^(claude|codex|qwopus|forge agent)\b/iu.test(author)) {
    problems.push(`${short}: author is "${author}" — commits carry the owner's identity`);
  }
  if (configuredEmail) {
    const email = git('log', '-1', '--format=%e', sha).trim();
    if (email && email !== configuredEmail) {
      warnings.push(`${short}: authored by ${email}, not the configured ${configuredEmail}`);
    }
  }
}

// 2. Merge commits.
const merges = git('rev-list', '--merges', '--count', range).trim();
if (merges !== '0')
  problems.push(`${merges} merge commit(s) in ${range} — rebase instead of merging`);

// 3. Every commit that changes the version must be a clean release commit.
const versionCommits = git('log', '--format=%H %s', `-G"version": "`, range, '--', VERSION_FILE)
  .trim()
  .split('\n')
  .filter(Boolean);
for (const entry of versionCommits) {
  const sha = entry.split(' ')[0];
  if (HISTORICAL_EXEMPT.has(sha)) continue;
  const subject = git('log', '-1', '--format=%s', sha).trim();
  const body = git('log', '-1', '--format=%b', sha);
  // A commit that deliberately carries a version bump says why. The exemption
  // is loud (a warning on every push) so a stranger can still see it.
  const exempt = /Push-Hygiene-Exempt:\s*(.+)/u.exec(body);
  if (exempt) {
    if (exempt[1].trim().length < 10) {
      problems.push(
        `${sha.slice(0, 8)}: Push-Hygiene-Exempt needs a reason of at least 10 characters`,
      );
    }
    warnings.push(
      `${sha.slice(0, 8)}: release-shape check skipped by exemption — ${exempt[1].trim()}`,
    );
    continue;
  }
  if (!RELEASE_RE.test(subject)) {
    problems.push(
      `${sha.slice(0, 8)}: changes the version but is not \`chore(release): vX.Y.Z\` — "${subject}"`,
    );
    continue;
  }
  const files = git('show', '--name-only', '--format=', sha).trim().split('\n').filter(Boolean);
  const extra = files.filter((f) => !RELEASE_FILES.has(f));
  if (extra.length) {
    const shown = extra.slice(0, 5).join(', ');
    problems.push(
      `${sha.slice(0, 8)}: release commit also touches ${extra.length} other file(s) (${shown}${extra.length > 5 ? ', …' : ''}) — keep code out of releases`,
    );
  }
}

// 4. A tag for the version being pushed.
let version;
try {
  version = JSON.parse(readFileSync(VERSION_FILE, 'utf8')).version;
} catch {
  /* package.json unreadable */
}
if (version) {
  try {
    git('rev-parse', '-q', '--verify', `refs/tags/v${version}`);
  } catch {
    problems.push(`no tag v${version} locally — tag the release and push the tag with it`);
  }
}

// 5. A recorded green CI for this exact tree. An unreadable or malformed marker is not a
// proof either, so the gate asks readMarker rather than trusting the file's existence.
if (!readMarker(markerDir, treeHash)) {
  if (process.env.FORGE_PUSH_SKIP_CI === '1') {
    warnings.push('no recorded CI pass for this tree, and FORGE_PUSH_SKIP_CI=1');
  } else {
    problems.push(
      `no recorded CI pass for tree ${treeHash.slice(0, 12)} — run \`npm run ci\` after the commit it certifies; the run records the pass itself`,
    );
  }
}

// 6. Machine identity in the pushed text. Textconv is off so the scan reads
// the bytes being pushed, and a document converter cannot spam stderr.
if (existsSync(SCRIB_FILE)) {
  const patterns = readFileSync(SCRIB_FILE, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (patterns.length) {
    const text = execFileSync('git', ['log', '--no-textconv', '--no-ext-diff', '--patch', range], {
      encoding: 'utf8',
      maxBuffer: 200 * 1024 * 1024,
    });
    for (const p of patterns) {
      let re;
      try {
        re = new RegExp(p, 'iu');
      } catch {
        problems.push(`${SCRIB_FILE}: bad pattern "${p}"`);
        continue;
      }
      if (re.test(text))
        problems.push(
          `the pushed text still contains a match for "${p}" — scrub it before pushing`,
        );
    }
  }
} else {
  warnings.push(`${SCRIB_FILE} is absent — the identity scrub did not run`);
}

// 7. Refs and fast-forward, when driven by the pre-push hook.
for (const t of targets) {
  if (t.error) problems.push(`check-push: ${t.error}`);
}

for (const w of warnings) console.warn(`check-push: warn: ${w}`);
if (problems.length) {
  for (const p of problems) console.error(`check-push: ${p}`);
  console.error(
    `check-push: ${problems.length} problem(s) in ${range} (${commits.length} commits)`,
  );
  process.exit(1);
}
console.log(
  `check-push: ${range} is clean (${commits.length} commits, tree ${treeHash.slice(0, 12)})`,
);
