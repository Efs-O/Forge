/**
 * The `code` field a Node system error carries (`ENOENT`, `EACCES`, `ESRCH`,
 * `EADDRINUSE`), or `undefined` when the value has none.
 *
 * A filesystem or process failure reaches us as `unknown` (a `catch` variable,
 * a `cause`, a child-process error), and the field that tells the two apart is
 * `code`, not `message`. Reading it used to mean writing
 * `(err as NodeJS.ErrnoException).code` at every call site — an unchecked claim
 * about a value the caller has not looked at. Checking the field is the whole
 * test, so this owns it: the narrowing below proves the value is an object that
 * carries a string `code`, and nothing is cast.
 *
 * Callers compare the result (`errorCode(err) === 'ENOENT'`) or test it for
 * presence; a code that is not a string reads as "no code", which is what the
 * comparison would have done with it anyway.
 */
export function errorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

/**
 * True when a filesystem call failed because the path does not exist. POSIX
 * reports a path under a file (`a/b` where `a` is a file) as `ENOTDIR`, where
 * Windows reports `ENOENT`; both mean "nothing is there".
 */
export function isMissingPath(err: unknown): boolean {
  const code = errorCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}
