import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { BUS_README } from '../../src/agentMesh/bus/busContent';

const root = path.resolve(__dirname, '..', '..');

const machinePathRules = [
  {
    name: 'Windows profile path',
    pattern: /[A-Za-z]:[\\/]Users[\\/](?![<%${])/iu,
  },
  {
    name: 'Unix profile path',
    pattern: /\/(?:home|Users)\/(?![<${])/u,
  },
  {
    name: 'workspace path',
    pattern: /vs code apps/iu,
  },
];

/**
 * Names that belong to this machine's setup rather than to a user's: the drive
 * letters this PC's models and tools live on, the engine forks it runs, the model
 * entries named after them, and the ports those engines answer on.
 *
 * Checked on `resources/**` only. `AI_SETUP.md` documents Strata and Maya by name
 * because a user can install them, and the example config carries the control
 * server's own default port — those are Forge's defaults, not one machine's.
 */
const machineNameRules = [
  { name: "this machine's drive letter", pattern: /[NnVv]:[\\/]/u },
  { name: 'engine fork name', pattern: /\b(?:strata|maya)\b/iu },
  { name: 'local model entry name', pattern: /\b(?:iq2xs|iq1m|dflash)\b/iu },
  { name: 'local engine or control port', pattern: /\b(?:8799|8070|8071|8092|8093|8094|8095)\b/u },
];

interface ShippedFile {
  name: string;
  text: string;
}

/** Text formats a shipped skill or instruction file can be written in. */
const TEXT_EXTENSIONS = ['.md', '.py', '.mjs', '.ps1', '.json', '.txt'];

/** Every text file under `resources/`, whatever the release ships there. */
function resourcesTextFiles(): ShippedFile[] {
  const base = path.join(root, 'resources');
  const found: ShippedFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (TEXT_EXTENSIONS.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
        found.push({
          name: path.relative(root, full).split(path.sep).join('/'),
          text: fs.readFileSync(full, 'utf8'),
        });
      }
    }
  };
  walk(base);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

function shippedInstructionFiles(): ShippedFile[] {
  const builtInDir = path.join(root, 'config', 'templates', 'builtin');
  const builtIns = fs
    .readdirSync(builtInDir)
    .filter((name) => name.endsWith('.njk'))
    .sort()
    .map((name) => ({
      name: `config/templates/builtin/${name}`,
      text: fs.readFileSync(path.join(builtInDir, name), 'utf8'),
    }));

  const fixedFiles = [
    'AI_SETUP.md',
    'src/agentMesh/bus/agentNote.md',
    'resources/instructions/FORGE.starter.md',
    'resources/tips/CODING_TIPS.md',
  ].map((name) => ({ name, text: fs.readFileSync(path.join(root, name), 'utf8') }));

  return [
    ...fixedFiles,
    ...builtIns,
    ...resourcesTextFiles(),
    { name: 'BUS_README', text: BUS_README },
  ];
}

function machinePathMatches(text: string): string[] {
  return machinePathRules.filter(({ pattern }) => pattern.test(text)).map(({ name }) => name);
}

function machineNameMatches(text: string): string[] {
  return machineNameRules.filter(({ pattern }) => pattern.test(text)).map(({ name }) => name);
}

interface SecretPattern {
  line: number;
  pattern: RegExp;
}

function secretPatterns(): SecretPattern[] {
  const file = path.join(root, '.secrets-patterns.txt');
  if (!fs.existsSync(file)) return [];

  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((line, index) => ({ value: line.trim(), line: index + 1 }))
    .filter(({ value }) => value.length > 0 && !value.startsWith('#'))
    .map(({ value, line }) => ({ line, pattern: new RegExp(value, 'iu') }));
}

const allowedExamples = [
  ['Git Bash in Program Files', 'C:\\Program Files\\Git\\bin\\bash.exe'],
  ['Git Bash under LOCALAPPDATA', '%LOCALAPPDATA%\\Programs\\Git\\bin\\bash.exe'],
  ['a redacted Windows profile', 'C:/Users/<name>'],
  ['the agent bus home alias', '~/.forge/agent-bus'],
  ['the HOME alias', '$HOME/.forge'],
] as const;

const refusedExamples = [
  ['a named Windows profile', 'C:\\Users\\alice\\x', 'Windows profile path'],
  ['a named Unix profile', '/home/bob/.forge', 'Unix profile path'],
  ['the machine workspace path', 'N:\\vs code apps\\Forge', 'workspace path'],
] as const;

/** Generic example paths and names the shipped skills use, each of which the
 *  machine-name rules must let through: a skill that says "put it on D:" is not
 *  naming this machine, and neither is a memory folder with redacted parts. */
const allowedNameExamples = [
  ['a generic tool folder', 'D:\\tools\\hf_parallel_dl.py'],
  ['a generic model folder', 'E:\\models\\some-repo'],
  ['a generic office document', 'C:/path/to/file.docx'],
  ['a redacted workspace memory folder', '~/.forge/memories/<workspace-folder>-<workspace-id>/'],
  ['a Hugging Face org used as an example', 'python org/repo some-file.gguf'],
] as const;

const refusedNameExamples = [
  [
    'this machine model drive',
    'N:\\models\\tools\\hf_parallel_dl.py',
    "this machine's drive letter",
  ],
  ['this machine tools drive', 'V:\\Tools\\Blender\\blender.exe', "this machine's drive letter"],
  ['a local model entry', 'strata-unsloth-iq2xs-multi', 'engine fork name'],
  ['a local engine quant', 'q4_k_m iq2xs variant', 'local model entry name'],
  ['a local control port', 'the control server on port 8799', 'local engine or control port'],
] as const;

describe('shipped instruction files contain no machine-specific paths', () => {
  const files = shippedInstructionFiles();

  for (const file of files) {
    it(`keeps ${file.name} free of machine-specific paths`, () => {
      expect(machinePathMatches(file.text), `${file.name} contains a machine path`).toEqual([]);
    });
  }

  const patterns = secretPatterns();
  if (patterns.length > 0) {
    for (const { line, pattern } of patterns) {
      it(`keeps shipped instructions clear of local pattern ${line}`, () => {
        const offenders = files.filter(({ text }) => pattern.test(text)).map(({ name }) => name);
        expect(offenders, `local pattern ${line} matched shipped instruction files`).toEqual([]);
      });
    }
  }
});

describe('shipped resources name no machine', () => {
  const resources = shippedInstructionFiles().filter((file) => file.name.startsWith('resources/'));

  it('walks every text file under resources/', () => {
    // A skill folder added to the release has to be scanned too, so the walk is
    // pinned by a floor rather than a list: a folder that stops being reached
    // shows up here, not as an uncaught machine name in a user's install.
    expect(resources.length).toBeGreaterThan(40);
  });

  for (const file of resources) {
    it(`keeps ${file.name} free of this machine's engine, model and drive names`, () => {
      expect(machineNameMatches(file.text), `${file.name} names this machine`).toEqual([]);
    });
  }
});

describe('machine path matcher examples', () => {
  it.each(allowedExamples)('allows %s', (_name, sample) => {
    expect(machinePathMatches(sample)).toEqual([]);
  });

  it.each(refusedExamples)('refuses %s', (_name, sample, rule) => {
    expect(machinePathMatches(sample)).toContain(rule);
  });

  it.each(allowedNameExamples)('allows the generic example %s', (_name, sample) => {
    expect(machineNameMatches(sample)).toEqual([]);
  });

  it.each(refusedNameExamples)('refuses the machine-specific %s', (_name, sample, rule) => {
    expect(machineNameMatches(sample)).toContain(rule);
  });
});
