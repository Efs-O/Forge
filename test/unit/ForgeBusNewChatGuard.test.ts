/**
 * C4 of `docs/plans/AGENT_HANDOFF_SIMPLIFY_PLAN.md`: a Forge chat opens a worker
 * with `message_chat action:new`, which carries the chat's Clanker rule. The agent
 * bus's `forge.sh say … --new` arms Clanker for every chat it opens
 * (`agentBusSubmission.ts:272`) and the bus cannot tell whose shell it is running,
 * so the shell refuses that path and the outside agents keep it.
 *
 * The match is whole-token, exactly as CLAUDE.md requires of a guard pattern: a
 * quoted argument that merely contains the words is one token and passes.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { classifyShellCommand } from '../../src/tools/shellPolicy';
import { makeShellTool } from '../../src/tools/shellTool';
import { classifyGateRefusal } from '../../src/sidebar/gateEventLog';

/** The plan's C4 sentence, verbatim. */
const C4_REFUSAL =
  'A Forge chat opens a new chat with message_chat (action: "new"), which keeps this chat\'s ' +
  'Clanker setting. forge.sh say --new is for agents outside Forge.';

const DOCS_WITH_THE_NOTE = [
  'src/agentMesh/bus/forge.sh',
  'src/agentMesh/bus/busContent.ts',
  'resources/agent-skills/forge-agent-bus/SKILL.md',
  // Not `CLAUDE.md`: since 2026-12-03 it points agents at the skill above for the
  // bus verbs instead of carrying its own copy of them.
  'AI_SETUP.md',
];

function classify(command: string) {
  return classifyShellCommand(command, 'bash', { platform: 'win32' });
}

describe('the shell refuses the bus path for opening a chat', () => {
  it('refuses forge.sh say with --new, whole-token', () => {
    for (const command of [
      'forge.sh say claude --new',
      '"/c/Users/some one/.forge/agent-bus/forge.sh" say claude --new --model x',
      'forge.sh say claude --new file.txt',
    ]) {
      const classified = classify(command);
      expect(classified.classification, command).toBe('refused');
      expect(classified.rule?.description, command).toBe('forge.sh say --new opens a chat');
      expect(classified.rule?.refusal, command).toBe(C4_REFUSAL);
      expect(classified.rule?.gateKind, command).toBe('denyList');
    }
  });

  it('leaves every other bus verb, and a command that only mentions the words, alone', () => {
    for (const command of [
      'forge.sh say claude',
      'forge.sh status claude',
      'forge.sh send claude codex',
      'forge.sh view claude --new',
      'forge.sh say claude --newest',
      'git commit -m "say --new"',
      'rg --new "say" src',
    ]) {
      expect(classify(command).rule?.refusal, command).toBeUndefined();
    }
  });

  it('reaches the model as that sentence and nothing else', async () => {
    const tool = makeShellTool({});
    // `toBe`, not `toThrow`: a prefix such as `shell: ` would pass a substring
    // match, and the plan pins the sentence whole.
    const message = await tool
      .handler({ command: 'forge.sh say claude --new' }, { beforeMutate: () => {} })
      .then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      );
    expect(message).toBe(C4_REFUSAL);
    // Clanker does not answer a deny-list stop, armed chat or not.
    const armed = await tool
      .handler(
        { command: 'forge.sh say claude --new' },
        { beforeMutate: () => {}, conversationId: 'chat-1', clankerMode: true },
      )
      .then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      );
    expect(armed).toBe(C4_REFUSAL);
  });

  it('is counted as the deny list in the gate log, not as a key wall', () => {
    expect(classifyGateRefusal(`Error: ${C4_REFUSAL}`)).toBe('deny_list');
  });

  it.each(DOCS_WITH_THE_NOTE)('says so in %s', (doc) => {
    const file = path.join(process.cwd(), doc);
    if (!fs.existsSync(file)) return;
    expect(fs.readFileSync(file, 'utf8')).toContain(
      "From a Forge chat's shell it is refused; use message_chat.",
    );
  });
});
