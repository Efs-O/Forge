import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findCopilotSessionInStore } from '../../src/agentMesh/state/copilotSessionStore';

const VALID_ID = '03e2e6ec-4dd1-43ca-88af-34af2c20706d';

let tempHome: string;

beforeEach(async () => {
  tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'forge-copilot-store-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(tempHome, { recursive: true, force: true });
});

async function writeSession(id: string, content: string): Promise<void> {
  const dir = path.join(tempHome, '.copilot', 'session-state', id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'workspace.yaml'), content, 'utf8');
}

describe('copilotSessionStore', () => {
  it('returns undefined for a non-UUID id without touching the disk', async () => {
    const readSpy = vi.spyOn(fsp, 'readFile');
    expect(await findCopilotSessionInStore('../etc/passwd', tempHome)).toBeUndefined();
    expect(await findCopilotSessionInStore('not-a-uuid', tempHome)).toBeUndefined();
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('parses workspace.yaml including multi-line name and updated_at', async () => {
    await writeSession(
      VALID_ID,
      [
        `id: ${VALID_ID}`,
        'cwd: N:\\vs code apps\\Forge',
        'name: |-',
        '  First line of prompt',
        '  Second line',
        'updated_at: 2026-10-02T15:41:03.953Z',
        '',
      ].join('\n'),
    );

    expect(await findCopilotSessionInStore(VALID_ID, tempHome)).toEqual({
      sessionId: VALID_ID,
      cwd: 'N:\\vs code apps\\Forge',
      title: 'First line of prompt\nSecond line',
      updatedAtMs: Date.parse('2026-10-02T15:41:03.953Z'),
    });
  });

  it('falls back to id when name is omitted and updatedAtMs to 0 when updated_at is omitted', async () => {
    await writeSession(VALID_ID, [`id: ${VALID_ID}`, 'cwd: /repo', ''].join('\n'));

    expect(await findCopilotSessionInStore(VALID_ID, tempHome)).toEqual({
      sessionId: VALID_ID,
      cwd: '/repo',
      title: VALID_ID,
      updatedAtMs: 0,
    });
  });

  it('throws naming the file for malformed YAML, schema mismatch, or mismatched id', async () => {
    const filePath = path.join(tempHome, '.copilot', 'session-state', VALID_ID, 'workspace.yaml');
    await writeSession(VALID_ID, 'id: [unclosed\n');
    await expect(findCopilotSessionInStore(VALID_ID, tempHome)).rejects.toThrow(filePath);

    await writeSession(VALID_ID, `id: ${VALID_ID}\n`);
    await expect(findCopilotSessionInStore(VALID_ID, tempHome)).rejects.toThrow(filePath);

    await writeSession(VALID_ID, 'id: 11111111-1111-4111-8111-111111111111\ncwd: /repo\n');
    await expect(findCopilotSessionInStore(VALID_ID, tempHome)).rejects.toThrow(filePath);
  });
});
