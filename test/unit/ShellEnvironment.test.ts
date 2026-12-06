/**
 * `shellEnvironment` tells each child how its call runs: the kill timer as
 * `FORGE_SHELL_TIMEOUT_MS` and a detached run as `FORGE_SHELL_BACKGROUND=1`.
 * The CI-hold wait reads both, so a key set on the wrong path would make a
 * hold either run detached or die at the shell's default timeout.
 */
import { describe, expect, it } from 'vitest';
import { shellEnvironment } from '../../src/tools/shellToolRun';

function environmentFor(extra: { timeoutMs?: number; background?: boolean }) {
  return shellEnvironment({
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    gitBash: () => undefined,
    conversationId: 'conv-1',
    ...extra,
  });
}

describe('shellEnvironment: how the call runs', () => {
  it('a foreground call with a timeout names the timeout and no background flag', () => {
    const env = environmentFor({ timeoutMs: 600_000, background: false });
    expect(env['FORGE_SHELL_TIMEOUT_MS']).toBe('600000');
    expect(Object.prototype.hasOwnProperty.call(env, 'FORGE_SHELL_BACKGROUND')).toBe(false);
  });

  it('a background call with no timeout sets the background flag and no timeout', () => {
    const env = environmentFor({ background: true });
    expect(env['FORGE_SHELL_BACKGROUND']).toBe('1');
    expect(Object.prototype.hasOwnProperty.call(env, 'FORGE_SHELL_TIMEOUT_MS')).toBe(false);
  });

  it('drops the markers an outer Forge shell left in the inherited environment', () => {
    const env = shellEnvironment({
      env: { PATH: '/usr/bin', FORGE_SHELL_BACKGROUND: '1', FORGE_SHELL_TIMEOUT_MS: '5000' },
      platform: 'linux',
      gitBash: () => undefined,
      conversationId: 'conv-1',
      timeoutMs: 600_000,
      background: false,
    });
    expect(Object.prototype.hasOwnProperty.call(env, 'FORGE_SHELL_BACKGROUND')).toBe(false);
    expect(env['FORGE_SHELL_TIMEOUT_MS']).toBe('600000');
  });

  it('keeps the conversation id and the git prompt switch unchanged', () => {
    const env = environmentFor({ timeoutMs: 120_000, background: false });
    expect(env['FORGE_CONVERSATION_ID']).toBe('conv-1');
    expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
  });
});
