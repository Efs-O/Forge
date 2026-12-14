/**
 * A pure-JS `DOMMatrix`, installed for pdf.js when the host has none.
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
 * The surface below is what pdf.js 5.5.207 actually touches, measured over
 * `node_modules/pdfjs-dist/legacy/build/pdf.mjs`: the constructor (no argument,
 * a 6- or 16-length array or typed array, another matrix, or a `matrix(...)`
 * string), `multiplySelf`, `preMultiplySelf`, `invertSelf`, `inverse`,
 * `multiply`, `translateSelf`, `scaleSelf`, `translate` and `scale` (the last
 * two on line 18129's `new DOMMatrix(transform).preMultiplySelf(…).translate(…
 * ).scale(…)`), and the six numeric members `Util.multiplyByDOMMatrix` reads.
 * It is not a DOMMatrix implementation: it is the affine-matrix arithmetic those
 * operations define, with no canvas, no 3D and no `toFloatArray`.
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

/** A 2D affine matrix: `a c e / b d f / 0 0 1`. */
class AffineMatrix {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  e = 0;
  f = 0;
  is2D = true;
  matrixType = '2D';
  isIdentity = true;

  constructor(init?: unknown) {
    const [a, b, c, d, e, f] = membersFromInit(init);
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    this.e = e;
    this.f = f;
    this.#refresh();
  }

  /** The six members as they stand right now, so an operation cannot read a
   *  member another operation already changed. */
  #now(): MatrixMembers {
    return { a: this.a, b: this.b, c: this.c, d: this.d, e: this.e, f: this.f };
  }

  #refresh(): this {
    const { a, b, c, d, e, f } = this.#now();
    this.isIdentity = a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0;
    return this;
  }

  multiplySelf(other: MatrixMembers): this {
    const { a, b, c, d, e, f } = this.#now();
    this.a = a * other.a + c * other.b;
    this.b = b * other.a + d * other.b;
    this.c = a * other.c + c * other.d;
    this.d = b * other.c + d * other.d;
    this.e = a * other.e + c * other.f + e;
    this.f = b * other.e + d * other.f + f;
    return this.#refresh();
  }

  preMultiplySelf(other: MatrixMembers): this {
    const { a, b, c, d, e, f } = this.#now();
    this.a = other.a * a + other.c * b;
    this.b = other.b * a + other.d * b;
    this.c = other.a * c + other.c * d;
    this.d = other.b * c + other.d * d;
    this.e = other.a * e + other.c * f + other.e;
    this.f = other.b * e + other.d * f + other.f;
    return this.#refresh();
  }

  multiply(other: MatrixMembers): AffineMatrix {
    return new AffineMatrix(this).multiplySelf(other);
  }

  translateSelf(tx = 0, ty = 0): this {
    const { a, b, c, d } = this.#now();
    this.e += a * tx + c * ty;
    this.f += b * tx + d * ty;
    return this.#refresh();
  }

  translate(tx = 0, ty = 0): AffineMatrix {
    return new AffineMatrix(this).translateSelf(tx, ty);
  }

  scaleSelf(sx = 1, sy = sx): this {
    this.a *= sx;
    this.b *= sx;
    this.c *= sy;
    this.d *= sy;
    return this.#refresh();
  }

  scale(sx = 1, sy = sx): AffineMatrix {
    return new AffineMatrix(this).scaleSelf(sx, sy);
  }

  invertSelf(): this {
    const { a, b, c, d, e, f } = this.#now();
    const determinant = a * d - b * c;
    // A real DOMMatrix throws on a non-invertible matrix; pdf.js never asks for
    // one, and throwing here would turn a page it can read into a failed read.
    if (determinant !== 0) {
      this.a = d / determinant;
      this.b = -b / determinant;
      this.c = -c / determinant;
      this.d = a / determinant;
      this.e = (c * f - d * e) / determinant;
      this.f = (b * e - a * f) / determinant;
    }
    return this.#refresh();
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

/**
 * Give the global scope a `DOMMatrix` if it has none, so the legacy pdf.js build
 * the extension bundle inlines can evaluate. Called from `pdf.ts` immediately
 * before the dynamic import, and never over an existing `DOMMatrix`: a host that
 * really has one (the browser, or a node that resolved `@napi-rs/canvas`) keeps
 * the better implementation.
 */
export function ensureDomMatrix(): void {
  // `Reflect` rather than `globalThis.DOMMatrix`: this project's tsconfig has no
  // DOM lib, so the only other way to name the property is a type assertion, and
  // `no-unsafe-type-assertion` refuses it for a global this file cannot name.
  if (Reflect.get(globalThis, 'DOMMatrix')) return;
  Reflect.set(globalThis, 'DOMMatrix', AffineMatrix);
}
