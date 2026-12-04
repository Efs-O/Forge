/**
 * Installing Forge's skills where the CLI agents read them: `~/.claude/skills/`
 * and `~/.agents/skills/` (`docs/plans/AGENT_SKILLS_PLAN.md` § phase 3).
 *
 * The two guarantees the owner will check are pinned here. The first is that
 * Forge only ever writes its own folders: a same-named folder the owner wrote is
 * reported and left byte for byte. The second is that a folder Forge wrote does
 * not outlive Forge: it is recorded in the note registry, and the uninstall path
 * removes it — which is the CI-enforceable row of the plan's ledger.
 *
 * Every home and every extension folder here is a temporary folder this file
 * builds, so the operator's real `~/.claude` and `~/.agents` are never opened.
 * The one test that reads the real `resources/` does so read-only.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLI_AGENT_SKILLS,
  SKILL_HOMES,
  SKILL_MARKER_FILE,
  describeSkillInstall,
  installCliSkills,
  type SkillInstallResult,
} from '../../src/agentMesh/bus/agentSkillInstall';
import {
  noteFilesRegistryPath,
  readNoteFiles,
  recordNoteFiles,
  removeNoteFromFile,
} from '../../src/agentMesh/bus/agentNoteRemoval';
import { runUninstall } from '../../src/uninstall';

const BUS_DIR = 'C:/Users/tester/.forge/agent-bus';
const REPO_ROOT = path.resolve(__dirname, '../..');
/** The two skill names the fixture extension folder ships. */
const FIXTURE_SKILLS = ['forge-agent-bus', 'hf-download'];

let home: string;
let extensionRoot: string;

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

/** A throwaway extension folder: one CLI-only skill carrying the token, one
 *  shared skill named by `CLI_AGENT_SKILLS`, and a manifest with a version. */
function buildExtensionRoot(): void {
  writeFile(
    path.join(extensionRoot, 'resources', 'agent-skills', 'forge-agent-bus', 'SKILL.md'),
    '# Bus\n\nRun `__FORGE_BUS_DIR__/forge.sh who` first.\n',
  );
  writeFile(
    path.join(
      extensionRoot,
      'resources',
      'agent-skills',
      'forge-agent-bus',
      'reference',
      'verbs.md',
    ),
    'Verbs live at `__FORGE_BUS_DIR__/README.md`.\n',
  );
  writeFile(
    path.join(extensionRoot, 'resources', 'skills', 'hf-download', 'SKILL.md'),
    '# hf-download\n\npython scripts/hf_parallel_dl.py\n',
  );
  writeFile(
    path.join(extensionRoot, 'resources', 'skills', 'hf-download', 'scripts', 'hf_parallel_dl.py'),
    'print("downloader")\n',
  );
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skill-home-'));
  extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-skill-src-'));
  buildExtensionRoot();
});
afterEach(() => {
  for (const folder of [home, extensionRoot]) {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

const read = (filePath: string): string => fs.readFileSync(filePath, 'utf8');
const byPath = (results: readonly SkillInstallResult[]): Map<string, SkillInstallResult> =>
  new Map(results.map((result) => [result.path, result]));
/** The two installed copies of one skill name, one per home. */
const targetsFor = (name: string, under = home): string[] =>
  SKILL_HOMES.map((skillHome) => path.join(under, ...skillHome.split('/'), name));
const skillHomes = (): string[] =>
  SKILL_HOMES.map((skillHome) => path.join(home, ...skillHome.split('/')));

describe('installing the CLI-agent skills', () => {
  it('writes both homes, fills the token, and marks each folder last', () => {
    const results = installCliSkills(home, extensionRoot, BUS_DIR);
    expect(results).toHaveLength(FIXTURE_SKILLS.length * SKILL_HOMES.length);
    expect(results.every((result) => result.status === 'created')).toBe(true);
    for (const target of targetsFor('forge-agent-bus')) {
      const skill = read(path.join(target, 'SKILL.md'));
      expect(skill).toContain(`${BUS_DIR}/forge.sh`);
      expect(skill).not.toContain('__FORGE_BUS_DIR__');
      // The token is filled in every Markdown file, not just the manifest.
      expect(read(path.join(target, 'reference', 'verbs.md'))).toContain(`${BUS_DIR}/README.md`);
      const marker = JSON.parse(read(path.join(target, SKILL_MARKER_FILE))) as {
        forge_version?: unknown;
        source_hash?: unknown;
      };
      expect(typeof marker.source_hash).toBe('string');
      expect(marker.forge_version).toBe('unknown'); // this fixture ships no package.json
    }
    // A non-Markdown file is copied as it is.
    expect(read(path.join(targetsFor('hf-download')[0], 'scripts', 'hf_parallel_dl.py'))).toBe(
      'print("downloader")\n',
    );
  });

  it('spells the bus folder with forward slashes even when handed backslashes', () => {
    installCliSkills(home, extensionRoot, 'C:\\Users\\tester\\.forge\\agent-bus');
    expect(read(path.join(targetsFor('forge-agent-bus')[0], 'SKILL.md'))).toContain(
      'C:/Users/tester/.forge/agent-bus/forge.sh',
    );
  });

  it('records the version from the extension folder it was given', () => {
    writeFile(
      path.join(extensionRoot, 'package.json'),
      `${JSON.stringify({ version: '0.17.241' })}\n`,
    );
    installCliSkills(home, extensionRoot, BUS_DIR);
    const marker = JSON.parse(read(path.join(targetsFor('hf-download')[0], SKILL_MARKER_FILE))) as {
      forge_version?: unknown;
    };
    expect(marker.forge_version).toBe('0.17.241');
  });

  it('says unchanged on a second run, and writes nothing', () => {
    installCliSkills(home, extensionRoot, BUS_DIR);
    const before = read(path.join(targetsFor('forge-agent-bus')[0], 'SKILL.md'));
    const again = installCliSkills(home, extensionRoot, BUS_DIR);
    expect(again.every((result) => result.status === 'unchanged')).toBe(true);
    expect(read(path.join(targetsFor('forge-agent-bus')[0], 'SKILL.md'))).toBe(before);
  });

  it('replaces a folder whose source changed, and leaves no half copy behind', () => {
    installCliSkills(home, extensionRoot, BUS_DIR);
    writeFile(
      path.join(extensionRoot, 'resources', 'agent-skills', 'forge-agent-bus', 'SKILL.md'),
      '# Bus\n\nA newer verb list.\n',
    );
    const again = installCliSkills(home, extensionRoot, BUS_DIR);
    const replaced = byPath(again);
    for (const target of targetsFor('forge-agent-bus')) {
      expect(replaced.get(target)?.status).toBe('replaced');
      expect(read(path.join(target, 'SKILL.md'))).toContain('A newer verb list.');
      expect(fs.existsSync(path.join(target, SKILL_MARKER_FILE))).toBe(true);
    }
    // Nothing but the two skills sits in a home, so the temp folder is gone, and
    // the skill whose source did not change was not rewritten.
    for (const skillHome of skillHomes()) {
      expect(fs.readdirSync(skillHome).sort()).toEqual([...FIXTURE_SKILLS].sort());
    }
    expect(replaced.get(targetsFor('hf-download')[0])?.status).toBe('unchanged');
  });

  it('leaves a same-named folder the owner wrote byte-identical and says why', () => {
    for (const target of targetsFor('hf-download')) {
      writeFile(path.join(target, 'SKILL.md'), '# My own hf-download\n');
    }
    const results = installCliSkills(home, extensionRoot, BUS_DIR);
    const mine = byPath(results);
    for (const target of targetsFor('hf-download')) {
      expect(mine.get(target)?.status).toBe('skipped');
      expect(mine.get(target)?.reason).toBe("not Forge's: no .forge-managed marker");
      expect(read(path.join(target, 'SKILL.md'))).toBe('# My own hf-download\n');
      expect(fs.existsSync(path.join(target, SKILL_MARKER_FILE))).toBe(false);
    }
    // The other skill still installed.
    expect(mine.get(targetsFor('forge-agent-bus')[0])?.status).toBe('created');
  });

  it('treats a marker that parses as JSON but has no usable hash as unreadable', () => {
    // The bytes another process wrote: a newer Forge build's marker, or one a
    // hand edit turned the hash into a number. It parses, so the reader cannot
    // tell "not mine" from "mine, and I lost the hash" — and since it cannot
    // prove the folder is its own, it takes the same path a torn marker takes:
    // skipped, with the reason, and the folder left byte for byte.
    for (const target of targetsFor('hf-download')) {
      writeFile(path.join(target, 'SKILL.md'), '# My own hf-download\n');
      writeFile(
        path.join(target, SKILL_MARKER_FILE),
        `${JSON.stringify({ forge_version: '0.99.99', source_hash: 4242 }, null, 2)}\n`,
      );
    }
    const results = byPath(installCliSkills(home, extensionRoot, BUS_DIR));
    for (const target of targetsFor('hf-download')) {
      expect(results.get(target)?.status).toBe('skipped');
      expect(results.get(target)?.reason).toBe("not Forge's: .forge-managed is not readable");
      expect(read(path.join(target, 'SKILL.md'))).toBe('# My own hf-download\n');
      expect(read(path.join(target, SKILL_MARKER_FILE))).toContain('4242');
    }
  });

  it('removes a leftover .tmp-<pid> folder before installing', () => {
    const skillHome = path.join(home, '.claude', 'skills');
    const leftover = path.join(skillHome, 'forge-agent-bus.tmp-4242');
    writeFile(path.join(leftover, 'SKILL.md'), 'half a copy\n');
    writeFile(path.join(skillHome, 'keep-me.tmp-not-a-pid', 'SKILL.md'), 'mine\n');
    installCliSkills(home, extensionRoot, BUS_DIR);
    expect(fs.existsSync(leftover)).toBe(false);
    // A folder whose name only looks like one is the owner's, and stays.
    expect(read(path.join(skillHome, 'keep-me.tmp-not-a-pid', 'SKILL.md'))).toBe('mine\n');
  });

  it('is no error at all when a source folder is missing', () => {
    fs.rmSync(path.join(extensionRoot, 'resources'), { recursive: true, force: true });
    expect(installCliSkills(home, extensionRoot, BUS_DIR)).toEqual([]);
    // The two homes are still there: creating them is idempotent and harmless.
    for (const skillHome of skillHomes()) {
      expect(fs.statSync(skillHome).isDirectory()).toBe(true);
    }
  });

  it('refuses a target that is a file, and leaves that file alone', () => {
    const target = targetsFor('hf-download')[0];
    writeFile(target, 'a file holds this name\n');
    const reported = byPath(installCliSkills(home, extensionRoot, BUS_DIR)).get(target);
    expect(reported?.status).toBe('skipped');
    expect(reported?.reason).toContain('not Forge');
    expect(read(target)).toBe('a file holds this name\n');
  });

  it('names what it did in one sentence for the log or the toast', () => {
    const sentence = describeSkillInstall(installCliSkills(home, extensionRoot, BUS_DIR));
    expect(sentence).toContain('updated its CLI-agent skills');
    expect(sentence).toContain('~/.claude/skills');
    expect(describeSkillInstall(installCliSkills(home, extensionRoot, BUS_DIR))).toContain(
      'already up to date',
    );
  });
});

describe('removing the skill folders through the note registry', () => {
  it('runUninstall deletes both homes of every recorded skill and empties the registry', async () => {
    const registry = noteFilesRegistryPath(home);
    const results = installCliSkills(home, extensionRoot, BUS_DIR);
    recordNoteFiles(registry, results);
    expect(readNoteFiles(registry)).toHaveLength(results.length);

    const removal = await runUninstall(home);
    expect(removal.every((result) => result.status === 'skill-removed')).toBe(true);
    for (const skillHome of skillHomes()) {
      for (const name of FIXTURE_SKILLS) {
        expect(fs.existsSync(path.join(skillHome, name))).toBe(false);
      }
      // The parent folder stays: other tools' skills live there.
      expect(fs.statSync(skillHome).isDirectory()).toBe(true);
    }
    expect(fs.existsSync(registry)).toBe(false);
  });

  it('keeps an unmarked folder the registry names, and spends its entry as today', async () => {
    const registry = noteFilesRegistryPath(home);
    const mine = path.join(home, 'own-skill');
    writeFile(path.join(mine, 'SKILL.md'), '# Mine\n');
    recordNoteFiles(registry, [{ path: mine, status: 'created' }]);
    expect(removeNoteFromFile(mine, true).status).toBe('none');
    expect(read(path.join(mine, 'SKILL.md'))).toBe('# Mine\n');
    expect((await runUninstall(home)).map((result) => result.status)).toEqual(['none']);
    expect(fs.existsSync(mine)).toBe(true);
  });

  it('removes a marked folder through removeNoteFromFile, marker and all', () => {
    const folder = path.join(home, 'marked-skill');
    writeFile(path.join(folder, SKILL_MARKER_FILE), '{"forge_version":"x","source_hash":"y"}\n');
    writeFile(path.join(folder, 'SKILL.md'), '# Mine\n');
    expect(removeNoteFromFile(folder, false).status).toBe('skill-removed');
    expect(fs.existsSync(folder)).toBe(false);
  });
});

describe('the CI-enforceable ledger row', () => {
  /** Every name Forge ships to the CLI agents: the `CLI_AGENT_SKILLS` list, plus
   *  every folder under the real `resources/agent-skills/`. A new skill with no
   *  removal path fails here, not on the owner's machine. */
  function shippedNames(): string[] {
    const names = new Set<string>(CLI_AGENT_SKILLS);
    const agentRoot = path.join(REPO_ROOT, 'resources', 'agent-skills');
    try {
      for (const name of fs.readdirSync(agentRoot)) {
        if (fs.statSync(path.join(agentRoot, name)).isDirectory()) names.add(name);
      }
    } catch {
      // No agent-skills folder yet: the CLI_AGENT_SKILLS list is still checked.
    }
    return [...names].sort();
  }

  it('installs and removes every shipped CLI-agent skill, leaving nothing behind', async () => {
    const names = shippedNames();
    expect(names.length).toBeGreaterThan(0);
    const registry = noteFilesRegistryPath(home);
    const results = installCliSkills(home, REPO_ROOT, BUS_DIR);
    expect(results.some((result) => result.status === 'error')).toBe(false);
    const installed = new Map(results.map((result) => [result.path, result]));
    for (const name of names) {
      for (const target of targetsFor(name)) {
        expect(installed.get(target)?.status).toBe('created');
        expect(fs.existsSync(path.join(target, SKILL_MARKER_FILE))).toBe(true);
      }
    }
    recordNoteFiles(registry, results);
    expect((await runUninstall(home)).every((result) => result.status === 'skill-removed')).toBe(
      true,
    );
    for (const name of names) {
      for (const skillHome of skillHomes()) {
        expect(fs.existsSync(path.join(skillHome, name))).toBe(false);
      }
    }
    expect(fs.existsSync(registry)).toBe(false);
  });

  it('installs a manifest the CLI loaders will accept for every shipped skill', () => {
    // A folder with wrong frontmatter installs, and then stays invisible to the
    // agent it was copied for, so the same folders are checked for the
    // `name:`/`description:` that `parseSkillManifest` requires.
    for (const name of shippedNames()) {
      const manifest = [
        path.join(REPO_ROOT, 'resources', 'agent-skills', name, 'SKILL.md'),
        path.join(REPO_ROOT, 'resources', 'skills', name, 'SKILL.md'),
      ].find((candidate) => fs.existsSync(candidate));
      expect(manifest, `${name} ships no SKILL.md`).toBeTruthy();
      const text = read(manifest as string);
      expect(text.startsWith('---\n'), `${name} has no frontmatter`).toBe(true);
      expect(text).toContain(`name: ${name}`);
      expect(text).toMatch(/^description: \S/mu);
    }
  });
});

describe('the shipped forge-board skill, installed from the real resources/', () => {
  it('lands both of its Markdown files with the bus token filled', () => {
    // `forge-board/SKILL.md` names the bus client by path, and `BOARD_PROTOCOL.md`
    // is the file that SKILL.md tells an agent to read before it answers a round. An
    // unfilled token ships a path no shell can run, and a helper the installer missed
    // leaves that pointer at nothing, so both are read from the installed copies.
    const results = installCliSkills(home, REPO_ROOT, BUS_DIR);
    expect(results.some((result) => result.status === 'error')).toBe(false);
    for (const file of ['SKILL.md', 'BOARD_PROTOCOL.md']) {
      for (const target of targetsFor('forge-board')) {
        expect(read(path.join(target, file)), `${file} still holds the token`).not.toContain(
          '__FORGE_BUS_DIR__',
        );
      }
    }
    expect(read(path.join(targetsFor('forge-board')[0], 'SKILL.md'))).toContain(
      `${BUS_DIR}/forge.sh`,
    );
  });
});
