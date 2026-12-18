import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claudeProjectSlug,
  findClaudeTranscriptInStore,
  listClaudeTranscriptsForCwd,
  readClaudeTranscriptMeta,
} from '../../src/agentMesh/bus/claudeSessionStore';

const tempHomes: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'forge-claude-store-'));
  tempHomes.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('claudeSessionStore', () => {
  it('normalizes trailing separators in claudeProjectSlug and finds case-variant project dirs', async () => {
    const home = await makeTempHome();
    // Claude Code names a project folder from the OS-native cwd, and the store
    // resolves with the host `path`: a drive-lettered path slugs only on Windows,
    // so a POSIX runner resolves it against its cwd and misses (run 50396229424).
    // Feed the platform its own shape so the expectation is the slug Claude Code
    // writes on that OS.
    const win = process.platform === 'win32';
    const cwd = win ? 'N:\\vs code apps\\Forge' : '/N/vs code apps/Forge';
    const slug = claudeProjectSlug(cwd);
    expect(slug).toBe(win ? 'N--vs-code-apps-Forge' : '-N-vs-code-apps-Forge');
    expect(claudeProjectSlug(`${cwd}${path.sep}`)).toBe(slug);

    // The store matches project dirs case-insensitively on Windows (NTFS) and
    // exactly elsewhere: create the variant that matching accepts on this OS.
    const dir = path.join(home, '.claude', 'projects', win ? slug.toLowerCase() : slug);
    await fsp.mkdir(dir, { recursive: true });

    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    await fsp.writeFile(
      path.join(dir, `${id1}.jsonl`),
      [
        JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'First prompt' } }),
        JSON.stringify({ type: 'ai-title', aiTitle: 'AI Title' }),
        JSON.stringify({ type: 'custom-title', customTitle: 'Old Custom' }),
        JSON.stringify({ type: 'custom-title', customTitle: 'Latest Custom' }),
      ].join('\n'),
    );
    await fsp.writeFile(
      path.join(dir, `${id2}.jsonl`),
      [
        '{"broken-json',
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: 'A'.repeat(100) }] },
        }),
      ].join('\n'),
    );

    const found = await listClaudeTranscriptsForCwd(`${cwd}${path.sep}`, home);
    expect(found.map((s) => s.sessionId).sort()).toEqual([id1, id2].sort());
    const meta1 = await readClaudeTranscriptMeta(
      found.find((s) => s.sessionId === id1)!.filePath,
      id1,
    );
    const meta2 = await readClaudeTranscriptMeta(
      found.find((s) => s.sessionId === id2)!.filePath,
      id2,
    );
    expect(meta1.title).toBe('Latest Custom');
    expect(meta2.title).toBe('A'.repeat(80));
  });

  it('reads custom-title from tail of large file and falls back to first user line when early ai-title is beyond head window', async () => {
    const home = await makeTempHome();
    const dir = path.join(home, '.claude', 'projects', 'large-proj');
    await fsp.mkdir(dir, { recursive: true });

    const fillerLine = JSON.stringify({ type: 'assistant', text: 'x'.repeat(2048) });
    const headFiller = Array.from({ length: 40 }, () => fillerLine).join('\n'); // ~82 KiB > 64 KiB
    const tailFiller = Array.from({ length: 140 }, () => fillerLine).join('\n'); // ~288 KiB > 256 KiB

    const idCustom = '55555555-5555-4555-8555-555555555555';
    const pathCustom = path.join(dir, `${idCustom}.jsonl`);
    await fsp.writeFile(
      pathCustom,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Start prompt' } }),
        headFiller,
        tailFiller,
        JSON.stringify({ type: 'custom-title', customTitle: 'Tail Custom Title' }),
      ].join('\n'),
    );
    const metaCustom = await readClaudeTranscriptMeta(pathCustom, idCustom);
    expect(metaCustom.title).toBe('Tail Custom Title');

    const idTailCwd = '77777777-7777-4777-8777-777777777777';
    const pathTailCwd = path.join(dir, `${idTailCwd}.jsonl`);
    await fsp.writeFile(
      pathTailCwd,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'No head cwd' } }),
        headFiller,
        tailFiller,
        JSON.stringify({ type: 'assistant', cwd: 'D:\\TailFolder' }),
      ].join('\n'),
    );
    expect(await readClaudeTranscriptMeta(pathTailCwd, idTailCwd)).toMatchObject({
      cwd: 'D:\\TailFolder',
      title: 'No head cwd',
    });

    const idMidAi = '66666666-6666-4666-8666-666666666666';
    const pathMidAi = path.join(dir, `${idMidAi}.jsonl`);
    await fsp.writeFile(
      pathMidAi,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fallback user line' } }),
        headFiller,
        JSON.stringify({ type: 'ai-title', aiTitle: 'Missed Middle AI Title' }),
        tailFiller,
      ].join('\n'),
    );
    expect((await readClaudeTranscriptMeta(pathMidAi, idMidAi)).title).toBe('Fallback user line');
  });

  it('stat-only listing does not open file contents even with 30 transcripts', async () => {
    const home = await makeTempHome();
    const cwd = 'N:\\vs code apps\\Many';
    const dir = path.join(home, '.claude', 'projects', claudeProjectSlug(cwd));
    await fsp.mkdir(dir, { recursive: true });
    for (let i = 0; i < 30; i++) {
      const hex = i.toString(16).padStart(2, '0');
      const id = `00000000-0000-4000-8000-0000000000${hex}`;
      await fsp.writeFile(path.join(dir, `${id}.jsonl`), '{"type":"user"}\n');
    }

    const openSpy = vi.spyOn(fsp, 'open');
    const listed = await listClaudeTranscriptsForCwd(cwd, home);
    expect(listed).toHaveLength(30);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('findClaudeTranscriptInStore returns cwd and title from a large file without reading it in full', async () => {
    const home = await makeTempHome();
    const otherDir = path.join(home, '.claude', 'projects', 'some-other-folder');
    await fsp.mkdir(otherDir, { recursive: true });
    const id = '33333333-3333-4333-8333-333333333333';
    const filePath = path.join(otherDir, `${id}.jsonl`);
    const fillerLine = JSON.stringify({ type: 'assistant', text: 'y'.repeat(2048) });
    const middle = Array.from({ length: 200 }, () => fillerLine).join('\n'); // > 400 KiB
    await fsp.writeFile(
      filePath,
      [
        JSON.stringify({
          type: 'user',
          cwd: 'D:\\Other',
          message: { role: 'user', content: 'Hello' },
        }),
        middle,
        JSON.stringify({ type: 'ai-title', aiTitle: 'Generated Title' }),
      ].join('\n'),
    );

    const readFileSpy = vi.spyOn(fsp, 'readFile');
    expect(await findClaudeTranscriptInStore(id, home)).toMatchObject({
      sessionId: id,
      cwd: 'D:\\Other',
      title: 'Generated Title',
    });
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(await findClaudeTranscriptInStore('../escape', home)).toBeUndefined();
    expect(
      await findClaudeTranscriptInStore('44444444-4444-4444-8444-444444444444', home),
    ).toBeUndefined();
  });
});
