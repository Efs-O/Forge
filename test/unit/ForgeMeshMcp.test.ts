import { describe, expect, it } from 'vitest';
import {
  callerIdentity,
  resultText,
  stillRunningText,
  waitingFooter,
} from '../../src/agentMesh/mcp/forgeMeshMcp';

describe('Forge mesh MCP tool protocol', () => {
  it('uses the Claude process identity from its environment', () => {
    expect(callerIdentity({ CLAUDE_CODE_SESSION_ID: 'claude-session' }, {})).toMatchObject({
      kind: 'claude',
      sessionId: 'claude-session',
    });
  });

  it('uses Codex turn metadata when no Claude identity is present', () => {
    expect(callerIdentity({}, { 'x-codex-turn-metadata': { session_id: 'codex-session' } })).toMatchObject({
      kind: 'codex',
      sessionId: 'codex-session',
    });
  });

  it('pins the refusal and the next step as one complete response', () => {
    expect(resultText({
      code: 1,
      stdout: '',
      stderr: "You are not linked to a Forge chat; message Forge with say first.\nforge.sh: Forge's endpoint did not accept it (see above).",
    })).toBe('You are not linked to a Forge chat; message Forge with say first.\nNext: forge_ask target:"forge" once, which links this session to a Forge chat.');
  });

  it('pins the running exchange response', () => {
    expect(stillRunningText('exchange-1')).toBe(
      'Still running (exchange exchange-1). Call forge_check with this id.',
    );
  });

  it('puts successful stderr notices under the Waiting for you footer', () => {
    expect(waitingFooter('forge.sh: an answer is waiting for you from chat "Review".')).toBe(
      '\n\nWaiting for you:\nforge.sh: an answer is waiting for you from chat "Review".',
    );
  });
});
