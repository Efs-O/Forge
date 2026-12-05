/**
 * The parameter schemas the eight browser action tools repeat. One wording for
 * all of them, so the family cannot disagree about where a value comes from —
 * the same pattern as `cwdParameter` in `gitReadTools.ts`. Moved out of
 * `browserActionTools.ts` so the read tools and the input tools can share them
 * without importing each other.
 */
export const tabIdParameter = {
  type: 'string',
  description: 'Which tab to act on, by the id browser_tabs printed. Omit for the active tab.',
} as const;

export const viewportXParameter = {
  type: 'number',
  description: 'Pixel x on the page, read off a viewport browser_screenshot image.',
} as const;

export const viewportYParameter = {
  type: 'number',
  description: 'Pixel y on the page, read off a viewport browser_screenshot image.',
} as const;

export const inspectIndexParameter = {
  type: 'number',
  description: 'The [n] number browser_inspect printed for the element you mean.',
} as const;

export const consequentialParameter = {
  type: 'boolean',
  description:
    'Set true when this action submits a form, makes a purchase, sends a message or deletes data; the user is asked to confirm it first.',
} as const;
