/** Shared byte limits for tips injection and persisted session validation.
 * Keep this dependency-free leaf and derive the pin ceiling from both source
 * allowances plus block headroom to prevent valid tips from exceeding it.
 */

/** The table's shape, pinned by `CodingTipsDoc.test.ts` and used to size both
 *  allowances. */
export const TIPS_TABLE_MAX_LINES = 180;
export const TIPS_ENTRY_MAX_CHARS = 300;

/** Room for the largest legal table plus 10% for multi-byte characters; the
 *  allowances are clamped in UTF-8 bytes. */
const FULL_TABLE_ALLOWANCE = 60_000;

/** The shipped table is the vendor's: it gets room for the whole list. */
export const SHIPPED_TIPS_ALLOWANCE = FULL_TABLE_ALLOWANCE;

/** The project table grows one line per recorded mistake; it gets the same room. */
export const PROJECT_TIPS_ALLOWANCE = FULL_TABLE_ALLOWANCE;

/** Space for headings, the duplicate note, and blank lines around both tables. */
export const TIPS_BLOCK_HEADROOM_CHARS = 1_024;

/** The ceiling a pinned tips block may hold: the largest block `loadCodingTips`
 *  can produce, with headroom. Anything larger in `session.json` is corruption,
 *  and an unbounded string is the one field a corrupted save could grow without
 *  end — which is why this field alone is bounded, and the FORGE.md pin is not. */
export const TIPS_PIN_TEXT_MAX_CHARS =
  SHIPPED_TIPS_ALLOWANCE + PROJECT_TIPS_ALLOWANCE + TIPS_BLOCK_HEADROOM_CHARS;
