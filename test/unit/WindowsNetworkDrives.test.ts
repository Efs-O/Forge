import { describe, expect, it, vi } from 'vitest';

const NET_USE = [
  'New connections will be remembered.',
  '',
  '',
  'Status       Local     Remote                    Network',
  '',
  '-------------------------------------------------------------------------------',
  'Disconnected T:        \\\\EVOLV-HOST\\SHARE        Microsoft Windows Network',
  'OK           Z:        \\\\nas\\media                Microsoft Windows Network',
  '             y:        \\\\nas\\backup               Microsoft Windows Network',
  '                       \\\\nas\\IPC$                 Microsoft Windows Network',
  'The command completed successfully.',
  '',
].join('\r\n');

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawnSync: vi.fn(() => ({ status: 0, stdout: NET_USE })),
}));

const realpathNative = vi.fn((target: string) => target);
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    realpathSync: Object.assign(
      vi.fn((target: string) => target),
      { native: realpathNative },
    ),
  };
});

const { parseNetUseDrives } = await import('../../src/util/windowsNetworkDrives');
const { realPathOfNearestAncestor } = await import('../../src/util/realPath');

describe('mapped network drives', () => {
  it('reads every mapped letter from net use, whatever its status, and skips a deviceless row', () => {
    expect([...parseNetUseDrives(NET_USE)].sort()).toEqual(['T', 'Y', 'Z']);
  });

  it.skipIf(process.platform !== 'win32')(
    'leaves a path on a mapped drive lexical, so a dead host cannot stall the check',
    () => {
      // `/t` in `shutdown /s /t 0` folds to `t:/` under Git Bash; real-pathing it
      // waited 21 s for a switched-off host on 2026-12-03.
      expect(realPathOfNearestAncestor('t:\\')).toBe('t:\\');
      expect(realPathOfNearestAncestor('Z:\\movies\\new')).toBe('Z:\\movies\\new');
      expect(realpathNative).not.toHaveBeenCalled();
      expect(realPathOfNearestAncestor('C:\\Windows')).toBe('C:\\Windows');
      expect(realpathNative).toHaveBeenCalledWith('C:\\Windows');
    },
  );
});
