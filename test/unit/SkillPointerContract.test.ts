/**
 * A skill pointer that names a skill the reader cannot load is a dead end the
 * agent walks into and comes back out of, having wasted a round: `load_skill`
 * answers "no such skill", and nothing in the chat says whether the name was
 * retired or was never meant for this kind of agent. So every skill name written
 * into shipped instruction text has to exist in the root that reader loads.
 *
 * Two readers, two roots:
 *
 * - **CLI-visible** — every folder under `resources/agent-skills/` (text written
 *   for Claude Code, Codex, Copilot and Antigravity, which `discover.ts` never
 *   loads for Forge's own model), plus the `CLI_AGENT_SKILLS` names from
 *   `resources/skills/` that `agentSkillInstall.ts` copies to the CLI agents as
 *   well. This is also what `src/agentMesh/bus/agentNote.md` may name: the note
 *   goes into a CLI agent's `CLAUDE.md` / `AGENTS.md`, so a name there must be a
 *   name the installer actually puts in front of that agent. It is why the note
 *   carries no `lane-ci-gate` line: that skill is Forge-only.
 * - **Forge-visible** — every folder under `resources/skills/`, which is the
 *   shipped root `discover.ts` reads for a Forge chat. `forge-agent-bus` is not
 *   in it, so a Forge chat cannot load it.
 *
 * Matching is on the whole backticked token, never a substring: a bare
 * `forge-[a-z-]+` pattern false-hits `forge-ci.lock` in `lane-ci-gate/SKILL.md`,
 * and a substring match would fail on `scripts/find_blender.py`. A span counts
 * only when it is exactly one known skill name.
 *
 * The shared bodies (`LOCAL_AGENTS.md`, `PIPELINE.md`, `BOARD_PROTOCOL.md`) are one
 * file each, checked in under `resources/skills/<name>/references/`, but two readers
 * get them: a Forge chat reads that path through `load_skill`, and
 * `agentSkillInstall.ts` hoists each top-level `*.md` into the installed CLI skill
 * folder. So every shared body is scanned against **both** reader sets — which is why
 * the `forge-agent-bus` pointer moved out of the local-agents body and into its CLI
 * manifest.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { CLI_AGENT_SKILLS } from '../../src/agentMesh/bus/agentSkillInstall';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const AGENT_ROOT = path.join(REPO_ROOT, 'resources', 'agent-skills');
const SKILLS_ROOT = path.join(REPO_ROOT, 'resources', 'skills');
/** The note is one of the files the guard reads: its body is the pointer block
 *  every CLI agent's instruction file carries. */
const NOTE = path.join(REPO_ROOT, 'src', 'agentMesh', 'bus', 'agentNote.md');

/** Folder names of one root, or nothing when the root is not there. */
function folderNames(root: string): string[] {
  try {
    return fs.readdirSync(root).filter((name) => fs.statSync(path.join(root, name)).isDirectory());
  } catch {
    return [];
  }
}

const agentFolders = folderNames(AGENT_ROOT);
const skillFolders = folderNames(SKILLS_ROOT);

/** What a CLI agent can load: the CLI-only root, plus the shared skills the
 *  installer copies across (`CLI_AGENT_SKILLS`, `agentSkillInstall.ts`). */
const CLI_VISIBLE = new Set<string>([...agentFolders, ...CLI_AGENT_SKILLS]);
/** What a Forge chat can load: the shipped root `discover.ts` reads. */
const FORGE_VISIBLE = new Set<string>(skillFolders);
/** Every name either reader can load. A name in this set but not in a given
 *  file's own set is the dead pointer this guard is about. */
const KNOWN = new Set<string>([...CLI_VISIBLE, ...FORGE_VISIBLE]);

/** Every `.md` under `root`, as `/`-separated paths relative to the repo. */
function markdownFiles(
  root: string,
  reader: 'cli' | 'forge',
): { file: string; reader: 'cli' | 'forge' }[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(target);
    }
  };
  walk(root);
  return found
    .sort()
    .map((file) => ({ file: path.relative(REPO_ROOT, file).replaceAll('\\', '/'), reader }));
}

/** The shared bodies `agentSkillInstall.ts` hoists into a CLI skill folder: the
 *  top-level `*.md` of `resources/skills/<name>/references/` for every `<name>` that
 *  also ships a CLI-only folder. A CLI agent reads these, so a name inside one has to
 *  be loadable by the CLI set even though the file lives in the Forge root. */
function hoistedBodies(): string[] {
  const found: string[] = [];
  for (const name of agentFolders) {
    const references = path.join(SKILLS_ROOT, name, 'references');
    try {
      for (const entry of fs.readdirSync(references, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          found.push(path.relative(REPO_ROOT, path.join(references, entry.name)));
        }
      }
    } catch {
      // No references folder for this skill: nothing is hoisted, nothing to guard.
    }
  }
  return found.sort().map((file) => file.replaceAll('\\', '/'));
}

/** The files the guard reads, each tagged with the reader that sees it. A hoisted
 *  shared body appears twice: once as the Forge-root file `load_skill` returns, once
 *  as what a CLI agent finds at the root of its installed skill folder. */
function scannedFiles(): { file: string; reader: 'cli' | 'forge' }[] {
  return [
    ...markdownFiles(AGENT_ROOT, 'cli'),
    ...markdownFiles(SKILLS_ROOT, 'forge'),
    ...hoistedBodies().map((file) => ({ file, reader: 'cli' as const })),
    {
      file: path.relative(REPO_ROOT, NOTE).replaceAll('\\', '/'),
      reader: 'cli' as const,
    },
  ];
}

/** Every backticked span in `text`, whole: `forge-ci.lock` is one span, and it
 *  is not a skill name, so it is left alone. */
function backtickedSpans(text: string): string[] {
  return [...text.matchAll(/`([^`\n]+)`/gu)].map((match) => match[1]!);
}

function visibleTo(reader: 'cli' | 'forge'): Set<string> {
  return reader === 'cli' ? CLI_VISIBLE : FORGE_VISIBLE;
}

describe('skill pointers in shipped instruction text', () => {
  it('knows the two roots it is guarding', () => {
    // The sets the plan names, stated here so a root that silently stops
    // shipping a skill fails by name instead of passing vacuously.
    expect(agentFolders.length).toBeGreaterThan(0);
    expect(skillFolders.length).toBeGreaterThan(0);
    for (const skill of [
      'forge-agent-bus',
      'forge-board',
      'forge-feature-pipeline',
      'forge-local-agents',
    ]) {
      expect(agentFolders, `${skill} is not in the CLI-only root`).toContain(skill);
    }
    for (const skill of [
      'forge-board',
      'forge-feature-pipeline',
      'forge-local-agents',
      'lane-ci-gate',
      'hf-download',
    ]) {
      expect(skillFolders, `${skill} is not in the shipped root`).toContain(skill);
    }
  });

  it('keeps the two reader sets genuinely different, the way the plan says', () => {
    // `lane-ci-gate` is Forge-only, which is why the note names no lane-ci-gate
    // line; `forge-agent-bus` is CLI-only, which is why no shared body may name
    // it. If either name reached the other root, the reasoning below is stale.
    expect(CLI_VISIBLE.has('lane-ci-gate')).toBe(false);
    expect(FORGE_VISIBLE.has('lane-ci-gate')).toBe(true);
    expect(FORGE_VISIBLE.has('forge-agent-bus')).toBe(false);
    expect(CLI_VISIBLE.has('forge-agent-bus')).toBe(true);
    for (const skill of CLI_AGENT_SKILLS) {
      expect(CLI_VISIBLE, `${skill} is in CLI_AGENT_SKILLS but not installed`).toContain(skill);
      expect(FORGE_VISIBLE, `${skill} is in CLI_AGENT_SKILLS but not shipped to chats`).toContain(
        skill,
      );
    }
  });

  it('scans every shared body for both readers, since both get it', () => {
    // One file, two readers: `load_skill` hands a Forge chat the copy under
    // `resources/skills/`, and `agentSkillInstall.ts` hoists the same bytes into the
    // CLI skill folder. Scanning it only as a Forge file would let a CLI-only name
    // slip into text a CLI agent is told to read, and the reverse would do the same
    // to a chat.
    const files = scannedFiles();
    const forReader = (reader: 'cli' | 'forge'): string[] =>
      files.filter((entry) => entry.reader === reader).map((entry) => entry.file);
    const canonical = [
      'resources/skills/forge-local-agents/references/LOCAL_AGENTS.md',
      'resources/skills/forge-feature-pipeline/references/PIPELINE.md',
      'resources/skills/forge-board/references/BOARD_PROTOCOL.md',
    ];
    for (const shared of canonical) {
      expect(forReader('forge'), `${shared} is not scanned for a Forge chat`).toContain(shared);
      expect(forReader('cli'), `${shared} is not scanned for a CLI agent`).toContain(shared);
    }
    // The duplicate each body used to have: git holds one copy, and the CLI copy is
    // an install artifact, so a second checked-in file here would be drift.
    for (const duplicate of [
      'resources/agent-skills/forge-local-agents/LOCAL_AGENTS.md',
      'resources/agent-skills/forge-feature-pipeline/PIPELINE.md',
      'resources/agent-skills/forge-board/BOARD_PROTOCOL.md',
    ]) {
      expect(fs.existsSync(path.join(REPO_ROOT, duplicate)), `${duplicate} is back`).toBe(false);
    }
  });

  it('names no skill a reader cannot load', () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const { file, reader } of scannedFiles()) {
      const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      const visible = visibleTo(reader);
      for (const span of new Set(backtickedSpans(text))) {
        if (!KNOWN.has(span)) continue; // not a skill name at all
        checked += 1;
        if (!visible.has(span)) {
          offenders.push(`${file} names \`${span}\` for a ${reader} reader that cannot load it`);
        }
      }
    }
    // A run that checked nothing would pass for the wrong reason: the note alone
    // names four skills, so the floor is that many.
    expect(checked).toBeGreaterThanOrEqual(4);
    expect(offenders).toEqual([]);
  });

  it('leaves a non-skill code span that only looks close alone', () => {
    // The control for the whole-token rule: `forge-ci.lock` and
    // `scripts/find_blender.py` sit in shipped text and name no skill, so a
    // substring or prefix match would fail here while pointing at nothing.
    const text = fs.readFileSync(path.join(SKILLS_ROOT, 'lane-ci-gate', 'SKILL.md'), 'utf8');
    expect(backtickedSpans(text)).toContain('forge-ci.lock');
    expect(KNOWN.has('forge-ci.lock')).toBe(false);
    const blender = fs.readFileSync(path.join(SKILLS_ROOT, 'blender', 'SKILL.md'), 'utf8');
    expect(backtickedSpans(blender).some((span) => span.includes('blender'))).toBe(true);
    expect(backtickedSpans(blender).some((span) => span === 'blender')).toBe(false);
  });
});
