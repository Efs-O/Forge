import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as atomicWrite from '../../src/util/atomicWrite';
import { makeEditFileTool } from '../../src/tools/editFileTool';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: [{ uri: { fsPath: process.cwd() } }] },
}));

const target = path.join(process.cwd(), 'test', `edit-cap-${process.pid}.txt`);

afterEach(() => fs.rmSync(target, { force: true }));

// A save Windows held (indexer, antivirus, another watcher) appends
// `delayedWriteNote`; that note is real but is not what these tests check.
const withoutDelayNote = (text: string): string =>
  text.replace(
    /\nNote: Windows blocked the save for \d+ ms \(\d+ retries\); held by [^\n]*\.$/,
    '',
  );

// One edit per call from 2026-11-27 (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`
// rule 1): `edits[]`, `path`, `old_str` and `new_str` are gone, and an old-shape
// call is refused before this handler runs (`EditFileRetiredShape.test.ts`).

describe('edit_file schema', () => {
  it('makes workspace-relative resolution independent from the shell working directory', () => {
    const parameters = makeEditFileTool().definition.function.parameters as {
      properties: { file_path: { description: string } };
    };
    expect(parameters.properties.file_path.description).toContain(
      'Shell cd/cwd does not change the file-tool root',
    );
    expect(parameters.properties.file_path.description).toContain(
      'Use an absolute path for another worktree',
    );
  });

  it('offers exactly file_path, old_string, new_string and replace_all', () => {
    const definition = makeEditFileTool().definition.function;
    const parameters = definition.parameters as {
      properties: Record<string, { type: string }>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(Object.keys(parameters.properties)).toEqual([
      'file_path',
      'old_string',
      'new_string',
      'replace_all',
    ]);
    expect(parameters.required).toEqual(['file_path', 'old_string', 'new_string']);
    expect(parameters.additionalProperties).toBe(false);
    expect(parameters.properties['replace_all']).toMatchObject({ type: 'boolean' });
    for (const retired of ['path', 'old_str', 'new_str', 'edits']) {
      expect(parameters.properties).not.toHaveProperty(retired);
    }
  });

  it('says several edits are several calls, and how to read a numbered line', () => {
    const description = makeEditFileTool().definition.function.description;
    expect(description).toContain('Several edits to one file are several calls');
    expect(description).toContain(
      'Lines print as `N|text`; copy only the text after the first `|`.',
    );
    expect(description).toContain('replace_all: true');
    expect(description).not.toContain('edits[]');
  });
});

describe('edit_file missing-file diagnosis', () => {
  it('names the absolute target, given path, workspace root, and creation tool', async () => {
    const missing = path.join(process.cwd(), `edit-missing-${process.pid}.txt`);
    await expect(
      makeEditFileTool().handler({ file_path: missing, old_string: 'before', new_string: 'after' }),
    ).rejects.toThrow(
      `edit_file: no file at ${missing} (the path "${missing}" resolved against the workspace root ${process.cwd()}). edit_file changes an existing file only: to create it, use write_file; to look for it, search with the shell (rg --files), or load_tool_group "files" for find_files.`,
    );
  });

  it('keeps the existing message for a non-ENOENT read error', async () => {
    const directory = fs.mkdtempSync(path.join(process.cwd(), '.forge-edit-read-error-'));
    try {
      await expect(
        makeEditFileTool().handler({
          file_path: directory,
          old_string: 'before',
          new_string: 'after',
        }),
      ).rejects.toThrow('edit_file: cannot read file —');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('edit_file cancellable save', () => {
  it('passes the turn AbortSignal to writeFileAtomic', async () => {
    fs.writeFileSync(target, 'before');
    const controller = new AbortController();
    const write = vi.spyOn(atomicWrite, 'writeFileAtomic').mockResolvedValue();
    try {
      await makeEditFileTool().handler(
        { file_path: target, old_string: 'before', new_string: 'after' },
        { beforeMutate: () => undefined, abortSignal: controller.signal },
      );

      expect(write).toHaveBeenCalledWith(
        target,
        'after',
        expect.objectContaining({
          signal: controller.signal,
          expected: expect.any(Object),
          retryBudgetMs: atomicWrite.ASYNC_RENAME_BUDGET_MS,
        }),
      );
    } finally {
      write.mockRestore();
    }
  });
});

describe('edit_file miss and indent shift', () => {
  it('writes nothing and says so when the text is not there', async () => {
    fs.writeFileSync(target, 'alpha\n');
    await expect(
      makeEditFileTool().handler({ file_path: target, old_string: 'omega', new_string: 'X' }),
    ).rejects.toThrow('edit_file: old_string not found in file');
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha\n');
  });

  it('refuses a call whose old_string or new_string is missing', async () => {
    fs.writeFileSync(target, 'before');
    await expect(
      makeEditFileTool().handler({ file_path: target, old_string: 'before' }),
    ).rejects.toThrow('old_string and new_string must both be strings');
    expect(fs.readFileSync(target, 'utf8')).toBe('before');
  });

  it('applies the 4-spaces-for-2 case and says the indentation was adjusted', async () => {
    fs.writeFileSync(target, 'function f() {\n  r.duckT = 0;\n}\n');
    const result = String(
      await makeEditFileTool().handler({
        file_path: target,
        old_string: '    r.duckT = 0;',
        new_string: '    r.duckT = 1;',
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('function f() {\n  r.duckT = 1;\n}\n');
    expect(withoutDelayNote(result)).toBe(
      `Replaced in ${target} (indentation adjusted by -2 at line 2)`,
    );
  });
});

describe('edit_file line-join warning', () => {
  it('warns when a replacement drops the line break and joins two lines', async () => {
    fs.writeFileSync(target, 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const result = String(
      await makeEditFileTool().handler({
        file_path: target,
        old_string: 'const a = 1;\n',
        new_string: 'const a = 10;',
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('const a = 10;const b = 2;\nconst c = 3;\n');
    expect(result).toContain('two lines are now one (line 1)');
  });

  it('stays quiet for whole-line deletions and line-preserving edits, CRLF included', async () => {
    fs.writeFileSync(target, 'one\r\ntwo\r\nthree\r\n');
    const tool = makeEditFileTool();
    const deleted = String(
      await tool.handler({ file_path: target, old_string: 'two\n', new_string: '' }),
    );
    const kept = String(
      await tool.handler({ file_path: target, old_string: 'one\n', new_string: 'ONE\n' }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('ONE\r\nthree\r\n');
    expect(deleted).not.toContain('Warning');
    expect(kept).not.toContain('Warning');
  });
});

describe('edit_file replace_all', () => {
  const tool = makeEditFileTool();

  it('replaces every occurrence and says how many it replaced', async () => {
    fs.writeFileSync(target, 'alpha\nbeta\nalpha\nbeta\nalpha\n');
    const result = String(
      await tool.handler({
        file_path: target,
        old_string: 'alpha',
        new_string: 'A',
        replace_all: true,
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('A\nbeta\nA\nbeta\nA\n');
    expect(withoutDelayNote(result)).toBe(`Replaced 3 occurrences in ${target}`);
  });

  // The mistake the default used to write straight through: a file that holds
  // three copies of the anchor reads as one edit, the next round builds its
  // anchor from a file that no longer matches what the model thinks it wrote,
  // and the old result named the copies only after the bytes had landed.
  // Claude Code's Edit refuses a non-unique match, so this refuses too.
  it('refuses a repeated old_string by default and writes nothing', async () => {
    fs.writeFileSync(target, 'alpha\nbeta\nalpha\nbeta\nalpha\n');
    await expect(
      tool.handler({ file_path: target, old_string: 'alpha', new_string: 'A' }),
    ).rejects.toThrow('so the edit is ambiguous and nothing was written');
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha\nbeta\nalpha\nbeta\nalpha\n');
  });

  // The refusal has to be readable, not just present: the line of each copy is
  // how the model tells which block it meant, so the whole sentence is pinned.
  it('names the line of every copy in the refusal, byte for byte', async () => {
    fs.writeFileSync(target, 'alpha\nbeta\nalpha\nbeta\nalpha\n');
    const message = await tool
      .handler({ file_path: target, old_string: 'alpha', new_string: 'A' })
      .then(
        () => '',
        (error: unknown) => String((error as Error).message),
      );
    expect(message).toBe(
      `edit_file: old_string appears 3 times in ${target} (lines 1, 3, 5), so the edit is ` +
        'ambiguous and nothing was written. Add surrounding lines to old_string until it ' +
        'matches once, or set replace_all: true to replace every copy.',
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha\nbeta\nalpha\nbeta\nalpha\n');
  });

  // The recovery the refusal points at, on the same file: widening the anchor is
  // one option, `replace_all` the other, and the second has to take every copy.
  it('takes all three copies of that file once replace_all is set', async () => {
    fs.writeFileSync(target, 'alpha\nbeta\nalpha\nbeta\nalpha\n');
    await expect(
      tool.handler({ file_path: target, old_string: 'alpha', new_string: 'A' }),
    ).rejects.toThrow('old_string appears 3 times');
    const result = String(
      await tool.handler({
        file_path: target,
        old_string: 'alpha',
        new_string: 'A',
        replace_all: true,
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('A\nbeta\nA\nbeta\nA\n');
    expect(withoutDelayNote(result)).toBe(`Replaced 3 occurrences in ${target}`);
  });

  // More copies than the refusal can usefully list: the count stays the true
  // one, the line list stops at 10, and the ellipsis says it stopped.
  it('lists 10 copy lines and an ellipsis for 12 copies', async () => {
    const content = 'alpha\nx\n'.repeat(12);
    fs.writeFileSync(target, content);
    const message = await tool
      .handler({ file_path: target, old_string: 'alpha', new_string: 'A' })
      .then(
        () => '',
        (error: unknown) => String((error as Error).message),
      );
    expect(message).toContain('old_string appears 12 times');
    expect(message).toContain('(lines 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, …),');
    expect(message).not.toContain('19, 21');
    expect(fs.readFileSync(target, 'utf8')).toBe(content);
  });

  it('says nothing extra when replace_all had only one occurrence to take', async () => {
    fs.writeFileSync(target, 'one\ntwo\n');
    const result = String(
      await tool.handler({
        file_path: target,
        old_string: 'one',
        new_string: 'ONE',
        replace_all: true,
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('ONE\ntwo\n');
    expect(withoutDelayNote(result)).toBe(`Replaced in ${target}`);
  });

  it('still refuses when replace_all finds nothing at all', async () => {
    fs.writeFileSync(target, 'alpha\n');
    await expect(
      tool.handler({
        file_path: target,
        old_string: 'omega',
        new_string: 'X',
        replace_all: true,
      }),
    ).rejects.toThrow('old_string not found in file');
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha\n');
  });

  it('takes every copy of a CRLF file without changing any other line ending', async () => {
    fs.writeFileSync(target, 'alpha\r\nbeta\r\nalpha\r\nbeta\r\n');
    await tool.handler({
      file_path: target,
      old_string: 'alpha',
      new_string: 'A',
      replace_all: true,
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('A\r\nbeta\r\nA\r\nbeta\r\n');
  });

  // A replace_all that drops a line break joins a line at every seam, and each
  // one has to be named: the offsets of the later seams moved by the earlier
  // replacements, so a line number taken from the original text would have
  // pointed at the wrong line.
  it('names every seam a replace_all joined', async () => {
    fs.writeFileSync(target, 'x\ny\nx\ny\n');
    const result = String(
      await tool.handler({
        file_path: target,
        old_string: 'x\n',
        new_string: 'X',
        replace_all: true,
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('Xy\nXy\n');
    expect(result).toContain('two lines are now one (line 1; line 2)');
  });

  // 20,000 splices of a 2 MB string is 40 GB of copying, and every seam counted
  // its line from the start of the file again. One pass now does both, so the
  // whole edit costs one scan of the file whatever the match count is.
  it('replaces 20,000 copies of a 2 MB file in one pass, writing what the splices would have', async () => {
    const content = `alpha${'x'.repeat(94)}\n`.repeat(20_000);
    expect(content.length).toBe(2_000_000);
    fs.writeFileSync(target, content);
    const started = Date.now();
    const result = String(
      await tool.handler({
        file_path: target,
        old_string: 'alpha',
        new_string: 'A',
        replace_all: true,
      }),
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toContain('Replaced 20000 occurrences in');
    expect(fs.readFileSync(target, 'utf8')).toBe(content.split('alpha').join('A'));
  });

  it('stops a long replace_all when the call is cancelled, before anything is written', async () => {
    const content = 'alpha\n'.repeat(2_500);
    fs.writeFileSync(target, content);
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool.handler(
        { file_path: target, old_string: 'alpha', new_string: 'A', replace_all: true },
        { beforeMutate: () => undefined, abortSignal: controller.signal },
      ),
    ).rejects.toThrow(/cancelled during a long replace_all, before anything was written/);
    expect(fs.readFileSync(target, 'utf8')).toBe(content);
  });

  // The writer checks cancellation before it creates a temporary file, including
  // when edit calculation was short enough not to observe the signal itself.
  it('does not write a short replace_all under an already-cancelled signal', async () => {
    fs.writeFileSync(target, 'alpha\nalpha\n');
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool.handler(
        { file_path: target, old_string: 'alpha', new_string: 'A', replace_all: true },
        { beforeMutate: () => undefined, abortSignal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha\nalpha\n');
  });

  it('numbers the seams a replace_all joined after earlier replacements moved the offsets', async () => {
    fs.writeFileSync(target, 'aa\nb\naa\nb\n');
    const result = String(
      await tool.handler({
        file_path: target,
        old_string: 'aa\n',
        new_string: 'A',
        replace_all: true,
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('Ab\nAb\n');
    expect(result).toContain('two lines are now one (line 1; line 2)');
  });

  it('numbers a seam on the last line, and stays quiet when the seam is the end of the file', async () => {
    fs.writeFileSync(target, 'a\nx\nb\n');
    const middle = String(
      await tool.handler({ file_path: target, old_string: 'x\n', new_string: 'X' }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('a\nXb\n');
    expect(middle).toContain('two lines are now one (line 2)');
    fs.writeFileSync(target, 'a\nb\nx\n');
    const last = String(
      await tool.handler({ file_path: target, old_string: 'x\n', new_string: 'X' }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('a\nb\nX');
    expect(last).not.toContain('Warning');
  });

  it('numbers seams in a CRLF file by the lines the finished file has', async () => {
    fs.writeFileSync(target, 'x\r\ny\r\nx\r\ny\r\n');
    const result = String(
      await tool.handler({
        file_path: target,
        old_string: 'x\n',
        new_string: 'X',
        replace_all: true,
      }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('Xy\r\nXy\r\n');
    expect(result).toContain('two lines are now one (line 1; line 2)');
  });

  // `new_string` containing `old_string` was the case the copies-remaining count
  // had to get right, because one of the copies sat inside the text just
  // written. There is nothing left to count: three copies refuse the call
  // before any text is built.
  it('refuses before building when new_string would carry old_string back in', async () => {
    fs.writeFileSync(target, 'alpha\nalpha\nalpha\n');
    await expect(
      tool.handler({ file_path: target, old_string: 'alpha', new_string: 'alpha-beta' }),
    ).rejects.toThrow('old_string appears 3 times');
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha\nalpha\nalpha\n');
  });

  // The one match that is not a copy: an empty old_string is a zero-length match
  // at offset 0, so it inserts, and the ambiguity refusal must not fire on it.
  it('still inserts at the start of the file for an empty old_string', async () => {
    fs.writeFileSync(target, 'body\n');
    const result = String(
      await tool.handler({ file_path: target, old_string: '', new_string: 'head\n' }),
    );
    expect(fs.readFileSync(target, 'utf8')).toBe('head\nbody\n');
    expect(withoutDelayNote(result)).toBe(`Replaced in ${target}`);
  });

  it('refuses a replace_all that is not a boolean, naming what arrived', async () => {
    fs.writeFileSync(target, 'alpha\n');
    await expect(
      tool.handler({ file_path: target, old_string: 'alpha', new_string: 'A', replace_all: 'yes' }),
    ).rejects.toThrow('replace_all must be true or false, not "yes"');
    expect(fs.readFileSync(target, 'utf8')).toBe('alpha\n');
  });
});
