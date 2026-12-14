/**
 * A pure-JS `DOMMatrix`, installed on the global scope only while a PDF is being
 * read, and put back afterwards.
 *
 * Why this exists at all: the shipped extension bundle inlines
 * `pdfjs-dist/legacy/build/pdf.mjs` (that specifier is not in esbuild's
 * externals, and the output format is `cjs`), and esbuild rewrites every
 * `import.meta` in it to `{}`. pdf.js's own Node polyfill then runs
 * `createRequire(import.meta.url)` with `import.meta.url === undefined`, which
 * throws into a `warn` — "Cannot access the `require` function" — so it never
 * loads `@napi-rs/canvas` (which does not ship in the VSIX either:
 * `vsce package --no-dependencies`), and `globalThis.DOMMatrix` stays unset.
 * The module-level `const SCALE_MATRIX = new DOMMatrix();` that follows throws
 * the first time the module evaluates, and every `read_file` on a PDF answers
 * `PDF parse error: DOMMatrix is not defined` (F-01). Under vitest the same
 * module loads as real ESM with a real `import.meta.url`, finds the real
 * `DOMMatrix` in `node_modules/@napi-rs/canvas`, and passes.
 *
 * Why the install is scoped to one read: the VS Code extension host is one Node
 * process shared by every extension, so a `DOMMatrix` left on `globalThis` is a
 * `DOMMatrix` every other extension sees afterwards, and their
 * `typeof DOMMatrix !== 'undefined'` feature detection then reaches a class
 * without `rotate`. So {@link withDomMatrix} installs it, runs the read, and
 * restores exactly what was there — deleting it when this module was the one that
 * put it there. The window cannot be closed all the way: the legacy build's
 * worker is copied beside the bundle rather than inlined, so esbuild
 * `inject`/`define` cannot reach it, and that worker evaluates
 * `new DOMMatrix()` mid-read for a PDF with Type3 glyphs
 * (`pdfjs-dist/legacy/build/pdf.worker.mjs:25505`, `compileType3Glyph`).
 *
 * The surface below is what pdf.js 5.5.207 actually touches, measured over
 * `node_modules/pdfjs-dist/legacy/build/pdf.mjs`: the constructor (no argument,
 * a 6- or 16-length array or typed array, another matrix, or a `matrix(...)`
 * string), `multiplySelf`, `preMultiplySelf`, `invertSelf`, `inverse`,
 * `multiply`, `translateSelf`, `scaleSelf`, `translate` and `scale` (the last
 * two on line 18129's `new DOMMatrix(transform).preMultiplySelf(…).translate(…
 * ).scale(…)`), and the six numeric members `Util.multiplyByDOMMatrix` reads.
 *
 * Everything else here is not what pdf.js needs but what a shared global makes
 * worth having, and every number was measured against `@napi-rs/canvas`'s real
 * `DOMMatrix` (`.forge/tmp/fix-a-dom-spec-1.log`, `.forge/tmp/fix-a-dom-spec-2.log`)
 * and is pinned by `test/unit/PdfDomMatrix.test.ts`. Measured deviations:
 * - `rotate`/`rotateSelf` are absent. pdf.js never calls them, and
 *   `@napi-rs/canvas`'s five-argument form does not match the DOM spec either,
 *   so a guessed implementation would be a silently wrong answer.
 * - The 3D-only slots of the 16-entry view are fixed (`m13` reads 0): this class
 *   stores only the 2D affine part. Writing one sets `is2D` false, which is what
 *   the real class does, and drops the value.
 * - `transformPoint` returns a plain object rather than a `DOMPoint`.
 */

const MEMBER_KEYS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;
const IDENTITY = [1, 0, 0, 1, 0, 0];

/** The six affine members. A real `DOMMatrix` and {@link AffineMatrix} both
 *  carry them, so either is a legal argument to the operations below. */
type MatrixMembers = {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
};

/** `matrix(a, b, c, d, e, f)` as the six numbers, or undefined if `text` is not
 *  one. A real DOMMatrix parses CSS transform strings; pdf.js never does, so
 *  only the single `matrix()` form is recognised. */
function parseMatrixString(text: string): number[] | undefined {
  const match = /matrix\(([^)]+)\)/u.exec(text);
  if (!match) return undefined;
  const parts = match[1].split(',').map((part) => Number(part.trim()));
  return parts.length === 6 ? parts : undefined;
}

/** The six numbers a 6- or 16-length array holds, mapped from the DOMMatrix
 *  layout: a 16-entry matrix is 3D, and its `a b c d e f` sit at 0, 1, 4, 5, 12
 *  and 13. `Reflect.get` rather than an index because the input is a plain array
 *  or a typed array, and this file cannot name either without losing the one it
 *  was handed. */
function membersFromSequence(sequence: object, length: number): number[] {
  const values = Array.from({ length }, (_unused, index) =>
    Number(Reflect.get(sequence, index) ?? 0),
  );
  if (values.length === 6) return values;
  if (values.length >= 16)
    return [values[0], values[1], values[4], values[5], values[12], values[13]];
  return [...IDENTITY];
}

/** The six members read off a matrix or a dictionary; anything that is not a
 *  number keeps its identity value, which is what a real DOMMatrix does with a
 *  partial dictionary. */
function membersFromObject(source: object): number[] {
  return MEMBER_KEYS.map((key, index) => {
    const value: unknown = Reflect.get(source, key);
    return typeof value === 'number' ? value : IDENTITY[index];
  });
}

/** The six members `init` describes, in the order pdf.js reaches for them. */
function membersFromInit(init: unknown): number[] {
  if (typeof init === 'string') return parseMatrixString(init) ?? [...IDENTITY];
  if (typeof init !== 'object' || init === null) return [...IDENTITY];
  if ('length' in init && typeof Reflect.get(init, 'length') === 'number') {
    return membersFromSequence(init, Number(Reflect.get(init, 'length')));
  }
  return membersFromObject(init);
}

/** A point as `transformPoint` is handed one; `z` and `w` default to 0 and 1. */
type PointInit = { x?: number; y?: number; z?: number; w?: number };

/** A 2D affine matrix: `a c e / b d f / 0 0 1`. */
export class AffineMatrix {
  /** The six affine members. Everything else is a view of these. */
  #v = [...IDENTITY];
  #is2D = true;

  constructor(init?: unknown) {
    const [a, b, c, d, e, f] = membersFromInit(init);
    this.#v = [a, b, c, d, e, f];
  }

  get a(): number {
    return this.#v[0];
  }
  set a(value: number) {
    this.#v[0] = value;
  }
  get b(): number {
    return this.#v[1];
  }
  set b(value: number) {
    this.#v[1] = value;
  }
  get c(): number {
    return this.#v[2];
  }
  set c(value: number) {
    this.#v[2] = value;
  }
  get d(): number {
    return this.#v[3];
  }
  set d(value: number) {
    this.#v[3] = value;
  }
  get e(): number {
    return this.#v[4];
  }
  set e(value: number) {
    this.#v[4] = value;
  }
  get f(): number {
    return this.#v[5];
  }
  set f(value: number) {
    this.#v[5] = value;
  }

  get isIdentity(): boolean {
    const [a, b, c, d, e, f] = this.#v;
    return a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0;
  }

  get is2D(): boolean {
    return this.#is2D;
  }

  // The 16-entry view. Reading is exact; writing the six slots that map to the
  // 2D part writes through, and writing a 3D-only slot marks the matrix not-2D
  // (measured: `m13 = 9` leaves `a`-`f` alone and sets `is2D` false) and drops
  // the value, because this class stores only the 2D affine part.
  get m11(): number {
    return this.a;
  }
  set m11(value: number) {
    this.a = value;
  }
  get m12(): number {
    return this.b;
  }
  set m12(value: number) {
    this.b = value;
  }
  get m13(): number {
    return 0;
  }
  set m13(_value: number) {
    this.#is2D = false;
  }
  get m14(): number {
    return 0;
  }
  set m14(_value: number) {
    this.#is2D = false;
  }
  get m21(): number {
    return this.c;
  }
  set m21(value: number) {
    this.c = value;
  }
  get m22(): number {
    return this.d;
  }
  set m22(value: number) {
    this.d = value;
  }
  get m23(): number {
    return 0;
  }
  set m23(_value: number) {
    this.#is2D = false;
  }
  get m24(): number {
    return 0;
  }
  set m24(_value: number) {
    this.#is2D = false;
  }
  get m31(): number {
    return 0;
  }
  set m31(_value: number) {
    this.#is2D = false;
  }
  get m32(): number {
    return 0;
  }
  set m32(_value: number) {
    this.#is2D = false;
  }
  get m33(): number {
    return 1;
  }
  set m33(_value: number) {
    this.#is2D = false;
  }
  get m34(): number {
    return 0;
  }
  set m34(_value: number) {
    this.#is2D = false;
  }
  get m41(): number {
    return this.e;
  }
  set m41(value: number) {
    this.e = value;
  }
  get m42(): number {
    return this.f;
  }
  set m42(value: number) {
    this.f = value;
  }
  get m43(): number {
    return 0;
  }
  set m43(_value: number) {
    this.#is2D = false;
  }
  get m44(): number {
    return 1;
  }
  set m44(_value: number) {
    this.#is2D = false;
  }

  /** The 16-entry view as one array, in `m11 … m44` order. */
  #sixteen(): number[] {
    const { m11, m12, m13, m14, m21, m22, m23, m24, m31, m32, m33, m34, m41, m42, m43, m44 } = this;
    return [m11, m12, m13, m14, m21, m22, m23, m24, m31, m32, m33, m34, m41, m42, m43, m44];
  }

  toFloat32Array(): Float32Array {
    return new Float32Array(this.#sixteen());
  }

  toFloat64Array(): Float64Array {
    return new Float64Array(this.#sixteen());
  }

  toString(): string {
    const [a, b, c, d, e, f] = this.#v;
    return `matrix(${a}, ${b}, ${c}, ${d}, ${e}, ${f})`;
  }

  /** `init` through this matrix: `x = a·x + c·y + e·w`, `y = b·x + d·y + f·w`,
   *  with `z` and `w` passed through unchanged (measured). A missing argument
   *  throws, as it does on a real DOMMatrix. */
  transformPoint(init: PointInit): { x: number; y: number; z: number; w: number } {
    const x = Number(Reflect.get(init, 'x') ?? 0);
    const y = Number(Reflect.get(init, 'y') ?? 0);
    const z = Number(Reflect.get(init, 'z') ?? 0);
    const w = Number(Reflect.get(init, 'w') ?? 1);
    const [a, b, c, d, e, f] = this.#v;
    return { x: a * x + c * y + e * w, y: b * x + d * y + f * w, z, w };
  }

  /** Apply a change to the matrix in place: `this = this · other`. */
  #apply(other: MatrixMembers): this {
    const [a, b, c, d, e, f] = this.#v;
    this.#v = [
      a * other.a + c * other.b,
      b * other.a + d * other.b,
      a * other.c + c * other.d,
      b * other.c + d * other.d,
      a * other.e + c * other.f + e,
      b * other.e + d * other.f + f,
    ];
    return this;
  }

  multiplySelf(other: MatrixMembers): this {
    return this.#apply(other);
  }

  preMultiplySelf(other: MatrixMembers): this {
    const [a, b, c, d, e, f] = this.#v;
    this.#v = [
      other.a * a + other.c * b,
      other.b * a + other.d * b,
      other.a * c + other.c * d,
      other.b * c + other.d * d,
      other.a * e + other.c * f + other.e,
      other.b * e + other.d * f + other.f,
    ];
    return this;
  }

  multiply(other: MatrixMembers): AffineMatrix {
    return new AffineMatrix(this).multiplySelf(other);
  }

  translateSelf(tx = 0, ty = 0): this {
    const [a, b, c, d] = this.#v;
    this.#v[4] += a * tx + c * ty;
    this.#v[5] += b * tx + d * ty;
    return this;
  }

  translate(tx = 0, ty = 0): AffineMatrix {
    return new AffineMatrix(this).translateSelf(tx, ty);
  }

  scaleSelf(sx = 1, sy = sx): this {
    const [a, b, c, d] = this.#v;
    this.#v = [a * sx, b * sx, c * sy, d * sy, this.#v[4], this.#v[5]];
    return this;
  }

  scale(sx = 1, sy = sx): AffineMatrix {
    return new AffineMatrix(this).scaleSelf(sx, sy);
  }

  invertSelf(): this {
    const [a, b, c, d, e, f] = this.#v;
    const determinant = a * d - b * c;
    if (determinant === 0) {
      // Measured on a real DOMMatrix: a non-invertible matrix does not stay put
      // and does not throw — every member becomes NaN and `is2D` goes false.
      this.#v = [Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN];
      this.#is2D = false;
      return this;
    }
    this.#v = [
      d / determinant,
      -b / determinant,
      -c / determinant,
      a / determinant,
      (c * f - d * e) / determinant,
      (b * e - a * f) / determinant,
    ];
    return this;
  }

  inverse(): AffineMatrix {
    return new AffineMatrix(this).invertSelf();
  }

  static fromMatrix(init: unknown): AffineMatrix {
    return new AffineMatrix(init);
  }

  static fromFloat32Array(values: unknown): AffineMatrix {
    return new AffineMatrix(values);
  }

  static fromFloat64Array(values: unknown): AffineMatrix {
    return new AffineMatrix(values);
  }
}

// One per extension host: both guard `globalThis.DOMMatrix`, which no caller can
// own, and the install has to span every concurrent read at once.
/** How many reads are currently holding the global `DOMMatrix`. */
let holdDepth = 0;
/** Whether this module is the one that put `DOMMatrix` on the global scope. */
let weInstalled = false;

/**
 * Run `body` with a global `DOMMatrix` available, then put the global back
 * exactly as it was. Called by `pdf.ts` around every PDF read: the legacy build
 * it imports needs `DOMMatrix` at module scope, and its worker needs it again
 * later, mid-read, so the install has to span the read rather than the import —
 * and it must not outlive it, because the extension host's global scope is
 * shared with every other extension in the process.
 *
 * An existing `DOMMatrix` is never replaced, and nothing is removed that this
 * module did not set. Overlapping reads share one install: the global is
 * released only when the last one finishes.
 */
export async function withDomMatrix<T>(body: () => Promise<T>): Promise<T> {
  if (holdDepth === 0 && !Reflect.get(globalThis, 'DOMMatrix')) {
    Reflect.set(globalThis, 'DOMMatrix', AffineMatrix);
    weInstalled = true;
  }
  holdDepth += 1;
  try {
    return await body();
  } finally {
    holdDepth -= 1;
    if (holdDepth === 0 && weInstalled) {
      weInstalled = false;
      // Only take back what we still own: if another extension replaced the
      // global mid-read, its value is the one that should survive. The value is
      // read as `unknown` because the ambient `DOMMatrix` type and this class
      // have no overlap, and TypeScript refuses the comparison directly.
      const current: unknown = Reflect.get(globalThis, 'DOMMatrix');
      if (current === AffineMatrix) {
        Reflect.deleteProperty(globalThis, 'DOMMatrix');
      }
    }
  }
}
