import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  commands: { executeCommand: vi.fn() },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: process.cwd() } }],
    getConfiguration: () => ({ get: () => false }),
  },
  window: {
    createOutputChannel: () => ({
      appendLine: vi.fn(),
      clear: vi.fn(),
      show: vi.fn(),
      dispose: vi.fn(),
    }),
  },
}));

import { testConfig } from '../support/configFixture';
import { createChatRuleApproval } from '../../src/sidebar/approval/chatRuleApproval';
import type { ChatRuleCall } from '../../src/sidebar/approval/chatRuleApproval';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { ToolApprovalService } from '../../src/sidebar/approval/ToolApprovalService';
import { approvalCallOptions } from '../../src/sidebar/approval/approvalCallOptions';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { makeShellTool } from '../../src/tools/shellTool';
import { TEST_BASH } from '../support/bash';
import { SLASH_COMMANDS } from '../../webview-ui/src/slashCommands';

const HOME = 'C:/Users/someone';
const WORKSPACE = 'N:/ws/project';
const FORGE_DIR = `${HOME}/.forge`;
const CLANKER_CHAT = 'clanker-chat';
const config = testConfig({ models: [] });
const conversation: ConversationRuntime = {
  id: CLANKER_CHAT,
  title: 'Test',
  createdAt: 1,
  updatedAt: 2,
  messages: [],
};
interface DropCase {
  source: string;
  call: Partial<ChatRuleCall>;
}

const DROP_CASES: DropCase[] = [
  { source: 'browserTools.ts:197 browser origin', call: { toolName: 'browser_search' } },
  { source: 'browserTools.ts:267 navigation origin', call: { toolName: 'browser_navigate' } },
  { source: 'browserTools.ts:347 new page origin', call: { toolName: 'browser_new_page' } },
  {
    source: 'browserActionTools.ts:149 click input',
    call: { toolName: 'browser_click', dangerous: true },
  },
  {
    source: 'browserActionTools.ts:189 type input',
    call: { toolName: 'browser_type', dangerous: true },
  },
  {
    source: 'browserActionTools.ts:229 press input',
    call: { toolName: 'browser_press', dangerous: true },
  },
  {
    source: 'desktopTools.ts:113 capture approval',
    call: { toolName: 'desktop_capture', dangerous: true },
  },
  {
    source: 'desktopTools.ts:227 focus approval',
    call: { toolName: 'desktop_focus_window', dangerous: true },
  },
  {
    source: 'desktopTools.ts:266 move approval',
    call: { toolName: 'desktop_move_mouse', dangerous: true },
  },
  {
    source: 'desktopTools.ts:319 click approval',
    call: { toolName: 'desktop_click', dangerous: true },
  },
  {
    source: 'desktopTools.ts:369 drag approval',
    call: { toolName: 'desktop_drag', dangerous: true },
  },
  {
    source: 'desktopTools.ts:410 scroll approval',
    call: { toolName: 'desktop_scroll', dangerous: true },
  },
  {
    source: 'desktopTools.ts:450 type approval',
    call: { toolName: 'desktop_type', dangerous: true },
  },
  {
    source: 'desktopTools.ts:486 press approval',
    call: { toolName: 'desktop_press', dangerous: true },
  },
  {
    source: 'fetchTool.ts:116 new host',
    call: {
      toolName: 'web_fetch',
      reachesOut: 'network',
      approvalMetadata: { approvalKey: 'net:example.org', reachesOut: 'network' },
    },
  },
  {
    source: 'fetchTool.ts:116 payload without secret taint',
    call: {
      toolName: 'web_fetch',
      dangerous: true,
      reachesOut: 'network',
      approvalMetadata: { gateKind: 'ownerGate', reachesOut: 'network' },
    },
  },
  {
    source: 'fileEditTools.ts:157 permanent delete restored by checkpoint',
    call: {
      toolName: 'delete_file',
      dangerous: true,
      approvalMetadata: {
        approvalKey: `rdelete:${WORKSPACE}`,
        approvalTargets: [`${WORKSPACE}/file.txt`],
      },
      mutationPaths: [`${WORKSPACE}/file.txt`],
    },
  },
  {
    source: 'exportDocumentTool.ts:source secret read into local export',
    call: {
      toolName: 'export_document',
      approvalMetadata: { approvalKey: 'tool:export_document' },
    },
  },
  {
    source: 'gitReadTool.ts:113 local secret read',
    call: {
      toolName: 'git_read',
      dangerous: true,
      approvalMetadata: {
        gateKind: 'ownerGate',
        approvalKey: `secret:${HOME}/.ssh/id_ed25519`,
      },
    },
  },
  {
    source: 'gitTools.ts:185 restore_file checkpointed overwrite',
    call: { toolName: 'restore_file' },
  },
  {
    source: 'imageSearchTool.ts:103 attached image upload',
    call: { toolName: 'image_search', dangerous: true },
  },
  {
    source: 'generateImageTool.ts:130 generation confirmation',
    call: { toolName: 'generate_image', dangerous: true },
  },
  {
    source: 'jobTools.ts:153 CLI-agent consent gate',
    call: { toolName: 'manage_jobs', dangerous: true },
  },
  {
    source: 'messageChatTool.ts:113 steer confirmation',
    call: { toolName: 'message_chat', dangerous: true, reachesOut: 'cross_chat' },
  },
  {
    source: 'powerTools.ts:79 suspend confirmation',
    call: { toolName: 'sleep_computer', dangerous: true },
  },
  { source: 'powerTools.ts:160 wake timer confirmation', call: { toolName: 'schedule_wake' } },
  {
    source: 'readFileTool.ts:202 local secret read',
    call: {
      toolName: 'read_file',
      dangerous: true,
      approvalMetadata: {
        gateKind: 'ownerGate',
        approvalKey: `secret:${HOME}/.ssh/id_rsa`,
      },
    },
  },
  {
    source: 'semanticSearchTool.ts:33 index start gate',
    call: { toolName: 'search_codebase', dangerous: true },
  },
  {
    source: 'shellPolicy.ts:497 local secret read',
    call: {
      toolName: 'shell',
      dangerous: true,
      approvalMetadata: {
        gateKind: 'ownerGate',
        approvalKey: `secret:${HOME}/.ssh/id_rsa`,
      },
    },
  },
  {
    source: 'ToolApprovalService.ts:240 dangerous non-protected tool gate',
    call: { toolName: 'sleep_computer', dangerous: true },
  },
  {
    source: 'chatApprovalRules.ts:unkeyable non-protected call',
    call: {
      toolName: 'unknown_local_gate',
      dangerous: true,
      approvalMetadata: { gateKind: 'ownerGate' },
    },
  },
  {
    source: 'untrustedExitPolicy.ts:content egress to network',
    call: {
      toolName: 'web_fetch',
      toolGate: false,
      reachesOut: 'network',
      approvalMetadata: { approvalKey: 'net:example.org', reachesOut: 'network' },
      exitVerdict: { card: true, flaggedBy: 'content', gateKind: 'taintGate' },
    },
  },
  {
    source: 'untrustedExitPolicy.ts:content egress to another chat',
    call: {
      toolName: 'message_chat',
      toolGate: false,
      reachesOut: 'cross_chat',
      approvalMetadata: { approvalKey: 'cross_chat' },
      exitVerdict: { card: true, flaggedBy: 'content', gateKind: 'taintGate' },
    },
  },
  {
    source: 'untrustedExitPolicy.ts:content egress to delegation',
    // The `delegation` exit kind is still answered by the policy layer, but no
    // live tool declares it between the 2026-12-01 retirement of
    // `ask_local_agent` (AGENT_HANDOFF_SIMPLIFY_PLAN.md D) and `message_chat`
    // action:"new" with a `model` taking it on (C1). This row is a shape fixture
    // for that exit, not a live gate.
    call: {
      toolName: 'ask_local_agent',
      args: { model: 'local-model' },
      toolGate: false,
      reachesOut: 'delegation',
      exitVerdict: { card: true, flaggedBy: 'content', gateKind: 'taintGate' },
    },
  },
  {
    source: 'approvalKey.ts:unkeyable outside-workspace write',
    call: {
      toolName: 'write_file',
      outsideWorkspace: true,
      mutationPaths: ['N:/outside/file.txt'],
      outsideMutationPaths: ['N:/outside/file.txt'],
    },
  },
];

const CLANKER_RELEASED_REFUSALS: DropCase[] = [
  {
    source: 'exportDocumentTool.ts:secret output target',
    call: {
      toolName: 'export_document',
      dangerous: true,
      approvalMetadata: { dangerous: true, detail: 'Write export output to a secret path.' },
    },
  },
  {
    source: 'shellToolCallGate.ts:23 non-owner parse refusal',
    call: {
      toolName: 'shell',
      approvalMetadata: {
        detail: 'Clanker will run this non-owner, non-deny-list shell call.',
      },
    },
  },
];

function makeCall(overrides: Partial<ChatRuleCall> = {}): ChatRuleCall {
  return {
    toolName: 'test_tool',
    args: {},
    dangerous: false,
    toolGate: true,
    outsideWorkspace: false,
    declaredSafe: false,
    reachesOut: 'none',
    approvalMetadata: {},
    exitVerdict: { card: true },
    mutationPaths: [],
    outsideMutationPaths: [],
    conversationId: CLANKER_CHAT,
    conversation,
    ...overrides,
  };
}

function makeRules(enabled: boolean, recorded: string[]) {
  return createChatRuleApproval({
    getConfig: () => config,
    workspaceRoot: WORKSPACE,
    home: HOME,
    platform: 'win32',
    clankerMode: () => enabled,
    recordAutoGate: (event) => recorded.push(event.answeredBy),
  });
}

describe('Clanker answers every non-protected approval', () => {
  it('shows the exact three-stop description', () => {
    expect(SLASH_COMMANDS.find((command) => command.trigger === 'clanker')?.description).toBe(
      'Toggle full-auto mode — no confirmation prompts until you run /clanker again. Deny-listed destructive shell commands, Forge guard files, and sending data out after reading a secret still stop.',
    );
  });

  it.each(DROP_CASES)('$source', ({ call: overrides }) => {
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(makeCall(overrides));
    expect(decision?.kind).toBe('answered');
    expect(recorded.at(-1)).toBe('clanker');
  });

  it.each(CLANKER_RELEASED_REFUSALS)('answers $source with Clanker', ({ call: overrides }) => {
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(makeCall(overrides));
    expect(decision?.kind).toBe('answered');
    expect(recorded.at(-1)).toBe('clanker');
  });

  it.each(DROP_CASES)(
    'keeps $source on the approval path with Clanker off',
    async ({ call: overrides }) => {
      const recorded: string[] = [];
      const approvalCall = makeCall(overrides);
      const decision = makeRules(false, recorded).decide(approvalCall);
      expect(decision?.kind).not.toBe('answered');
      expect(recorded).toEqual([]);

      const posted: { type: string; id?: string }[] = [];
      const service = new ToolApprovalService(
        (message) => posted.push(message as { type: string; id?: string }),
        () => ({}) as never,
      );
      const options = approvalCallOptions(
        approvalCall.approvalMetadata,
        approvalCall.exitVerdict,
        undefined,
        approvalCall.reachesOut,
      );
      const pending = service.request(
        approvalCall.toolName,
        'test gate',
        approvalCall.dangerous,
        CLANKER_CHAT,
        undefined,
        options,
      );
      const card = posted.find((message) => message.type === 'confirmRequest');
      expect(card?.type).toBe('confirmRequest');
      if (!card?.id) throw new Error('approval card was not posted');
      service.resolve(card.id, 'decline', 'webview');
      await expect(pending).resolves.toBe('declined');
    },
  );
});

describe('Clanker keeps destructive, owner-only and secret-egress stops', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not answer a deny-list call', () => {
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(
      makeCall({
        toolName: 'shell',
        dangerous: true,
        approvalMetadata: { dangerous: true, gateKind: 'denyList' },
      }),
    );
    expect(decision).toBeUndefined();
    expect(recorded).toEqual([]);
  });

  it('keeps an explicit tool-owned stop on the owner approval path', async () => {
    const recorded: string[] = [];
    const call = makeCall({
      toolName: 'tool_owned_stop',
      approvalMetadata: { clankerStop: true, detail: 'Remove stored memory?' },
    });
    const decision = makeRules(true, recorded).decide(call);
    expect(decision?.kind).toBe('offer');
    expect(recorded).toEqual([]);

    const posted: { type: string; id?: string }[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message as { type: string; id?: string }),
      () => ({}) as never,
    );
    service.setClankerMode(CLANKER_CHAT, true);
    const pending = service.request(
      'tool_owned_stop',
      'Tool-owned stop.',
      false,
      CLANKER_CHAT,
      undefined,
      {
        clankerStop: true,
      },
    );
    const card = posted.find((message) => message.type === 'confirmRequest');
    expect(card?.type).toBe('confirmRequest');
    if (!card?.id) throw new Error('destructive approval card was not posted');
    service.resolve(card.id, 'decline', 'webview');
    await expect(pending).resolves.toBe('declined');
  });

  it('keeps the owner-only wall ahead of the key, policy and Clanker checks', () => {
    const recorded: string[] = [];
    const rules = createChatRuleApproval({
      getConfig: () => ({
        ...config,
        approvals: { always: [{ key: `write:${FORGE_DIR}`, workspace: WORKSPACE }] },
      }),
      workspaceRoot: WORKSPACE,
      home: HOME,
      platform: 'win32',
      clankerMode: () => true,
      recordAutoGate: (event) => recorded.push(event.answeredBy),
    });
    const decision = rules.decide(
      makeCall({
        toolName: 'write_file',
        dangerous: false,
        outsideWorkspace: false,
        mutationPaths: [`${FORGE_DIR}/policy.yaml`],
        outsideMutationPaths: [],
        approvalMetadata: { approvalKey: `write:${FORGE_DIR}` },
      }),
    );
    expect(decision).toBeUndefined();
    expect(recorded).toEqual([]);
  });

  // A `restore_file` whose path is a folder can discard uncommitted work in every
  // tracked file under it, so the tool marks that card a stop Clanker must leave
  // to the owner. A single file stays auto-answered — see `DROP_CASES`, where the
  // file-shaped `restore_file` case lives.
  it('does not answer a restore_file whose path is a folder', () => {
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(
      makeCall({
        toolName: 'restore_file',
        args: { paths: ['src'] },
        approvalMetadata: {
          clankerStop: true,
          detail:
            'About to overwrite from git HEAD:\nsrc (folder: 42 tracked files, ' +
            '3 with uncommitted changes)\nAny uncommitted changes to these paths are discarded.',
        },
      }),
    );
    expect(decision?.kind).toBe('offer');
    expect(recorded).toEqual([]);
  });

  it('does not answer network egress after a secret read', () => {
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(
      makeCall({
        toolName: 'web_fetch',
        toolGate: true,
        reachesOut: 'network',
        approvalMetadata: {
          approvalKey: 'secret-net:collector.example',
          gateKind: 'taintGate',
          secretReadTaint: true,
        },
        exitVerdict: { card: true, flaggedBy: 'secret', gateKind: 'taintGate' },
      }),
    );
    expect(decision?.kind).toBe('offer');
    expect(recorded).toEqual([]);
  });

  it('does not answer cross-chat egress after a secret read without secretReadTaint metadata', () => {
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(
      makeCall({
        toolName: 'message_chat',
        toolGate: false,
        reachesOut: 'cross_chat',
        approvalMetadata: { approvalKey: 'cross_chat' },
        exitVerdict: { card: true, flaggedBy: 'secret', gateKind: 'taintGate' },
      }),
    );
    expect(decision?.kind).toBe('offer');
    expect(recorded).toEqual([]);
    expect(
      approvalCallOptions(
        undefined,
        {
          card: true,
          flaggedBy: 'secret',
          gateKind: 'taintGate',
        },
        undefined,
        'cross_chat',
      ).clankerStop,
    ).toBe(true);
    expect(
      approvalCallOptions(
        undefined,
        {
          card: true,
          flaggedBy: 'content',
          gateKind: 'taintGate',
        },
        undefined,
        'cross_chat',
      ).clankerStop,
    ).toBeUndefined();
  });
});

describe('Clanker releases non-protected shell refusals', () => {
  it.skipIf(!TEST_BASH)('executes a parse refusal with an attended Clanker chat', async () => {
    const tool = makeShellTool({ bashPath: TEST_BASH, clankerMode: () => true });
    const args = { command: "cat <<'EOF" };
    const metadata = await tool.approval?.(args, { conversationId: CLANKER_CHAT });
    expect(metadata?.detail).toContain(
      'Clanker will run this non-owner, non-deny-list shell call.',
    );
    const context = {
      beforeMutate: () => undefined,
      conversationId: CLANKER_CHAT,
      clankerMode: true,
    };
    const result = await tool.handler(args, context);
    expect(typeof result).toBe('string');
    if (typeof result === 'string') expect(result).not.toContain('(deny list)');
  });

  it.skipIf(!TEST_BASH)('keeps a non-owner parse refusal when Clanker is off', async () => {
    const tool = makeShellTool({ bashPath: TEST_BASH, clankerMode: () => false });
    await expect(
      tool.handler(
        { command: "cat <<'EOF" },
        { beforeMutate: () => undefined, conversationId: CLANKER_CHAT, clankerMode: false },
      ),
    ).rejects.toThrow('shell:');
  });

  it('keeps a deny-list shell refusal tagged as a protected gate', async () => {
    const tool = makeShellTool({ bashPath: TEST_BASH, clankerMode: () => true });
    const metadata = await tool.approval?.(
      { command: 'diskpart clean' },
      { conversationId: CLANKER_CHAT },
    );
    expect(metadata).toBeUndefined();
  });
});

describe('Clanker mode does not answer unattended tool gates', () => {
  it('keeps the existing policy-denied outcome', async () => {
    const marker = unattendedConversations.mark(CLANKER_CHAT, { jobId: 'job-1', jobName: 'test' });
    try {
      const posted: { type: string }[] = [];
      const service = new ToolApprovalService(
        (message) => posted.push(message as { type: string }),
        () => ({}) as never,
      );
      service.setClankerMode(CLANKER_CHAT, true);
      await expect(
        service.request('sleep_computer', 'suspend', true, CLANKER_CHAT),
      ).rejects.toMatchObject({
        name: 'ToolApprovalPolicyDenied',
        message: expect.stringContaining('unattended: dangerous tool denied by policy'),
      });
      expect(posted.some((message) => message.type === 'confirmRequest')).toBe(false);
    } finally {
      marker.dispose();
    }
  });
});
