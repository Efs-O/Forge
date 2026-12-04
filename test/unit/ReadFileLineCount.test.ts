import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('vscode', async () => ({
  workspace: {
    // await import: the factory runs before this file's own imports are initialized.
    workspaceFolders: [{ uri: { fsPath: (await import('os')).tmpdir() } }],
  },
}));

import { makeReadFileTool } from '../../src/tools/readFileTool';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-readlines-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = async (args: Record<string, unknown>) =>
  makeReadFileTool().handler(args, { signal: new AbortController().signal } as never);

// ESLint max-lines and `wc -l` both count a newline-terminated 500-line file as
// 500. read_file used to number an empty line 501 after it, and Qwen split
// files the lint gate had already accepted.
describe('read_file line count', () => {
  it('declares only file_path, offset, limit and pages, and requires file_path', () => {
    const parameters = makeReadFileTool().definition.function.parameters!;
    expect(Object.keys(parameters.properties!)).toEqual(['file_path', 'offset', 'limit', 'pages']);
    expect(parameters.required).toEqual(['file_path']);
    const properties = parameters.properties;
    if (
      typeof properties !== 'object' ||
      properties === null ||
      !('offset' in properties) ||
      !('limit' in properties)
    )
      throw new Error('Expected line range properties');
    expect(properties.offset).toMatchObject({
      description: expect.stringContaining('first line number'),
    });
    expect(properties.limit).toMatchObject({ description: expect.stringContaining('line count') });
  });

  it('names the required field and a minimal call when it was not supplied', async () => {
    await expect(read({})).rejects.toThrow(
      'read_file: file_path is required; minimal valid call: {"file_path":"src/a.ts"}.',
    );
  });

  it('names an unknown field and the arguments it does take', async () => {
    await expect(read({ paths: ['a.ts'] })).rejects.toThrow(
      'paths is not a read_file field; the only arguments are file_path, offset (first line number) and limit (line count).',
    );
  });

  it('does not number a phantom line after the final newline', async () => {
    const target = path.join(dir, 'three.ts');
    fs.writeFileSync(target, 'a\nb\nc\n');
    expect(await read({ file_path: target })).toBe('1|a\n2|b\n3|c');
  });

  it('counts a file without a final newline the same way', async () => {
    const target = path.join(dir, 'open.ts');
    fs.writeFileSync(target, 'a\nb\nc');
    expect(await read({ file_path: target })).toBe('1|a\n2|b\n3|c');
  });

  it('answers a past-the-end read with the file length instead of an error', async () => {
    const target = path.join(dir, 'three.ts');
    fs.writeFileSync(target, 'a\nb\nc\n');
    // Lab T32/T33 (2026-11-09): `(3 lines)` read like a chunk boundary to models resuming a
    // chunked read; then the owner's prevention pass (10:47) made the resume shape succeed with
    // the one fact it needed — the length — instead of spending a round on a refusal.
    await expect(read({ file_path: target, offset: 4 })).resolves.toBe(
      'read_file: the file has 3 line(s), so there is nothing to read from line 4 on. You have ' +
        'reached the end.',
    );
  });

  it('refuses an oversized text file before reading it', async () => {
    const target = path.join(dir, 'large.txt');
    const fd = fs.openSync(target, 'w');
    fs.ftruncateSync(fd, 5);
    fs.closeSync(fd);

    await expect(
      makeReadFileTool({ maxTextFileBytes: 4 }).handler(
        { file_path: target, offset: 1, limit: 1 },
        { signal: new AbortController().signal } as never,
      ),
    ).rejects.toThrow(/Use the shell \(rg, or a byte range\)/);
  });

  it.each([
    ['quoted offset', { file_path: 'three.ts', offset: '9000' }],
    ['quoted limit', { file_path: 'three.ts', limit: '2' }],
    ['zero offset', { file_path: 'three.ts', offset: 0 }],
    ['fractional limit', { file_path: 'three.ts', limit: 2.5 }],
  ])('rejects an invalid %s', async (_label, args) => {
    const key = 'offset' in args ? 'offset' : 'limit';
    await expect(read(args)).rejects.toThrow(
      `read_file: ${key} must be a positive integer; send a number without quotes, e.g. 12.`,
    );
  });

  // The 50 MiB limit stays. What was wrong was the advice: `rg` and a byte
  // byte range read text, and an Office document is a ZIP of deflated XML
  // parts while a PDF is compressed streams, so neither route gave anything
  // readable for those files — and view_image has its own 10 MiB PDF limit.
  // The ZIP routes also pin WHICH shell can run them: `unzip` is on the path in
  // Git Bash and not in the pwsh the shell tool defaults to on Windows, so an
  // advice that names only the command sends the agent to find that out.
  it.each([
    ['text file', 'large.txt', /Use the shell \(rg, or a byte range\)/],
    ['DOCX', 'large.docx', /unzip -p .* word\/document\.xml.*shell: "bash"/],
    ['XLSX', 'large.xlsx', /unzip -p .* xl\/workbook\.xml.*shell: "bash"/],
    ['PPTX', 'large.pptx', /unzip -p .* ppt\/slides\/slide1\.xml.*shell: "bash"/],
    ['PDF', 'large.pdf', /split it with the shell first .*view_image with pages/],
    ['older Office format', 'large.doc', /Save it as \.docx, \.xlsx or \.pptx/],
  ])('refuses an oversized %s with a route that works on it', async (_label, name, route) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, Buffer.alloc(5));
    const tool = makeReadFileTool({ maxTextFileBytes: 4 });
    await expect(tool.handler({ file_path: target })).rejects.toThrow(route);
    await expect(tool.handler({ file_path: target })).rejects.toThrow(
      /is 5 bytes, over the 4-byte limit/,
    );
  });

  it('does not send a large Office document to grep_search', async () => {
    const target = path.join(dir, 'bigdeck.pptx');
    fs.writeFileSync(target, Buffer.alloc(5));
    const message = String(
      await makeReadFileTool({ maxTextFileBytes: 4 })
        .handler({ file_path: target })
        .catch((error: unknown) => (error as Error).message),
    );
    expect(message).toMatch(/unzip -p/);
    expect(message).toMatch(/shell: "bash"/);
    expect(message).not.toMatch(/grep_search/);
  });

  it('refuses pages for a text file, naming the formats that take them', async () => {
    const target = path.join(dir, 'plain.txt');
    fs.writeFileSync(target, 'text');
    await expect(read({ file_path: target, pages: '1' })).rejects.toThrow(
      'pages is available for PDF, PPTX, and XLSX documents only',
    );
  });
});
