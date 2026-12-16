import { describe, expect, it, vi } from 'vitest';

// `shellTool` reaches the workspace folder through `vscode`, and the approval
// service builds its output channel at import. Both are mocked before the
// imports below run (`vi.mock` is hoisted), so this file needs no VS Code window.
// The workspace is this repository, so the `.forge/tmp` folder the carve-out
// reads is the real one.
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
import { approvalCallOptions } from '../../src/sidebar/approval/approvalCallOptions';
import type { ToolApprovalCallOptions } from '../../src/sidebar/approval/toolApprovalOutcome';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { ToolApprovalRefusal } from '../../src/tools/toolContract';
import { makeShellTool } from '../../src/tools/shellTool';
import { getBuiltinDenyList } from '../../src/tools/DenyList';
import { makeRestoreFileTool } from '../../src/tools/gitTools';
import { makeEditFileTool } from '../../src/tools/editFileTool';
import type { RegisteredTool, ToolApprovalMetadata } from '../../src/tools/ToolRegistry';
import { testConfig } from '../support/configFixture';

/**
 * Which deny-list stops a Clanker chat answers itself, and which stay the owner's.
 *
 * Phase 1 of `docs/plans/CLANKER_CHECKOUT_REDIRECT_PLAN.md` opened this: a Clanker
 * lane that undid eight hand-planted mutations with `git checkout -- <file>` on
 * 2026-11-17 raised eight owner cards, waiting 1.3 s to 198 s each, and that
 * rule's own alternative is `restore_file`, which snapshots every path it
 * overwrites — the card protected nothing Clanker was already allowed to do.
 *
 * Phase 2 of `docs/plans/CLANKER_GATES_AND_POLICY_SPLIT_PLAN.md` widens it to the
 * deletes, which were 64% of an evidence pass's owner cards and 6 of its 11
 * timeouts: `rm -rf`, `rm -r`, `Remove-Item -Recurse` and `rd /s` go to
 * `delete_file` (Recycle Bin plus this turn's Undo checkpoint), and so does
 * `git clean -f`, which has no committed copy to restore. Containment is the
 * condition: the redirect survives only where `delete_file` would accept the
 * target, so a path under `~/.cache` keeps the card instead of dead-ending on
 * that tool's refusal.
 *
 * Every command goes through the REAL classifier and the REAL metadata-to-options
 * seam, so a rule that loses its name, its redirect flag or its containment
 * answer fails here instead of quietly becoming a card again.
 */

const CHAT = 'clanker-redirect-chat';
const CHECKOUT_RULE = 'git checkout/restore discarding work';
/** An `extra_file_roots` folder outside the workspace. Containment is lexical, so
 *  the folder does not have to exist for the gate to answer where a path sits.
 *  Spelled without a space so it survives the shell tokenizer. */
const EXTRA_ROOT =
  process.platform === 'win32' ? 'N:/forge-extra-file-root' : '/forge-extra-file-root';

/** The whole refusal, exactly as the plan pins it. `shell` is the tool name. */
const EXACT_REFUSAL =
  'Clanker: "shell" was not run: git checkout/restore discarding work. Use this instead: ' +
  'To undo edits you made yourself, use edit_file; to put tracked paths back the way git has ' +
  'them, load_tool_group "files" and use restore_file, which takes a list of files or folders ' +
  'in one call. Forge snapshots the file first, so Undo can bring it back. ' +
  'No approval card was raised.';

const shellTool = makeShellTool({
  bashPath: '/bin/bash',
  getConfig: () => testConfig({ models: [], extra_file_roots: [EXTRA_ROOT] }),
});

async function gateApproval(
  approval: RegisteredTool['approval'],
  args: Record<string, unknown>,
): Promise<ToolApprovalMetadata | undefined> {
  if (!approval) throw new Error('tool has no approval callback');
  return await approval(args);
}

/** What the real gate raises for a command, and what the queue is handed. */
async function gateFor(command: string): Promise<{
  metadata: ToolApprovalMetadata | undefined;
  options: ToolApprovalCallOptions;
}> {
  const metadata = await gateApproval(shellTool.approval, { command });
  return { metadata, options: approvalCallOptions(metadata, { card: true }, undefined, 'none') };
}

function harness() {
  const posted: HostToWebview[] = [];
  const resolved: string[] = [];
  const sink: ToolApprovalSink = {
    requested: () => undefined,
    resolved: (event) => resolved.push(event.reason),
  };
  const service = new ToolApprovalService(
    (message) => posted.push(message),
    () => ({}) as never,
    undefined,
    () => undefined,
  );
  service.addSink(sink);
  return {
    service,
    resolved,
    cards: () =>
      posted.filter((message) => message.type === 'confirmRequest') as Extract<
        HostToWebview,
        { type: 'confirmRequest' }
      >[],
  };
}

/** Settle a gated call without a card ever being answerable. */
async function settle(
  service: ToolApprovalService,
  command: string,
  conversationId: string,
): Promise<{ error: Error | undefined; outcome: 'approved' | string }> {
  const { metadata, options } = await gateFor(command);
  return await service
    .request(
      'shell',
      metadata?.detail ?? command,
      metadata?.dangerous === true,
      conversationId,
      undefined,
      options,
    )
    .then((outcome) => ({ error: undefined, outcome: outcome as string }))
    .catch((error: Error) => ({ error, outcome: 'rejected' }));
}

/** A deny-list stop a Clanker chat answers itself: refused at once, no card. */
const REDIRECTED: Array<[string, string, readonly string[]]> = [
  ['git checkout -- src/a.ts', CHECKOUT_RULE, ['edit_file', 'restore_file']],
  ['git restore src/a.ts', CHECKOUT_RULE, ['edit_file', 'restore_file']],
  ['rm -rf build', 'recursive force delete', ['delete_file']],
  // `rm` is also PowerShell's alias for `Remove-Item`, and that rule is written
  // before `recursive rm delete`, so a plain `rm -r` is answered by it. Both
  // redirect, which is the point.
  ['rm -r build', 'recursive Remove-Item', ['delete_file']],
  ['rm --recursive build', 'recursive rm delete', ['delete_file']],
  ['Remove-Item -Recurse build', 'recursive Remove-Item', ['delete_file']],
  ['rd /s /q build', 'recursive delete', ['delete_file']],
  ['git clean -fd', 'git clean -f', ['delete_file', 'git clean -nd']],
  [`rm -rf ${EXTRA_ROOT}/build`, 'recursive force delete', ['delete_file']],
];

/** A deny-list stop that stays the owner's, in the same Clanker chat. */
const CARDED: Array<[string, string]> = [
  ['git reset --hard', 'git reset --hard'],
  ['git reset --hard HEAD~1', 'git reset --hard'],
  ['rm -rf ~/.cache/build', 'recursive force delete'],
  ['rm -rf $SCRATCH', 'recursive force delete'],
  ['git push --force', 'destructive git push'],
  ['git branch -D topic', 'git branch -D force-deletes a branch'],
  ['git stash clear', 'git stash drop/clear'],
  ['git filter-branch --prune-empty', 'git filter-branch rewrites history'],
  ['git reflog expire --expire=now --all', 'git reflog expire removes recovery history'],
  ['Invoke-Expression $script', 'PowerShell expression evaluation'],
];

describe('a Clanker chat redirects the deny-list stops whose alternative does the same job', () => {
  it('refuses the checkout with the exact wording the plan pins, and no card', async () => {
    const { service, cards } = harness();
    service.setClankerMode(CHAT, true);
    const { error } = await settle(service, 'git checkout -- src/a.ts', CHAT);
    expect(error, 'the call was refused').toBeInstanceOf(ToolApprovalRefusal);
    expect(error?.message).toBe(EXACT_REFUSAL);
    expect(cards()).toHaveLength(0);
  });

  it.each(REDIRECTED)('refuses %s (%s) at once, naming %j', async (command, rule, tools) => {
    const { service, cards, resolved } = harness();
    service.setClankerMode(CHAT, true);
    const { metadata, options } = await gateFor(command);
    expect(metadata?.denyRule, command).toBe(rule);
    expect(metadata?.clankerRedirect, command).toBe(true);
    expect(options.denyRule, command).toBe(rule);
    expect(options.clankerRedirect, command).toBe(true);
    const { error } = await settle(service, command, CHAT);
    expect(error, command).toBeInstanceOf(ToolApprovalRefusal);
    expect(error?.message, command).toContain(`was not run: ${rule}.`);
    for (const tool of tools) expect(error?.message, `${command}: ${tool}`).toContain(tool);
    expect(error?.message, command).toContain('No approval card was raised.');
    expect(cards(), command).toHaveLength(0);
    // Nothing answered it for the chat either: the refusal is the whole event.
    expect(resolved, command).toEqual([]);
  });

  it.each(CARDED)('still cards %s (%s) in the same Clanker chat', async (command, rule) => {
    const { service, cards, resolved } = harness();
    service.setClankerMode(CHAT, true);
    const { metadata, options } = await gateFor(command);
    expect(metadata?.denyRule, command).toBe(rule);
    expect(metadata?.clankerRedirect, command).not.toBe(true);
    const pending = service.request(
      'shell',
      metadata?.detail ?? command,
      metadata?.dangerous === true,
      CHAT,
      undefined,
      options,
    );
    const card = cards()[0];
    if (card?.type !== 'confirmRequest') throw new Error(`${command} raised no card`);
    expect(card.isDangerous, command).toBe(true);
    expect(card.detail, command).toContain('Matched rule:');
    expect(cards(), command).toHaveLength(1);
    expect(resolved, command).toEqual([]);
    service.cancelConversation(CHAT);
    await expect(pending).resolves.toBe('declined');
  });

  it('still cards the checkout for a chat that has Clanker off', async () => {
    const { service, cards } = harness();
    const { metadata, options } = await gateFor('git checkout -- src/a.ts');
    const pending = service.request(
      'shell',
      metadata?.detail ?? '',
      metadata?.dangerous === true,
      'attended-chat',
      undefined,
      options,
    );
    const card = cards()[0];
    if (card?.type !== 'confirmRequest') throw new Error('an attended chat raised no card');
    expect(card.detail).toContain('Matched rule:');
    service.cancelConversation('attended-chat');
    await expect(pending).resolves.toBe('declined');
  });

  it('refuses it in an unattended run exactly as before', async () => {
    const { service, cards } = harness();
    const marker = unattendedConversations.mark('job-9', { jobId: 'j9', jobName: 'Nightly' });
    service.setClankerMode('job-9', true);
    try {
      const { error } = await settle(service, 'git checkout -- src/a.ts', 'job-9');
      expect(error?.name).toBe('ToolApprovalPolicyDenied');
      expect(error?.message).toContain('unattended: dangerous tool denied by policy');
      expect(error?.message).toContain('Stop and report RESULT: failed');
      expect(cards()).toHaveLength(0);
    } finally {
      marker.dispose();
    }
  });

  it.each([['git restore --staged src/a.ts', 'not deny-listed']])(
    'still allows %s (%s) with no card',
    async (command) => {
      const { service, cards } = harness();
      service.setClankerMode(CHAT, true);
      const { metadata, options } = await gateFor(command);
      expect(options.gateKind, command).not.toBe('denyList');
      expect(options.clankerRedirect, command).toBeUndefined();
      const outcome = await service.request(
        'shell',
        metadata?.detail ?? command,
        metadata?.dangerous === true,
        CHAT,
        undefined,
        options,
      );
      expect(outcome).toBe('approved');
      expect(cards()).toHaveLength(0);
    },
  );

  it('leaves restore_file and edit_file alone under Clanker', async () => {
    const restore = await gateApproval(makeRestoreFileTool().approval, { paths: ['src/a.ts'] });
    expect(restore?.gateKind).toBeUndefined();
    const { service, cards } = harness();
    service.setClankerMode(CHAT, true);
    const outcome = await service.request(
      'restore_file',
      restore?.detail ?? '',
      restore?.dangerous === true,
      CHAT,
      undefined,
      approvalCallOptions(restore, { card: true }, undefined, 'none'),
    );
    expect(outcome).toBe('approved');
    expect(cards()).toHaveLength(0);
    // `edit_file` has no gate of its own, so nothing can card it.
    expect(makeEditFileTool().approval).toBeUndefined();
  });

  it('names the rule to the queue as a typed field, not by its card text', async () => {
    const { metadata, options } = await gateFor('git checkout -- src/a.ts');
    expect(metadata?.denyRule).toBe(CHECKOUT_RULE);
    expect(metadata?.clankerRedirect).toBe(true);
    expect(options.denyRule).toBe(CHECKOUT_RULE);
    expect(options.clankerRedirect).toBe(true);
    // A rule that does not redirect still reaches the queue with its name, so a
    // card can be answered exactly as before.
    const reset = await gateFor('git reset --hard');
    expect(reset.metadata?.denyRule).toBe('git reset --hard');
    expect(reset.options.clankerRedirect).toBeUndefined();
  });
});

describe('the deny list marks exactly the rules whose alternative does the same job', () => {
  /** Every rule allowed to redirect, and why each one is allowed. */
  const EXPECTED = new Map<string, string>([
    [CHECKOUT_RULE, 'restore_file snapshots every path it overwrites'],
    ['git clean -f', 'untracked files have no committed copy, so only the bin is safe'],
    ['recursive force delete', 'delete_file moves the path to the Recycle Bin'],
    ['recursive rm delete', 'delete_file moves the path to the Recycle Bin'],
    ['recursive Remove-Item', 'delete_file moves the path to the Recycle Bin'],
    ['recursive delete', 'delete_file moves the path to the Recycle Bin'],
  ]);

  it('marks no other rule, and every one of them names its tool', () => {
    const redirecting = getBuiltinDenyList().filter((rule) => rule.clankerRedirect === true);
    expect(redirecting.map((rule) => rule.description).sort()).toEqual([...EXPECTED.keys()].sort());
    for (const rule of redirecting) {
      const names = EXPECTED.get(rule.description) ?? '';
      // The four delete rules are target-dependent: their redirect is only a
      // candidate until `shellToolApproval.ts` proves containment, which is the
      // whole reason `keyKind` and `clankerRedirect` sit on the same rule.
      if (rule.keyKind === 'rdelete') expect(rule.keyKind, rule.description).toBe('rdelete');
      // A redirect that names no tool is a refusal the model cannot act on.
      expect(
        rule.alternative.includes('delete_file') || rule.alternative.includes('restore_file'),
        `${rule.description}: ${names}`,
      ).toBe(true);
    }
  });

  it('keeps the checkout alternative saying a folder is allowed', () => {
    const redirecting = getBuiltinDenyList().filter((rule) => rule.clankerRedirect === true);
    const checkout = redirecting.find((rule) => rule.description === CHECKOUT_RULE);
    // Refusing a bulk `git checkout -- src test webview-ui scripts docs` (1,881
    // files) named only `restore_file`, and the reader could not tell whether one
    // call could cover a tree or had to name every file.
    expect(checkout?.alternative).toBe(
      'To undo edits you made yourself, use edit_file; to put tracked paths back the ' +
        'way git has them, load_tool_group "files" and use restore_file, which takes a ' +
        'list of files or folders in one call.',
    );
  });

  it('keeps `git reset --hard` off the redirect list', () => {
    // `restore_file` restores worktree files without resetting the git index, so
    // it would answer a different question than the one the owner was asked.
    const reset = getBuiltinDenyList().find((rule) => rule.description === 'git reset --hard');
    expect(reset?.class).toBe('dangerous');
    expect(reset?.clankerRedirect).toBeUndefined();
  });
});

/** `docs/plans/APPROVAL_EASE_PLAN.md` item 3, lifecycle AC4: `git rebase` is a
 *  dangerous rule WITHOUT `gateKind`, so the deny-list K1 stop does not fire.
 *  Through the real classifier, the real metadata-to-options seam and the real
 *  queue: an attended Clanker chat answers it, an attended chat without Clanker
 *  still gets its card (keyless), an unattended run refuses it like every
 *  dangerous call, and `--continue` keeps finishing behaviour. */
describe('git rebase is a dangerous stop Clanker may answer', () => {
  it('answers a rebase in an attended Clanker chat, with no card', async () => {
    const { service, cards } = harness();
    service.setClankerMode(CHAT, true);
    const { metadata, options } = await gateFor('git rebase main');
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.gateKind).toBeUndefined();
    expect(options.clankerStop).toBeUndefined();
    const outcome = await service.request(
      'shell',
      metadata?.detail ?? '',
      true,
      CHAT,
      undefined,
      options,
    );
    expect(outcome).toBe('approved');
    expect(cards()).toHaveLength(0);
  });

  it('still cards a rebase in an attended chat with Clanker off', async () => {
    const { service, cards } = harness();
    const { metadata, options } = await gateFor('git rebase main');
    const pending = service.request(
      'shell',
      metadata?.detail ?? '',
      true,
      'attended-rebase',
      undefined,
      options,
    );
    const card = cards()[0];
    if (card?.type !== 'confirmRequest') throw new Error('an attended chat raised no card');
    expect(card.isDangerous).toBe(true);
    expect(card.detail).toContain('Matched rule: git rebase rewrites history');
    // Keyless: the queue was handed no chat-rule offer to make.
    expect(options.allowForChat).toBeUndefined();
    service.cancelConversation('attended-rebase');
    await expect(pending).resolves.toBe('declined');
  });

  it('refuses a rebase in an unattended run, like every dangerous call', async () => {
    const { service, cards } = harness();
    const marker = unattendedConversations.mark('job-rebase', { jobId: 'jr', jobName: 'Nightly' });
    try {
      const { metadata, options } = await gateFor('git rebase main');
      const error = await service
        .request('shell', metadata?.detail ?? '', true, 'job-rebase', undefined, options)
        .then(() => undefined)
        .catch((err: Error) => err);
      expect(error?.name).toBe('ToolApprovalPolicyDenied');
      expect(error?.message).toContain('unattended: dangerous tool denied by policy');
      expect(error?.message).toContain('git rebase rewrites history');
      expect(cards()).toHaveLength(0);
    } finally {
      marker.dispose();
    }
  });

  it('leaves `git rebase --continue` uncarded, as before', async () => {
    const { metadata, options } = await gateFor('git rebase --continue');
    expect(metadata?.dangerous).not.toBe(true);
    expect(metadata?.gateKind).toBeUndefined();
    expect(metadata?.denyRule).toBeUndefined();
    expect(options.clankerStop).toBeUndefined();
  });
});

/** Fix round finding 1: a `dangerous` classification takes no exit key. Before,
 *  `git rebase main && curl https://x` fell back to `net:prog:curl` — the rebase
 *  rule's old `gateKind: 'denyList'` blocked that in `denyListRule`, and with the
 *  kind gone a stored `net:prog:curl` rule would answer the whole line. Only the
 *  gate's own key (`rdelete:`, `gitpush:`, `secret:`) names everything a
 *  dangerous card gates; a `normal` call still reads the exit's program key. */
describe('a dangerous call takes no exit key', () => {
  it('gives `git rebase main && curl` no key at all', async () => {
    const { metadata } = await gateFor('git rebase main && curl https://example.com');
    expect(metadata?.dangerous).toBe(true);
    expect(metadata?.approvalKey).toBeUndefined();
  });

  it('still keys a plain `curl` call with the exit program', async () => {
    const { metadata } = await gateFor('curl https://example.com');
    expect(metadata?.dangerous).not.toBe(true);
    expect(metadata?.approvalKey).toBe('net:prog:curl');
  });
});
