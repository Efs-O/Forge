/**
 * The pure-JS `DOMMatrix` that makes a packaged PDF read work (F-01), and the
 * scoped install that keeps it out of the shared extension host.
 *
 * The numbers below are not hand-computed: each one was read from
 * `@napi-rs/canvas`'s real `DOMMatrix` (`.forge/tmp/fix-a-dom-spec-1.log`,
 * `-2.log`, `-3.log`) and is pinned here, so a change to the arithmetic fails
 * against a recorded truth even on a runner where that optional package is
 * absent. The last block compares the two implementations directly where the
 * package is present.
 */
import { describe, expect, it } from 'vitest';
import {
  AffineMatrix,
  HOST_MISSING_GLOBALS,
  withDomMatrix,
} from '../../src/documents/pdfDomMatrix';

type Members = { a: number; b: number; c: number; d: number; e: number; f: number };

const members = (matrix: Members): number[] => [
  matrix.a,
  matrix.b,
  matrix.c,
  matrix.d,
  matrix.e,
  matrix.f,
];

/** Compare six numbers that may legitimately be NaN (a non-invertible matrix). */
function expectMembers(actual: number[], expected: number[], label: string): void {
  expect(actual.length, label).toBe(expected.length);
  actual.forEach((value, index) => {
    const want = expected[index];
    if (Number.isNaN(value) || Number.isNaN(want)) {
      expect(Number.isNaN(value), `${label}[${index}]`).toBe(Number.isNaN(want));
    } else {
      expect(value, `${label}[${index}]`).toBeCloseTo(want, 10);
    }
  });
}

const A = [2, 3, 4, 5, 6, 7];
const B = [11, 12, 13, 14, 15, 16];

/** The DOM spelling of `process.platform` that pdf.js's `FeatureTest.platform`
 *  tests for with `.includes()` (`pdfjs-dist/legacy/build/pdf.mjs:6869-6881`).
 *  Written out here rather than imported, so a change to the table in
 *  `pdfDomMatrix.ts` has to be a deliberate change here too. */
const DOM_PLATFORM: Record<string, string> = {
  aix: 'AIX',
  darwin: 'Mac',
  freebsd: 'FreeBSD',
  linux: 'Linux',
  openbsd: 'OpenBSD',
  sunos: 'SunOS',
  win32: 'Win32',
};

describe('the pure-JS DOMMatrix (F-01)', () => {
  it('builds the same members from every form pdf.js hands it', () => {
    expectMembers(members(new AffineMatrix()), [1, 0, 0, 1, 0, 0], 'no argument');
    expectMembers(members(new AffineMatrix(A)), A, 'six-array');
    expectMembers(
      members(new AffineMatrix([1, 2, 0, 0, 3, 4, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1])),
      [1, 2, 3, 4, 5, 6],
      'sixteen-array',
    );
    expectMembers(members(new AffineMatrix('matrix(2,3,4,5,6,7)')), A, 'matrix() string');
    expectMembers(members(new AffineMatrix(new AffineMatrix(A))), A, 'another matrix');
    expectMembers(
      members(new AffineMatrix({ a: 2, b: 3, c: 4, d: 5, e: 6, f: 7 })),
      A,
      'dictionary',
    );
    // A partial dictionary keeps the identity value for the rest, and anything
    // that is not a matrix at all comes out as the identity.
    expectMembers(members(new AffineMatrix({ a: 2 })), [2, 0, 0, 1, 0, 0], 'partial dictionary');
    expectMembers(members(new AffineMatrix([1, 2, 3])), [1, 0, 0, 1, 0, 0], 'three-array');
    expectMembers(
      members(new AffineMatrix('translate(1,2)')),
      [1, 0, 0, 1, 0, 0],
      'other css form',
    );
    expectMembers(members(new AffineMatrix(null)), [1, 0, 0, 1, 0, 0], 'null');
    expectMembers(members(new AffineMatrix(5)), [1, 0, 0, 1, 0, 0], 'a number');
  });

  it('multiplies in the order a real DOMMatrix does', () => {
    // this · other and other · this differ, so a swapped order cannot pass both.
    expectMembers(
      members(new AffineMatrix(A).multiplySelf(new AffineMatrix(B))),
      [70, 93, 82, 109, 100, 132],
      'multiplySelf',
    );
    expectMembers(
      members(new AffineMatrix(A).preMultiplySelf(new AffineMatrix(B))),
      [61, 66, 109, 118, 172, 186],
      'preMultiplySelf',
    );
    const left = new AffineMatrix(A);
    const product = left.multiply(new AffineMatrix(B));
    expectMembers(members(product), [70, 93, 82, 109, 100, 132], 'multiply');
    expectMembers(members(left), A, 'multiply leaves the receiver alone');
  });

  it('translates and scales the way a real DOMMatrix does', () => {
    expectMembers(
      members(new AffineMatrix(A).translateSelf(3, 4)),
      [2, 3, 4, 5, 28, 36],
      'translateSelf',
    );
    expectMembers(members(new AffineMatrix(A).translateSelf()), A, 'translateSelf() defaults');
    expectMembers(members(new AffineMatrix(A).translate(3, 4)), [2, 3, 4, 5, 28, 36], 'translate');
    expectMembers(members(new AffineMatrix(A).scaleSelf(2, 3)), [4, 6, 12, 15, 6, 7], 'scaleSelf');
    // sy defaults to sx, which is the whole point of this case.
    expectMembers(members(new AffineMatrix(A).scaleSelf(2)), [4, 6, 8, 10, 6, 7], 'scaleSelf(2)');
    expectMembers(members(new AffineMatrix(A).scaleSelf()), A, 'scaleSelf() defaults');
    expectMembers(members(new AffineMatrix(A).scale(2, 3)), [4, 6, 12, 15, 6, 7], 'scale');
    expectMembers(members(new AffineMatrix(A).scale(2)), [4, 6, 8, 10, 6, 7], 'scale(2)');
  });

  it('inverts like a real DOMMatrix, including a singular one', () => {
    expectMembers(
      members(new AffineMatrix(A).invertSelf()),
      [-2.5, 1.5, 2, -1, 1, -2],
      'invertSelf',
    );
    expectMembers(members(new AffineMatrix(A).inverse()), [-2.5, 1.5, 2, -1, 1, -2], 'inverse');
    expectMembers(
      members(new AffineMatrix(A).invertSelf().invertSelf()),
      A,
      'inverting twice returns the matrix',
    );
    // Measured: a non-invertible matrix does not stay put and does not throw —
    // every member becomes NaN and is2D goes false.
    const singular = new AffineMatrix([0, 0, 0, 0, 0, 0]).invertSelf();
    expectMembers(members(singular), [NaN, NaN, NaN, NaN, NaN, NaN], 'singular invertSelf');
    expect(singular.is2D, 'singular invertSelf sets is2D false').toBe(false);
    expect(singular.isIdentity, 'a NaN matrix is not the identity').toBe(false);
  });

  it('shows the 16-entry view a real DOMMatrix shows', () => {
    const matrix = new AffineMatrix(A);
    expect(
      [
        matrix.m11,
        matrix.m12,
        matrix.m13,
        matrix.m14,
        matrix.m21,
        matrix.m22,
        matrix.m23,
        matrix.m24,
        matrix.m31,
        matrix.m32,
        matrix.m33,
        matrix.m34,
        matrix.m41,
        matrix.m42,
        matrix.m43,
        matrix.m44,
      ],
      'm11..m44',
    ).toEqual([2, 3, 0, 0, 4, 5, 0, 0, 0, 0, 1, 0, 6, 7, 0, 1]);
    expect(Array.from(matrix.toFloat32Array()), 'toFloat32Array').toEqual([
      2, 3, 0, 0, 4, 5, 0, 0, 0, 0, 1, 0, 6, 7, 0, 1,
    ]);
    expect(Array.from(matrix.toFloat64Array()), 'toFloat64Array').toEqual([
      2, 3, 0, 0, 4, 5, 0, 0, 0, 0, 1, 0, 6, 7, 0, 1,
    ]);
    expect(matrix.toString(), 'toString').toBe('matrix(2, 3, 4, 5, 6, 7)');
  });

  it('writes through the 16-entry view and marks a 3D write not-2D', () => {
    const matrix = new AffineMatrix(A);
    matrix.m41 = 42;
    expectMembers(members(matrix), [2, 3, 4, 5, 42, 7], 'm41 writes e');
    matrix.m11 = 9;
    expectMembers(members(matrix), [9, 3, 4, 5, 42, 7], 'm11 writes a');
    // Measured on the real class: a 3D-only slot leaves a-f alone and sets is2D
    // false. This class stores only the 2D part, so the value is dropped.
    matrix.m13 = 9;
    expectMembers(members(matrix), [9, 3, 4, 5, 42, 7], 'm13 leaves the 2D part alone');
    expect(matrix.is2D, 'a 3D-only write sets is2D false').toBe(false);
  });

  it('transforms a point and passes z and w through', () => {
    const matrix = new AffineMatrix([2, 3, 4, 5, 6, 7]);
    expect(matrix.transformPoint({ x: 1, y: 2, z: 9, w: 2 })).toEqual({ x: 22, y: 27, z: 9, w: 2 });
    expect(new AffineMatrix([2, 0, 0, 3, 10, 20]).transformPoint({ x: 5, y: 5 })).toEqual({
      x: 20,
      y: 35,
      z: 0,
      w: 1,
    });
    // The real class throws TypeError when handed nothing; so does this one.
    expect(() => new AffineMatrix(A).transformPoint(undefined as never)).toThrow(TypeError);
  });

  it('tracks isIdentity through every change, including a plain member write', () => {
    const identity = new AffineMatrix();
    expect(identity.isIdentity, 'a fresh matrix is the identity').toBe(true);
    expect(identity.translateSelf(0, 0).isIdentity, 'a no-op translate keeps it').toBe(true);
    identity.a = 2;
    expect(identity.isIdentity, 'writing a member clears it').toBe(false);
    expect(identity.m11, 'the write is visible through the 16-entry view').toBe(2);
  });

  it('keeps is2D true for every input a 2D matrix can come from', () => {
    expect(new AffineMatrix().is2D, 'identity').toBe(true);
    expect(new AffineMatrix(A).is2D, 'six-array').toBe(true);
    expect(
      new AffineMatrix([1, 2, 0, 0, 3, 4, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1]).is2D,
      'sixteen-array with identity 3D parts',
    ).toBe(true);
  });

  it('builds from the static constructors pdf.js may use', () => {
    expectMembers(members(AffineMatrix.fromMatrix(new AffineMatrix(A))), A, 'fromMatrix');
    expectMembers(
      members(AffineMatrix.fromFloat32Array(new Float32Array(A))),
      A,
      'fromFloat32Array',
    );
    expectMembers(
      members(AffineMatrix.fromFloat64Array(new Float64Array(A))),
      A,
      'fromFloat64Array',
    );
  });
});

describe('the scoped global install (F-01, F-19, shared extension host)', () => {
  /** The hold's key: the same registered symbol `pdfDomMatrix.ts` reads. */
  const HOLD = Symbol.for('forge.pdfHostGlobals.hold');
  /** Every name the install guards: `DOMMatrix`, plus the shared list. */
  const GUARDED = ['DOMMatrix', ...HOST_MISSING_GLOBALS];
  /** The one host-missing global today. Named here, not spelled out in each case,
   *  so a name added to the list is a name these tests cover without an edit. */
  const NAVIGATOR: string = HOST_MISSING_GLOBALS[0];

  const readGlobal = (name: string): unknown => Reflect.get(globalThis, name);

  /** Put the global scope in the shape the extension host has: no `DOMMatrix`, and
   *  `navigator` a name that resolves to `undefined` — the live F-19 message is a
   *  destructure failure, not a `ReferenceError`, so the host's name resolves and
   *  only its value is missing. Each case states its own starting point and puts
   *  everything back, so none depends on what another test file left behind. */
  async function withHostGlobalShape<T>(body: () => Promise<T>): Promise<T> {
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const name of GUARDED) saved.set(name, Reflect.getOwnPropertyDescriptor(globalThis, name));
    Reflect.deleteProperty(globalThis, 'DOMMatrix');
    for (const name of HOST_MISSING_GLOBALS)
      Reflect.defineProperty(globalThis, name, {
        value: undefined,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    try {
      return await body();
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) Reflect.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
      Reflect.deleteProperty(globalThis, HOLD);
    }
  }

  it('is present for the body and gone again after it', async () => {
    await withHostGlobalShape(async () => {
      expect(readGlobal('DOMMatrix'), 'before the read').toBeUndefined();
      const seenDuring = await withDomMatrix(async () => readGlobal('DOMMatrix'));
      expect(seenDuring, 'the body sees the shim').toBe(AffineMatrix);
      expect(readGlobal('DOMMatrix'), 'after the read').toBeUndefined();
    });
  });

  it('never replaces a DOMMatrix the host already has', async () => {
    const host = class HostMatrix {};
    Reflect.set(globalThis, 'DOMMatrix', host);
    try {
      const seenDuring = await withDomMatrix(async () => readGlobal('DOMMatrix'));
      expect(seenDuring, 'the body sees the host class').toBe(host);
      expect(readGlobal('DOMMatrix'), 'and it is still there afterwards').toBe(host);
    } finally {
      Reflect.deleteProperty(globalThis, 'DOMMatrix');
    }
  });

  it('holds one install across overlapping reads', async () => {
    await withHostGlobalShape(async () => {
      const innerSawGlobal = await withDomMatrix(async () => {
        expect(readGlobal('DOMMatrix'), 'the outer body sees the shim').toBe(AffineMatrix);
        return withDomMatrix(async () => readGlobal('DOMMatrix'));
      });
      expect(innerSawGlobal, 'the inner read sees the shim').toBe(AffineMatrix);
      expect(readGlobal('DOMMatrix'), 'the last read releases it').toBeUndefined();
    });
  });

  it('releases the global when the read fails', async () => {
    await withHostGlobalShape(async () => {
      await expect(
        withDomMatrix(async () => {
          throw new Error('the read failed');
        }),
      ).rejects.toThrow('the read failed');
      expect(readGlobal('DOMMatrix'), 'a failed read still releases the global').toBeUndefined();
    });
  });

  it('leaves a value another extension put there in place', async () => {
    await withHostGlobalShape(async () => {
      const other = class OtherMatrix {};
      await withDomMatrix(async () => {
        Reflect.set(globalThis, 'DOMMatrix', other);
      });
      expect(readGlobal('DOMMatrix'), 'the other extension keeps its own class').toBe(other);
    });
  });

  it('gives the read path a working DOMMatrix', async () => {
    await withHostGlobalShape(async () => {
      await withDomMatrix(async () => {
        const shim = readGlobal('DOMMatrix') as typeof AffineMatrix;
        expectMembers(members(new shim([2, 3, 4, 5, 6, 7])), A, 'usable through the global');
      });
    });
  });

  it('installs a navigator for the read and puts the host shape back after it', async () => {
    await withHostGlobalShape(async () => {
      expect(readGlobal(NAVIGATOR), 'the host has no navigator value').toBeUndefined();
      expect(Reflect.has(globalThis, NAVIGATOR), 'but the name resolves').toBe(true);
      const seenDuring = await withDomMatrix(async () => readGlobal(NAVIGATOR));
      expect(seenDuring, 'the body sees the stand-in').toBeInstanceOf(Object);
      expect(readGlobal(NAVIGATOR), 'the value is gone again after the read').toBeUndefined();
      expect(
        Reflect.has(globalThis, NAVIGATOR),
        'and the name still resolves, exactly as it does in the host',
      ).toBe(true);
    });
  });

  it('never installs over a navigator the host really has, and leaves it after the read', async () => {
    const sentinel = { platform: 'HostPlatform', userAgent: 'host browser', language: 'xx-XX' };
    Reflect.defineProperty(globalThis, NAVIGATOR, {
      value: sentinel,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    try {
      const seenDuring = await withDomMatrix(async () => readGlobal(NAVIGATOR));
      expect(seenDuring, 'the body sees the host navigator').toBe(sentinel);
      expect(readGlobal(NAVIGATOR), 'the sentinel is still there afterwards').toBe(sentinel);
    } finally {
      Reflect.deleteProperty(globalThis, NAVIGATOR);
      Reflect.deleteProperty(globalThis, HOLD);
    }
  });

  it('leaves a navigator another extension put there mid-read in place', async () => {
    await withHostGlobalShape(async () => {
      const other = { platform: 'OtherOS', userAgent: 'other', language: 'xx-XX' };
      await withDomMatrix(async () => {
        Reflect.set(globalThis, NAVIGATOR, other);
      });
      expect(readGlobal(NAVIGATOR), 'the other extension keeps its own object').toBe(other);
    });
  });

  it('gives pdf.js the members its feature test reads, spelled the DOM way', async () => {
    await withHostGlobalShape(async () => {
      const standIn = (await withDomMatrix(async () => readGlobal(NAVIGATOR))) as {
        platform: string;
        userAgent: string;
        language: string;
      };
      expect(standIn.platform, 'platform is the DOM spelling of process.platform').toBe(
        DOM_PLATFORM[process.platform] ?? process.platform,
      );
      expect(standIn.userAgent, 'userAgent says what it is').toContain('Forge');
      expect(standIn.userAgent, 'isFirefox stays false').not.toContain('Firefox');
      expect(standIn.userAgent, 'isAndroid stays false').not.toContain('Android');
      // `language` exists only so pdf.js's own Node polyfill (pdf.mjs:15787), which
      // replaces `globalThis.navigator` when `language` is missing, leaves this
      // stand-in alone. Without it the read would run against pdf.js's own object
      // and the install would be measured against the wrong value.
      expect(typeof standIn.language, 'language is a string').toBe('string');
    });
  });

  it('holds one install until the last read ends, whichever order they finish', async () => {
    await withHostGlobalShape(async () => {
      const navigatorBefore = Reflect.getOwnPropertyDescriptor(globalThis, NAVIGATOR);
      let releaseFirst: (value: undefined) => void = () => {};
      const firstStillRunning = new Promise<undefined>((resolve) => {
        releaseFirst = resolve;
      });
      // Read A takes the hold and waits; read B starts inside it and finishes
      // first, so B's release must not take the globals back while A is inside.
      const first = withDomMatrix(async () => {
        await firstStillRunning;
        return 'first done';
      });
      const secondSaw = await withDomMatrix(async () => ({
        dom: readGlobal('DOMMatrix'),
        nav: readGlobal(NAVIGATOR),
      }));
      expect(secondSaw.dom, 'the second read sees the shim').toBe(AffineMatrix);
      expect(secondSaw.nav, 'and the navigator stand-in').toBeInstanceOf(Object);
      expect(
        readGlobal('DOMMatrix'),
        'the read still running keeps the shim in place after the other one ends',
      ).toBe(AffineMatrix);
      expect(readGlobal(NAVIGATOR), 'and the navigator').toBeInstanceOf(Object);
      expect(Reflect.has(globalThis, HOLD), 'the hold record is still there').toBe(true);
      releaseFirst(undefined);
      expect(await first, 'the first read finishes').toBe('first done');
      expect(readGlobal('DOMMatrix'), 'the last read releases the shim').toBeUndefined();
      expect(readGlobal(NAVIGATOR), 'and restores the host shape').toBeUndefined();
      expect(
        Reflect.getOwnPropertyDescriptor(globalThis, NAVIGATOR),
        'navigator comes back to exactly the descriptor that was there before the first read',
      ).toEqual(navigatorBefore);
      expect(Reflect.has(globalThis, HOLD), 'the hold record goes with the last release').toBe(
        false,
      );
    });
  });
});

/** The operations both implementations expose, as a shape neither has to claim. */
type Ops = Members & {
  multiplySelf(other: Members): Ops;
  preMultiplySelf(other: Members): Ops;
  multiply(other: Members): Ops;
  translateSelf(tx?: number, ty?: number): Ops;
  translate(tx?: number, ty?: number): Ops;
  scaleSelf(sx?: number, sy?: number): Ops;
  scale(sx?: number, sy?: number): Ops;
  invertSelf(): Ops;
  inverse(): Ops;
};

const real = await import('@napi-rs/canvas')
  .then((module) => module.DOMMatrix)
  .catch(() => undefined);

describe.skipIf(!real)('the pure-JS DOMMatrix against @napi-rs/canvas', () => {
  it('produces the same members as the real class for every operation', () => {
    const Real = real as unknown as new (init?: unknown) => Ops;
    // The real class reads its argument's internal matrix data, not its `a`-`f`
    // members, so each side gets its own kind of argument.
    const cases: [string, (m: Ops, other: Ops) => Ops][] = [
      ['multiplySelf', (m, other) => m.multiplySelf(other)],
      ['preMultiplySelf', (m, other) => m.preMultiplySelf(other)],
      ['multiply', (m, other) => m.multiply(other)],
      ['translateSelf', (m) => m.translateSelf(3, 4)],
      ['translate', (m) => m.translate(3, 4)],
      ['scaleSelf', (m) => m.scaleSelf(2, 3)],
      ['scaleSelf(2)', (m) => m.scaleSelf(2)],
      ['scale', (m) => m.scale(2)],
      ['invertSelf', (m) => m.invertSelf()],
      ['inverse', (m) => m.inverse()],
    ];
    for (const [label, apply] of cases) {
      expectMembers(
        members(
          apply(new AffineMatrix(A) as unknown as Ops, new AffineMatrix(B) as unknown as Ops),
        ),
        members(apply(new Real(A) as unknown as Ops, new Real(B) as unknown as Ops)),
        label,
      );
    }
  });
});
