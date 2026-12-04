import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBenchmarkToolHost } from '../../src/benchmark/toolHost';
import { MAX_SINGLE_WRITE_CHARS } from '../../src/tools/writeChunking';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-benchmark-tools-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('benchmark file write limits', () => {
  it('uses the shared single-write limit in schema and dispatch', async () => {
    const host = createBenchmarkToolHost(root);
    const write = host
      .definitions()
      .find((definition) => definition.function.name === 'write_file');
    const properties = write?.function.parameters.properties;
    if (typeof properties !== 'object' || properties === null || !('content' in properties))
      throw new Error('Expected write_file content schema');
    expect(properties.content).toMatchObject({
      maxLength: MAX_SINGLE_WRITE_CHARS,
    });

    const result = await host.dispatch(
      {
        id: 'write-too-large',
        type: 'function',
        function: {
          name: 'write_file',
          arguments: JSON.stringify({
            file_path: 'large.txt',
            content: 'x'.repeat(MAX_SINGLE_WRITE_CHARS + 1),
          }),
        },
      },
      new AbortController().signal,
    );
    expect(result).toContain(`content is limited to ${MAX_SINGLE_WRITE_CHARS} characters`);
  });
});

describe('benchmark read_file', () => {
  it('reads the whole file, and a range from offset for limit lines', async () => {
    fs.writeFileSync(path.join(root, 'seed.txt'), 'one\ntwo\nthree\nfour\n');
    const host = createBenchmarkToolHost(root);
    const call = (args: Record<string, unknown>) =>
      host.dispatch(
        {
          id: 'read',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      );
    expect(await call({ file_path: 'seed.txt' })).toBe('one\ntwo\nthree\nfour\n');
    expect(await call({ file_path: 'seed.txt', offset: 2, limit: 2 })).toBe('two\nthree');
  });

  it('refuses a call still written in the old shape', async () => {
    fs.writeFileSync(path.join(root, 'seed.txt'), 'one\n');
    const host = createBenchmarkToolHost(root);
    const result = await host.dispatch(
      {
        id: 'read-old',
        type: 'function',
        function: {
          name: 'read_file',
          arguments: JSON.stringify({ path: 'seed.txt', start_line: 1 }),
        },
      },
      new AbortController().signal,
    );
    expect(result).toBe(
      'Error: read_file takes file_path, offset (first line) and limit (line count); path, start_line, end_line, numbered and reads are gone. Read several files with several calls.',
    );
  });
});

describe('benchmark edit_file', () => {
  it('writes $ patterns in new_string as the literal characters they are', async () => {
    // `String.prototype.replace` interprets `$'`, `$&` and `$1` in a string
    // replacement, so a model writing `A$'B` used to get text lifted out of the
    // surrounding file instead of what it asked for.
    fs.writeFileSync(path.join(root, 'dollar.txt'), 'a X b');
    const host = createBenchmarkToolHost(root);
    const result = await host.dispatch(
      {
        id: 'edit-dollar',
        type: 'function',
        function: {
          name: 'edit_file',
          arguments: JSON.stringify({
            file_path: 'dollar.txt',
            old_string: 'X',
            new_string: "A$'B",
          }),
        },
      },
      new AbortController().signal,
    );
    expect(result).toContain('dollar.txt');
    expect(fs.readFileSync(path.join(root, 'dollar.txt'), 'utf8')).toBe("a A$'B b");
  });
});

describe('benchmark grep_search contract', () => {
  it('supports regex by default, literal searches and invalid-pattern guidance', async () => {
    fs.writeFileSync(path.join(root, 'search.ts'), 'target.heal(value); call foo(value);');
    const host = createBenchmarkToolHost(root);
    const definition = host.definitions().find((item) => item.function.name === 'grep_search');
    const properties = definition?.function.parameters.properties;
    if (typeof properties !== 'object' || properties === null || !('literal' in properties))
      throw new Error('Expected grep_search literal schema');
    expect(properties.literal).toMatchObject({
      type: 'boolean',
    });

    const call = (args: Record<string, unknown>) =>
      host.dispatch(
        {
          id: 'search',
          type: 'function',
          function: { name: 'grep_search', arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      );

    expect(await call({ query: String.raw`\.heal\(` })).toContain('target.heal(value)');
    expect(await call({ query: 'foo(', literal: true })).toContain('target.heal(value)');
    const invalid = await call({ query: '[' });
    expect(invalid).toContain('regex parse error');
    expect(invalid).toContain('literal: true');
    expect(await call({ query: 'nothing-matches' })).toContain('(ripgrep-regex search)');
    expect(await call({ query: 'nothing-matches', literal: true })).toContain(
      '(plain-text search)',
    );
  });
});

describe('benchmark shell', () => {
  const SHELL_REFUSAL =
    'Error: shell takes timeout (ms) and run_in_background; timeout_ms and background are gone.';

  it('advertises timeout, runs it, and refuses the retired names like the chat tool', async () => {
    const host = createBenchmarkToolHost(root);
    const shell = host.definitions().find((definition) => definition.function.name === 'shell');
    expect(
      Object.keys((shell?.function.parameters.properties ?? {}) as Record<string, unknown>),
    ).toEqual(['command', 'cwd', 'timeout']);

    const call = (name: string, args: Record<string, unknown>) =>
      host.dispatch(
        { id: 'sh', type: 'function', function: { name, arguments: JSON.stringify(args) } },
        new AbortController().signal,
      );
    // The benchmark host skips `toolCallPreflight`, so this is the route that
    // proves the retired-shape guard covers it too.
    expect(await call('shell', { command: 'echo forge', timeout_ms: 5000 })).toBe(SHELL_REFUSAL);
    expect(await call('shell', { command: 'echo forge', background: true })).toBe(SHELL_REFUSAL);
    expect(await call('shell', { command: 'echo forge', timeout: 5000 })).toContain('forge');
  });

  it('leaves run_tests on timeout_ms: it is not a chat tool and was not reshaped', async () => {
    const host = createBenchmarkToolHost(root);
    const runTests = host
      .definitions()
      .find((definition) => definition.function.name === 'run_tests');
    expect(
      Object.keys((runTests?.function.parameters.properties ?? {}) as Record<string, unknown>),
    ).toEqual(['command', 'cwd', 'timeout_ms']);
    const result = await host.dispatch(
      {
        id: 'tests',
        type: 'function',
        function: {
          name: 'run_tests',
          arguments: JSON.stringify({ command: 'node --version', timeout_ms: 5000 }),
        },
      },
      new AbortController().signal,
    );
    expect(result).not.toBe(SHELL_REFUSAL);
    expect(result).toMatch(/\d+\.\d+\.\d+/u);
  });
});
