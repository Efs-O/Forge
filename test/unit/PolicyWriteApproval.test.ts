import { fakeCheckpointSession } from '../support/toolDispatchRoundContext';
import { createTestToolRegistry } from '../support/testToolRegistry';
/**
 * A write onto `~/.forge/policy.yaml` asks the owner on every call, in every
 * mode — the one sanctioned EXACT-FILE exception beside the memories and skills
 * folders, and the file that says what an agent may do at all.
 *
 * The wall lets `edit_file` through on an EXISTING file; the card carries the
 * answer with no key, so "Allow for this chat", "Always in this project",
 * Clanker and a job's `approvals.*.allow` list all leave it to the owner, and
 * an unattended run refuses it rather than running it. Create, delete, move, a
 * whole-file `write_file` and every shell route stay refused: `config.yaml`'s
 * openness keys on the policy file's existence, so an agent that could create
 * or delete it could also reopen or re-close `config.yaml` itself.
 *
 * The probe lives under this file's own fake home (`tempGuard.setup.ts`), the
 * same home `toolApprovalEvaluation.ts` asks the question against, so every
 * path it creates is removed with the file.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import { makeWriteFileTool } from '../../src/tools/builtinTools';
import { makeEditFileTool } from '../../src/tools/editFileTool';
import { makeDeleteFileTool, makeMoveFileTool } from '../../src/tools/fileEditTools';
import { makeApplyLineEditsTool } from '../../src/tools/structuredEditTool';
import {
  openForgeFileRoots,
  POLICY_WRITE_REASON,
  POLICY_EDIT_RULE,
} from '../../src/tools/ownerPathsOpen';
import {
  ownerOnlyInstruction,
  ownerOnlySetFor,
  ownerOnlyToolRefusal,
  ownerOnlyWriteTargetFor,
} from '../../src/tools/ownerPaths';
import { toolApprovalResult } from '../../src/sidebar/approval/toolApprovalOutcome';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import { applyOwnerOnlyWriteGuard } from '../../src/tools/ownerPathsWriteGuard';
import { ToolDispatch } from '../../src/sidebar/toolDispatch/ToolDispatch';
import { ToolApprovalService } from '../../src/sidebar/approval/ToolApprovalService';
import { createChatRuleApproval } from '../../src/sidebar/approval/chatRuleApproval';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { DiffDecorations } from '../../src/sidebar/DiffDecorations';
import type { KeepUndoCodeLensProvider } from '../../src/sidebar/KeepUndoCodeLens';
import type { ToolFailureTracker } from '../../src/tools/StripTools';
import type { ToolPermission } from '../../src/tools/ToolRegistry';

vi.mock('vscode', () => ({
  workspace: {
    workspaceFolders: [{ uri: { fsPath: process.cwd() } }],
    openTextDocument: vi.fn().mockResolvedValue({}),
    asRelativePath: vi.fn((value: string) => value),
    getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
  },
  window: {
    showTextDocument: vi.fn().mockResolvedValue(undefined),
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
      clear: vi.fn(),
      show: vi.fn(),
      dispose: vi.fn(),
    })),
  },
  commands: { executeCommand: vi.fn().mockResolvedValue(undefined) },
  Uri: { file: vi.fn((value: string) => ({ fsPath: value })) },
}));

const CONV = 'policy-write-chat';
const WORKSPACE = path.join(os.tmpdir(), 'forge-policy-write-approval-ws');
const HOME = os.homedir();
const FORGE_DIR = path.join(HOME, '.forge');
const POLICY_FILE = path.join(FORGE_DIR, 'policy.yaml');
const POLICY_TEXT = 'permissions: {}\n';
const MEMORY_DIR = path.join(FORGE_DIR, 'memories', 'policy-write-probe');
const MEMORY_FILE = path.join(MEMORY_DIR, 'note.md');
const allowed = new Set<ToolPermission>(['read', 'write', 'delete']);

function harness(options: { clanker?: boolean } = {}) {
  const registry = createTestToolRegistry();
  const extraRoots = (): readonly string[] => openForgeFileRoots();
  // The wall exactly as `registerAllToolsContext.ts` wires it: the set is rebuilt
  // per call, so a policy file created or deleted mid-session is judged on its
  // existence at that moment.
  const ownerSet = () => ownerOnlySetFor({ home: HOME, workspaceRoot: WORKSPACE });
  registry.register(applyOwnerOnlyWriteGuard(makeWriteFileTool(extraRoots), ownerSet));
  registry.register(applyOwnerOnlyWriteGuard(makeEditFileTool(extraRoots), ownerSet));
  registry.register(applyOwnerOnlyWriteGuard(makeDeleteFileTool(extraRoots), ownerSet));
  registry.register(applyOwnerOnlyWriteGuard(makeMoveFileTool(extraRoots), ownerSet));
  // A mutating tool the rule does not name: containment admits the policy file
  // for every tool, so the wall must be the thing that refuses it.
  registry.register(applyOwnerOnlyWriteGuard(makeApplyLineEditsTool(extraRoots), ownerSet));

  const posted: HostToWebview[] = [];
  const autoAnswers: Array<{ answeredBy: string }> = [];
  const service = new ToolApprovalService(
    (message) => posted.push(message),
    () => ({ postMessage: vi.fn() }) as never,
  );
  service.addSink({
    requested: () => undefined,
    resolved: () => undefined,
    autoApproved: (event) => autoAnswers.push(event),
  });
  service.setClankerMode(CONV, options.clanker === true);

  const chatRuleApproval = createChatRuleApproval({
    getConfig: () => undefined,
    workspaceRoot: WORKSPACE,
    home: HOME,
    platform: process.platform,
    ...(options.clanker
      ? { clankerMode: (conversationId: string) => conversationId === CONV }
      : {}),
    recordAutoGate: () => undefined,
    lookup: (conversationId: string) =>
      conversationId === CONV
        ? { id: CONV, title: 'probe', createdAt: 1, updatedAt: 2, messages: [] }
        : undefined,
    persist: () => undefined,
  });

  const dispatch = new ToolDispatch({
    toolRegistry: registry,
    codeLens: {
      markPending: vi.fn(),
      clearPending: vi.fn(),
    } as unknown as KeepUndoCodeLensProvider,
    failureTracker: {
      recordNativeParseFailure: vi.fn(),
      reset: vi.fn(),
      shouldStrip: vi.fn().mockReturnValue(false),
    } as unknown as ToolFailureTracker,
    post: (message: HostToWebview) => posted.push(message),
    requestApproval: (toolName, detail, dangerous, conversationId, signal, callOptions) =>
      service.request(toolName, detail, dangerous, conversationId, signal, callOptions),
    diffDecorations: { apply: vi.fn() } as unknown as DiffDecorations,
    chatRuleApproval,
  });

  const cards = (): Array<Extract<HostToWebview, { type: 'confirmRequest' }>> =>
    posted.filter((message) => message.type === 'confirmRequest');
  const call = (name: string, args: Record<string, unknown>): Promise<ChatMessage[]> => {
    const messages: ChatMessage[] = [];
    const toolCall: ToolCall = {
      id: `call-${name}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    };
    const pending = dispatch.dispatch([toolCall], {
      ...dispatchDefaults,
      allowed,
      messages,
      convId: CONV,
    });
    return new Promise<ChatMessage[]>((resolve, reject) => {
      pending.then(() => resolve(messages), reject);
    });
  };
  return { cards, call, service, autoAnswers, posted };
}

const dispatchDefaults = {
  convId: undefined,
  signal: undefined,
  checkpoint: fakeCheckpointSession(),
  budget: undefined,
  recordFileDiff: undefined,
  unavailableTools: undefined,
  setPlan: undefined,
  tellArrived: undefined,
  modelContext: undefined,
};

beforeAll(() => {
  fs.mkdirSync(FORGE_DIR, { recursive: true });
  fs.mkdirSync(MEMORY_DIR, { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, '.git'), { recursive: true });
  (vscode.workspace.workspaceFolders as unknown as Array<{ uri: { fsPath: string } }>).splice(
    0,
    Infinity,
    { uri: vscode.Uri.file(WORKSPACE) },
  );
});

afterAll(() => {
  fs.rmSync(POLICY_FILE, { force: true });
  fs.rmSync(MEMORY_DIR, { recursive: true, force: true });
  fs.rmSync(WORKSPACE, { recursive: true, force: true });
});

beforeEach(() => {
  fs.writeFileSync(POLICY_FILE, POLICY_TEXT);
  fs.rmSync(MEMORY_FILE, { force: true });
});

describe('a write onto the existing ~/.forge/policy.yaml', () => {
  it('opens a card that names why, and offers nothing to allow', async () => {
    const probe = harness();
    const run = probe.call('edit_file', {
      file_path: POLICY_FILE,
      old_string: 'permissions',
      new_string: 'language',
    });

    await vi.waitFor(() => expect(probe.cards()).toHaveLength(1));
    const card = probe.cards()[0]!;
    expect(card.cardReason).toBe(POLICY_WRITE_REASON);
    expect(card).not.toHaveProperty('allowForChat');
    expect(card).not.toHaveProperty('alwaysInProject');

    probe.service.resolve(card.id, 'approve', 'webview');
    await run;
    expect(fs.readFileSync(POLICY_FILE, 'utf8')).toBe('language: {}\n');
  });

  it('refuses a whole-file write_file, even onto the existing file', async () => {
    // The pinned rule steers every edit through `edit_file`, and a whole-file
    // rewrite of the guard file is the riskier shape, so write_file stays
    // refused: the wall answers before any card.
    const probe = harness();
    const messages = await probe.call('write_file', {
      file_path: POLICY_FILE,
      content: 'rewritten\n',
    });
    expect(probe.cards()).toHaveLength(0);
    const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
    expect(refusal).toContain("part of Forge's own files");
    expect(refusal).toContain(POLICY_EDIT_RULE);
    expect(fs.readFileSync(POLICY_FILE, 'utf8')).toBe(POLICY_TEXT);
  });

  it('opens its card in a Clanker chat, and Clanker leaves it to the owner', async () => {
    const probe = harness({ clanker: true });
    const run = probe.call('edit_file', {
      file_path: POLICY_FILE,
      old_string: 'permissions',
      new_string: 'language',
    });

    await vi.waitFor(() => expect(probe.cards()).toHaveLength(1));
    expect(probe.cards()[0]!.cardReason).toBe(POLICY_WRITE_REASON);
    expect(probe.autoAnswers).toHaveLength(0);

    probe.service.resolve(probe.cards()[0]!.id, 'approve', 'webview');
    await run;
    expect(fs.readFileSync(POLICY_FILE, 'utf8')).toBe('language: {}\n');
  });

  it('hands the pinned rule to the model when the owner rejects the card', async () => {
    const probe = harness();
    const run = probe.call('edit_file', {
      file_path: POLICY_FILE,
      old_string: 'permissions',
      new_string: 'language',
    });
    await vi.waitFor(() => expect(probe.cards()).toHaveLength(1));
    probe.service.resolve(probe.cards()[0]!.id, 'decline', 'webview');
    const messages = await run;
    const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
    expect(refusal).toContain('User declined');
    expect(refusal).toContain(POLICY_EDIT_RULE);
    expect(fs.readFileSync(POLICY_FILE, 'utf8')).toBe(POLICY_TEXT);
  });

  it('is refused by an unattended run, naming why', async () => {
    const marker = unattendedConversations.mark(CONV, { jobId: 'j1', jobName: 'probe' });
    try {
      const probe = harness();
      const messages = await probe.call('edit_file', {
        file_path: POLICY_FILE,
        old_string: 'permissions',
        new_string: 'language',
      });
      expect(probe.cards()).toHaveLength(0);
      const text = JSON.stringify(messages);
      const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
      expect(text).toContain(POLICY_WRITE_REASON);
      expect(refusal).toContain('unattended: dangerous tool denied by policy: "edit_file".');
      expect(fs.readFileSync(POLICY_FILE, 'utf8')).toBe(POLICY_TEXT);
    } finally {
      marker.dispose();
    }
  });
});

describe('everything else about the policy file stays refused', () => {
  it('refuses a delete, naming the sanctioned route', async () => {
    const probe = harness();
    const messages = await probe.call('delete_file', { path: POLICY_FILE, to_trash: false });
    expect(probe.cards()).toHaveLength(0);
    const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
    expect(refusal).toContain("part of Forge's own files");
    expect(refusal).toContain(POLICY_EDIT_RULE);
    expect(fs.existsSync(POLICY_FILE)).toBe(true);
  });

  it('refuses a move, naming the sanctioned route', async () => {
    const probe = harness();
    const messages = await probe.call('move_file', {
      source: POLICY_FILE,
      destination: path.join(WORKSPACE, 'moved-policy.yaml'),
    });
    expect(probe.cards()).toHaveLength(0);
    const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
    expect(refusal).toContain("part of Forge's own files");
    expect(refusal).toContain(POLICY_EDIT_RULE);
    expect(fs.existsSync(POLICY_FILE)).toBe(true);
    expect(fs.existsSync(path.join(WORKSPACE, 'moved-policy.yaml'))).toBe(false);
  });

  it('refuses apply_line_edits, naming the sanctioned route', async () => {
    // Containment admits the policy file for EVERY mutating tool, so the wall is
    // what refuses this one: a tool the rule does not name gets no card.
    const probe = harness();
    const messages = await probe.call('apply_line_edits', {
      path: POLICY_FILE,
      operations: [
        {
          start_line: 1,
          end_line: 1,
          expected_text: 'permissions: {}',
          replacement_text: 'language: {}',
        },
      ],
    });
    expect(probe.cards()).toHaveLength(0);
    const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
    expect(refusal).toContain("part of Forge's own files");
    expect(refusal).toContain(POLICY_EDIT_RULE);
    expect(fs.readFileSync(POLICY_FILE, 'utf8')).toBe(POLICY_TEXT);
  });

  it('refuses a create: write_file onto an absent policy.yaml', async () => {
    fs.rmSync(POLICY_FILE);
    const probe = harness();
    const messages = await probe.call('write_file', { file_path: POLICY_FILE, content: 'x\n' });
    expect(probe.cards()).toHaveLength(0);
    const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
    expect(refusal).toContain("part of Forge's own files");
    expect(refusal).toContain(POLICY_EDIT_RULE);
    expect(fs.existsSync(POLICY_FILE)).toBe(false);
  });

  it('refuses a shell redirect, and the refusal carries the pinned rule', () => {
    const set = ownerOnlySetFor({ home: HOME, workspaceRoot: WORKSPACE });
    const result = classifyShellCommand('echo x > ~/.forge/policy.yaml', 'bash', {
      ownerOnly: set.roots,
      home: HOME,
      platform: process.platform,
      cwd: WORKSPACE,
      readScript: () => '',
    });
    expect(result.classification).toBe('refused');
    const rule = result.rule;
    expect(rule).toBeDefined();
    expect(`${rule?.description ?? ''} ${rule?.alternative ?? ''}`).toContain(POLICY_EDIT_RULE);
  });

  it('leaves the pinned rule out of a jobs-path shell refusal', () => {
    // The rule steers edits of policy.yaml; a refusal about `~/.forge/jobs/` has
    // nothing to do with it and must not carry the off-topic "edit_file" pointer.
    const set = ownerOnlySetFor({ home: HOME, workspaceRoot: WORKSPACE });
    const result = classifyShellCommand('echo x > ~/.forge/jobs/a.json', 'bash', {
      ownerOnly: set.roots,
      home: HOME,
      platform: process.platform,
      cwd: WORKSPACE,
      readScript: () => '',
    });
    expect(result.classification).toBe('refused');
    const rule = result.rule;
    expect(rule).toBeDefined();
    const text = `${rule?.description ?? ''} ${rule?.alternative ?? ''}`;
    expect(text).toContain("Forge's own files");
    expect(text).not.toContain(POLICY_EDIT_RULE);
  });

  it('still refuses every other ~/.forge path, without the policy sentence', async () => {
    const probe = harness();
    const messages = await probe.call('write_file', {
      file_path: path.join(FORGE_DIR, 'jobs', 'a.json'),
      content: '{}\n',
    });
    expect(probe.cards()).toHaveLength(0);
    const refusal = messages.map((message) => String(message.content ?? '')).join('\n');
    expect(refusal).toContain("part of Forge's own files");
    expect(refusal).not.toContain(POLICY_EDIT_RULE);
  });

  it('writes a memory file with no card, beside the policy file', async () => {
    const probe = harness();
    const messages = await probe.call('write_file', {
      file_path: MEMORY_FILE,
      content: 'a note\n',
    });
    expect(probe.cards()).toHaveLength(0);
    expect(fs.readFileSync(MEMORY_FILE, 'utf8')).toBe('a note\n');
    expect(JSON.stringify(messages)).not.toContain(POLICY_WRITE_REASON);
  });
});

describe('the pinned rule sits in all three owner-facing texts', () => {
  it('is in the shell instruction, the file-tool refusal and the declined card', () => {
    const set = ownerOnlySetFor({ home: HOME, workspaceRoot: WORKSPACE });
    const hit = ownerOnlyWriteTargetFor(POLICY_FILE, set);
    expect(hit).toBeDefined();
    // The instruction carries the rule only for a refusal about the policy file.
    expect(ownerOnlyInstruction(hit)).toContain(POLICY_EDIT_RULE);
    expect(ownerOnlyInstruction()).not.toContain(POLICY_EDIT_RULE);
    expect(ownerOnlyToolRefusal('delete_file', hit!)).toContain(POLICY_EDIT_RULE);

    expect(toolApprovalResult('edit_file', 'declined', POLICY_EDIT_RULE)).toContain(
      POLICY_EDIT_RULE,
    );
    // A decline of any other card keeps today's text: no alternative is appended.
    expect(toolApprovalResult('shell', 'declined')).not.toContain(POLICY_EDIT_RULE);
  });
});
