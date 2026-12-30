import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';
import { launchSeededBrowser, type SeededBrowser } from '../../src/tools/browser/seededBrowser';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function missingEdge(error: unknown): boolean {
  return /browserType\.launch|Executable doesn't exist|please run.*install|channel .*not found|msedge could not be launched/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

// The viewport where #prompt-lane .lane-end measures 157.8px (probe-measured):
// inside the 130-190px window where the container rules hide the budget label
// but keep the bar. The test below re-measures the lane and pins the range, so
// a layout shift that moves it out of the window fails loudly.
const MID_LANE_VIEWPORT_WIDTH = 640;

describe('session layout rendering in Edge', () => {
  it('keeps the compact header, aligned rows and theme-token contrast at narrow and wide widths', async (ctx) => {
    const cache = path.join(ROOT, 'node_modules/.cache');
    await mkdir(cache, { recursive: true });
    const temp = await mkdtemp(path.join(cache, 'forge-session-layout-'));
    let session: SeededBrowser;
    try {
      session = await launchSeededBrowser({
        channel: 'msedge',
        headless: true,
        env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp },
        context: { viewport: { width: 900, height: 800 } },
      });
    } catch (error) {
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (missingEdge(error)) {
        ctx.skip(`Edge is unavailable on this host: ${String(error)}`);
        return;
      }
      throw error;
    }

    try {
      const bundle = await esbuild.build({
        entryPoints: [path.join(ROOT, 'test/support/SessionLayoutBrowserFixture.tsx')],
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        jsxImportSource: 'react',
      });
      const styles = await Promise.all(
        [
          'base.css',
          'layout.css',
          'chat-header.css',
          'sessions-panel.css',
          'history-rows.css',
          'input.css',
          'model-selector.css',
        ].map((name) => readFile(path.join(ROOT, 'webview-ui/styles', name), 'utf8')),
      );
      const page = await session.context.newPage();
      page.setDefaultTimeout(5000);
      page.on('pageerror', (error) => {
        throw new Error(`session layout fixture failed: ${error.message}`);
      });
      await page.setContent(
        `<style>${styles.join('\n')}\n` +
          `:root { --vscode-sideBar-background:#202020; --vscode-foreground:#f0f0f0; ` +
          `--vscode-descriptionForeground:#a0a0a0; --vscode-badge-background:#555; ` +
          `--vscode-badge-foreground:#fff; --vscode-testing-iconPassed:#73c991; ` +
          `--vscode-charts-green:#73c991; --vscode-errorForeground:#f48771; ` +
          `--vscode-charts-orange:#cd9178; ` +
          `--vscode-editorWidget-background:#252526; --vscode-widget-border:#444; }` +
          `body { margin:0; width:100vw; overflow-x:hidden; }` +
          `</style><div id="root"></div>`,
      );
      await page.evaluate(() => {
        (window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
          postMessage: () => undefined,
          getState: () => undefined,
          setState: () => undefined,
        });
      });
      await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
      await page.locator('#history-open-list .history-item-title').first().waitFor();

      const wide = await page.evaluate(() => {
        const box = (selector: string) => {
          const rect = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          };
        };
        const titles = Array.from(
          document.querySelectorAll<HTMLElement>('#history-open-list .history-item-title'),
        );
        const groups = Array.from(document.querySelectorAll<HTMLElement>('.agent-link-group'));
        const budget = document.querySelector<HTMLElement>('#token-budget');
        const budgetDisplayed = budget !== null && getComputedStyle(budget).display !== 'none';
        const budgetLabel = document.querySelector<HTMLElement>('#token-budget-label');
        const budgetLabelDisplayed =
          budgetLabel !== null && getComputedStyle(budgetLabel).display !== 'none';
        const modelBox = document
          .querySelector<HTMLElement>('#prompt-lane .ms-root')!
          .getBoundingClientRect();
        const budgetBox = budget?.getBoundingClientRect();
        return {
          logo: box('#forge-logo'),
          titleSize: getComputedStyle(document.querySelector('#chat-header-title')!).fontSize,
          tabBottom: box('.history-tablist').bottom,
          firstRowTop: box('#history-open-list .history-item-row').top,
          titleLefts: titles.map((title) => title.getBoundingClientRect().left),
          groupBoxes: groups.map((group) => {
            const rect = group.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
          }),
          toolbar: box('#chats-toolbar-actions'),
          brand: box('#forge-logo'),
          headerBackground: getComputedStyle(document.querySelector('#forge-header')!)
            .backgroundColor,
          send: box('#btn-send'),
          viewportWidth: document.documentElement.clientWidth,
          budgetDisplayed,
          budgetLabelDisplayed,
          budgetOverlapsModel:
            budgetDisplayed && budgetBox !== undefined
              ? budgetBox.left < modelBox.right &&
                budgetBox.right > modelBox.left &&
                budgetBox.top < modelBox.bottom &&
                budgetBox.bottom > modelBox.top
              : false,
          // Criterion 1 and 2, scoped: the controls sit in the top bar and the
          // chat title row carries neither; the budget sits in the lane, first,
          // and not in the top bar.
          stripInHeader: document.querySelector('#forge-header #agent-links-strip') !== null,
          toolbarInHeader: document.querySelector('#forge-header #chats-toolbar-actions') !== null,
          chatHeaderCarriesNeither:
            document.querySelectorAll(
              '#chat-header #agent-links-strip, #chat-header #chats-toolbar-actions',
            ).length === 0,
          budgetInHeader: document.querySelector('#forge-header #token-budget') !== null,
          cardRadius: getComputedStyle(document.querySelector('#forge-chat-card')!).borderRadius,
          cardHoldsPanelAndComposer: (() => {
            const card = document.querySelector('#forge-chat-card');
            return (
              card !== null &&
              card.querySelector('#chats-panel') !== null &&
              card.querySelector('#composer-area') !== null
            );
          })(),
          cardOverflow: getComputedStyle(document.querySelector('#forge-chat-card')!).overflow,
          composerGapToCardBottom:
            document.querySelector('#forge-chat-card')!.getBoundingClientRect().bottom -
            document.querySelector('#composer-area')!.getBoundingClientRect().bottom,
          budgetFirstInLane:
            document.querySelector<HTMLElement>('#prompt-lane .lane-end')!.firstElementChild?.id ===
            'token-budget',
        };
      });
      expect(wide.logo.width).toBe(94);
      expect(wide.logo.height).toBe(24);
      expect(wide.titleSize).toBe('14px');
      expect(wide.firstRowTop - wide.tabBottom).toBeGreaterThanOrEqual(8);
      expect(wide.firstRowTop - wide.tabBottom).toBeLessThanOrEqual(14);
      expect(wide.titleLefts[0]).toBe(wide.titleLefts[1]);
      expect(wide.groupBoxes).toHaveLength(2);
      expect(wide.groupBoxes[0]!.right).toBeLessThanOrEqual(wide.groupBoxes[1]!.left);
      // The top bar is transparent on the frame, and the groups and toolbar share
      // it: no group overlaps the toolbar or the brand beside it on row 1.
      expect(wide.headerBackground).toBe('rgba(0, 0, 0, 0)');
      // The rounded chat card holds the session panel and the composer.
      expect(wide.cardRadius).not.toBe('0px');
      expect(wide.cardHoldsPanelAndComposer).toBe(true);
      // Nothing clips the card: the slash menu and history flyout overflow it.
      expect(wide.cardOverflow).toBe('visible');
      // The composer is pinned at the card's bottom (border plus input padding).
      expect(wide.composerGapToCardBottom).toBeGreaterThanOrEqual(0);
      expect(wide.composerGapToCardBottom).toBeLessThanOrEqual(12);
      expect(
        wide.groupBoxes.every(
          (group) => group.right <= wide.toolbar.left || group.top >= wide.toolbar.bottom,
        ),
      ).toBe(true);
      expect(
        wide.groupBoxes.every(
          (group) => group.left >= wide.brand.right || group.top >= wide.brand.bottom,
        ),
      ).toBe(true);
      // The composer at 900px: send inside the viewport on both edges, the
      // budget displayed with its label and clear of the model selector.
      expect(wide.send.left).toBeGreaterThanOrEqual(0);
      expect(wide.send.right).toBeLessThanOrEqual(wide.viewportWidth);
      expect(wide.budgetDisplayed).toBe(true);
      expect(wide.budgetLabelDisplayed).toBe(true);
      expect(wide.budgetOverlapsModel).toBe(false);
      expect(wide.stripInHeader).toBe(true);
      expect(wide.toolbarInHeader).toBe(true);
      expect(wide.chatHeaderCarriesNeither).toBe(true);
      expect(wide.budgetInHeader).toBe(false);
      expect(wide.budgetFirstInLane).toBe(true);

      // The 190px label rule, pinned on both sides: at a viewport where the
      // lane measures 130-190px the label is hidden and the bar stays; at 900px
      // (above) the label is displayed. The measured lane width must land in
      // 131-189, so a layout shift that moves it out of the window fails loudly.
      await page.setViewportSize({ width: MID_LANE_VIEWPORT_WIDTH, height: 800 });
      const mid = await page.evaluate(() => {
        const lane = document.querySelector<HTMLElement>('#prompt-lane .lane-end')!;
        const label = document.querySelector<HTMLElement>('#token-budget-label');
        const budget = document.querySelector<HTMLElement>('#token-budget');
        const shown = (element: HTMLElement | null): boolean =>
          element !== null && getComputedStyle(element).display !== 'none';
        return {
          laneWidth: lane.getBoundingClientRect().width,
          labelShown: shown(label),
          budgetShown: shown(budget),
        };
      });
      expect(mid.laneWidth).toBeGreaterThanOrEqual(131);
      expect(mid.laneWidth).toBeLessThanOrEqual(189);
      expect(mid.labelShown).toBe(false);
      expect(mid.budgetShown).toBe(true);

      await page.locator('#history-tab-archived').click();
      const archivedTitleLefts = await page
        .locator('#history-list .history-item-title')
        .evaluateAll((titles) => titles.map((title) => title.getBoundingClientRect().left));
      expect(archivedTitleLefts).toHaveLength(2);
      expect(archivedTitleLefts[0]).toBe(archivedTitleLefts[1]);
      await page.locator('#history-tab-chats').click();

      for (const width of [420, 320]) {
        await page.setViewportSize({ width, height: 800 });
        await page.waitForFunction(
          (targetWidth) => document.documentElement.scrollWidth <= targetWidth,
          width,
          { timeout: 5000 },
        );
        // The history panel keeps its own geometry at every width.
        const narrow = await page.evaluate(() => ({
          viewportWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          panelWidth: document.querySelector<HTMLElement>('#history-panel')!.getBoundingClientRect()
            .width,
          titleLefts: Array.from(
            document.querySelectorAll<HTMLElement>('#history-open-list .history-item-title'),
          ).map((title) => title.getBoundingClientRect().left),
          cardRadius: getComputedStyle(document.querySelector('#forge-chat-card')!).borderRadius,
        }));
        expect(narrow.viewportWidth).toBe(width);
        // The card's radius steps down at the 360px breakpoint.
        expect(narrow.cardRadius).toBe(width <= 360 ? '8px' : '10px');
        expect(narrow.scrollWidth).toBeLessThanOrEqual(width);
        expect(narrow.panelWidth).toBeLessThanOrEqual(width);
        expect(narrow.titleLefts[0]).toBe(narrow.titleLefts[1]);

        // Many links (4 agent links + 7 Forge chats): the strip takes a
        // full-width, right-aligned second row; brand and toolbar stay on row 1.
        await page.evaluate(() => window.setSessionLayoutLinks('many'));
        // The link case is React state: wait until the chips have committed.
        await page.waitForFunction(
          (count) => document.querySelectorAll('.agent-link-group').length === count,
          11,
          { timeout: 5000 },
        );
        const many = await page.evaluate(() => {
          const box = (selector: string) => {
            const rect = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
          };
          const groups = Array.from(document.querySelectorAll<HTMLElement>('.agent-link-group'));
          return {
            scrollWidth: document.documentElement.scrollWidth,
            groupBoxes: groups.map((group) => {
              const rect = group.getBoundingClientRect();
              return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
            }),
            brand: box('#forge-logo'),
            toolbar: box('#chats-toolbar-actions'),
            strip: box('#agent-links-strip'),
            header: box('#forge-header'),
          };
        });
        expect(many.scrollWidth).toBeLessThanOrEqual(width);
        // 4 agent groups + 6 Forge chips + the +1 overflow chip.
        expect(many.groupBoxes).toHaveLength(11);
        for (const group of many.groupBoxes) {
          const clearOfToolbar =
            group.right <= many.toolbar.left ||
            group.left >= many.toolbar.right ||
            group.bottom <= many.toolbar.top ||
            group.top >= many.toolbar.bottom;
          expect(clearOfToolbar).toBe(true);
          // Second row: every chip's top is at or below the toolbar's bottom.
          expect(group.top).toBeGreaterThanOrEqual(many.toolbar.bottom);
        }
        const sameRow =
          many.brand.bottom > many.toolbar.top && many.toolbar.bottom > many.brand.top;
        expect(sameRow).toBe(true);
        // Heights differ (24px brand, 32px buttons), so the tops differ by a few px.
        expect(Math.abs(many.brand.top - many.toolbar.top)).toBeLessThanOrEqual(8);
        expect(many.header.right - many.strip.right).toBeLessThanOrEqual(12);

        // One link: above 360px the chip shares row 1 left of the toolbar; at
        // 360px and below the strip still takes the full-width second row, with
        // the lone chip right-aligned within 12px of the header's right edge.
        await page.evaluate(() => window.setSessionLayoutLinks('one'));
        await page.waitForFunction(
          (count) => document.querySelectorAll('.agent-link-group').length === count,
          1,
          { timeout: 5000 },
        );
        const one = await page.evaluate(() => {
          const box = (selector: string) => {
            const rect = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
          };
          const groups = Array.from(document.querySelectorAll<HTMLElement>('.agent-link-group'));
          return {
            scrollWidth: document.documentElement.scrollWidth,
            groupBoxes: groups.map((group) => {
              const rect = group.getBoundingClientRect();
              return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
            }),
            brand: box('#forge-logo'),
            toolbar: box('#chats-toolbar-actions'),
            strip: box('#agent-links-strip'),
            header: box('#forge-header'),
          };
        });
        expect(one.scrollWidth).toBeLessThanOrEqual(width);
        expect(one.groupBoxes).toHaveLength(1);
        const chip = one.groupBoxes[0]!;
        const chipSharesRow = chip.bottom > one.toolbar.top && one.toolbar.bottom > chip.top;
        if (width === 420) {
          expect(chipSharesRow).toBe(true);
          expect(chip.right).toBeLessThanOrEqual(one.toolbar.left);
        } else {
          expect(chip.top).toBeGreaterThanOrEqual(one.toolbar.bottom);
          const brandAndToolbar =
            one.brand.bottom > one.toolbar.top && one.toolbar.bottom > one.brand.top;
          expect(brandAndToolbar).toBe(true);
          // The strip keeps its own row and the lone chip sits at its right
          // end, within 12px of the header's right edge.
          expect(one.header.right - one.strip.right).toBeLessThanOrEqual(12);
          expect(one.header.right - chip.right).toBeLessThanOrEqual(12);
        }

        // Composer: send inside the viewport; a displayed budget never overlaps
        // the model selector (the container rules hide it on these narrow lanes).
        const composer = await page.evaluate(() => {
          const send = document.querySelector<HTMLElement>('#btn-send')!.getBoundingClientRect();
          const budget = document.querySelector<HTMLElement>('#token-budget');
          const displayed = budget !== null && getComputedStyle(budget).display !== 'none';
          const budgetBox = budget?.getBoundingClientRect();
          const model = document
            .querySelector<HTMLElement>('#prompt-lane .ms-root')!
            .getBoundingClientRect();
          // Left to right, so any overlap shows between neighbours.
          const lane = [
            '#attach-btn',
            '#remote-chip',
            '#clanker-toggle',
            '.ms-root',
            '#mic-btn',
            '#btn-send',
          ];
          const boxes = lane.map((selector) =>
            document
              .querySelector<HTMLElement>(`#prompt-lane ${selector}`)!
              .getBoundingClientRect(),
          );
          return {
            laneOverlaps: lane.filter(
              (_, index) => index > 0 && boxes[index]!.left < boxes[index - 1]!.right - 0.5,
            ),
            modelNameWidth: document
              .querySelector<HTMLElement>('#prompt-lane .ms-trigger-name')!
              .getBoundingClientRect().width,
            sendInside: send.left >= 0 && send.right <= document.documentElement.clientWidth,
            overlapsModel:
              displayed && budgetBox !== undefined
                ? budgetBox.left < model.right &&
                  budgetBox.right > model.left &&
                  budgetBox.top < model.bottom &&
                  budgetBox.bottom > model.top
                : false,
          };
        });
        expect(composer.sendInside).toBe(true);
        expect(composer.overlapsModel).toBe(false);
        expect(composer.laneOverlaps).toEqual([]);
        expect(composer.modelNameWidth).toBeGreaterThan(20);
      }

      // Recording puts a timer beside the mic; the test browser records nothing,
      // so the timer goes in by hand. Every width from narrow to wide must keep
      // the controls apart, budget bar included.
      await page.evaluate(() => {
        const timer = document.createElement('span');
        timer.className = 'voice-timer';
        timer.textContent = '12:34';
        document.querySelector('#prompt-lane .voice-cluster')!.prepend(timer);
      });
      const recordingOverlaps: string[] = [];
      for (let width = 300; width <= 900; width += 10) {
        await page.setViewportSize({ width, height: 800 });
        const hits = await page.evaluate(() => {
          const shown = [
            '#attach-btn',
            '#remote-chip',
            '#clanker-toggle',
            '.ms-root',
            '#token-budget',
            '.voice-timer',
            '#mic-btn',
            '#btn-send',
          ]
            .map((selector) => ({
              selector,
              box: document
                .querySelector<HTMLElement>(`#prompt-lane ${selector}`)!
                .getBoundingClientRect(),
            }))
            .filter(({ box }) => box.width > 0);
          return shown
            .filter(({ box }, i) => i > 0 && box.left < shown[i - 1]!.box.right - 0.5)
            .map(({ selector }) => selector);
        });
        recordingOverlaps.push(...hits.map((selector) => `${width}px ${selector}`));
      }
      expect(recordingOverlaps).toEqual([]);
      await page.evaluate(() => document.querySelector('#prompt-lane .voice-timer')!.remove());

      for (const theme of ['dark', 'light'] as const) {
        await page.evaluate((value) => window.setSessionLayoutTheme(value), theme);
        const colors = await page.evaluate(() => ({
          wordmark: getComputedStyle(document.querySelector('#forge-wordmark')!).fill,
          mark: getComputedStyle(document.querySelector('#forge-mark rect')!).fill,
          title: getComputedStyle(document.querySelector('#chat-header-title')!).color,
          chats: getComputedStyle(document.querySelector('.history-tab-count--chats')!).color,
          archived: getComputedStyle(document.querySelector('.history-tab-count--archived')!).color,
        }));
        expect(colors.wordmark).not.toBe(colors.title);
        expect(colors.mark).toBe('rgb(148, 148, 148)');
        expect(colors.wordmark).toBe(colors.mark);
        expect(colors.chats).not.toBe(colors.archived);
        expect(colors.wordmark).not.toBe('');
        await page.screenshot({ path: path.join(cache, `forge-session-layout-${theme}-320.png`) });
      }
      // The transcript's bottom edge fades out in the default themes and keeps a
      // hard edge in high contrast (layout.css: `.messages-pane` and its override).
      const maskFor = async (theme: 'dark' | 'high-contrast'): Promise<string> => {
        await page.evaluate((value) => window.setSessionLayoutTheme(value), theme);
        return page.evaluate(
          () => getComputedStyle(document.getElementById('messages-pane')!).maskImage,
        );
      };
      expect(await maskFor('dark')).not.toBe('none');
      expect(await maskFor('high-contrast')).toBe('none');
      await page.emulateMedia({ forcedColors: 'active' });
      await page.locator('.history-item-close').first().focus();
      await page.screenshot({ path: path.join(cache, 'forge-session-layout-320.png') });
      const forced = await page.evaluate(() => ({
        title: document.querySelector<HTMLElement>('#chat-header-title')!.getBoundingClientRect()
          .width,
        tabs: document.querySelectorAll('.history-tab').length,
        closeVisibility: getComputedStyle(document.querySelector('.history-item-close')!)
          .visibility,
      }));
      expect(forced.title).toBeGreaterThan(0);
      expect(forced.tabs).toBe(3);
      expect(forced.closeVisibility).not.toBe('hidden');

      await page.setViewportSize({ width: 900, height: 800 });
      // The slash menu: capped and scrollable, so the send button stays on
      // screen, and arrow keys bring the highlighted row into view.
      await page.locator('#prompt').fill('/');
      await page.locator('#slash-menu').waitFor();
      const menuMaxHeight = await page
        .locator('#slash-menu')
        .evaluate((el) => getComputedStyle(el).maxHeight);
      expect(menuMaxHeight).toBe('320px');
      for (let step = 0; step < 20; step++) {
        await page.locator('#prompt').press('ArrowDown');
      }
      const menuBox = await page.locator('#slash-menu').boundingBox();
      const selectedBox = await page.locator('#slash-menu .slash-item.selected').boundingBox();
      const sendBox = await page.locator('#btn-send').boundingBox();
      expect(menuBox!.height).toBeLessThanOrEqual(320);
      expect(selectedBox!.y).toBeGreaterThanOrEqual(menuBox!.y - 1);
      expect(selectedBox!.y + selectedBox!.height).toBeLessThanOrEqual(
        menuBox!.y + menuBox!.height + 1,
      );
      expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(800);
      expect(sendBox!.x + sendBox!.width).toBeLessThanOrEqual(900);
      // Clear the text rather than Escape: Escape also dismisses the history flyout.
      await page.locator('#prompt').fill('');
      await page.locator('#slash-menu').waitFor({ state: 'detached' });

      await page.emulateMedia({ forcedColors: 'none' });
      await page.setViewportSize({ width: 1400, height: 800 });
      await page.evaluate(() => {
        document.body.style.zoom = '1.5';
        document.body.style.width = 'calc(100vw / 1.5)';
      });
      const row = page.locator('#history-open-list .history-item-row').first();
      const status = row.locator('.history-item-meta');
      expect(await status.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      expect((await row.boundingBox())!.height).toBeLessThanOrEqual(45);
      await page.screenshot({ path: path.join(cache, 'forge-session-layout-corrected-150.png') });

      // Use real browser clicks, including controls without hover and the menu
      // on the last visible row. No-op render callbacks hid these regressions.
      await row.locator('.history-item-keep-open').click();
      expect(await row.locator('.history-item-keep-open').getAttribute('aria-pressed')).toBe(
        'false',
      );
      await row.locator('.history-item').click();
      await page.locator('#history-open-list .history-item-close').last().click();
      expect(await page.locator('#history-open-list .history-item-row').count()).toBe(1);
      await page.locator('#history-tab-archived').click();
      const archivedRow = page.locator('#history-list .history-item-row').last();
      await archivedRow.locator('.history-item-kebab').click();
      const menu = page.getByRole('menu');
      expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(0);
      await menu.getByRole('menuitem', { name: 'Rename' }).click();
      await page.locator('.history-rename-input').fill('Renamed chat');
      await page.locator('.history-rename-input').press('Enter');
      await archivedRow.locator('.history-item-kebab').click();
      await page.getByRole('menuitem', { name: 'Delete' }).click();
      await archivedRow.locator('.history-item').click();
      await page.locator('#history-tab-jobs').click();
      await page.locator('#history-jobs-list .history-item').click();
      await page.locator('#history-toolbar-btn').click();
      expect(await page.locator('#history-panel').isVisible()).toBe(false);
      await page.getByRole('button', { name: 'Unlink Codex', exact: true }).click();
      await page.locator('#tab-new-btn').click();
      expect(await page.locator('#chat-header-title').textContent()).toBe('Untitled chat');
      const actions = await page.evaluate(() => window.sessionLayoutActions);
      expect(actions).toEqual(
        expect.arrayContaining([
          'pin:open-codex:false',
          'switch:open-codex',
          'close:open-you',
          'rename:closed-open-you:Renamed chat',
          'delete:closed-open-you',
          'restore:closed-open-you',
          'unlink:codex',
          'job:job-check',
          'new',
        ]),
      );

      // High contrast: no frame and no card, so the card has no radius.
      await page.evaluate(() => document.body.classList.add('vscode-high-contrast'));
      const highContrastRadius = await page.evaluate(
        () => getComputedStyle(document.querySelector('#forge-chat-card')!).borderRadius,
      );
      expect(highContrastRadius).toBe('0px');
    } finally {
      await session.close();
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30000);
});
