// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppMessage } from '../../webview-ui/src/messageOps';

/**
 * DOM tests for the tool row. The behaviour under test is the one that used to
 * be impossible: a long result (a delegated agent's report) stays readable and
 * collapsible instead of being flattened to a 600-char single-line preview.
 */

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let posted: unknown[] = [];

(
  globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (msg: unknown) => void } }
).acquireVsCodeApi = () => ({
  postMessage: (msg: unknown) => {
    posted.push(msg);
  },
});

const { ToolRow } = await import('../../webview-ui/src/components/ToolRow');
const React = await import('react');
const { resetDisclosures } = await import('../../webview-ui/src/disclosureState');

const LONG_REPORT =
  ['# Report', '', 'First paragraph.', '', 'Second paragraph.'].join('\n') + '\n'.padEnd(400, 'x');

function toolMessage(extra: Partial<AppMessage> = {}): AppMessage {
  return {
    id: 't1',
    role: 'tool',
    content: 'codex → Summary line',
    toolName: 'codex',
    ...extra,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetDisclosures();
  posted = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(message: AppMessage): void {
  act(() => {
    root.render(React.createElement(ToolRow, { message }));
  });
}

describe('ToolRow', () => {
  it('shows a short result inline when its call row is opened', () => {
    render(toolMessage({ toolResult: 'ok', toolResultTotal: 2 }));

    expect(container.querySelector('.tool-row-toggle')).not.toBeNull();
    expect(container.querySelector('.tool-row-body')).toBeNull();
    expect(container.querySelector('.tool-row-name')?.textContent).toBe('codex');
    expect(container.querySelector('.tool-row-detail')?.textContent).toBe('Summary line');
    expect(container.textContent).not.toContain('ok');
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    expect(container.querySelector('.tool-row-body')?.textContent).toContain('ok');
    expect(container.querySelector('.tool-row-output-label')).toBeNull();
    expect(container.querySelector('.folded-content-toggle')).toBeNull();
  });

  it('collapses a long result behind a toggle and reports its size', () => {
    render(toolMessage({ toolResult: LONG_REPORT, toolResultTotal: 3100 }));

    expect(container.querySelector('.tool-row-body')).toBeNull();
    expect(container.querySelector('.tool-row-size')?.textContent).toBe('3.1k chars');
  });

  it('keeps an opened result visible across a row remount', () => {
    const message = toolMessage({ toolResult: LONG_REPORT, toolResultTotal: 3100 });
    render(message);
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    act(() => root.render(React.createElement('div')));
    render(message);
    expect(container.querySelector('.tool-row-body')).not.toBeNull();
  });

  it('keeps a live shell result collapsed until explicitly opened, across sync and remount', () => {
    const shell = toolMessage({
      toolName: 'run_command',
      content: 'run_command → npm test',
      toolDetail: 'npm test '.repeat(20),
      toolResult: 'test output '.repeat(20),
    });
    render(shell);
    expect(container.querySelector('.tool-row-body')).toBeNull();

    render({ ...shell, toolResult: `${shell.toolResult}more output` });
    expect(container.querySelector('.tool-row-body')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    act(() => root.render(React.createElement('div')));
    render({ ...shell, toolResultTotal: 400 });
    expect(container.querySelector('.tool-row-body')).not.toBeNull();
  });

  it('does not add a nested result row and opens failures for their message', () => {
    act(() =>
      root.render(
        React.createElement(ToolRow, {
          message: toolMessage({ toolResult: 'ok', toolResultTotal: 2 }),
          nested: true,
        }),
      ),
    );
    expect(container.querySelector('.tool-row-name')?.textContent).toBe('codex');
    expect(container.querySelector('.tool-row-body')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    expect(container.querySelector('.tool-row-body')?.textContent).toContain('ok');
    expect(container.querySelector('.tool-row-output-label')).toBeNull();

    render(toolMessage({ toolResult: `Error: ${LONG_REPORT}`, toolIsError: true }));
    expect(container.querySelector('.msg-tool-row-error')).not.toBeNull();
    expect(container.querySelector('.tool-row-body')?.textContent).not.toContain('Error:');
    expect(container.querySelector('.folded-content-toggle')?.textContent).toBe('Show all');
    act(() => container.querySelector<HTMLButtonElement>('.folded-content-toggle')!.click());
    expect(container.querySelector('.tool-row-body')?.textContent).toContain('Error:');
  });

  it('expands a prose result to the full report with its structure intact', () => {
    render(
      toolMessage({
        toolName: 'ask_local_agent',
        toolResult: LONG_REPORT,
        toolResultTotal: 3100,
      }),
    );

    act(() => {
      container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click();
    });

    expect(container.querySelector('.folded-content-body')?.textContent).not.toContain('Report');
    act(() => container.querySelector<HTMLButtonElement>('.folded-content-toggle')!.click());
    const body = container.querySelector('.tool-row-body')!;
    // Markdown, not a flattened single line: the heading and both paragraphs survive.
    expect(body.querySelector('h1')?.textContent).toBe('Report');
    expect(body.querySelectorAll('p').length).toBeGreaterThanOrEqual(2);
    expect(body.textContent).toContain('Second paragraph.');
  });

  it('renders a file read verbatim rather than as markdown', () => {
    // A YAML comment is not an H1. Rendering read_file as markdown turned every
    // `# comment` line in config.yaml into a 2em banner inside a 12px row.
    const yaml = ['# personal', 'models:', '  - name: gemma'].join('\n').padEnd(400, ' ');
    render(toolMessage({ toolName: 'read_file', toolResult: yaml, toolResultTotal: 400 }));

    act(() => {
      container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click();
    });

    const body = container.querySelector('.tool-row-body')!;
    expect(body.querySelector('h1')).toBeNull();
    expect(body.querySelector('.tool-row-verbatim')?.textContent).toContain('# personal');
  });

  it('shows the Command block only when the row target is clipped', () => {
    render(toolMessage({ toolDetail: 'npm test '.repeat(20) }));
    const target = container.querySelector<HTMLElement>('.tool-row-detail')!;
    Object.defineProperties(target, {
      scrollWidth: { configurable: true, value: 80 },
      clientWidth: { configurable: true, value: 80 },
    });
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    expect(container.querySelector('.tool-row-command')).toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    render(toolMessage({ toolDetail: 'npm test '.repeat(20) }));
    const clipped = container.querySelector<HTMLElement>('.tool-row-detail')!;
    Object.defineProperties(clipped, {
      scrollWidth: { configurable: true, value: 200 },
      clientWidth: { configurable: true, value: 80 },
    });
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    expect(container.querySelector('.tool-row-command-label')?.textContent).toBe('Command');
  });

  it('folds multiline commands in the regular ToolRow body too', () => {
    const command = 'cd "/workspace" && python -c "print(1)"\npython -c "print(2)"';
    render(toolMessage({ toolName: 'run_command', toolDetail: command, toolResult: 'done' }));
    const target = container.querySelector<HTMLElement>('.tool-row-detail')!;
    Object.defineProperties(target, {
      scrollWidth: { configurable: true, value: 200 },
      clientWidth: { configurable: true, value: 80 },
    });
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());

    const commandToggle = container.querySelector<HTMLButtonElement>('.tool-row-command-toggle')!;
    expect(commandToggle.textContent).toContain('Command · 2 lines');
    expect(commandToggle.textContent).toContain('python -c "print(1)"');
    expect(container.querySelector('.tool-row-command code')).toBeNull();
    act(() => commandToggle.click());
    expect(container.querySelector('.tool-row-command code')?.textContent).toBe(command);
  });

  it('folds a long single-line command behind its size', () => {
    const command = `rg -n "needle" ${Array.from({ length: 30 }, (_, i) => `src/dir${i}/file.ts`).join(' ')}`;
    render(toolMessage({ toolName: 'run_command', toolDetail: command, toolResult: 'done' }));
    const target = container.querySelector<HTMLElement>('.tool-row-detail')!;
    Object.defineProperties(target, {
      scrollWidth: { configurable: true, value: 200 },
      clientWidth: { configurable: true, value: 80 },
    });
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());

    const commandToggle = container.querySelector<HTMLButtonElement>('.tool-row-command-toggle')!;
    expect(commandToggle.textContent).toContain(`Command · ${command.length} chars`);
    expect(container.querySelector('.tool-row-command code')).toBeNull();
    act(() => commandToggle.click());
    expect(container.querySelector('.tool-row-command code')?.textContent).toBe(command);
  });

  it('folds repeated consecutive lines in a long output preview', () => {
    render(toolMessage({ toolResult: 'same\nsame\nother\nsame', toolResultTotal: 19 }));
    act(() => container.querySelector<HTMLButtonElement>('.tool-row-toggle')!.click());
    expect(container.querySelector('.tool-row-output-label')).toBeNull();
    expect(container.querySelector('.tool-row-verbatim')?.textContent).toBe(
      'same (×2)\nother\nsame',
    );
    expect(container.querySelector('.folded-content-toggle')?.textContent).toBe('Show all');
  });

  it('marks a failed call', () => {
    render(toolMessage({ toolResult: 'Error: nope', toolIsError: true }));
    expect(container.querySelector('.msg-tool-row-error')).not.toBeNull();
  });

  it('offers an open link for a touched file and passes ctrl-click through', () => {
    render(toolMessage({ toolResult: 'written', toolFilePath: 'C:/repo/src/a.ts' }));

    const open = container.querySelector<HTMLButtonElement>('.tool-row-open')!;
    act(() => open.click());
    expect(posted).toEqual([{ type: 'openFile', path: 'C:/repo/src/a.ts' }]);

    posted = [];
    act(() => {
      open.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    });
    expect(posted).toEqual([{ type: 'openFile', path: 'C:/repo/src/a.ts', beside: true }]);
  });

  it('renders an activity row that has no result yet', () => {
    render(toolMessage());
    expect(container.querySelector('.tool-row-name')?.textContent).toBe('codex');
    expect(container.querySelector('.tool-row-body')).toBeNull();
  });
});

describe('ToolRow image_search thumbnails', () => {
  it('renders every listed thumbnail and opens the clicked one', async () => {
    const { WorkspaceRootUriContext } = await import('../../webview-ui/src/workspaceRootUri');
    const { IMAGE_SEARCH_THUMBNAILS_PREFIX } = await import('../../src/tools/toolResultView');
    const message = toolMessage({
      content: 'image_search → Google Lens identifies it as: Eiffel Tower',
      toolName: 'image_search',
      toolResult: `Google Lens identifies it as: Eiffel Tower\n\n${IMAGE_SEARCH_THUMBNAILS_PREFIX}.forge/image-search/1/1.jpg, .forge/image-search/1/2.jpg <https://upload.wikimedia.org/full.jpg>`,
      toolResultTotal: 120,
    });
    act(() => {
      root.render(
        React.createElement(
          WorkspaceRootUriContext.Provider,
          { value: 'https://file.vscode-resource/ws' },
          React.createElement(ToolRow, { message }),
        ),
      );
    });
    const thumbs = container.querySelectorAll<HTMLButtonElement>(
      '.tool-row-thumbs.is-grid .tool-row-thumb',
    );
    expect(thumbs).toHaveLength(2);
    expect(thumbs[1]?.querySelector('img')?.getAttribute('src')).toBe(
      'https://file.vscode-resource/ws/.forge/image-search/1/2.jpg',
    );
    act(() => thumbs[1]!.click());
    // Scaled up, with the full-size original handed to the browser.
    expect(document.querySelector('.lightbox-image.is-preview')?.getAttribute('src')).toBe(
      'https://file.vscode-resource/ws/.forge/image-search/1/2.jpg',
    );
    expect(document.querySelector('.lightbox-original')?.getAttribute('href')).toBe(
      'https://upload.wikimedia.org/full.jpg',
    );
    act(() => (document.querySelector('.lightbox-close') as HTMLButtonElement).click());
    // A thumbnail without an original opens plain: no link, no upscaling.
    act(() => thumbs[0]!.click());
    expect(document.querySelector('.lightbox-original')).toBeNull();
    expect(document.querySelector('.lightbox-image.is-preview')).toBeNull();
  });
});
