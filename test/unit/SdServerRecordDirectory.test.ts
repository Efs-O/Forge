import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { sdServerRecordDirectory } from '../../src/backend/sdServerOwnerRecord';

const HOME = path.resolve('/home/tester');

describe('sdServerRecordDirectory', () => {
  it('keeps %LOCALAPPDATA%\\Forge\\sdcpp on Windows', () => {
    const dir = sdServerRecordDirectory(
      { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' },
      'win32',
      HOME,
    );
    expect(dir).toBe(path.join('C:\\Users\\a\\AppData\\Local', 'Forge', 'sdcpp'));
  });

  it('returns undefined on Windows without LOCALAPPDATA', () => {
    expect(sdServerRecordDirectory({}, 'win32', HOME)).toBeUndefined();
  });

  it('uses XDG_STATE_HOME on Linux when it is absolute', () => {
    const state = path.resolve('/srv/state');
    const dir = sdServerRecordDirectory({ XDG_STATE_HOME: state }, 'linux', HOME);
    expect(dir).toBe(path.join(state, 'forge', 'sdcpp'));
  });

  it('falls back to ~/.local/state on Linux when XDG_STATE_HOME is unset or relative', () => {
    const fallback = path.join(HOME, '.local', 'state', 'forge', 'sdcpp');
    expect(sdServerRecordDirectory({}, 'linux', HOME)).toBe(fallback);
    expect(sdServerRecordDirectory({ XDG_STATE_HOME: 'relative/state' }, 'linux', HOME)).toBe(
      fallback,
    );
  });
});
