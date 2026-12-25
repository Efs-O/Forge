import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import * as path from 'node:path';
import type { CDPSession, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { launchSeededBrowser, type SeededBrowser } from '../../src/tools/browser/seededBrowser';

/**
 * The Forge chip and the word FORGE beside it must look level. Layout boxes cannot show that:
 * the boxes were level while the drawn chip sat almost two pixels low. So this draws the header
 * at each common display scale and compares the middle of the drawn pixels of the two.
 */
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCALES = [1, 1.125, 1.25, 1.5, 1.75, 2];
const FONTS = ["'Segoe UI'", 'Arial'];
/** In CSS pixels. The letters snap to whole screen pixels, so 0 is not reachable at every scale. */
const LEVEL_WITHIN = 0.5;
/** Whole screen pixels at every scale above. */
const VIEW = { width: 320, height: 160 };

interface Span {
  left: number;
  right: number;
}

async function headerHtml(font: string): Promise<string> {
  const styles = await Promise.all(
    ['base.css', 'layout.css', 'chat-header.css'].map((name) =>
      readFile(path.join(ROOT, 'webview-ui/styles', name), 'utf8'),
    ),
  );
  const svg = await readFile(path.join(ROOT, 'assets/icon.svg'), 'utf8');
  const mask = `url(&quot;data:image/svg+xml,${encodeURIComponent(svg)}&quot;)`;
  return (
    `<style>${styles.join('\n')}\n:root{--forge-brand:#fff !important;` +
    `--vscode-font-family:${font};--vscode-sideBar-background:#000}` +
    `body{margin:0;background:#000;font-family:${font}}</style>` +
    `<div id="forge-header"><div id="forge-brand">` +
    `<span id="forge-mark" style="mask-image:${mask}"></span>` +
    `<span id="forge-wordmark">Forge</span></div></div>`
  );
}

/** The chip's span, and the span of the last letter: E is flat at the top and the bottom. */
function spans(page: Page): Promise<{ chip: Span; letter: Span }> {
  return page.evaluate(() => {
    const chip = document.querySelector('#forge-mark')!.getBoundingClientRect();
    const range = document.createRange();
    const text = document.querySelector('#forge-wordmark')!.firstChild!;
    range.setStart(text, 4);
    range.setEnd(text, 5);
    const letter = range.getBoundingClientRect();
    return {
      chip: { left: chip.left, right: chip.right },
      letter: { left: letter.left, right: letter.right },
    };
  });
}

/** The brightest pixel of each screen row inside `span`, from 0 to 1. The browser reads the PNG. */
function rowBrightness(page: Page, png: string, span: Span, scale: number): Promise<number[]> {
  return page.evaluate(
    async ({ png, from, to }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const pen = canvas.getContext('2d')!;
      pen.drawImage(image, 0, 0);
      return Array.from({ length: image.height }, (_, y) => {
        const { data } = pen.getImageData(from, y, to - from, 1);
        return Math.max(...data.filter((_value, index) => index % 4 === 1)) / 255;
      });
    },
    { png, from: Math.floor(span.left * scale), to: Math.ceil(span.right * scale) },
  );
}

/** The middle of what is drawn, in screen pixels; a faint edge row counts in part. */
function drawnMiddle(rows: number[]): number {
  const drawn = rows.flatMap((value, y) => (value > 0.08 ? [y] : []));
  const first = drawn[0];
  const last = drawn.at(-1);
  if (first === undefined || last === undefined) throw new Error('nothing was drawn');
  const top = first + 1 - (rows[first] ?? 0);
  const bottom = last + (rows[last] ?? 0);
  return (top + bottom) / 2;
}

async function chipBelowLetters(page: Page, cdp: CDPSession, scale: number): Promise<number> {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    ...VIEW,
    deviceScaleFactor: scale,
    mobile: false,
  });
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  const { chip, letter } = await spans(page);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const chipRows = await rowBrightness(page, shot.data, chip, scale);
  const letterRows = await rowBrightness(page, shot.data, letter, scale);
  expect(chipRows.length, `the picture is not drawn at ${String(scale)}x`).toBe(
    VIEW.height * scale,
  );
  return (drawnMiddle(chipRows) - drawnMiddle(letterRows)) / scale;
}

describe('the Forge chip in the header', () => {
  it('is level with the letters at every display scale', async (ctx) => {
    const cache = path.join(ROOT, 'node_modules/.cache');
    await mkdir(cache, { recursive: true });
    const temp = await mkdtemp(path.join(cache, 'forge-header-icon-'));
    let session: SeededBrowser;
    try {
      session = await launchSeededBrowser({
        channel: 'msedge',
        headless: true,
        env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp },
        context: { viewport: VIEW },
      });
    } catch (error) {
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      ctx.skip(`Edge is unavailable on this host: ${String(error)}`);
      return;
    }
    try {
      const page = await session.context.newPage();
      const cdp = await session.context.newCDPSession(page);
      const found: string[] = [];
      const off: string[] = [];
      for (const font of FONTS) {
        await page.setContent(await headerHtml(font));
        for (const scale of SCALES) {
          const below = await chipBelowLetters(page, cdp, scale);
          const line = `${font} at ${String(scale)}x: ${below.toFixed(2)}`;
          found.push(line);
          if (Math.abs(below) > LEVEL_WITHIN) off.push(line);
        }
      }
      expect(off, `pixels the chip is below the letters:\n${found.join('\n')}`).toEqual([]);
    } finally {
      await session.close();
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);
});
