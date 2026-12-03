import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { CLIENT_SCRIPT } from '../../src/agentMesh/bus/busContent';
import { TEST_BASH } from '../support/bash';

describe.skipIf(!TEST_BASH)('forge.sh board identity boundary', () => {
  it('refuses a sender name outside the four supported CLI agents', () => {
    const result = spawnSync(TEST_BASH!, ['-s', 'board', 'post', 'foo'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env: { ...process.env },
    });
    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      'forge.sh: board needs <me> to be claude, codex, copilot or antigravity',
    );
  });

  it('requires the named agent session variable before sending', () => {
    const env = { ...process.env };
    delete env['CLAUDE_CODE_SESSION_ID'];
    const result = spawnSync(TEST_BASH!, ['-s', 'board', 'post', 'claude'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env,
    });
    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      'forge.sh: CLAUDE_CODE_SESSION_ID is not set; refusing to send as claude',
    );
  });
});
