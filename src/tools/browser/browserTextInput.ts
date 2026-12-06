/** Applies text or a dropdown choice to an already-resolved, rechecked target. Dropdown options are read first, matched by position, and read back so invalid choices refuse before action. */
import type { Locator } from 'playwright-core';
import type { IndexTarget } from './browserInspect';
import {
  LOCATOR_ACTION_TIMEOUT_MS,
  remainingActionTimeout,
  selectOptionRefusal,
  withLocatorActionTimeout,
} from './browserActionGuards';

/** One `<option>` plus its position in the select's `options` collection. */
interface PageOption {
  index: number;
  value: string;
  label: string;
}

/** What a `<select>` reports: its options and which one stands selected. */
interface SelectState {
  multiple: boolean;
  options: PageOption[];
  selectedIndex: number;
}

/** Reads option facts only; `selectedIndex` uses the same position as `selectOption({ index })`. */
export function readSelectState(target: unknown): SelectState {
  const readSelectOptions = (rawOpts: unknown, cap: number): PageOption[] => {
    const options: PageOption[] = [];
    if (
      typeof rawOpts !== 'object' ||
      rawOpts === null ||
      !('length' in rawOpts) ||
      typeof rawOpts.length !== 'number' ||
      !('item' in rawOpts) ||
      typeof rawOpts.item !== 'function'
    ) {
      return options;
    }
    for (let i = 0; i < rawOpts.length; i++) {
      const o: unknown = rawOpts.item(i);
      if (typeof o !== 'object' || o === null) continue;
      if (options.length < cap) {
        const val = 'value' in o ? o.value : undefined;
        const txt = 'text' in o ? o.text : undefined;
        options.push({ index: i, value: String(val ?? ''), label: String(txt ?? '') });
      }
    }
    return options;
  };
  const sel = typeof target === 'object' && target !== null ? target : undefined;
  const rawOpts = sel && 'options' in sel ? sel.options : undefined;
  // Bounded transport: a refusal lists the first MAX_LISTED_OPTIONS, and a
  // choice past this cap is refused by name rather than silently ignored.
  const cap = 200;
  return {
    multiple: sel !== undefined && 'multiple' in sel && sel.multiple === true,
    options: readSelectOptions(rawOpts, cap),
    selectedIndex:
      sel !== undefined && 'selectedIndex' in sel && typeof sel.selectedIndex === 'number'
        ? sel.selectedIndex
        : -1,
  };
}

/**
 * Pick the option the caller named: an exact visible-label match wins, then an
 * exact value match. Deliberately exact — a substring match would let `type "a"`
 * silently pick the first of twenty options, which is the kind of
 * plausible-looking success this fix plan exists to remove.
 */
export function matchOption(
  options: PageOption[],
  text: string,
): { chosen: PageOption; ambiguous: number } | null {
  const byLabel = options.filter((o) => o.label === text);
  if (byLabel.length) return { chosen: byLabel[0], ambiguous: byLabel.length };
  const byValue = options.filter((o) => o.value === text);
  if (byValue.length) return { chosen: byValue[0], ambiguous: byValue.length };
  return null;
}

/**
 * How one action names its target in two different voices, because the existing
 * contract uses both: `targetLabel` is what the failure wrapper quotes
 * (`element 4 ("x")` / `selector "#s"`), `subject` is what prose addresses
 * (`element 4 ("x")` / `"#s"`, so success still reads `typed into "#s"`).
 */
interface ActionTarget {
  targetLabel: string;
  subject: string;
}

/** The refusal for a target no input mode can write into. */
function notEditable(el: IndexTarget, index: number): Error {
  return new Error(
    `browser_type: the element at index ${index} ("${el.text || el.role}") is not ` +
      'editable (no text input, textarea, select, or contenteditable). Use browser_click for ' +
      'a button or link, or browser_inspect to pick a text field',
  );
}

/** The shared dropdown flow; the two adapters below supply the Playwright calls. */
async function chooseOptionFlow(
  t: ActionTarget,
  text: string,
  read: () => Promise<SelectState>,
  selectByIndex: (optionIndex: number, timeoutMs: number) => Promise<unknown>,
): Promise<string> {
  const deadline = Date.now() + LOCATOR_ACTION_TIMEOUT_MS;
  let state: SelectState;
  try {
    state = await read();
  } catch (err) {
    throw new Error(
      `browser_type: ${t.subject} is a dropdown whose options could not be read ` +
        `(${err instanceof Error ? err.message : String(err)}); call browser_inspect again`,
    );
  }
  const match = matchOption(state.options, text);
  if (!match) throw new Error(selectOptionRefusal(t.subject, text, state.options, null));
  // The two locator calls share ONE action budget: reading the options is part
  // of the same action, so a dropdown can never cost more than the documented
  // 5 s the way two full timeouts would.
  const remaining = remainingActionTimeout(deadline, Date.now());
  if (remaining === null) {
    throw new Error(
      `browser_type: ${t.subject} is a dropdown and reading its options used the whole ` +
        `${LOCATOR_ACTION_TIMEOUT_MS} ms action budget; try again`,
    );
  }
  await withLocatorActionTimeout(
    'type',
    `${t.targetLabel} (dropdown option "${match.chosen.label}")`,
    () => selectByIndex(match.chosen.index, remaining),
  );
  // Read the control back rather than reporting the intent: a success line never
  // claims a choice the control did not actually make.
  // A read that throws answers `null`, and the check below reports that as "it
  // now holds nothing", so this failure is never silent.
  const after = await read().catch(() => null);
  const landed = after && after.selectedIndex >= 0 ? after.options[after.selectedIndex] : null;
  if (!landed || landed.index !== match.chosen.index) {
    throw new Error(
      `browser_type: ${t.subject} did not end on "${match.chosen.label}" ` +
        `(it now holds ${landed ? `"${landed.label}"` : 'nothing'}); call browser_inspect again`,
    );
  }
  const shown =
    landed.label === landed.value
      ? `"${landed.label}"`
      : `"${landed.label}" (value: ${landed.value})`;
  const notes: string[] = [];
  if (state.multiple) notes.push('a multi-select: this replaced any previous choice');
  if (match.ambiguous > 1)
    notes.push(`${match.ambiguous} options share that label, took the first`);
  return `selected ${shown} in ${t.subject}${notes.length ? ` — note: ${notes.join('; ')}` : ''}`;
}

/**
 * Apply a `browser_type` call to an already-rechecked index target, using the
 * mode that recheck decided. Every failure names the tool, the element, and what
 * to do instead.
 */
export async function typeIntoTarget(
  el: IndexTarget,
  text: string,
  index: number,
): Promise<string> {
  if (el.mode === 'none') throw notEditable(el, index);
  const t: ActionTarget = {
    targetLabel: `element ${index} ("${el.text || el.role}")`,
    subject: `element ${index} ("${el.text || el.role}")`,
  };
  if (el.mode === 'fill') {
    // `fill` targets the node itself; a click-then-keyboard-type could land on
    // whatever the click actually hit.
    await withLocatorActionTimeout('type', t.targetLabel, () =>
      el.handle.fill(text, { timeout: LOCATOR_ACTION_TIMEOUT_MS }),
    );
    return `typed into ${t.subject}`;
  }
  return chooseOptionFlow(
    t,
    text,
    () => el.handle.evaluate(readSelectState),
    (optionIndex, timeoutMs) =>
      el.handle.selectOption({ index: optionIndex }, { timeout: timeoutMs }),
  );
}

/** Selector targets use the tag to choose `fill` or the dropdown flow; the tag read shares the action timeout and refusal formatting. */
export async function typeIntoLocator(
  locator: Locator,
  text: string,
  selector: string,
): Promise<string> {
  const target = locator.first();
  const t: ActionTarget = { targetLabel: `selector "${selector}"`, subject: `"${selector}"` };
  const tag = await withLocatorActionTimeout('type', t.targetLabel, () =>
    target.evaluate(
      (el: unknown) =>
        typeof el === 'object' && el !== null && 'tagName' in el
          ? String(el.tagName ?? '').toLowerCase()
          : '',
      undefined,
      { timeout: LOCATOR_ACTION_TIMEOUT_MS },
    ),
  );
  if (tag !== 'select') {
    await withLocatorActionTimeout('type', t.targetLabel, () =>
      target.fill(text, { timeout: LOCATOR_ACTION_TIMEOUT_MS }),
    );
    return `typed into ${t.subject}`;
  }
  return chooseOptionFlow(
    t,
    text,
    () => target.evaluate(readSelectState, undefined, { timeout: LOCATOR_ACTION_TIMEOUT_MS }),
    (optionIndex, timeoutMs) => target.selectOption({ index: optionIndex }, { timeout: timeoutMs }),
  );
}
