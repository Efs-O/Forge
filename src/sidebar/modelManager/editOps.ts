import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';
import type { ForgeConfig } from '../../config/types';
import {
  isEmptyBlock,
  removeListItem,
  removeMapEntry,
  removeModel,
  setModelField,
  updateConfigFile,
} from '../../config/ConfigWriter';
import { findModelReferences } from '../../config/modelReferences';
import { expandAlias, splitModelProfile } from '../../config/ConfigResolver';
import { samePath } from '../../tools/gitDiscovery';

/**
 * Write-path operations for the Model Manager (F7/§2.3): field edit,
 * remove-from-config, and purge (config + disk). Every write goes through
 * `ConfigWriter.updateConfigFile`, which validates via Zod before anything
 * touches disk — an invalid edit throws here and writes nothing. See
 * docs/OWNERS.md.
 */

function setNestedPath(
  obj: Record<string, unknown>,
  pathParts: string[],
  value: unknown,
): Record<string, unknown> {
  const [head, ...rest] = pathParts;
  if (rest.length === 0) {
    const next = { ...obj };
    if (value === undefined) delete next[head];
    else next[head] = value;
    return next;
  }
  const nested = (obj[head] ?? {}) as Record<string, unknown>;
  return { ...obj, [head]: setNestedPath(nested, rest, value) };
}

/** Commit one field edit. `field` may be a dot-path into a nested object
 *  (e.g. `sampling.temperature`) — the whole top-level object is rewritten so
 *  ConfigWriterHelpers' per-field diffing still preserves untouched siblings'
 *  comments/order. Throws (writes nothing) on an unknown model or a schema-
 *  invalid resulting config. */
export function editModelField(
  configPath: string,
  modelName: string,
  field: string,
  value: unknown,
): void {
  updateConfigFile(configPath, (doc) => {
    const parts = field.split('.');
    if (parts.length === 1) {
      setModelField(doc, modelName, field, value);
      return;
    }
    const models = ((doc.toJS() as { models?: Array<Record<string, unknown>> } | null)?.models ??
      []) as Array<Record<string, unknown>>;
    const current = models.find((m) => m['name'] === modelName);
    if (!current) throw new Error(`Forge: model "${modelName}" not found in config`);
    const [top, ...rest] = parts;
    const currentTop = (current[top] ?? {}) as Record<string, unknown>;
    const nextTop = setNestedPath(currentTop, rest, value);
    setModelField(doc, modelName, top, Object.keys(nextTop).length > 0 ? nextTop : undefined);
  });
}

/**
 * Remove a model entry from config.yaml, and every reference that should go
 * with it, in ONE atomic write — no disk deletion here. The panel's native
 * confirm prompt is built from `referenceRemovalNote` and must be shown first.
 *
 * The references used to survive this delete silently: an entry of the laptop
 * cloud list or an alias key left pointing at a model that no longer exists
 * then refused every later config write, which is how the 2026-10-27 llama.cpp
 * switch failed at 08:04. `active_model` and `jobs.default_model` are
 * deliberately NOT rewritten — a delete must not guess a replacement model — and
 * a config that still names the removed model there loads with a warning
 * instead of failing.
 *
 * Removals go through the `yaml` Document node graph, so the comments on the
 * entries that stay survive: the cloud list is hand-annotated. (A comment above
 * the FIRST entry of a block lives on the block in `yaml`, so that one note is
 * left behind — see `ConfigWriterHelpers.removeListItem`.) Removing the last
 * allowlisted name drops the whole `cloud_relay` block, because its `models:`
 * must name at least one model.
 */
export function removeModelFromConfig(configPath: string, modelName: string): void {
  updateConfigFile(configPath, (doc: YAML.Document) => {
    // Snapshot the references while the model entry is still in the file: once
    // it is gone they no longer resolve to it, and there would be nothing left
    // to recognise as the model's own.
    const references = findModelReferences((doc.toJS() ?? {}) as unknown as ForgeConfig, modelName);
    removeModel(doc, modelName);
    for (const row of references) {
      if (!row.removedWithModel) continue;
      if (row.kind === 'cloud_relay_model')
        removeListItem(doc, ['cloud_relay', 'models'], row.value);
      else if (row.kind === 'alias' && row.key !== undefined)
        removeMapEntry(doc, ['aliases'], row.key);
    }
    if (isEmptyBlock(doc, ['cloud_relay', 'models'])) doc.delete('cloud_relay');
    if (isEmptyBlock(doc, ['aliases'])) doc.delete('aliases');
  });
}

/** Delete `target` if it exists; swallows fs errors (best-effort — caller
 *  already confirmed the destructive intent, and a missing/locked sibling
 *  file must not abort the rest of the purge). */
function deleteFileBestEffort(target: string): void {
  try {
    fs.rmSync(target, { force: true });
  } catch {
    // Cleanup of a sibling after the config entry is already gone: a missing or
    // locked file must not abort the rest of the purge, and a leftover weights
    // file costs disk space, not correctness.
  }
}

/** Delete one orphan GGUF (no config entry involved). Throws on failure —
 *  unlike the sibling-deletion inside `purgeModel`, this is the file's only
 *  deletion attempt so the caller should see a real error, not silence. */
export function purgeOrphanFile(target: string): void {
  fs.rmSync(target, { force: true });
}

/** A model file `purgeModel` left on disk because another model still uses it. */
export interface KeptModelFile {
  path: string;
  usedBy: string[];
}

/**
 * Purge a model: remove the config entry, then delete its gguf + sibling
 * mmproj + (if left empty) the parent snapshot directory (Q7). Refuses while
 * the model is loaded or currently active (Q7) — throws without touching disk
 * or config in that case. The entry goes first so a failed config write leaves
 * the files in place (U14-01), and a file another model still references (one
 * mmproj shared by several quants) is kept and reported (U14-02).
 */
export function purgeModel(
  configPath: string,
  config: ForgeConfig,
  modelName: string,
  isLoaded: (name: string) => boolean,
): KeptModelFile[] {
  const model = config.models.find((m) => m.name === modelName);
  if (!model) throw new Error(`Forge: model "${modelName}" not found in config`);

  const activeBase = config.active_model
    ? splitModelProfile(expandAlias(config, config.active_model)).base
    : null;
  if (isLoaded(modelName) || activeBase === modelName) {
    throw new Error(`Forge: "${modelName}" is currently loaded/active — unload it before purging.`);
  }

  removeModelFromConfig(configPath, modelName);

  const kept: KeptModelFile[] = [];
  for (const file of [model.gguf_path, model.mmproj_path]) {
    if (!file) continue;
    const usedBy = config.models
      .filter(
        (m) =>
          m.name !== modelName &&
          [m.gguf_path, m.mmproj_path].some((other) => other && samePath(other, file)),
      )
      .map((m) => m.name);
    if (usedBy.length > 0) kept.push({ path: file, usedBy });
    else deleteFileBestEffort(file);
  }

  if (model.gguf_path) {
    const dir = path.dirname(model.gguf_path);
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {
      // best-effort — leaving an empty dir behind is harmless
    }
  }
  return kept;
}
