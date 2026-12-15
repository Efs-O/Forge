import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import { workspaceIdFor } from '../remote/RemoteWorkspaceHandoff';
import { renameContendedSync, retryContendedSync, writeFileAtomicSync } from '../util/atomicWrite';
import {
  descriptionFor,
  hashedName,
  INDEX_HEADER,
  parseMemory,
  RESERVED,
  SAFE,
  serializeMemory,
  type StoredMemory,
} from './memoryFileFormat';
import {
  DESCRIPTIONS_INDEX,
  KEYS_INDEX,
  KEY_PREFIX,
  legacyEntries,
  legacyForget,
  legacyRemember,
} from './memoryLegacyMemento';
import { describeError } from '../util/describeError';
import { errorCode } from '../util/errorCode';
import { isJsonObject } from '../util/jsonInput';
import { getLogger } from '../util/logger';

export function memoryFolderFor(workspaceRoot: string, home = os.homedir()): string {
  const baseName = path.basename(path.resolve(workspaceRoot));
  const shortId = workspaceIdFor(workspaceRoot).slice(0, 8);
  return path.join(home, '.forge', 'memories', `${baseName}-${shortId}`);
}

/** Use the shared durable atomic writer so concurrent extension hosts cannot race on a predictable temp name. */
function atomicWrite(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomicSync(filePath, content);
}

/** Remove a memory file. A viewer, an indexer or antivirus briefly holding the
 *  file makes Windows answer EPERM/EBUSY/EACCES transiently, so the delete goes
 *  through the retry `atomicWrite.ts` already owns rather than a second loop
 *  here. A file that is already gone is the outcome `forget` wants - another
 *  window's forget, or a cleanup, can remove it between this store's scan and
 *  its delete - so ENOENT is not an error, and every other code still reaches
 *  the caller. */
function removeMemoryFile(filePath: string): void {
  try {
    retryContendedSync(() => fs.unlinkSync(filePath), filePath, `delete of ${filePath}`);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
}

export class MemoryStore {
  private legacyPending: Promise<unknown> = Promise.resolve();
  private readonly fallbackToMemento: boolean;

  constructor(
    readonly directory: string,
    private readonly state: vscode.Memento,
    fallbackToMemento = false,
    readonly migrationFailureReason?: string,
    private readonly writeAtomic: typeof atomicWrite = atomicWrite,
  ) {
    this.fallbackToMemento = fallbackToMemento;
  }

  get migrationFailed(): boolean {
    return this.fallbackToMemento;
  }

  static async migrate(
    directory: string,
    state: vscode.Memento,
    writeAtomic: typeof atomicWrite = atomicWrite,
  ): Promise<MemoryStore> {
    const store = new MemoryStore(directory, state, false, undefined, writeAtomic);
    const keys = state.get<unknown>(KEYS_INDEX);
    const descriptions = state.get<unknown>(DESCRIPTIONS_INDEX);
    const descriptionMap = isJsonObject(descriptions) ? descriptions : {};
    const entries: { key: string; value: string; description: string }[] = [];
    for (const key of Array.isArray(keys) ? keys : []) {
      if (typeof key !== 'string') continue;
      const value = state.get<string>(KEY_PREFIX + key);
      if (typeof value !== 'string') continue;
      entries.push({
        key,
        value,
        description: descriptionFor(
          value,
          typeof descriptionMap[key] === 'string' ? descriptionMap[key] : undefined,
        ),
      });
    }
    if (entries.length === 0) return store;
    // Part one: write every memory file, then read it back. A failure here really
    // is a migration failure - nothing is verified, so the store keeps reading
    // the Memento. A key that already has a file memory keeps that file: an
    // earlier start wrote it and the user may have edited it since, so the old
    // Memento value must not land over newer bytes, and it is not compared
    // against the file either. Its old entry is still removed in part two.
    const verified: { key: string; value: string }[] = [];
    try {
      const migrationTime = Date.now();
      for (const [index, entry] of entries.entries()) {
        if (store.read(entry.key)) continue;
        store.write(
          entry.key,
          entry.value,
          entry.description,
          new Date(migrationTime + index).toISOString(),
        );
        verified.push(entry);
      }
      for (const entry of verified) {
        const readBack = store.read(entry.key);
        if (!readBack || readBack.key !== entry.key || readBack.value !== entry.value) {
          throw new Error(`Verification failed for memory "${entry.key}"`);
        }
      }
    } catch (error) {
      return new MemoryStore(
        directory,
        state,
        true,
        error instanceof Error ? error.message : String(error),
      );
    }
    // Part two: remove the old entries. The files are verified at this point, so a
    // storage failure here is NOT a migration failure and must not put the store
    // into fallback mode: reads would go back to the Memento, where the keys
    // already removed are missing, so those memories vanish for this session
    // even though their files are fine; and the next start would write the
    // surviving old values over files the user has edited in between. The
    // leftovers are simply left for the next start to remove.
    try {
      for (const entry of entries) await state.update(KEY_PREFIX + entry.key, undefined);
      await state.update(KEYS_INDEX, undefined);
      await state.update(DESCRIPTIONS_INDEX, undefined);
    } catch (error) {
      getLogger().warn(
        `memory: old entries stay in the Memento after a migration: ${describeError(error)}`,
      );
    }
    store.regenerateIndex();
    return store;
  }

  private parsedFiles(): {
    memories: StoredMemory[];
    duplicates: StoredMemory[];
    skipped: string[];
    /** What the write loop asks about the folder, from this scan, not a new read per file. */
    names: Set<string>;
    fileKeys: Map<string, string>;
  } {
    const names = new Set<string>();
    const fileKeys = new Map<string, string>();
    if (!fs.existsSync(this.directory))
      return { memories: [], duplicates: [], skipped: [], names, fileKeys };
    const memories: StoredMemory[] = [];
    const skipped: string[] = [];
    for (const fileName of fs.readdirSync(this.directory).sort()) {
      names.add(fileName);
      if (!fileName.endsWith('.md') || fileName === 'MEMORY.md' || fileName.endsWith('.tmp'))
        continue;
      try {
        const content = fs.readFileSync(path.join(this.directory, fileName), 'utf8');
        const memory = parseMemory(fileName, content);
        fileKeys.set(fileName, memory.key);
        memories.push(memory);
      } catch (error) {
        skipped.push(
          `Skipped ${fileName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const counts = new Map<string, number>();
    for (const memory of memories) counts.set(memory.key, (counts.get(memory.key) ?? 0) + 1);
    const duplicated = new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key));
    const duplicates: StoredMemory[] = [];
    const kept = memories.filter((memory) => {
      if (!duplicated.has(memory.key)) return true;
      // Duplicate keys are ambiguous, so hide and return every copy for recovery by write/forget.
      duplicates.push(memory);
      skipped.push(`Skipped ${memory.fileName}: another file has the same name "${memory.key}"`);
      return false;
    });
    return { memories: kept.sort(compareMemories), duplicates, skipped, names, fileKeys };
  }

  /** Quarantine duplicate copies so the key becomes readable again while preserving their bytes for recovery. */
  private quarantineCopies(
    duplicates: readonly StoredMemory[],
    key: string,
    keep: string,
    freed: ReadonlySet<string>,
  ): void {
    for (const copy of duplicates) {
      if (copy.key !== key || copy.fileName === keep || freed.has(copy.fileName)) continue;
      this.quarantineCopy(copy.fileName);
    }
  }

  /** Quarantine without overwriting prior backups; a random suffix keeps concurrent heals from losing bytes. */
  private quarantineCopy(fileName: string): void {
    // Contention, not a permission problem: the backup lands as soon as the
    // reader lets go, and the bytes this quarantine protects must not be lost
    // to a tool error the user would then retry blindly.
    renameContendedSync(
      path.join(this.directory, fileName),
      path.join(this.directory, `${fileName}.forge-duplicate-${randomUUID()}.bak`),
    );
  }

  /** True only when a file sits at `fileName` that is NOT this key's file: the
   *  scan parsed it and it names another key, or it is there and does not parse
   *  at all. A name in `freed` was emptied by this write, so it is open. */
  private targetIsForeign(
    scan: { names: Set<string>; fileKeys: Map<string, string> },
    freed: ReadonlySet<string>,
    fileName: string,
    key: string,
  ): boolean {
    if (freed.has(fileName) || !scan.names.has(fileName)) return false;
    return scan.fileKeys.get(fileName) !== key;
  }

  /** Drop the written key's own previous file when its name form changed. That
   *  name is still this key's alone only when this write neither emptied it
   *  (`freed`: quarantined or renamed away) nor let another memory move onto it
   *  (`named` claims every name the write leaves behind). A hand-renamed copy
   *  answering to this key can be the very name another memory wants: the loop
   *  above moved it aside and renamed that memory onto it, so deleting the name
   *  there would drop that other memory and point the fresh index at a file
   *  that no longer exists. */
  private dropSuperseded(
    superseded: StoredMemory | undefined,
    written: StoredMemory,
    named: readonly StoredMemory[],
    freed: ReadonlySet<string>,
  ): void {
    if (!superseded || superseded.fileName === written.fileName) return;
    if (freed.has(superseded.fileName)) return;
    if (named.some((entry) => entry.fileName === superseded.fileName)) return;
    removeMemoryFile(path.join(this.directory, superseded.fileName));
  }

  list(): StoredMemory[] {
    return this.fallbackToMemento ? legacyEntries(this.state) : this.parsedFiles().memories;
  }

  listKeys(): string[] {
    return this.list().map(({ key }) => key);
  }

  listLines(): string[] {
    return this.list()
      .sort((a, b) => Date.parse(a.updated) - Date.parse(b.updated) || compareKeys(a.key, b.key))
      .map(({ key, description }) => renderMemoryLine(key, description));
  }

  read(key: string): StoredMemory | undefined {
    return this.list().find((memory) => memory.key === key);
  }

  async remember(key: string, value: string, description?: string): Promise<void> {
    if (!this.fallbackToMemento) {
      this.write(key, value, description);
      return;
    }
    await this.serializeLegacy(() => legacyRemember(this.state, key, value, description));
  }

  write(
    key: string,
    value: string,
    description?: string,
    updated = new Date().toISOString(),
  ): StoredMemory {
    const desc = descriptionFor(value, description);
    // One scan per write. parsedFiles() has already dropped keys that appear in two files, so
    // the index rendered below excludes them exactly as a second scan would have. That scan also
    // carries the folder's names and keys: all the loop below needs about what is on disk.
    const { memories: files, duplicates, names, fileKeys } = this.parsedFiles();
    // The key's own previous file. `all` below carries a fresh entry for `key`
    // instead of the scanned one, so nothing in this loop moves that name out of
    // the way, and a leftover second file for the same key makes parsedFiles
    // hide BOTH copies - the memory just written then reads back absent until
    // another write of the key heals it.
    const superseded = files.find((memory) => memory.key === key);
    const all = [
      ...files.filter((memory) => memory.key !== key),
      { key, description: desc, value, fileName: '', updated },
    ];
    const colliding = new Set<string>();
    const groups = new Map<string, StoredMemory[]>();
    for (const memory of all)
      groups.set(memory.key.toLowerCase(), [
        ...(groups.get(memory.key.toLowerCase()) ?? []),
        memory,
      ]);
    for (const group of groups.values())
      if (group.length > 1) group.forEach(({ key: name }) => colliding.add(name));
    const named: StoredMemory[] = [];
    // Names this write has emptied, so a later iteration moves nothing twice.
    const freed = new Set<string>();
    let written: StoredMemory | undefined;
    for (const memory of all) {
      const safe =
        SAFE.test(memory.key) && !RESERVED.test(memory.key) && !colliding.has(memory.key);
      const fileName = safe ? `${memory.key}.md` : hashedName(memory.key);
      const target = path.join(this.directory, fileName);
      // Neither `renameSync` nor `writeAtomic` replaces quietly, so a file that
      // is not this key's has to be moved aside before either touches it: a
      // hand-renamed file, or a copy `parsedFiles` skipped, can already sit at
      // the name this key wants. `MEMORY.md` is left alone - the scan above
      // treats that exact name as the generated index, not as a memory file.
      if (
        fileName !== 'MEMORY.md' &&
        this.targetIsForeign({ names, fileKeys }, freed, fileName, memory.key)
      ) {
        this.quarantineCopy(fileName);
        freed.add(fileName);
      }
      if (memory.key !== key && memory.fileName !== fileName) {
        renameContendedSync(path.join(this.directory, memory.fileName), target);
        if (memory.fileName) freed.add(memory.fileName);
      }
      const entry: StoredMemory = { ...memory, fileName };
      if (memory.key === key) {
        this.writeAtomic(
          target,
          serializeMemory(memory.key, memory.description, memory.value, updated),
        );
        written = entry;
      }
      named.push(entry);
    }
    if (!written) throw new Error(`Writing memory "${key}" produced no store entry`);
    // The key's own file under a name this write moved away from: the new bytes
    // now sit at `written.fileName`, so a leftover second file answering to the
    // same key makes `parsedFiles` hide BOTH copies and the write reads back absent.
    // The helper deletes it only while that name is still this key's alone.
    this.dropSuperseded(superseded, written, named, freed);
    this.quarantineCopies(duplicates, key, written.fileName, freed);
    named.sort(compareMemories);
    this.regenerateIndex(named);
    return written;
  }

  forget(key: string): boolean {
    const { memories, duplicates } = this.parsedFiles();
    const memory = memories.find((entry) => entry.key === key);
    // A key held only by duplicated copies is invisible to `memories`, so this
    // used to answer "no such memory" while its files sat on disk. Clearing a
    // key has to clear every copy of it, or the next `remember` poisons it again.
    const copies = duplicates.filter((entry) => entry.key === key);
    if (!memory && copies.length === 0) return false;
    if (memory) removeMemoryFile(path.join(this.directory, memory.fileName));
    copies.forEach((copy) => this.quarantineCopy(copy.fileName));
    this.regenerateIndex(memories.filter((entry) => entry !== memory));
    return true;
  }

  async forgetMemory(key: string): Promise<boolean> {
    if (!this.fallbackToMemento) return this.forget(key);
    return this.serializeLegacy(() =>
      legacyForget(this.state, key, () => this.read(key) !== undefined),
    );
  }

  private serializeLegacy<T>(work: () => Promise<T>): Promise<T> {
    // The chain must keep moving after a failed step, but the failure is a
    // lost legacy write and is not allowed to vanish.
    const current = this.legacyPending
      .catch((error: unknown) => {
        getLogger().warn(`memory: a legacy memento write failed: ${describeError(error)}`);
      })
      .then(work);
    this.legacyPending = current;
    return current;
  }

  regenerateIndex(memories: StoredMemory[] = this.parsedFiles().memories): string {
    const indexFile = path.join(this.directory, 'MEMORY.md');
    // A legacy store still answers reads from the Memento, and its folder holds
    // only what a failed migration got through writing, so an index built from
    // this scan lists nothing - or only part - of what the user actually has.
    // Writing it puts a misleading index beside memories that are not in that
    // folder at all. The path still comes back, so `forge.showMemories` opens
    // an empty document instead of failing, and the next load retries the move
    // and writes the real index then.
    if (this.fallbackToMemento) return indexFile;
    const body = [
      INDEX_HEADER,
      ...memories.map(
        ({ key, description, fileName }) => `- [${key}](${fileName}) — ${description}`,
      ),
    ];
    this.writeAtomic(indexFile, `${body.join('\n')}\n`);
    return indexFile;
  }

  listResult(): string {
    if (this.fallbackToMemento)
      return (
        legacyEntries(this.state)
          .map(({ key, description }) => renderMemoryLine(key, description))
          .join('\n') || '(no memories stored)'
      );
    const { memories, skipped } = this.parsedFiles();
    return (
      [
        ...memories.map(({ key, description }) => renderMemoryLine(key, description)),
        ...skipped,
      ].join('\n') || '(no memories stored)'
    );
  }
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareMemories(a: StoredMemory, b: StoredMemory): number {
  return compareKeys(a.key, b.key);
}

const stores = new WeakMap<vscode.Memento, MemoryStore>();

export function attachMemoryStore(state: vscode.Memento, store: MemoryStore): void {
  stores.set(state, store);
}

export function memoryStoreFor(state: vscode.Memento): MemoryStore | undefined {
  return stores.get(state);
}

const MEMORY_LINE_KEY_MAX_CHARS = 40;
const MEMORY_LINE_DESC_MAX_CHARS = 60;

export function renderMemoryLine(key: string, description?: string): string {
  const shownKey =
    key.length > MEMORY_LINE_KEY_MAX_CHARS ? `${key.slice(0, MEMORY_LINE_KEY_MAX_CHARS)}…` : key;
  if (!description) return `- ${shownKey}`;
  const firstLine = description.split(/\r\n|\r|\n/u, 1)[0] ?? '';
  const shownDescription =
    firstLine.length > MEMORY_LINE_DESC_MAX_CHARS
      ? `${firstLine.slice(0, MEMORY_LINE_DESC_MAX_CHARS)}…`
      : firstLine;
  return shownDescription ? `- ${shownKey}: ${shownDescription}` : `- ${shownKey}`;
}
