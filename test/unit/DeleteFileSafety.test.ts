import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setWorkspaceFolders } from '../support/workspaceFolders';
import { testConfig } from '../support/configFixture';
import { createChatRuleApproval } from '../../src/sidebar/approval/chatRuleApproval';
import type { ChatRuleCall } from '../../src/sidebar/approval/chatRuleApproval';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import { ToolApprovalService } from '../../src/sidebar/approval/ToolApprovalService';
import { approvalCallOptions } from '../../src/sidebar/approval/approvalCallOptions';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { makeDeleteFileTool } from '../../src/tools/fileEditTools';
import {
  MAX_DELETE_BYTES,
  inspectDeleteSafety,
  isInsideWorkspaceTempDir,
  workspaceTempDir,
} from '../../src/tools/deleteSafety';

/**
 * `delete_file` hardening (docs/plans/CLANKER_GATES_AND_POLICY_SPLIT_PLAN.md
 * phase 2.3, acceptance 7a-7c).
 *
 * `delete_file` to the Recycle Bin asks nothing, and that was right while every
 * call named one small file. Two shapes were not covered: a permanent
 * (`to_trash: false`) delete, which has no undo at all, and a recursive delete of
 * a tree — which on Windows becomes permanent anyway once the folder is bigger
 * than the Recycle Bin's capacity. So the gate now looks at the target: one
 * folder under `<workspace>/.forge/tmp` is Forge's own scratch and goes through
 * everywhere; the workspace root, a repository, or anything this scan cannot see
 * the whole of stops for the owner in every mode.
 */

let root: string;
let extraRoot: string;
let restoreFolders: () => void;

const CHAT = 'delete-safety-chat';
const conversation: ConversationRuntime = {
  id: CHAT,
  title: 'Test',
  createdAt: 1,
  updatedAt: 2,
  messages: [],
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-safety-'));
  extraRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-delete-extra-'));
  fs.mkdirSync(workspaceTempDir(root), { recursive: true });
  restoreFolders = setWorkspaceFolders({ uri: vscode.Uri.file(root) });
});

afterEach(() => {
  restoreFolders();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(extraRoot, { recursive: true, force: true });
});

async function approvalOf(
  args: Record<string, unknown>,
  extraRoots: readonly string[] = [],
): Promise<Record<string, unknown> | undefined> {
  const approval = makeDeleteFileTool(() => extraRoots).approval;
  if (!approval) throw new Error('delete_file has no approval callback');
  return (await approval(args)) as Record<string, unknown> | undefined;
}

/** The three modes the same metadata has to survive: an attended Clanker chat
 *  (which answers ordinary gates itself), an ordinary attended chat (which sees a
 *  card), and an unattended job (which refuses anything `dangerous`). A card that
 *  opens is declined, so the call settles instead of hanging the test. */
async function outcomeIn(
  mode: 'clanker' | 'attended' | 'unattended',
  metadata: Record<string, unknown>,
): Promise<{ outcome: string; cards: number }> {
  const posted: HostToWebview[] = [];
  const service = new ToolApprovalService(
    (message) => posted.push(message),
    () => ({}) as never,
    undefined,
    () => undefined,
  );
  const conversationId = mode === 'unattended' ? 'job-delete-safety' : CHAT;
  if (mode === 'clanker') service.setClankerMode(CHAT, true);
  const marker =
    mode === 'unattended'
      ? unattendedConversations.mark(conversationId, { jobId: 'j', jobName: 'Nightly' })
      : undefined;
  try {
    const pending = service
      .request(
        'delete_file',
        String(metadata['detail'] ?? 'gate'),
        metadata['dangerous'] === true,
        conversationId,
        undefined,
        approvalCallOptions(metadata, { card: true }, undefined, 'none'),
      )
      .then((answer) => (typeof answer === 'string' ? answer : 'timeout'))
      .catch((error: Error) =>
        error.name === 'ToolApprovalPolicyDenied' ? 'policy-denied' : `error: ${error.message}`,
      );
    const card = posted.find(
      (message) =>
        message.type === 'confirmRequest' &&
        (message as unknown as { id?: string }).id !== undefined,
    ) as unknown as { id?: string } | undefined;
    if (card?.id !== undefined) service.resolve(card.id, 'decline', 'webview');
    return {
      outcome: await pending,
      cards: posted.filter((message) => message.type === 'confirmRequest').length,
    };
  } finally {
    marker?.dispose();
    service.cancelConversation(conversationId);
  }
}

describe('7a: a permanent delete is the owner’s call outside the scratch folder', () => {
  it('stops Clanker for to_trash: false anywhere else, and names the target', async () => {
    const target = path.join(root, 'forever.txt');
    fs.writeFileSync(target, 'gone for good', 'utf8');
    const metadata = await approvalOf({ path: target, to_trash: false });
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.clankerStop).toBe(true);
    expect(metadata?.approvalTargets).toEqual([await fsRealpath(target)]);
  });

  it('still stops Clanker for a permanent delete too big for the Recycle Bin', async () => {
    // The shape that lands here in real use: the bin refused, so the tool is
    // about to delete permanently. Size must not soften the stop.
    const folder = path.join(root, 'huge');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'big.bin'), '');
    fs.truncateSync(path.join(folder, 'big.bin'), MAX_DELETE_BYTES + 1);
    const metadata = await approvalOf({ path: folder, to_trash: false, recursive: true });
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.clankerStop).toBe(true);
  });

  it('asks the owner in every mode for a permanent delete outside .forge/tmp', async () => {
    const target = path.join(root, 'forever.txt');
    fs.writeFileSync(target, 'gone for good', 'utf8');
    const metadata = (await approvalOf({ path: target, to_trash: false })) as Record<
      string,
      unknown
    >;
    expect((await outcomeIn('clanker', metadata)).cards).toBe(1);
    expect((await outcomeIn('attended', metadata)).cards).toBe(1);
    expect(await outcomeIn('unattended', metadata)).toEqual({ outcome: 'policy-denied', cards: 0 });
  });

  it('lets a permanent delete inside .forge/tmp through Clanker with no card', async () => {
    const target = path.join(root, '.forge', 'tmp', 'scratch.txt');
    fs.writeFileSync(target, 'scratch', 'utf8');
    const metadata = (await approvalOf({ path: target, to_trash: false })) as Record<
      string,
      unknown
    >;
    expect(metadata.dangerous).toBe(true);
    expect(metadata.clankerStop).toBeUndefined();
    expect(await outcomeIn('clanker', metadata)).toEqual({ outcome: 'approved', cards: 0 });
  });

  it('still cards and still refuses a scratch permanent delete elsewhere', async () => {
    const target = path.join(root, '.forge', 'tmp', 'scratch.txt');
    fs.writeFileSync(target, 'scratch', 'utf8');
    const metadata = (await approvalOf({ path: target, to_trash: false })) as Record<
      string,
      unknown
    >;
    expect((await outcomeIn('attended', metadata)).cards).toBe(1);
    expect(await outcomeIn('unattended', metadata)).toEqual({ outcome: 'policy-denied', cards: 0 });
  });

  it('refuses to read .forge/tmp itself as scratch when it is a link', async () => {
    const real = path.join(root, 'real-temp');
    fs.mkdirSync(real);
    fs.rmSync(workspaceTempDir(root), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(workspaceTempDir(root)), { recursive: true });
    fs.symlinkSync(real, workspaceTempDir(root), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(path.join(real, 'scratch'));
    expect(
      await isInsideWorkspaceTempDir(
        await fsRealpath(path.join(real, 'scratch')),
        root,
        process.platform,
      ),
    ).toBe(false);
  });
});

describe('7b: a recursive delete stops for anything the scan cannot see the whole of', () => {
  const recursiveStop = async (
    target: string,
    extraRoots: readonly string[] = [],
  ): Promise<void> => {
    const metadata = await approvalOf({ path: target, recursive: true }, extraRoots);
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.clankerStop).toBe(true);
  };

  it('stops on the workspace root itself', async () => {
    await recursiveStop(root);
  });

  it('stops on an extra_file_roots root itself', async () => {
    await recursiveStop(extraRoot, [extraRoot]);
  });

  it('stops on a junction that resolves to the workspace root', async () => {
    const link = path.join(root, 'self');
    fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
    await recursiveStop(link);
  });

  it('stops on a folder that holds a .git directory', async () => {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, '.git', 'objects'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf8');
    await recursiveStop(repo);
  });

  it('stops on a folder that holds a .git file, which is a worktree or submodule', async () => {
    const worktree = path.join(root, 'worktree');
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: /elsewhere/.git/worktrees/x', 'utf8');
    fs.writeFileSync(path.join(worktree, 'a.ts'), 'a', 'utf8');
    await recursiveStop(worktree);
  });

  it('stops on a path that runs through a .git segment', async () => {
    const objects = path.join(root, 'repo', '.git', 'objects');
    fs.mkdirSync(objects, { recursive: true });
    fs.writeFileSync(path.join(objects, 'pack-1'), 'pack', 'utf8');
    await recursiveStop(objects);
  });

  it('stops past 50 files', async () => {
    const folder = path.join(root, 'many');
    fs.mkdirSync(folder);
    for (let index = 0; index < 51; index += 1) {
      fs.writeFileSync(path.join(folder, `f${index}.txt`), 'x', 'utf8');
    }
    await recursiveStop(folder);
  });

  it('stops past 50 MB', async () => {
    const folder = path.join(root, 'wide');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'big.bin'), '');
    fs.truncateSync(path.join(folder, 'big.bin'), MAX_DELETE_BYTES + 1);
    await recursiveStop(folder);
  });

  it('stops when the scan itself cannot run', async () => {
    // A target that is not there: the size question cannot be answered, so
    // unknown is not small.
    await recursiveStop(path.join(root, 'not-there'));
  });

  it('asks the owner in every mode for a recursive delete of a repository', async () => {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const metadata = (await approvalOf({ path: repo, recursive: true })) as Record<string, unknown>;
    expect((await outcomeIn('clanker', metadata)).cards).toBe(1);
    expect((await outcomeIn('attended', metadata)).cards).toBe(1);
    expect(await outcomeIn('unattended', metadata)).toEqual({ outcome: 'policy-denied', cards: 0 });
  });
});

describe('7c: a small folder inside the workspace moves to the bin unasked', () => {
  it('asks nothing for a small non-root subdirectory', async () => {
    const folder = path.join(root, 'scratch', 'run');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'note.txt'), 'note', 'utf8');
    expect(await approvalOf({ path: folder, recursive: true })).toBeUndefined();
  });

  it('opens no card at all, in Normal mode or in Clanker', async () => {
    const folder = path.join(root, 'scratch', 'run');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'note.txt'), 'note', 'utf8');
    // The tool asked for nothing and the exit verdict wants nothing, so no layer
    // below has a gate to open — in either mode.
    const call: ChatRuleCall = {
      toolName: 'delete_file',
      args: { path: folder, recursive: true },
      dangerous: false,
      toolGate: false,
      outsideWorkspace: false,
      declaredSafe: false,
      reachesOut: 'none',
      approvalMetadata: {},
      exitVerdict: { card: false },
      mutationPaths: [folder],
      outsideMutationPaths: [],
      conversationId: CHAT,
      conversation,
    };
    for (const clanker of [false, true]) {
      const recorded: string[] = [];
      const rules = createChatRuleApproval({
        getConfig: () => testConfig({ models: [] }),
        workspaceRoot: root,
        home: os.homedir(),
        platform: process.platform,
        clankerMode: () => clanker,
        recordAutoGate: () => recorded.push('answered'),
      });
      const decision = rules.decide(call);
      // Normal mode: nothing to answer, so nothing reaches the card queue at all.
      // Clanker: the mode answers the keyless call itself. Either way, no card.
      if (clanker) {
        expect(decision?.kind).toBe('answered');
        expect(recorded).toEqual(['answered']);
      } else {
        expect(decision).toBeUndefined();
        expect(recorded).toEqual([]);
      }
    }
  });

  it('asks nothing at the approval layer for a small folder under extra_file_roots', async () => {
    const folder = path.join(extraRoot, 'run');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'note.txt'), 'note', 'utf8');
    expect(await approvalOf({ path: folder, recursive: true }, [extraRoot])).toBeUndefined();
  });

  it('leaves a plain non-recursive delete asking nothing', async () => {
    const target = path.join(root, 'one.txt');
    fs.writeFileSync(target, 'one', 'utf8');
    expect(await approvalOf({ path: target })).toBeUndefined();
  });
});

describe('the bounded scan answers size, repository and links', () => {
  it('counts a single file', async () => {
    const target = path.join(root, 'one.txt');
    fs.writeFileSync(target, '12345', 'utf8');
    expect(await inspectDeleteSafety(await fsRealpath(target))).toEqual({
      incomplete: false,
      files: 1,
      bytes: 5,
      git: false,
      reparse: false,
    });
  });

  it('gives up on the 52nd file rather than walking the tree', async () => {
    const folder = path.join(root, 'many');
    fs.mkdirSync(folder);
    for (let index = 0; index < 60; index += 1) {
      fs.writeFileSync(path.join(folder, `f${index}.txt`), 'x', 'utf8');
    }
    const report = await inspectDeleteSafety(await fsRealpath(folder));
    expect(report.incomplete).toBe(true);
    expect(report.files).toBeGreaterThan(50);
  });

  it('gives up on the 51st folder, sibling or nested, not just the 51st file', async () => {
    // A tree whose bulk is directories used to be pushed onto the queue and skipped
    // past both counters, so the walk was unbounded and the tree read as small.
    const siblings = path.join(root, 'many-dirs');
    fs.mkdirSync(siblings);
    for (let index = 0; index < 60; index += 1) {
      fs.mkdirSync(path.join(siblings, `d${index}`));
    }
    expect((await inspectDeleteSafety(await fsRealpath(siblings))).incomplete).toBe(true);

    const nested = path.join(root, 'deep-dirs');
    let current = nested;
    for (let index = 0; index < 60; index += 1) {
      current = path.join(current, `d${index}`);
    }
    fs.mkdirSync(current, { recursive: true });
    expect((await inspectDeleteSafety(await fsRealpath(nested))).incomplete).toBe(true);
  });

  it('still calls a folder of a few empty folders small', async () => {
    const folder = path.join(root, 'few-dirs');
    for (let index = 0; index < 20; index += 1) {
      fs.mkdirSync(path.join(folder, `d${index}`), { recursive: true });
    }
    expect(await inspectDeleteSafety(await fsRealpath(folder))).toEqual({
      incomplete: false,
      files: 0,
      bytes: 0,
      git: false,
      reparse: false,
    });
  });

  it('reports a link inside the tree without following it', async () => {
    const folder = path.join(root, 'linked');
    fs.mkdirSync(folder);
    fs.symlinkSync(root, path.join(folder, 'escape'), 'junction');
    const report = await inspectDeleteSafety(await fsRealpath(folder));
    expect(report.reparse).toBe(true);
  });

  it('reports a missing target as unknown', async () => {
    expect((await inspectDeleteSafety(path.join(root, 'not-there'))).incomplete).toBe(true);
  });
});

/** The same resolver the gate uses: `fs.promises.realpath` expands the Windows
 *  8.3 short form, `fs.realpathSync` does not. */
async function fsRealpath(target: string): Promise<string> {
  return await fsp.realpath(target);
}
