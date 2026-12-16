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
import { makeSleepComputerTool } from '../../src/tools/powerTools';
import type { PowerControl } from '../../src/system/PowerControl';
import { makeGenerateImageTool } from '../../src/tools/imageGeneration/generateImageTool';
import { ImageGenerationConfigSchema } from '../../src/config/imageGenerationSchema';
import { UserNotificationService } from '../../src/sidebar/UserNotificationService';
import { approvalForGenerate } from '../../src/tools/remoteMedia/remoteMediaTools';
import { RemoteMediaCapabilitiesSchema } from '../../src/media/remoteMediaContract';
import type { RemoteMediaCapabilities } from '../../src/media/remoteMediaContract';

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
    // Only a scratch delete is auto-answered: `delete_file` with `to_trash: false`
    // inside `<workspace>/.forge/tmp` is Forge's own space, so it carries
    // `dangerous` and no `clankerStop`. Outside that folder the same call stops
    // Clanker — see "does not answer a permanent delete outside .forge/tmp".
    source: 'fileEditTools.ts:permanent delete inside .forge/tmp, restored by checkpoint',
    call: {
      toolName: 'delete_file',
      dangerous: true,
      approvalMetadata: {
        approvalKey: `rdelete:${WORKSPACE}/.forge/tmp/file.txt`,
        approvalTargets: [`${WORKSPACE}/.forge/tmp/file.txt`],
      },
      mutationPaths: [`${WORKSPACE}/.forge/tmp/file.txt`],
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
    // APPROVAL_EASE_PLAN.md item 3: `git rebase` is dangerous WITHOUT
    // `gateKind` (the one deny-list entry built that way), so the deny-list K1
    // stop does not fire and Clanker answers it: a rebase is undoable through
    // the reflog and lanes rebase their own branch onto main routinely.
    source: 'DenyList.ts git rebase: dangerous without gateKind',
    call: {
      toolName: 'shell',
      dangerous: true,
      approvalMetadata: {
        dangerous: true,
        detail: 'git rebase main\nMatched rule: git rebase rewrites history',
        cardReason: 'Matched rule: git rebase rewrites history',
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
  // tracked file under it. The tool marks that card a stop Clanker must leave to
  // the owner only when there is something to lose: a folder whose tracked files
  // are clean, or deleted (a restore brings a deleted file back), goes through —
  // which is the round that used to stall lanes with a card protecting nothing.
  // A folder git could not count also stops: unknown counts fail closed.
  const FOLDER_RESTORE_SHAPES: {
    label: string;
    metadata: Record<string, unknown>;
    stops: boolean;
  }[] = [
    {
      label: 'a folder with modifications',
      metadata: {
        clankerStop: true,
        detail:
          'About to overwrite from git HEAD:\nsrc (folder: 42 tracked files, ' +
          '3 with uncommitted changes)\nAny uncommitted changes to these paths are discarded.',
      },
      stops: true,
    },
    {
      label: 'a folder git could not count',
      metadata: {
        clankerStop: true,
        detail:
          'About to overwrite from git HEAD:\nsrc (folder)\n' +
          'Any uncommitted changes to these paths are discarded.',
      },
      stops: true,
    },
    {
      label: 'a folder whose only changes are deletions',
      metadata: {
        detail:
          'About to overwrite from git HEAD:\nsrc (folder: 42 tracked files, ' +
          '3 with uncommitted changes)\nAny uncommitted changes to these paths are discarded.',
      },
      stops: false,
    },
    {
      label: 'a clean folder',
      metadata: {
        detail:
          'About to overwrite from git HEAD:\nsrc (folder: 42 tracked files, ' +
          '0 with uncommitted changes)\nAny uncommitted changes to these paths are discarded.',
      },
      stops: false,
    },
  ];

  it.each(FOLDER_RESTORE_SHAPES)('restore_file on $label', ({ metadata, stops }) => {
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(
      makeCall({
        toolName: 'restore_file',
        args: { paths: ['src'] },
        approvalMetadata: metadata,
      }),
    );
    if (stops) {
      expect(decision?.kind).toBe('offer');
      expect(recorded).toEqual([]);
    } else {
      expect(decision?.kind).toBe('answered');
      expect(recorded.at(-1)).toBe('clanker');
    }
  });

  it('does not answer a permanent delete outside .forge/tmp', async () => {
    const recorded: string[] = [];
    const approvalMetadata = {
      dangerous: true,
      clankerStop: true,
      detail: 'Delete forever (no Recycle Bin): src/a.ts',
      approvalKey: `rdelete:${WORKSPACE}/src/a.ts`,
      approvalTargets: [`${WORKSPACE}/src/a.ts`],
    };
    const decision = makeRules(true, recorded).decide(
      makeCall({
        toolName: 'delete_file',
        dangerous: true,
        approvalMetadata,
        mutationPaths: [`${WORKSPACE}/src/a.ts`],
      }),
    );
    expect(decision).toBeUndefined();
    expect(recorded).toEqual([]);

    // And the card it opens is a real one, in a Clanker chat.
    const posted: { type: string; id?: string }[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message as { type: string; id?: string }),
      () => ({}) as never,
    );
    service.setClankerMode(CLANKER_CHAT, true);
    const pending = service.request(
      'delete_file',
      approvalMetadata.detail,
      true,
      CLANKER_CHAT,
      undefined,
      approvalCallOptions(approvalMetadata, { card: true }, undefined, 'none'),
    );
    const card = posted.find((message) => message.type === 'confirmRequest');
    expect(card?.type).toBe('confirmRequest');
    if (!card?.id) throw new Error('permanent-delete approval card was not posted');
    service.resolve(card.id, 'decline', 'webview');
    await expect(pending).resolves.toBe('declined');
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

// ── the three gates that cost the owner something real ────────────────────────
// docs/plans/CLANKER_GATES_AND_POLICY_SPLIT_PLAN.md phase 1.1, acceptance #1.
//
// `dangerous` alone does not stop an attended Clanker chat — the mode answers a
// dangerous gate itself. Suspending the machine ends every running process, and a
// `confirm_each` image backend bills per call, so each of these carries
// `clankerStop: true`, and each must reach an owner who can say no.

const NO_POWER = { describeWake: async () => undefined } as unknown as PowerControl;

const IMAGE_CONFIG = ImageGenerationConfigSchema.parse({
  default: 'billed',
  backends: [
    { name: 'billed', provider: 'openai', model: 'gpt-image-1', api_key_secret: 'image-key' },
    {
      name: 'free',
      provider: 'openai',
      model: 'gpt-image-1',
      api_key_secret: 'image-key',
      confirm_each: false,
    },
  ],
});

const imageTool = makeGenerateImageTool({
  getConfig: () => testConfig({ image_generation: IMAGE_CONFIG }),
  secrets: undefined,
  notifications: new UserNotificationService(),
});

function remoteCaps(backend: Record<string, unknown>): RemoteMediaCapabilities {
  return RemoteMediaCapabilitiesSchema.parse({
    tools: [],
    image: { default: String(backend['name']), backends: [backend] },
    upscale: false,
    refused: [],
    max_body_bytes: 1 << 20,
  });
}

/** The card a Clanker chat cannot answer for itself: it opens, and only an
 *  explicit owner decline settles it. */
async function asksTheOwnerInClanker(
  toolName: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const posted: { type: string; id?: string }[] = [];
  const service = new ToolApprovalService(
    (message) => posted.push(message as { type: string; id?: string }),
    () => ({}) as never,
  );
  service.setClankerMode(CLANKER_CHAT, true);
  const pending = service.request(
    toolName,
    String(metadata['detail'] ?? 'gate'),
    metadata['dangerous'] === true,
    CLANKER_CHAT,
    undefined,
    approvalCallOptions(metadata, { card: true }, undefined, 'none'),
  );
  const card = posted.find((message) => message.type === 'confirmRequest');
  expect(card?.type).toBe('confirmRequest');
  if (!card?.id) throw new Error(`${toolName} approval card was not posted`);
  service.resolve(card.id, 'decline', 'webview');
  await expect(pending).resolves.toBe('declined');
}

describe('Clanker stops the gates that cost the owner something', () => {
  it('stops sleep_computer, which ends every running process', async () => {
    const metadata = await makeSleepComputerTool(NO_POWER).approval?.({});
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.clankerStop).toBe(true);
    await asksTheOwnerInClanker('sleep_computer', metadata as Record<string, unknown>);
  });

  it('stops generate_image on a confirm_each backend, which bills per call', async () => {
    const metadata = await imageTool.approval?.({ prompt: 'a cat holding a sign' });
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.clankerStop).toBe(true);
    await asksTheOwnerInClanker('generate_image', metadata as Record<string, unknown>);
  });

  it('leaves a confirm_each: false backend to Clanker, which is what the switch says', async () => {
    const metadata = await imageTool.approval?.({ prompt: 'a cat', backend: 'free' });
    expect(metadata?.dangerous).not.toBe(true);
    expect(metadata?.clankerStop).toBeUndefined();
    const recorded: string[] = [];
    const decision = makeRules(true, recorded).decide(
      makeCall({ toolName: 'generate_image', approvalMetadata: metadata }),
    );
    expect(decision?.kind).toBe('answered');
    expect(recorded.at(-1)).toBe('clanker');
  });

  it.each([
    [
      'a confirm_each desktop backend',
      remoteCaps({ name: 'desktop', paid: false, confirm_each: true, reference_images: false }),
      {},
    ],
    [
      'a paid desktop backend',
      remoteCaps({ name: 'cloud', paid: true, confirm_each: false, reference_images: false }),
      {},
    ],
    ['no capabilities yet', undefined, {}],
    [
      'a backend the desktop never listed',
      remoteCaps({ name: 'desktop', paid: false, confirm_each: false, reference_images: false }),
      { backend: 'ghost' },
    ],
  ])('stops the remote generate_image when %s (#$)', async (_label, caps, args) => {
    const metadata = approvalForGenerate(caps as never, args);
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.clankerStop).toBe(true);
    await asksTheOwnerInClanker('generate_image', metadata as Record<string, unknown>);
  });

  it('leaves a free desktop backend with no confirmation to Clanker', async () => {
    const caps = remoteCaps({
      name: 'local',
      paid: false,
      confirm_each: false,
      reference_images: false,
    });
    expect(approvalForGenerate(caps, { prompt: 'a cat' })).toBeUndefined();
  });
});
