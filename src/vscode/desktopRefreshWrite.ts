/**
 * The write half of `Forge: Refresh desktop models`
 * (docs/plans/DESKTOP_MODEL_REFRESH_PLAN.md).
 *
 * One `updateConfigFile` call for the whole refresh, so the laptop config either
 * takes every removal, update and addition or none of them, and the file is
 * schema-valid before the atomic rename. Two things this file — and nothing else
 * — is responsible for:
 *
 * - **The preview is only as good as the file it was made from.** The plan was
 *   built outside the lock, so the very first thing `mutate` does, while the
 *   lock is held and before it touches anything, is re-read the six semantic
 *   projections the plan depends on and compare them with the snapshot the plan
 *   carries. A model the owner added, or an alias they re-pointed, between the
 *   read and the write refuses the refresh with the plan's exact sentence rather
 *   than applying stale deletions to a file that has moved on.
 * - **The `verify` callback is what makes "nothing else changed" assertible from
 *   inside the lock.** Every entry the file had is checked against what this
 *   plan said would happen to it: a removed one must be gone, an updated one must
 *   equal its old entry with exactly the six owned fields replaced, and anything
 *   else must come out deep-equal. A `false` here makes the writer restore the
 *   original bytes, so the guarantee is enforced by the writer and not merely
 *   asserted by a test.
 */

import * as fs from 'fs';
import * as YAML from 'yaml';
import {
  addModel,
  deepEqual,
  findModelItem,
  removeModel,
  setNestedField,
  setTopLevel,
  updateConfigFile,
} from '../config/ConfigWriter';
import { getLogger } from '../util/logger';
import {
  REFRESH_GUARD_FIELDS,
  STALE_REFRESH_MESSAGE,
  type RefreshEntryChange,
  type RefreshPlan,
} from './desktopRefreshPlan';
import { OWNED_FIELDS } from './desktopModelMetadata';

const log = getLogger();

/** What the write is reporting: whether the file changed, and the owner-readable
 *  reason when it did not. A reason is never swallowed here — the caller shows
 *  it or logs it, because a refresh that quietly did nothing is indistinguishable
 *  from one that was never tried. */
export interface RefreshWriteOutcome {
  wrote: boolean;
  reason: string | null;
}

/**
 * Apply the whole plan in one transaction.
 *
 * `plan.guard` is compared with the live file inside the lock, before any
 * mutation; the comparison is of the six projections only, so an unrelated edit
 * elsewhere in the file (a share port, a comment) does not block a refresh that
 * has nothing to say about it.
 */
export function applyRefreshPlan(configPath: string, plan: RefreshPlan): RefreshWriteOutcome {
  const entriesBefore = readEntriesByName(configPath);
  try {
    const wrote = updateConfigFile(
      configPath,
      (doc) => {
        const live = (doc.toJS() ?? {}) as Record<string, unknown>;
        for (const field of REFRESH_GUARD_FIELDS) {
          if (!deepEqual(live[field], plan.guard[field])) {
            // Throwing here is what keeps the file untouched: the writer has not
            // reached its atomic write yet, so there is nothing to roll back.
            throw new Error(STALE_REFRESH_MESSAGE);
          }
        }
        for (const name of plan.remove) removeModel(doc, name);
        for (const [name, change] of Object.entries(plan.update)) {
          applyEntryChange(doc, name, change);
        }
        for (const [name, shape] of Object.entries(plan.add.groups)) {
          // Re-checked against the live document, as `applyConnectPlan` does: a
          // group the owner wrote by hand keeps its endpoint.
          if (doc.getIn(['groups', name], true)) continue;
          setNestedField(doc, ['groups', name], shape);
        }
        for (const entry of plan.add.entries) addModel(doc, entry);
        if (plan.activeModel !== undefined) setTopLevel(doc, 'active_model', plan.activeModel);
      },
      () => entriesMatchPlan(configPath, entriesBefore, plan),
    );
    return { wrote, reason: wrote ? null : REFUSED_WRITE };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.warn(`[Refresh] write refused: ${reason}`);
    return { wrote: false, reason };
  }
}

const REFUSED_WRITE = 'The write was refused and config.yaml was left exactly as it was.';

/** Replace the six owned fields on one live entry, leaving every other key and
 *  comment on it alone. `doc.createNode` for the values so a capability list
 *  comes out as a block list like the rest of the file, not a flow sequence. */
function applyEntryChange(doc: YAML.Document, name: string, change: RefreshEntryChange): void {
  const item = findModelItem(doc, name);
  if (!item) {
    // The plan was made from this same file inside the lock, so the entry can
    // only be missing if the guard missed it — say so rather than write nothing
    // and call it a success.
    throw new Error(
      `Nothing was written: the refresh expected the entry "${name}" to still be in config.yaml.`,
    );
  }
  for (const field of OWNED_FIELDS) {
    const next = change.set[field];
    if (next !== undefined) item.set(field, doc.createNode(next));
  }
  for (const field of change.delete) item.delete(field);
}

/** The config's model entries by name, as plain JSON. Unparsable or absent comes
 *  back empty, which is what a config that does not exist yet needs. */
function readEntriesByName(configPath: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const entry of readModelEntries(configPath)) out.set(String(entry.name), entry);
  return out;
}

function readModelEntries(configPath: string): Array<Record<string, unknown>> {
  try {
    if (!fs.existsSync(configPath)) return [];
    const doc = YAML.parseDocument(fs.readFileSync(configPath, 'utf8'));
    const models = doc.toJS()?.models;
    return Array.isArray(models)
      ? models.filter((entry): entry is Record<string, unknown> => {
          return entry !== null && typeof entry === 'object' && !Array.isArray(entry);
        })
      : [];
  } catch (error) {
    log.warn(
      `[Refresh] could not read config.yaml for the before/after check: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
}

/** Every entry the file had must have come out the way the plan said it would.
 *  A `false` here restores the original bytes, so "the refresh touched only what
 *  it planned to touch" is enforced inside the lock rather than hoped for. */
function entriesMatchPlan(
  configPath: string,
  before: Map<string, Record<string, unknown>>,
  plan: RefreshPlan,
): boolean {
  const after = new Map<string, Record<string, unknown>>();
  for (const entry of readModelEntries(configPath)) after.set(String(entry.name), entry);
  for (const [name, entry] of before) {
    if (plan.remove.includes(name)) {
      if (after.has(name)) return false;
      continue;
    }
    const afterEntry = after.get(name);
    if (!afterEntry) return false;
    const change = plan.update[name];
    if (change) {
      if (!deepEqual(afterEntry, applyChangeToCopy(entry, change))) return false;
      continue;
    }
    if (!deepEqual(afterEntry, entry)) return false;
  }
  return true;
}

/** What an updated entry has to look like afterwards: its own bytes, with the
 *  six owned fields set or deleted exactly as the plan said. Comparing against
 *  this rather than "the fields I wanted are there" is what catches a write that
 *  also dropped the owner's `sampling` block or rewrote `remote_start`. */
function applyChangeToCopy(
  entry: Record<string, unknown>,
  change: RefreshEntryChange,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...entry };
  for (const field of OWNED_FIELDS) {
    const value = change.set[field];
    if (value !== undefined) next[field] = value;
  }
  for (const field of change.delete) delete next[field];
  return next;
}
