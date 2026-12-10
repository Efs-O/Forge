import { describe, expect, it, vi } from 'vitest';
import { makeGitBlameTool } from '../../src/tools/gitReadTools';
import { makeGitReadTool } from '../../src/tools/gitReadTool';

const { run, resolve, PORCELAIN, COMPACT } = vi.hoisted(() => {
  // One `--line-porcelain` block for one source line, the shape git answers with;
  // `git_read blame` compacts it to one line unless the caller asks for the block.
  const PORCELAIN = [
    'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0 15 15 1',
    'author Tester Person',
    'author-mail <t@example.invalid>',
    'author-time 1767354300',
    'author-tz +0200',
    'committer Tester Person',
    'committer-mail <t@example.invalid>',
    'committer-time 1767354300',
    'committer-tz +0200',
    'summary fixture commit',
    'filename file with spaces.ts',
    '\tcode line fifteen',
  ].join('\n');
  return {
    run: vi.fn(async () => PORCELAIN),
    resolve: vi.fn(async () => ({
      repo: { root: '/selected/repo' },
      paths: ['/selected/repo/file with spaces.ts'],
    })),
    PORCELAIN,
    COMPACT: 'a1b2c3d4 Tester Person 2026-01-02 15: code line fifteen',
  };
});
vi.mock('../../src/tools/gitRepo', () => ({
  runGit: run,
  resolveGitRequest: resolve,
  repoRelative: () => 'file with spaces.ts',
}));

describe('git_read blame ranges', () => {
  it('advertises positive, 1-based bounds on both public and internal schemas', () => {
    for (const tool of [makeGitBlameTool(), makeGitReadTool()]) {
      const props = tool.definition.function.parameters.properties;
      if (
        typeof props !== 'object' ||
        props === null ||
        !('start_line' in props) ||
        !('end_line' in props)
      )
        throw new Error('Expected line range schema');
      expect(props.start_line).toMatchObject({ type: 'integer', minimum: 1 });
      expect(props.end_line).toMatchObject({ type: 'integer', minimum: 1 });
    }
  });

  it.each([
    [{ start_line: 15, end_line: 20 }, ['-L', '15,20']],
    [{ end_line: 20 }, ['-L', '1,20']],
    [{ start_line: 15 }, ['-L', '15,']],
    [{}, []],
  ])('passes the inclusive range to git in the selected repository: %j', async (range, options) => {
    run.mockClear();
    expect(
      await makeGitReadTool().handler({
        operation: 'blame',
        path: 'file with spaces.ts',
        cwd: '/selected/repo',
        ...range,
      }),
    ).toBe(COMPACT);
    expect(resolve).toHaveBeenLastCalledWith('git_read', '/selected/repo', ['file with spaces.ts']);
    expect(run).toHaveBeenCalledExactlyOnceWith({ root: '/selected/repo' }, [
      'blame',
      '--line-porcelain',
      ...options,
      '--',
      'file with spaces.ts',
    ]);
  });

  it('returns the header blocks unchanged when verbose is true', async () => {
    expect(
      await makeGitReadTool().handler({
        operation: 'blame',
        path: 'file with spaces.ts',
        cwd: '/selected/repo',
        verbose: true,
      }),
    ).toBe(PORCELAIN);
  });

  it.each([
    { start_line: 0 },
    { start_line: 1.5 },
    { end_line: -1 },
    { start_line: 9, end_line: 2 },
  ])('refuses invalid ranges before starting git: %j', async (range) => {
    run.mockClear();
    await expect(makeGitBlameTool().handler({ path: 'file.ts', ...range })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});
