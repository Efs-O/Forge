import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitDiscoveryError } from '../../src/tools/gitDiscovery';
import { chooseWriteEol } from '../../src/tools/writeEol';
import { getLogger } from '../../src/util/logger';

const gitRepo = vi.hoisted(() => ({
  getRepo: vi.fn(),
  repoRelative: vi.fn(() => 'file.ts'),
  runGit: vi.fn(async () => ''),
}));

vi.mock('../../src/tools/gitRepo', () => gitRepo);

describe('chooseWriteEol error reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gitRepo.getRepo.mockResolvedValue({ root: '/workspace' });
    gitRepo.runGit.mockResolvedValue('');
  });

  it('silently uses the default when Git discovery finds no repository', async () => {
    gitRepo.getRepo.mockRejectedValue(new GitDiscoveryError('not-a-repository', 'no repository'));
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    await expect(chooseWriteEol('/workspace/file.ts', undefined)).resolves.toEqual({
      eol: '\n',
      reason: 'default LF',
    });
    expect(warning).not.toHaveBeenCalled();
  });

  it('warns with the file path when Git discovery fails unexpectedly', async () => {
    gitRepo.getRepo.mockRejectedValue(
      Object.assign(new Error('access denied'), { code: 'EACCES' }),
    );
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    await expect(chooseWriteEol('/workspace/file.ts', undefined)).resolves.toEqual({
      eol: '\n',
      reason: 'default LF',
    });
    expect(warning).toHaveBeenCalledWith(
      '[writeEol] Git EOL lookup failed for /workspace/file.ts: access denied (EACCES)',
    );
  });

  it('warns when git check-attr fails unexpectedly', async () => {
    gitRepo.runGit.mockRejectedValue(new Error('attribute command failed'));
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    await expect(chooseWriteEol('/workspace/file.ts', undefined)).resolves.toEqual({
      eol: '\n',
      reason: 'default LF',
    });
    expect(warning).toHaveBeenCalledWith(
      '[writeEol] Git EOL lookup failed for /workspace/file.ts: attribute command failed',
    );
  });
});
