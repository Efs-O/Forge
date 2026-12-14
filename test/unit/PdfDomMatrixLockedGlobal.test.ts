/**
 * The one host shape the bundle gate cannot reproduce: a guarded global that
 * exists as a **non-configurable** property. `Reflect.defineProperty` answers
 * false there; ignoring that answer would leave a PDF read failing with the same
 * F-19 error and no clue as to why (review finding on `21b44c7d`, 2026-12-14).
 *
 * Its own file on purpose: a non-configurable property can be neither deleted nor
 * redefined, so installing one would poison the global scope for every later case
 * in the same process. Vitest gives each test file its own process, and this file
 * does nothing else.
 */
import { describe, expect, it } from 'vitest';
import { HOST_MISSING_GLOBALS, withDomMatrix } from '../../src/documents/pdfDomMatrix';

/** The same registered symbol `pdfDomMatrix.ts` keeps its hold under. */
const HOLD = Symbol.for('forge.pdfHostGlobals.hold');

describe('a guarded global the host will not let Forge redefine', () => {
  it('refuses by name, rolls the half-install back, and leaves no hold behind', async () => {
    const locked: string = HOST_MISSING_GLOBALS[0];
    // The host shape this case exists for: the name resolves, its value is
    // `undefined`, and it cannot be redefined. `DOMMatrix` is left absent so the
    // install gets as far as the locked name and has something to roll back.
    Reflect.deleteProperty(globalThis, 'DOMMatrix');
    Reflect.defineProperty(globalThis, locked, {
      get: () => undefined,
      configurable: false,
      enumerable: true,
    });

    const call = (): Promise<Error | undefined> =>
      withDomMatrix(async () => undefined).then(
        () => undefined,
        (error: unknown) => error as Error,
      );

    const failure = await call();
    expect(failure, 'the read is refused, not silently run').toBeInstanceOf(Error);
    expect(failure?.message, 'the refusal names the global it could not supply').toContain(locked);
    expect(failure?.message, 'and says why').toContain('cannot be redefined');
    expect(
      Reflect.get(globalThis, 'DOMMatrix'),
      'the half-install was rolled back',
    ).toBeUndefined();
    expect(Reflect.has(globalThis, HOLD), 'no hold record survives').toBe(false);

    // A second read answers the same way: the failed install left nothing behind
    // that could make the next one behave differently.
    const second = await call();
    expect(second?.message, 'the refusal is repeatable').toContain('cannot be redefined');
    expect(Reflect.has(globalThis, HOLD), 'and still leaves no hold').toBe(false);
  });
});
