import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The mode matrix runs the real `shell` gate, which reaches the workspace folder
// through `vscode`. Mocked before the imports below run (`vi.mock` is hoisted),
// so this file needs no VS Code window. The workspace is this repository, whose
// `.forge/tmp` the carve-out reads.
vi.mock('vscode', () => ({
  workspace: { workspaceFolders: [{ uri: { fsPath: process.cwd() } }] },
  commands: { executeCommand: vi.fn() },
  window: {
    createOutputChannel: () => ({
      appendLine: () => undefined,
      clear: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
  },
}));

import type { HostToWebview } from '../../src/sidebar/messageBridge';
import { ToolApprovalService } from '../../src/sidebar/approval/ToolApprovalService';
import { approvalCallOptions } from '../../src/sidebar/approval/approvalCallOptions';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { makeShellTool } from '../../src/tools/shellTool';
import { TEST_BASH } from '../support/bash';
import {
  singleStatementDeleteTargets,
  targetsAreTempOnly,
  tempDeleteCarveoutApplies,
} from '../../src/tools/shellTempDelete';
import { workspaceTempDir } from '../../src/tools/deleteSafety';
import { normalizePathForMatch } from '../../src/tools/secretPaths';
import type { ToolApprovalMetadata } from '../../src/tools/toolContract';
import type { TempDeleteStatementCheck } from '../../src/tools/shellTempDelete';

/**
 * The `<workspace>/.forge/tmp` carve-out
 * (`docs/plans/CLANKER_GATES_AND_POLICY_SPLIT_PLAN.md` phase 2.2).
 *
 * `rm -rf .forge/tmp/scratch` was the single largest source of owner cards in an
 * attended Clanker run, and it is also the one delete that cannot lose anything
 * the owner wrote: the folder is Forge's own scratch space. The carve-out is
 * narrow enough to be worth granting — one folder, one statement, no links — and
 * everything it cannot prove, it refuses to allow. This file is mostly the
 * negative table: each row is a command that looks like a scratch delete and is
 * not, and each must keep the card it always had.
 */

const platform = process.platform;
// Built at collection time, not in `beforeEach`: the negative table below hands
// commands to `it.each`, and those strings exist before any hook has run.
// Not under `os.tmpdir()`: on this machine that answers the 8.3 short form
// (`C:\Users\EFSOOF~1\…`), and a `~` anywhere but the start of a path is exactly
// what the deny-list resolver refuses to read as a literal path — so every
// scratch delete there would be refused for a reason this file is not about.
const ws = fs.mkdtempSync(path.join(workspaceTempDir(process.cwd()), 'forge-tempdelete-ws-'));
const tmpDir = workspaceTempDir(ws);

/** A link that a test can create without admin rights: a junction on Windows, a
 *  directory symlink elsewhere. Both are reparse points to the gate. */
function linkDir(target: string, linkPath: string): void {
  fs.symlinkSync(target, linkPath, platform === 'win32' ? 'junction' : 'dir');
}

function check(overrides: Partial<TempDeleteStatementCheck> = {}): TempDeleteStatementCheck {
  return { shell: 'bash', platform, cwd: ws, ...overrides };
}

/** A Windows path as a bash command would spell it: a backslash there is an
 *  escape, so `C:\Users\…` is not the path the resolver is handed, and a folder
 *  name with a space has to be quoted or the command is two commands. */
const bashPath = (value: string): string => {
  const posix = value.replace(/\\/g, '/');
  return /\s/.test(posix) ? `"${posix}"` : posix;
};

beforeEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5 });
});

describe('the single-statement check reads a scratch delete and nothing else', () => {
  it('resolves the targets of a plain recursive delete', () => {
    const target = path.join(tmpDir, 'scratch');
    fs.mkdirSync(target);
    expect(singleStatementDeleteTargets(`rm -rf ${bashPath(target)}`, check())).toEqual([
      normalizePathForMatch(target, platform),
    ]);
  });

  it.each([
    ['a delete after a cd', 'cd .forge/tmp && rm -rf scratch'],
    [
      'an && chain',
      `rm -rf ${bashPath(path.join(tmpDir, 'a'))} && rm -rf ${bashPath(path.join(tmpDir, 'b'))}`,
    ],
    ['a ; chain', `rm -rf ${bashPath(path.join(tmpDir, 'a'))}; echo done`],
    ['a pipe', `rm -rf ${bashPath(path.join(tmpDir, 'a'))} | wc -l`],
    ['a nested shell', "bash -c 'rm -rf scratch'"],
    ['a command substitution', 'rm -rf $(echo scratch)'],
    ['a here-document', `rm -rf ${bashPath(path.join(tmpDir, 'a'))} <<'PY'\nbody\nPY`],
    ['a run-time variable', 'rm -rf $SCRATCH'],
    ['a glob', 'rm -rf .forge/tmp/*'],
    ['a redirection', `rm -rf ${bashPath(path.join(tmpDir, 'a'))} > out.txt`],
    ['a script file', 'pwsh lane2-edit-test.ps1'],
    ['no target at all', 'rm -rf'],
    ['a folder-move program', 'cd scratch'],
  ])('refuses to resolve %s (%#)', (_label, command) => {
    expect(singleStatementDeleteTargets(command, check())).toBeUndefined();
  });
});

describe('the filesystem check allows one folder and nothing wider', () => {
  it('allows a real folder strictly inside the workspace temp folder', async () => {
    const target = path.join(tmpDir, 'scratch');
    fs.mkdirSync(path.join(target, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(target, 'inner', 'note.txt'), 'note', 'utf8');
    expect(await targetsAreTempOnly([await fsp.realpath(target)], ws, platform)).toBe(true);
  });

  it('refuses the temp folder itself', async () => {
    expect(await targetsAreTempOnly([await fsp.realpath(tmpDir)], ws, platform)).toBe(false);
  });

  it('refuses a target outside it', async () => {
    const outside = path.join(ws, 'src');
    fs.mkdirSync(outside);
    expect(await targetsAreTempOnly([await fsp.realpath(outside)], ws, platform)).toBe(false);
  });

  it('refuses the OS temp folder, which is nobody else’s to delete', async () => {
    const osTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-os-temp-'));
    try {
      // Resolved first: `os.tmpdir()` answers the 8.3 short form here, and the
      // check is about containment, not about how the folder was spelled.
      expect(await targetsAreTempOnly([await fsp.realpath(osTemp)], ws, platform)).toBe(false);
    } finally {
      fs.rmSync(osTemp, { recursive: true, force: true });
    }
  });

  it('refuses a target that is not there', async () => {
    expect(
      await targetsAreTempOnly([path.join(tmpDir, 'already-gone')], ws, platform),
    ).toBe(false);
  });

  it('refuses a target whose .. escape lands outside', async () => {
    // `.forge/tmp/..` is `.forge`, which is Forge's own guard folder, not scratch.
    const escaped = path.join(tmpDir, '..', 'scratch');
    fs.mkdirSync(path.join(ws, '.forge', 'scratch'), { recursive: true });
    expect(await targetsAreTempOnly([escaped], ws, platform)).toBe(false);
  });

  it('refuses the temp folder itself being a link', async () => {
    const real = path.join(ws, 'real-temp');
    fs.mkdirSync(real);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(tmpDir), { recursive: true });
    linkDir(real, tmpDir);
    const inside = path.join(real, 'scratch');
    fs.mkdirSync(inside);
    expect(await targetsAreTempOnly([await fsp.realpath(inside)], ws, platform)).toBe(false);
  });

  it('refuses a target that is a link', async () => {
    const real = path.join(ws, 'somewhere-else');
    fs.mkdirSync(real);
    const link = path.join(tmpDir, 'scratch');
    linkDir(real, link);
    // The realpath of a link is outside, and the link itself is refused outright.
    expect(await targetsAreTempOnly([link], ws, platform)).toBe(false);
  });

  it('refuses a link inside the target tree', async () => {
    const target = path.join(tmpDir, 'scratch');
    fs.mkdirSync(path.join(target, 'inner'), { recursive: true });
    const real = path.join(ws, 'elsewhere');
    fs.mkdirSync(real);
    linkDir(real, path.join(target, 'inner', 'escape'));
    expect(await targetsAreTempOnly([await fsp.realpath(target)], ws, platform)).toBe(false);
  });

  it('refuses a file link inside the target tree', async () => {
    const target = path.join(tmpDir, 'scratch');
    fs.mkdirSync(target);
    const link = path.join(target, 'link.txt');
    const real = path.join(ws, 'victim.txt');
    fs.writeFileSync(real, 'do not reach me', 'utf8');
    try {
      fs.symlinkSync(real, link, 'file');
    } catch {
      // Windows without developer mode cannot link a file. A junction to a folder
      // named link.txt is the same reparse point to the scan, so the check holds.
      const realDir = path.join(ws, 'victim');
      fs.mkdirSync(realDir);
      try {
        fs.symlinkSync(realDir, link, 'junction');
      } catch {
        return;
      }
    }
    expect(await targetsAreTempOnly([await fsp.realpath(target)], ws, platform)).toBe(false);
  });

  it('refuses everything when the temp folder is missing', async () => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const target = path.join(tmpDir, 'scratch');
    expect(await targetsAreTempOnly([target], ws, platform)).toBe(false);
  });

  it('refuses when there is no workspace at all', async () => {
    const target = path.join(tmpDir, 'scratch');
    fs.mkdirSync(target);
    expect(await targetsAreTempOnly([await fsp.realpath(target)], undefined, platform)).toBe(false);
  });
});

describe('the one call the gate makes answers the whole question', () => {
  it('says yes for a real scratch delete, and no for its near misses', async () => {
    const target = path.join(tmpDir, 'lane2-edit-test');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'run.log'), 'log', 'utf8');
    expect(await tempDeleteCarveoutApplies(`rm -rf ${bashPath(target)}`, ws, check())).toBe(true);
    expect(await tempDeleteCarveoutApplies(`rm -r ${bashPath(target)}`, ws, check())).toBe(true);
    // The same delete the model writes relative to the workspace root.
    expect(await tempDeleteCarveoutApplies('rm -rf .forge/tmp/lane2-edit-test', ws, check())).toBe(
      true,
    );
    // One step too far up, and the folder named is Forge's own, not scratch.
    expect(await tempDeleteCarveoutApplies(`rm -rf ${bashPath(tmpDir)}`, ws, check())).toBe(false);
    expect(
      await tempDeleteCarveoutApplies(`rm -rf ${bashPath(path.join(ws, 'src'))}`, ws, check()),
    ).toBe(false);
    expect(await tempDeleteCarveoutApplies('rm -rf ~/.cache/x', ws, check())).toBe(false);
    expect(await tempDeleteCarveoutApplies('cd .forge/tmp && rm -rf scratch', ws, check())).toBe(
      false,
    );
  });
});

// ── the mode matrix, through the real `shell` gate ─────────────────────────────

const scratchPath = (name: string): string =>
  path.posix.join('.forge', 'tmp', 'forge-tempdelete-case', name);

const shellTool = makeShellTool({ bashPath: TEST_BASH ?? '/bin/bash' });

async function metadataFor(command: string): Promise<ToolApprovalMetadata | undefined> {
  return await shellTool.approval?.({ command });
}

function harness() {
  const posted: HostToWebview[] = [];
  const service = new ToolApprovalService(
    (message) => posted.push(message),
    () => ({}) as never,
    undefined,
    () => undefined,
  );
  return {
    service,
    cards: () => posted.filter((message) => message.type === 'confirmRequest'),
  };
}

describe('a scratch delete is an ordinary owner gate, in every mode', () => {
  const CHAT = 'temp-delete-chat';
  let target = '';

  beforeEach(() => {
    target = path.join(workspaceTempDir(process.cwd()), 'forge-tempdelete-case', 'run');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'scratch.txt'), 'x', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(path.dirname(target), { recursive: true, force: true });
  });

  it('stops being a deny-list stop at the gate, without touching the rule', async () => {
    const metadata = await metadataFor(`rm -rf ${scratchPath('run')}`);
    expect(metadata?.dangerous).toBe(true);
    // The downgrade is metadata only: no deny-list name, no redirect.
    expect(metadata?.gateKind).toBe('ownerGate');
    expect(metadata?.denyRule).toBeUndefined();
    expect(metadata?.clankerRedirect).toBeUndefined();
  });

  it('is answered by an attended Clanker chat with no card', async () => {
    const { service, cards } = harness();
    service.setClankerMode(CHAT, true);
    const metadata = await metadataFor(`rm -rf ${scratchPath('run')}`);
    const outcome = await service.request(
      'shell',
      (metadata?.detail as string) ?? '',
      metadata?.dangerous === true,
      CHAT,
      undefined,
      approvalCallOptions(metadata, { card: true }, undefined, 'none'),
    );
    expect(outcome).toBe('approved');
    expect(cards()).toHaveLength(0);
  });

  it('is refused by an unattended job, because it is still dangerous', async () => {
    const marker = unattendedConversations.mark('job-21', { jobId: 'j21', jobName: 'Nightly' });
    try {
      const { service, cards } = harness();
      const metadata = await metadataFor(`rm -rf ${scratchPath('run')}`);
      const error = await service
        .request(
          'shell',
          (metadata?.detail as string) ?? '',
          metadata?.dangerous === true,
          'job-21',
          undefined,
          approvalCallOptions(metadata, { card: true }, undefined, 'none'),
        )
        .then(() => undefined)
        .catch((err: Error) => err);
      expect((error as Error).name).toBe('ToolApprovalPolicyDenied');
      expect(cards()).toHaveLength(0);
    } finally {
      marker.dispose();
    }
  });

  it('still opens a card for an ordinary attended chat', async () => {
    const { service, cards } = harness();
    const metadata = await metadataFor(`rm -rf ${scratchPath('run')}`);
    const pending = service.request(
      'shell',
      (metadata?.detail as string) ?? '',
      metadata?.dangerous === true,
      'attended-chat',
      undefined,
      approvalCallOptions(metadata, { card: true }, undefined, 'none'),
    );
    expect(cards()).toHaveLength(1);
    service.cancelConversation('attended-chat');
    await expect(pending).resolves.toBe('declined');
  });

  it('keeps the deny-list stop for the same delete outside the temp folder', async () => {
    const metadata = await metadataFor('rm -rf build');
    expect(metadata?.gateKind).toBe('denyList');
    expect(metadata?.denyRule).toBe('recursive force delete');
    // Inside the workspace, so the redirect — not the carve-out — is the answer.
    expect(metadata?.clankerRedirect).toBe(true);
  });
});
