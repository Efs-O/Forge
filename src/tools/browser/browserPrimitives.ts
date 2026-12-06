/** Shared stateless browser primitives; `render_html_to_image` uses them without opening a session, and `BrowserSessionManager` re-exports them for existing imports. */

/**
 * The configured system browser channel (plan §4.1). Used as-is — no silent
 * fallback (Claude condition 2): if the configured channel's browser is not
 * installed, `launch` throws naming the alternative. `chromium` (Playwright's
 * downloaded build) is a last resort requiring a manual user-run install.
 */
export type BrowserChannel = 'chrome' | 'msedge' | 'chromium';

/** A raw screenshot: PNG bytes plus its true dimensions (for the text). */
export interface BrowserScreenshot {
  png: Buffer;
  width: number;
  height: number;
}

/** Loads `playwright-core` only when needed; `render_html_to_image` shares this import, and it does not apply the interactive `permissions.browser.enabled` gate. */
export function getPlaywright(): typeof import('playwright-core') {
  // Deliberate lazy require: playwright-core is external (shipped intact in
  // dist/node_modules) and must not load at module top (12.8 MB on every
  // activation). See B4.
  // Proof: Node require('playwright-core') returns the playwright-core module at runtime; static import is forbidden for lazy loading.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('playwright-core') as typeof import('playwright-core');
}

/** A real web origin (http/https) — the only kind that has an exfil surface. */
export function webOriginOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    return undefined; // about:blank, data:, chrome:, file:, …
  } catch {
    return undefined;
  }
}

/**
 * True PNG dimensions from the IHDR box (no full decode needed). Exported for
 * `render_html_to_image`, which reports the size of the PNG it just made and
 * caps a `full_page` capture by its real height; a second copy of this reader
 * is a second place to get the IHDR offset wrong.
 */
export function pngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length < 24) return { width: 0, height: 0 };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
