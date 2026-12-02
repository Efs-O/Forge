import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { TemplateEngine } from '../../src/llm/TemplateEngine';

const engine = new TemplateEngine(path.resolve('config/templates/builtin'));
const environment = (prompt: string): string =>
  prompt.match(/<environment>[\s\S]*?<\/environment>/u)?.[0] ?? '';

describe('work-folder system prompt', () => {
  it('renders the exact worktree boundary line and keeps the ordinary environment unchanged', () => {
    const ordinary = engine.render('execute', {
      workspaceRoot: 'C:/window',
      workspaceIsProjectRoot: 'true',
    });
    expect(environment(ordinary)).toBe(
      '<environment>\nWorkspace root: C:/window\n' +
        'It is the project root: every `path`, `cwd`, `include` and `find_files` `pattern` resolves from it.\n' +
        '</environment>',
    );

    const workFolder = 'C:/repo-worktree';
    const windowRoot = 'C:/repo';
    const scoped = engine.render('execute', {
      workspaceRoot: workFolder,
      workspaceIsProjectRoot: 'true',
      workFolder,
      windowRoot,
    });
    expect(scoped).toContain(
      `This chat works in the git worktree ${workFolder}. The window's folder ${windowRoot} belongs to another agent: do not write there. Use grep_search/find_files and tsc/eslint through shell; code-intelligence tools are not available here.`,
    );
  });
});
