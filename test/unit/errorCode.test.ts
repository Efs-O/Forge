import { describe, expect, it } from 'vitest';
import { errorCode, isMissingPath } from '../../src/util/errorCode';

describe('errorCode', () => {
  it('returns the string code of an Error that carries one', () => {
    const err = Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
    expect(errorCode(err)).toBe('ENOENT');
  });

  it('returns the code of a plain object that carries one', () => {
    expect(errorCode({ code: 'EACCES' })).toBe('EACCES');
  });

  it('returns undefined for an Error with no code', () => {
    expect(errorCode(new Error('boom'))).toBeUndefined();
  });

  it('returns undefined for a non-object value', () => {
    expect(errorCode('a string')).toBeUndefined();
    expect(errorCode(42)).toBeUndefined();
    expect(errorCode(Symbol('s'))).toBeUndefined();
    expect(errorCode(() => undefined)).toBeUndefined();
  });

  it('returns undefined when the code is not a string', () => {
    expect(errorCode({ code: 1 })).toBeUndefined();
    expect(errorCode({ code: null })).toBeUndefined();
    expect(errorCode({ code: undefined })).toBeUndefined();
  });

  it('returns undefined for null and undefined instead of throwing', () => {
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode(undefined)).toBeUndefined();
  });

  it('returns the code of a real fs error shape, the case every caller reads', () => {
    const err = Object.assign(new Error('open EISDIR: illegal operation on a directory, read'), {
      code: 'EISDIR',
      syscall: 'read',
      path: 'N:/x',
      errno: -21,
    });
    expect(errorCode(err)).toBe('EISDIR');
  });
});

describe('isMissingPath', () => {
  it('reads ENOENT and the POSIX ENOTDIR (a path under a file) as missing', () => {
    expect(isMissingPath({ code: 'ENOENT' })).toBe(true);
    expect(isMissingPath({ code: 'ENOTDIR' })).toBe(true);
  });

  it('keeps every other failure a failure', () => {
    expect(isMissingPath({ code: 'EACCES' })).toBe(false);
    expect(isMissingPath({ code: 'EPERM' })).toBe(false);
    expect(isMissingPath(new Error('no code'))).toBe(false);
  });
});
