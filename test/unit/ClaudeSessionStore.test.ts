import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeProjectSlug,
  findClaudeTranscriptInStore,
  listClaudeTranscriptsForCwd,
} from '../../src/agentMesh/bus/claudeSessionStore';

const tempHomes: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-claude-store-'));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('claudeSessionStore', () => {
  it('computes slug and finds transcripts across case-variant project dirs on Windows', () => {
    const home = makeTempHome();
    const cwd = 'N:\\vs code apps\\Forge';
    const slug = claudeProjectSlug(cwd);
    expect(slug).toBe('N--vs-code-apps-Forge');

    const dirUpper = path.join(home, '.claude', 'projects', slug);
    const dirLower = path.join(home, '.claude', 'projects', slug.toLowerCase());
    fs.mkdirSync(dirUpper, { recursive: true });
    if (dirLower !== dirUpper) fs.mkdirSync(dirLower, { recursive: true });

    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    fs.writeFileSync(
      path.join(dirUpper, `${id1}.jsonl`),
      [
        JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'First prompt' } }),
        JSON.stringify({ type: 'ai-title', aiTitle: 'AI Title' }),
        JSON.stringify({ type: 'custom-title', customTitle: 'Old Custom' }),
        JSON.stringify({ type: 'custom-title', customTitle: 'Latest Custom' }),
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dirLower, `${id2}.jsonl`),
      [
        '{"broken-json',
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: 'A'.repeat(100) }] },
        }),
      ].join('\n'),
    );

    const found = listClaudeTranscriptsForCwd(cwd, home);
    expect(found.map((s) => s.sessionId).sort()).toEqual([id1, id2].sort());
    expect(found.find((s) => s.sessionId === id1)?.title).toBe('Latest Custom');
    expect(found.find((s) => s.sessionId === id2)?.title).toBe('A'.repeat(80));
  });

  it('prefers ai-title over first user line when custom-title is absent, and finds uncapped in store', () => {
    const home = makeTempHome();
    const otherDir = path.join(home, '.claude', 'projects', 'some-other-folder');
    fs.mkdirSync(otherDir, { recursive: true });
    const id = '33333333-3333-4333-8333-333333333333';
    fs.writeFileSync(
      path.join(otherDir, `${id}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          cwd: 'D:\\Other',
          message: { role: 'user', content: 'Hello' },
        }),
        JSON.stringify({ type: 'ai-title', aiTitle: 'Generated Title' }),
      ].join('\n'),
    );

    expect(findClaudeTranscriptInStore(id, home)).toMatchObject({
      sessionId: id,
      cwd: 'D:\\Other',
      title: 'Generated Title',
    });
    expect(findClaudeTranscriptInStore('../escape', home)).toBeUndefined();
    expect(
      findClaudeTranscriptInStore('44444444-4444-4444-8444-444444444444', home),
    ).toBeUndefined();
  });
});
