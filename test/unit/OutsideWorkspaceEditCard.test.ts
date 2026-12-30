import { GLOBAL_CONFIG_TRUST } from '../../src/config/workspaceConfigTrustRecord';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspace as mockWorkspace } from '../support/vscode';
import { createTestToolRegistry } from '../support/testToolRegistry';
import { toolDispatchRoundContext } from '../support/toolDispatchRoundContext';
import { makeEditFileTool } from '../../src/tools/editFileTool';
import { makeWriteFileTool } from '../../src/tools/builtinTools';
import { makeDeleteFileTool } from '../../src/tools/fileEditTools';
import { applyOwnerOnlyWriteGuard } from '../../src/tools/ownerPathsWriteGuard';
import { ownerOnlySetFor } from '../../src/tools/ownerPaths';
import { ToolDispatch } from '../../src/sidebar/toolDispatch/ToolDispatch';
import { ToolFailureTracker } from '../../src/tools/StripTools';
import type { DiffDecorations } from '../../src/sidebar/DiffDecorations';
import type { KeepUndoCodeLensProvider } from '../../src/sidebar/KeepUndoCodeLens';
import {
  ToolApprovalService,
  type ToolApprovalRequestEvent,
} from '../../src/sidebar/approval/ToolApprovalService';
import { createChatRuleApproval } from '../../src/sidebar/approval/chatRuleApproval';
import { writeApprovalAlways } from '../../src/approval/approvalPolicyRules';
import { resetChatApprovals } from '../../src/approval/chatApprovalRules';
import { loadConfig } from '../../src/config/ConfigLoader';
import { ForgeConfigSchema } from '../../src/config/schema';
import type { ForgeConfig } from '../../src/config/types';
import { resolveRealWorkspacePath } from '../../src/util/WorkspacePaths';
import { runWithApprovedOutsidePaths } from '../../src/util/approvedOutsideScope';
import type { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { formatApprovalPrompt } from '../../src/remote/RemoteApprovalMessages';
import { telegramApprovalKeyboard } from '../../src/remote/telegramApprovalKeyboard';

function makeConversation(id: string): ConversationRuntime {
  return {
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  };
}

function makeToolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function baseConfig(): ForgeConfig {
  return ForgeConfigSchema.parse({
    models: [{ name: 'test', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
    active_model: 'test',
    extra_file_roots: [],
  });
}

describe('Outside-workspace file edits owner card', () => {
  let workspaceDir: string;
  let outsideDir: string;
  let tempHome: string;
  let forgeDir: string;
  let configPath: string;
  let policyPath: string;
  let config: ForgeConfig;
  let conversations: Map<string, ConversationRuntime>;
  let clankerChats: Set<string>;
  let cards: ToolApprovalRequestEvent[];
  let approvalService: ToolApprovalService;
  let dispatch: ToolDispatch;
  let registry: ToolRegistry;
  let extraRoots: () => readonly string[];
  let timeoutMinutes: number | undefined;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outside-ws-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outside-target-'));
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outside-home-'));
    forgeDir = path.join(tempHome, '.forge');
    fs.mkdirSync(forgeDir, { recursive: true });
    configPath = path.join(forgeDir, 'config.yaml');
    policyPath = path.join(forgeDir, 'policy.yaml');
    fs.writeFileSync(
      configPath,
      'models:\n  - name: test\n    provider: ollama\n    endpoint: http://127.0.0.1:11434\n' +
        'active_model: test\n',
      'utf8',
    );
    fs.writeFileSync(policyPath, 'permissions:\n  approval_timeout_minutes: 10\n', 'utf8');
    fs.writeFileSync(path.join(forgeDir, 'note.txt'), 'owner secret\n', 'utf8');

    mockWorkspace.workspaceFolders?.splice(0, Infinity, { uri: vscode.Uri.file(workspaceDir) });
    config = baseConfig();
    conversations = new Map([
      ['chat-1', makeConversation('chat-1')],
      ['chat-2', makeConversation('chat-2')],
    ]);
    clankerChats = new Set();
    cards = [];
    timeoutMinutes = undefined;

    registry = createTestToolRegistry();
    extraRoots = () => config.extra_file_roots ?? [];
    const ownerSet = () =>
      ownerOnlySetFor({ configPath, policyPath, workspaceRoot: workspaceDir, home: tempHome });
    registry.register(applyOwnerOnlyWriteGuard(makeEditFileTool(extraRoots), ownerSet));
    registry.register(applyOwnerOnlyWriteGuard(makeWriteFileTool(extraRoots), ownerSet));
    registry.register(applyOwnerOnlyWriteGuard(makeDeleteFileTool(extraRoots), ownerSet));

    const chatRuleApproval = createChatRuleApproval({
      getConfig: () => config,
      workspaceRoot: workspaceDir,
      configPath,
      home: tempHome,
      clankerMode: (id) => clankerChats.has(id),
      recordAutoGate: () => undefined,
      lookup: (id) => conversations.get(id),
      writeAlways: (keys) => writeApprovalAlways(configPath, keys, workspaceDir, { policyPath }),
    });

    approvalService = new ToolApprovalService(
      () => undefined,
      () => undefined,
      undefined,
      () => timeoutMinutes,
      undefined,
      chatRuleApproval.allow,
      chatRuleApproval.always,
    );
    approvalService.addSink({
      requested: (event) => {
        cards.push(event);
      },
      resolved: () => undefined,
    });

    const diffDecorations: DiffDecorations = Object.assign({} as DiffDecorations, {
      apply: () => undefined,
    });
    const codeLens: KeepUndoCodeLensProvider = Object.assign({} as KeepUndoCodeLensProvider, {
      markPending: () => undefined,
    });
    dispatch = new ToolDispatch({
      toolRegistry: registry,
      codeLens,
      failureTracker: new ToolFailureTracker(),
      post: () => undefined,
      requestApproval: (name, detail, dangerous, convId, signal, options) =>
        approvalService.request(name, detail, dangerous, convId, signal, options),
      diffDecorations,
      chatRuleApproval,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    mockWorkspace.workspaceFolders?.splice(0);
    for (const dir of [workspaceDir, outsideDir, tempHome]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function runCall(
    convId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const messages: ChatMessage[] = [];
    const conv = conversations.get(convId);
    await dispatch.dispatch([makeToolCall(`tc-${Date.now()}`, nameOr(toolName), args)], {
      ...toolDispatchRoundContext(new Set(['read', 'write', 'delete']), {
        convId,
        ...(conv
          ? {
              modelContext: {
                modelName: 'test',
                isVisionModel: false,
                conversation: conv,
                persistConversation: () => undefined,
              },
            }
          : {}),
      }),
      messages,
    });
    const last = messages[messages.length - 1];
    return typeof last?.content === 'string' ? last.content : '';
  }

  function nameOr(toolName: string): string {
    return toolName;
  }

  it('AC1: attended edit_file on outside path raises card naming absolute path; Allow once runs; Deny returns today refusal', async () => {
    const target = path.join(outsideDir, 'trainer.py');
    fs.writeFileSync(target, 'lr = 1e-4\n', 'utf8');

    const pendingDeny = runCall('chat-1', 'edit_file', {
      file_path: target,
      old_string: 'lr = 1e-4',
      new_string: 'lr = 2e-4',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    expect(cards[0].detail).toBe(`Edit outside the workspace: ${path.normalize(target)}`);
    approvalService.resolve(cards[0].id, 'decline', 'webview');
    const denyResult = await pendingDeny;
    expect(denyResult).toContain(`Path is outside the workspace: ${path.normalize(target)}`);
    expect(denyResult).toContain('Skip this step, finish the rest of the task');
    expect(fs.readFileSync(target, 'utf8')).toBe('lr = 1e-4\n');

    const pendingAllow = runCall('chat-1', 'edit_file', {
      file_path: target,
      old_string: 'lr = 1e-4',
      new_string: 'lr = 2e-4',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(2));
    approvalService.resolve(cards[1].id, 'approve', 'webview');
    const allowResult = await pendingAllow;
    expect(allowResult).toContain('Replaced in');
    expect(fs.readFileSync(target, 'utf8')).toBe('lr = 2e-4\n');
  });

  it('uses Create/Delete wording for write_file on new file and delete_file', async () => {
    const created = path.join(outsideDir, 'new-file.txt');
    const pendingCreate = runCall('chat-1', 'write_file', {
      file_path: created,
      content: 'hello\n',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    expect(cards[0].detail).toBe(`Create outside the workspace: ${path.normalize(created)}`);
    approvalService.resolve(cards[0].id, 'approve', 'webview');
    await pendingCreate;
    expect(fs.readFileSync(created, 'utf8')).toBe('hello\n');

    const pendingDelete = runCall('chat-1', 'delete_file', {
      path: created,
    });
    await vi.waitFor(() => expect(cards).toHaveLength(2));
    expect(cards[1].detail).toContain(`Delete outside the workspace: ${path.normalize(created)}`);
    approvalService.resolve(cards[1].id, 'decline', 'webview');
    const deleteResult = await pendingDelete;
    expect(deleteResult).toContain('Path is outside the workspace:');
  });

  it('AC2: Allow for this chat skips card in same folder & chat, asks in another chat, and resets via resetChatApprovals', async () => {
    const fileA = path.join(outsideDir, 'a.txt');
    const fileB = path.join(outsideDir, 'b.txt');
    fs.writeFileSync(fileA, 'alpha\n', 'utf8');
    fs.writeFileSync(fileB, 'beta\n', 'utf8');

    const p1 = runCall('chat-1', 'edit_file', {
      file_path: fileA,
      old_string: 'alpha',
      new_string: 'ALPHA',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    approvalService.resolve(cards[0].id, 'allowChat', 'webview');
    expect(await p1).toContain('Replaced in');

    // Second edit in the same folder & chat runs with no card.
    const r2 = await runCall('chat-1', 'edit_file', {
      file_path: fileB,
      old_string: 'beta',
      new_string: 'BETA',
    });
    expect(r2).toContain('Replaced in');
    expect(cards).toHaveLength(1);

    // A different chat still gets a card.
    const p3 = runCall('chat-2', 'edit_file', {
      file_path: fileA,
      old_string: 'ALPHA',
      new_string: 'alpha2',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(2));
    approvalService.resolve(cards[1].id, 'decline', 'webview');
    await p3;

    // `/approvals reset` removes the per-chat rule.
    const conv1 = conversations.get('chat-1');
    expect(conv1).toBeDefined();
    if (conv1) resetChatApprovals(conv1);

    const p4 = runCall('chat-1', 'edit_file', {
      file_path: fileB,
      old_string: 'BETA',
      new_string: 'beta2',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(3));
    approvalService.resolve(cards[2].id, 'approve', 'webview');
    expect(await p4).toContain('Replaced in');
  });

  it('AC3: Always writes folder to extra_file_roots in policy.yaml and next call in any chat needs no card', async () => {
    const fileA = path.join(outsideDir, 'always-a.txt');
    const fileB = path.join(outsideDir, 'always-b.txt');
    fs.writeFileSync(fileA, 'one\n', 'utf8');
    fs.writeFileSync(fileB, 'two\n', 'utf8');

    const p1 = runCall('chat-1', 'edit_file', {
      file_path: fileA,
      old_string: 'one',
      new_string: 'ONE',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    approvalService.resolve(cards[0].id, 'alwaysProject', 'webview');
    expect(await p1).toContain('Replaced in');

    const reloaded = loadConfig(forgeDir, { trust: GLOBAL_CONFIG_TRUST, policyPath });
    expect(reloaded.extra_file_roots?.length).toBeGreaterThan(0);
    expect(reloaded.approvals?.always?.some((r) => r.key.startsWith('write:'))).toBe(true);

    // Next call in a different chat needs no card.
    const r2 = await runCall('chat-2', 'edit_file', {
      file_path: fileB,
      old_string: 'two',
      new_string: 'TWO',
    });
    expect(r2).toContain('Replaced in');
    expect(cards).toHaveLength(1);
    expect(fs.readFileSync(fileB, 'utf8')).toBe('TWO\n');
  });

  it('AC4: unattended run gets today refusal with no card; owner-only path gets its wall with no card', async () => {
    const outsideTarget = path.join(outsideDir, 'unattended.txt');
    fs.writeFileSync(outsideTarget, 'hello\n', 'utf8');

    const marker = unattendedConversations.mark('job-1', { jobId: 'j1', jobName: 'Nightly' });
    try {
      const result = await runCall('job-1', 'edit_file', {
        file_path: outsideTarget,
        old_string: 'hello',
        new_string: 'bye',
      });
      expect(cards).toHaveLength(0);
      expect(result).toContain(`Path is outside the workspace: ${outsideTarget}`);
      expect(result).toContain('Skip this step, finish the rest of the task');
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('hello\n');
    } finally {
      marker.dispose();
    }

    // Owner-only path under ~/.forge keeps its wall with no card, even if extra_file_roots covers home.
    config.extra_file_roots = [tempHome];
    const ownerTarget = path.join(forgeDir, 'note.txt');
    const ownerResult = await runCall('chat-1', 'edit_file', {
      file_path: ownerTarget,
      old_string: 'owner secret',
      new_string: 'pwned',
    });
    expect(cards).toHaveLength(0);
    expect(ownerResult).toMatch(/owner/i);
    expect(fs.readFileSync(ownerTarget, 'utf8')).toBe('owner secret\n');
  });

  it('Spec 3: unanswered card timeout uses the shared not-run + finish-remaining-steps path', async () => {
    vi.useFakeTimers();
    timeoutMinutes = 1;
    const target = path.join(outsideDir, 'timeout.txt');
    fs.writeFileSync(target, 'old\n', 'utf8');

    const pending = runCall('chat-1', 'edit_file', {
      file_path: target,
      old_string: 'old',
      new_string: 'new',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;
    expect(result).toContain('Not run: nobody answered the approval for edit_file');
    expect(result).toContain('Finish the remaining steps');
    expect(fs.readFileSync(target, 'utf8')).toBe('old\n');
  });

  it('Spec 6: Telegram remote approval renders the outside-workspace card with all four answers', async () => {
    const target = path.join(outsideDir, 'remote.py');
    fs.writeFileSync(target, 'x = 1\n', 'utf8');

    const pending = runCall('chat-1', 'edit_file', {
      file_path: target,
      old_string: 'x = 1',
      new_string: 'x = 2',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    const event = cards[0];
    const prompt = formatApprovalPrompt(event, 4000, true);
    expect(prompt).toContain('Edit outside the workspace:');
    expect(prompt).toContain('Allow for this chat covers: writes inside');
    expect(prompt).toContain('Always in this project covers: writes inside');

    const keyboard = telegramApprovalKeyboard(event.id, {
      allowChat: Boolean(event.allowForChat),
      alwaysInProject: Boolean(event.alwaysInProject),
    });
    expect(keyboard.flat().map((b) => b.text)).toEqual([
      'Decline',
      'Approve',
      'Allow for this chat',
      'Always in this project',
    ]);

    approvalService.resolve(event.id, 'approve', 'telegram');
    expect(await pending).toContain('Replaced in');
  });

  it('autoApprove tool outside workspace gets no card and is still refused by containment', async () => {
    registry.register({
      definition: {
        type: 'function',
        function: {
          name: 'safe_outside_probe',
          description: 'Safe probe',
          parameters: {
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
          },
        },
      },
      permission: 'write',
      autoApprove: true,
      mutation: { paths: (args) => [String(args['file_path'])] },
      handler: async (args) => {
        const resolved = await resolveRealWorkspacePath(String(args['file_path']), workspaceDir, {
          allowMissing: true,
          extraRoots: extraRoots(),
        });
        return `wrote ${resolved}`;
      },
    });

    const outsideTarget = path.join(outsideDir, 'auto-approve.txt');
    const result = await runCall('chat-1', 'safe_outside_probe', { file_path: outsideTarget });
    expect(cards).toHaveLength(0);
    expect(result).toContain(`Path is outside the workspace: ${outsideTarget}`);
  });

  it('approved junction/symlink target runs while a sibling of the real target is still refused', async (ctx) => {
    const realDir = path.join(outsideDir, 'real-dir');
    const linkDir = path.join(outsideDir, 'link-dir');
    fs.mkdirSync(realDir, { recursive: true });
    const realFile = path.join(realDir, 'target.txt');
    const siblingFile = path.join(realDir, 'sibling.txt');
    fs.writeFileSync(realFile, 'before\n', 'utf8');
    fs.writeFileSync(siblingFile, 'untouched\n', 'utf8');

    try {
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String(err.code) : '';
      if (code === 'EPERM' || code === 'EACCES') {
        ctx.skip();
        return;
      }
      throw err;
    }

    const linkedTarget = path.join(linkDir, 'target.txt');
    const pendingApprove = runCall('chat-1', 'edit_file', {
      file_path: linkedTarget,
      old_string: 'before',
      new_string: 'after',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    approvalService.resolve(cards[0].id, 'approve', 'webview');
    expect(await pendingApprove).toContain('Replaced in');
    expect(fs.readFileSync(realFile, 'utf8')).toBe('after\n');

    const pendingSibling = runCall('chat-1', 'edit_file', {
      file_path: siblingFile,
      old_string: 'untouched',
      new_string: 'changed',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(2));
    approvalService.resolve(cards[1].id, 'decline', 'webview');
    expect(await pendingSibling).toContain('Path is outside the workspace:');
    expect(fs.readFileSync(siblingFile, 'utf8')).toBe('untouched\n');
  });

  it('Spec 6: Clanker approves outside edit_file end-to-end while owner-only path stays refused', async () => {
    clankerChats.add('chat-1');
    const outsideTarget = path.join(outsideDir, 'clanker.py');
    fs.writeFileSync(outsideTarget, 'val = 1\n', 'utf8');

    const editResult = await runCall('chat-1', 'edit_file', {
      file_path: outsideTarget,
      old_string: 'val = 1',
      new_string: 'val = 2',
    });
    expect(cards).toHaveLength(0);
    expect(editResult).toContain('Replaced in');
    expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('val = 2\n');

    config.extra_file_roots = [tempHome];
    const ownerTarget = path.join(forgeDir, 'note.txt');
    const ownerResult = await runCall('chat-1', 'edit_file', {
      file_path: ownerTarget,
      old_string: 'owner secret',
      new_string: 'pwned',
    });
    expect(cards).toHaveLength(0);
    expect(ownerResult).toMatch(/owner/i);
    expect(fs.readFileSync(ownerTarget, 'utf8')).toBe('owner secret\n');
  });

  it('approved deep write_file create succeeds while a sibling in the same dispatch scope is still refused', async () => {
    const deepTarget = path.join(outsideDir, 'a', 'b', 'new.txt');
    const siblingTarget = path.join(outsideDir, 'other.txt');

    const pendingCreate = runCall('chat-1', 'write_file', {
      file_path: deepTarget,
      content: 'deep content\n',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    approvalService.resolve(cards[0].id, 'approve', 'webview');
    const result = await pendingCreate;
    expect(result).toContain('Written');
    expect(fs.readFileSync(deepTarget, 'utf8')).toBe('deep content\n');

    await expect(
      runWithApprovedOutsidePaths([deepTarget], () =>
        resolveRealWorkspacePath(siblingTarget, workspaceDir, {
          allowMissing: true,
          extraRoots: extraRoots(),
        }),
      ),
    ).rejects.toThrow(/outside the workspace/);
  });

  it('dangling symlink target is refused by containment even when approved', async (ctx) => {
    const unapprovedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-outside-dangling-'));
    try {
      const isWin = process.platform === 'win32';
      const missingTarget = isWin
        ? path.join(unapprovedDir, 'missing-dir')
        : path.join(unapprovedDir, 'secret-target.txt');
      const danglingLink = path.join(outsideDir, isWin ? 'dangling-dir' : 'dangling.txt');
      try {
        fs.symlinkSync(missingTarget, danglingLink, isWin ? 'junction' : 'file');
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? String(err.code) : '';
        if (code === 'EPERM' || code === 'EACCES') {
          ctx.skip();
          return;
        }
        throw err;
      }

      const writeTarget = isWin ? path.join(danglingLink, 'new.txt') : danglingLink;
      const pending = runCall('chat-1', 'write_file', {
        file_path: writeTarget,
        content: 'should not write\n',
      });
      await vi.waitFor(() => expect(cards).toHaveLength(1));
      approvalService.resolve(cards[0].id, 'approve', 'webview');
      const result = await pending;
      expect(result).toMatch(/outside the workspace/);
      expect(fs.existsSync(missingTarget)).toBe(false);
    } finally {
      fs.rmSync(unapprovedDir, { recursive: true, force: true });
    }
  });

  it('approved write_file through a live junction or directory symlink creates the file', async (ctx) => {
    const realDir = path.join(outsideDir, 'live-real-dir');
    const liveLink = path.join(outsideDir, 'live-junction');
    fs.mkdirSync(realDir, { recursive: true });
    try {
      fs.symlinkSync(realDir, liveLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String(err.code) : '';
      if (code === 'EPERM' || code === 'EACCES') {
        ctx.skip();
        return;
      }
      throw err;
    }

    const writeTarget = path.join(liveLink, 'new.txt');
    const pending = runCall('chat-1', 'write_file', {
      file_path: writeTarget,
      content: 'via live junction\n',
    });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    approvalService.resolve(cards[0].id, 'approve', 'webview');
    const result = await pending;
    expect(result).toContain('Written');
    expect(fs.readFileSync(path.join(realDir, 'new.txt'), 'utf8')).toBe('via live junction\n');
  });
});
