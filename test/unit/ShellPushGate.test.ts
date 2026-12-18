import { describe, expect, it, vi } from 'vitest';

// `shellTool` pulls in `execHelpers`, which reads the workspace folder from `vscode`,
// and the approval service reaches the logger through an output channel built at
// import. Both are mocked before the imports below run (`vi.mock` is hoisted), so
// this file needs no VS Code window.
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
import {
  ToolApprovalService,
  type ToolApprovalSink,
} from '../../src/sidebar/approval/ToolApprovalService';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { approvalCallOptions } from '../../src/sidebar/approval/approvalCallOptions';
import { decideUntrustedExit } from '../../src/sidebar/approval/untrustedExitPolicy';
import {
  createChatRuleApproval,
  type ChatRuleApproval,
  type ChatRuleCall,
} from '../../src/sidebar/approval/chatRuleApproval';
import { makeShellTool } from '../../src/tools/shellTool';
import { TEST_BASH } from '../support/bash';
import { getBuiltinDenyList } from '../../src/tools/DenyList';
import type { ToolApprovalMetadata } from '../../src/tools/toolContract';
import type { ForgeConfig } from '../../src/config/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

/**
 * `docs/plans/HOOKS_AND_AUTO_CI_HOLD_PLAN.md` §1A: plain `git push` is a deny-list
 * card, in every shape it reaches the shell tool in, and nothing a chat already
 * holds — a project policy rule, an "allow for this chat" rule, a job's allow list —
 * may answer it before the owner is asked.
 *
 * The three push spellings matter as a set: `net:prog:git-push` exists only for a
 * command with exactly one network program and no nested shell, so the compound and
 * nested forms carry no key at all and a key-based exemption would have let them
 * through. They are gated here because the rule matches at the token level.
 *
 * The commands go through the REAL classifier (`makeShellTool().approval()`), the
 * REAL chat-rule decision (`createChatRuleApproval().decide`) and the REAL assembler
 * (`approvalCallOptions`), so what is pinned is the gate an owner and a lane
 * actually meet, not a copy of the mapping.
 */

const PUSH_RULE = 'git push sends commits to the remote';
const STASH_RULE = 'git stash takes uncommitted work off disk';
const shellTool = makeShellTool({ bashPath: TEST_BASH ?? '/bin/bash' });

/** The three spellings §1A names, plus the plain one. */
const PUSH_COMMANDS = ['git push', 'git fetch && git push', 'bash -c "git push"'];

/** A chat that has taken in nothing from outside and read no secret file: the case
 *  `untrustedExitPolicy.ts` lets a network command run with no card at all. */
function cleanChatInput(metadata: ToolApprovalMetadata | undefined) {
  return {
    toolName: 'shell',
    dangerous: metadata?.dangerous === true,
    toolGate: metadata !== undefined && metadata.cardTextOnly !== true,
    outsideWorkspace: false,
    declaredSafe: false,
    reachesOut: (metadata?.reachesOut ?? 'none') as 'none' | 'network',
    untrustedContent: false,
    readSecret: false,
  };
}

async function metadataFor(command: string): Promise<ToolApprovalMetadata> {
  const metadata = await shellTool.approval?.({ command });
  if (!metadata) throw new Error(`${command} raised no approval at all`);
  return metadata;
}

/** The config the policy rule lives in: `net:prog:git-push` allowed for the whole
 *  project, and the broad `tool:shell` too, so a rule that could cover the call
 *  broadly cannot be blamed on the fixture being narrow. */
function configWithPolicyRules(jobAllow?: string[]): ForgeConfig {
  return {
    extra_file_roots: [],
    permissions: { exec: { shell: 'bash' } },
    approvals: {
      always: [{ key: 'net:prog:git-push' }, { key: 'tool:shell' }],
      ...(jobAllow ? { jobs: { 'push-test': { allow: jobAllow } } } : {}),
    },
  } as unknown as ForgeConfig;
}

function chatWithRules(rules: string[]): ConversationRuntime {
  return {
    id: 'chat-push',
    title: 'Push gate',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    approval_rules: [...rules],
  };
}

function harness(config: ForgeConfig, clankerChat: string | undefined, timeoutMinutes?: number) {
  const posted: HostToWebview[] = [];
  const autoGates: string[] = [];
  const sink: ToolApprovalSink = { requested: () => undefined, resolved: () => undefined };
  const service = new ToolApprovalService(
    (message) => posted.push(message),
    () => ({}) as never,
    undefined,
    // The configured card timeout (`permissions.approval_timeout_minutes`);
    // absent means an unanswered card would wait forever, which is the one state
    // in which a `clankerRefuse` rule refuses ahead of the card.
    timeoutMinutes === undefined ? () => undefined : () => timeoutMinutes,
  );
  service.addSink(sink);
  if (clankerChat) service.setClankerMode(clankerChat, true);
  const chatRuleApproval: ChatRuleApproval = createChatRuleApproval({
    getConfig: () => config,
    workspaceRoot: process.cwd(),
    clankerMode: (conversationId) => conversationId === clankerChat,
    recordAutoGate: (event) => autoGates.push(event.answeredBy),
  });
  return {
    service,
    chatRuleApproval,
    autoGates,
    cards: () =>
      posted.filter((message) => message.type === 'confirmRequest') as Extract<
        HostToWebview,
        { type: 'confirmRequest' }
      >[],
  };
}

/** The call `requestCallApproval` would hand `decide` for this command. */
function ruleCall(
  command: string,
  metadata: ToolApprovalMetadata,
  conversation: ConversationRuntime,
): ChatRuleCall {
  const exitVerdict = decideUntrustedExit(cleanChatInput(metadata));
  return {
    toolName: 'shell',
    args: { command },
    dangerous: metadata.dangerous === true,
    toolGate: metadata.cardTextOnly !== true,
    outsideWorkspace: false,
    declaredSafe: false,
    reachesOut: (metadata.reachesOut ?? 'none') as ChatRuleCall['reachesOut'],
    approvalMetadata: metadata,
    exitVerdict,
    mutationPaths: [],
    outsideMutationPaths: [],
    conversationId: conversation.id,
    conversation,
  };
}

describe('a plain git push asks the owner', () => {
  it('raises a card in a chat with no outside content and no secret', async () => {
    for (const command of PUSH_COMMANDS) {
      const { service, cards } = harness(configWithPolicyRules(), undefined);
      const metadata = await metadataFor(command);
      expect(metadata.dangerous, command).toBe(true);
      expect(metadata.gateKind, command).toBe('denyList');
      expect(metadata.denyRule, command).toBe(PUSH_RULE);
      // The flag raised nothing here; the deny-list rule did.
      expect(decideUntrustedExit(cleanChatInput(metadata)).card, command).toBe(true);
      const pending = service.request(
        'shell',
        metadata.detail ?? '',
        true,
        'chat-owner',
        undefined,
        approvalCallOptions(
          metadata,
          decideUntrustedExit(cleanChatInput(metadata)),
          undefined,
          (metadata.reachesOut ?? 'none') as 'none' | 'network',
        ),
      );
      const card = cards()[0];
      if (card?.type !== 'confirmRequest') throw new Error(`${command} raised no card`);
      expect(card.isDangerous, command).toBe(true);
      expect(card.detail, command).toContain(`Matched rule: ${PUSH_RULE}`);
      expect(card.detail, command).toContain('Safer way:');
      service.cancelConversation('chat-owner');
      await expect(pending).resolves.toBe('declined');
    }
  });

  it('gives the owner no way to answer it once: the card offers no rule to store', async () => {
    for (const command of PUSH_COMMANDS) {
      const metadata = await metadataFor(command);
      const chatRule = harness(configWithPolicyRules(), undefined).chatRuleApproval.decide(
        ruleCall(command, metadata, chatWithRules([])),
      );
      // An unkeyable call offers nothing, so no "allow for this chat" click can
      // make the next push skip the gate.
      expect(chatRule, command).toBeUndefined();
      const options = approvalCallOptions(
        metadata,
        decideUntrustedExit(cleanChatInput(metadata)),
        chatRule,
        (metadata.reachesOut ?? 'none') as 'none' | 'network',
      );
      expect(options.allowForChat, command).toBeUndefined();
      expect(options.alwaysInProject, command).toBeUndefined();
      expect(options.gateKind, command).toBe('denyList');
    }
  });
});

describe('a stored rule does not skip the push gate', () => {
  it.each(PUSH_COMMANDS)(
    '%s: neither a policy rule nor a chat rule answers it',
    async (command) => {
      const metadata = await metadataFor(command);
      const { chatRuleApproval, autoGates } = harness(configWithPolicyRules(), undefined);
      const decision = chatRuleApproval.decide(
        ruleCall(command, metadata, chatWithRules(['net:prog:git-push', 'tool:shell'])),
      );
      // Not 'answered' by the project rule at `chatRuleApproval.ts`'s policy path, nor
      // by the chat rule at its "allow for this chat" path, and not an offer either: an
      // offer would hand the owner an "allow for this chat" click that answered the
      // NEXT push. The call has no key for a rule to cover, because the deny list named
      // no folder for it (`denyListRule` in `approvalKey.ts`), and a keyed call is the
      // only thing either path consults.
      expect(decision, command).toBeUndefined();
      expect(autoGates, command).toEqual([]);
    },
  );

  it('does answer an identical call the deny list did not raise, so the pin above is not inert', async () => {
    const metadata = await metadataFor('git push');
    const { chatRuleApproval, autoGates } = harness(configWithPolicyRules(), undefined);
    const ungated: ToolApprovalMetadata = { ...metadata };
    delete ungated.gateKind;
    delete ungated.denyRule;
    // A `dangerous` call reads no exit key (APPROVAL_EASE_PLAN.md fix round,
    // finding 1), and a refspec-less push reads no gate key either, so the control
    // names the key a non-deny-list push card would have carried. Same key, same
    // config, same chat rule: the only difference is that this card is not a
    // deny-list stop. Without this control, the test above would pass just as
    // happily if the fixture could never answer anything.
    ungated.approvalKey = 'net:prog:git-push';
    const decision = chatRuleApproval.decide(
      ruleCall('git push', ungated, chatWithRules(['net:prog:git-push'])),
    );
    expect(decision?.kind).toBe('answered');
    expect(autoGates).toEqual(['policy_rule']);
  });
});

describe('a Clanker chat never stalls on the push card', () => {
  it.each(PUSH_COMMANDS)('%s: refused at once, naming the supervisor, no card', async (command) => {
    const { service, cards, autoGates } = harness(configWithPolicyRules(), 'chat-clanker');
    const metadata = await metadataFor(command);
    const message = await service
      .request(
        'shell',
        metadata.detail ?? '',
        true,
        'chat-clanker',
        undefined,
        approvalCallOptions(
          metadata,
          decideUntrustedExit(cleanChatInput(metadata)),
          undefined,
          (metadata.reachesOut ?? 'none') as 'none' | 'network',
        ),
      )
      .then(() => 'approved')
      .catch((err: Error) => err);
    expect(message, command).toBeInstanceOf(Error);
    const refusal = message as Error;
    expect(refusal.name, command).toBe('ClankerDenyListRefusal');
    expect(refusal.message, command).toContain(PUSH_RULE);
    expect(refusal.message, command).toContain('supervisor');
    expect(refusal.message, command).toContain('No approval card was raised');
    // No timeout is configured, so the refusal names the setting that would turn
    // it into an owner card instead.
    expect(refusal.message, command).toContain('permissions.approval_timeout_minutes');
    // Clanker did not answer it, and nothing was put on screen to be waited on.
    expect(cards(), command).toHaveLength(0);
    expect(autoGates, command).toEqual([]);
  });
});

describe('a Clanker chat with a configured card timeout gets the push card', () => {
  const COMMAND = 'git push origin main';

  function optionsFor(metadata: ToolApprovalMetadata) {
    return approvalCallOptions(
      metadata,
      decideUntrustedExit(cleanChatInput(metadata)),
      undefined,
      (metadata.reachesOut ?? 'none') as 'none' | 'network',
    );
  }

  it('raises a card, which approve runs and decline refuses', async () => {
    for (const decision of ['approve', 'decline'] as const) {
      const { service, cards } = harness(configWithPolicyRules(), 'chat-clanker-t', 10);
      const metadata = await metadataFor(COMMAND);
      expect(metadata.gateKind).toBe('denyList');
      const pending = service.request(
        'shell',
        metadata.detail ?? '',
        true,
        'chat-clanker-t',
        undefined,
        optionsFor(metadata),
      );
      const card = cards()[0];
      if (card?.type !== 'confirmRequest')
        throw new Error(`${decision}: the push raised no card in a Clanker chat with a timeout`);
      expect(card.isDangerous).toBe(true);
      expect(card.detail).toContain(`Matched rule: ${PUSH_RULE}`);
      service.resolve(card.id, decision, 'webview');
      await expect(pending).resolves.toBe(decision === 'approve' ? 'approved' : 'declined');
    }
  });

  it('times out at the configured minutes, and a second identical push is carried with no new card', async () => {
    const { service, cards } = harness(configWithPolicyRules(), 'chat-clanker-t', 10);
    const metadata = await metadataFor(COMMAND);
    const options = optionsFor(metadata);
    vi.useFakeTimers();
    try {
      const first = service.request(
        'shell',
        metadata.detail ?? '',
        true,
        'chat-clanker-t',
        undefined,
        options,
      );
      expect(cards()).toHaveLength(1);
      vi.advanceTimersByTime(10 * 60_000);
      await expect(first).resolves.toEqual({
        kind: 'timeout',
        minutes: 10,
        detail: metadata.detail ?? '',
      });
      // The same turn: the unanswered card already silenced this approval, so the
      // retry gets the carried result and no second card is shown.
      const second = service.request(
        'shell',
        metadata.detail ?? '',
        true,
        'chat-clanker-t',
        undefined,
        options,
      );
      await expect(second).resolves.toEqual({
        kind: 'timeout',
        minutes: 10,
        carried: true,
        detail: metadata.detail ?? '',
      });
      expect(cards()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * `docs/plans/2026-12-17-git-stash-guard.md`: a stash that takes the working tree off
 * disk is refused in a Clanker chat at ANY card timeout, because its alternative is an
 * action the chat takes itself — a card there would only stall the lane's turn, and a
 * card that times out ends it. The push beside it keeps the old behaviour: its answer
 * is a click, so with a timeout configured the call reaches the owner's card, and with
 * none it refuses with the wording pinned word for word below.
 */
describe('a take-off-disk git stash refuses in a Clanker chat at any timeout', () => {
  function optionsFor(metadata: ToolApprovalMetadata) {
    return approvalCallOptions(
      metadata,
      decideUntrustedExit(cleanChatInput(metadata)),
      undefined,
      (metadata.reachesOut ?? 'none') as 'none' | 'network',
    );
  }

  async function call(command: string, chat: string | undefined, timeoutMinutes?: number) {
    const { service, cards, autoGates } = harness(configWithPolicyRules(), chat, timeoutMinutes);
    const metadata = await metadataFor(command);
    const outcome = await service
      .request(
        'shell',
        metadata.detail ?? '',
        true,
        chat ?? 'chat-owner',
        undefined,
        optionsFor(metadata),
      )
      .then(() => 'approved' as const)
      .catch((err: Error) => err);
    return { metadata, outcome, cards: cards(), autoGates };
  }

  it.each([
    'git stash',
    'git stash push',
    'git stash push -m x -- a.ts',
    'git stash -u',
    'a && git stash',
  ])('%s: refused on the spot with a configured timeout, no card', async (command) => {
    const {
      metadata,
      outcome,
      cards: shown,
      autoGates,
    } = await call(command, 'chat-clanker-stash', 5);
    expect(metadata.gateKind).toBe('denyList');
    expect(metadata.denyRule).toBe(STASH_RULE);
    expect(metadata.clankerRefuse).toBe(true);
    expect(metadata.clankerRefuseAlways).toBe(true);
    expect(outcome).toBeInstanceOf(Error);
    const refusal = outcome as Error;
    expect(refusal.name).toBe('ClankerDenyListRefusal');
    expect(refusal.message).toContain(STASH_RULE);
    // The alternative travels verbatim, and the message claims nothing about a
    // timeout or about who is at the card.
    expect(refusal.message).toContain('git commit -m <msg> -- <your files>');
    expect(refusal.message).not.toContain('No card timeout is configured');
    expect(refusal.message).not.toContain('nobody at its card');
    expect(shown).toHaveLength(0);
    expect(autoGates).toEqual([]);
  });

  it('with Clanker off the same command raises the ordinary deny-list card', async () => {
    const { service, cards } = harness(configWithPolicyRules(), undefined, 5);
    const metadata = await metadataFor('git stash push');
    expect(metadata.clankerRefuseAlways).toBe(true);
    const pending = service.request(
      'shell',
      metadata.detail ?? '',
      true,
      'chat-owner',
      undefined,
      optionsFor(metadata),
    );
    const card = cards()[0];
    if (card?.type !== 'confirmRequest') throw new Error('the stash raised no card');
    expect(card.isDangerous).toBe(true);
    expect(card.detail).toContain(`Matched rule: ${STASH_RULE}`);
    service.resolve(card.id, 'approve', 'webview');
    await expect(pending).resolves.toBe('approved');
  });

  it('keeps the push no-timeout refusal word for word', async () => {
    const { outcome } = await call('git push', 'chat-clanker-push');
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe(
      'Clanker: "shell" was not run: git push sends commits to the remote. Use this ' +
        'instead: Ask the owner in your final reply and let them push; a lane or a Clanker ' +
        'chat never pushes for itself, its supervisor pushes. To show what would go: git log ' +
        '--oneline @{u}..HEAD. No approval card was raised: a Clanker chat has nobody at its ' +
        'card. No card timeout is configured, so a card would wait forever: set ' +
        '`permissions.approval_timeout_minutes` (10 on new installs) to raise an owner card ' +
        'for this call instead. Report this step as not done in your final reply rather than ' +
        'retrying it.',
    );
  });
});

describe('an unattended run is refused at the push gate', () => {
  it.each(PUSH_COMMANDS)(
    '%s: refused even with its own program on the job allow list',
    async (command) => {
      const { service, cards } = harness(
        configWithPolicyRules(['net:prog:git-push', 'tool:shell']),
        undefined,
      );
      const metadata = await metadataFor(command);
      const marker = unattendedConversations.mark('job-push', {
        jobId: 'push-test',
        jobName: 'Nightly',
      });
      try {
        const message = await service
          .request(
            'shell',
            metadata.detail ?? '',
            true,
            'job-push',
            undefined,
            approvalCallOptions(
              metadata,
              decideUntrustedExit(cleanChatInput(metadata)),
              undefined,
              (metadata.reachesOut ?? 'none') as 'none' | 'network',
            ),
          )
          .then(() => 'approved')
          .catch((err: Error) => err.message);
        expect(message, command).toContain('unattended');
        expect(message, command).toContain('Use this instead');
        expect(message, command).toContain('supervisor');
        expect(cards(), command).toHaveLength(0);
      } finally {
        marker.dispose();
      }
    },
  );
});

describe('the deny list keeps the push gate it promised', () => {
  it('marks the push rule dangerous with the deny-list gate kind', () => {
    const rule = getBuiltinDenyList().find((candidate) => candidate.description === PUSH_RULE);
    expect(rule?.class).toBe('dangerous');
    expect(rule?.gateKind).toBe('denyList');
  });
});
