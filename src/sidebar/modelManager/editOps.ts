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
import { getLogger } from '../../util/logger';
import { describeError } from '../../util/describeError';
import { errorCode } from '../../util/errorCode';
import { isJsonObject } from '../../util/jsonInput';

const log = getLogger();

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
  const nested = isJsonObject(obj[head]) ? obj[head] : {};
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
    // `doc.toJS()` answers `any`: this is the YAML file on disk, so the shape is
    // checked, not assumed. `updateConfigFile` re-validates with Zod before the
    // write, so a malformed read can still never reach disk.
    const fileValue: unknown = doc.toJS();
    const models =
      isJsonObject(fileValue) && Array.isArray(fileValue['models'])
        ? fileValue['models'].filter(isJsonObject)
        : [];
    const current = models.find((m) => m['name'] === modelName);
    if (!current) throw new Error(`Forge: model "${modelName}" not found in config`);
    const [top, ...rest] = parts;
    const currentTop = isJsonObject(current[top]) ? current[top] : {};
    const nextTop = setNestedPath(currentTop, rest, value);
    setModelField(doc, modelName, top, Object.keys(nextTop).length > 0 ? nextTop : undefined);
  });
}

/** Remove the model and associated references in one config write; never delete model files.
 * Confirm first. Leave active/default model selections unchanged rather than guessing replacements.
 * Preserve comments on remaining YAML entries; remove an empty cloud relay block.
 */
export function removeModelFromConfig(configPath: string, modelName: string): void {
  updateConfigFile(configPath, (doc: YAML.Document) => {
    // Snapshot the references while the model entry is still in the file: once
    // it is gone they no longer resolve to it, and there would be nothing left
    // to recognise as the model's own.
    const references = findModelReferences(doc.toJS() ?? {}, modelName);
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
  } catch (error) {
    // Cleanup of a sibling after the config entry is already gone: a missing or
    // locked file must not abort the rest of the purge, and a leftover weights
    // file costs disk space, not correctness. Anything else is worth a line.
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return;
    log.warn(`[modelManager] could not remove ${target}: ${describeError(error)}`);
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
    } catch (error) {
      // best-effort — leaving an empty dir behind is harmless: it vanished, filled
      // between the count and the rmdir, or Windows has it open.
      const code = errorCode(error);
      if (
        code !== 'ENOENT' &&
        code !== 'ENOTEMPTY' &&
        code !== 'EBUSY' &&
        code !== 'EPERM' &&
        code !== 'EACCES'
      ) {
        log.warn(`[modelManager] could not remove empty dir ${dir}: ${describeError(error)}`);
      }
    }
  }
  return kept;
}
