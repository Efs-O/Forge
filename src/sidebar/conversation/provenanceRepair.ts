/**
 * One-time repair of the provenance older builds dropped: who started each saved chat.
 *
 * Two bugs made the sessions panel say `You` for chats a CLI agent opened (owner,
 * 2026-12-12). `persistedToRuntime` never restored `origin_agent`, so a window reload
 * lost it, and `conversationToPersisted` never wrote `title_source`, so it never reached
 * disk at all. Both are fixed where they belong; this file repairs what those builds
 * already forgot — the ~580 archived chats on this machine whose saved bodies still
 * carry the starter's own header, and nothing else.
 *
 * It reads the starter from the chat's opening message only, the same two sources the
 * live path uses, and never infers it from `agentLinks`: a chat the owner opened and
 * later used `ask_agent` from carries a link too, and that is not who opened it.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { agentKindSchema, type AgentKind } from '../../agentMesh/links/chatAgentLinks';
import { parseForgeInboundPrompt } from '../../agentMesh/bus/busContent';
import type { TitleSource } from '../../chat/conversationTitle';
import { errorCode } from '../../util/errorCode';
import { getLogger } from '../../util/logger';
import { FileChangedError, writeFileAtomic, type ExpectedFileState } from '../../util/atomicWrite';
import { parseJsonValue } from '../../util/jsonInput';
import {
  ARCHIVE_BODIES_DIR,
  ARCHIVE_INDEX_FILE,
  type ArchivedSessionMeta,
  type ArchivedSessions,
} from './ArchivedSessions';
import { parseConversationBody } from './conversationBodyParse';
import { HISTORY_BODIES_DIR, OPEN_BODIES_DIR } from './HistoryArchive';
import type { ConversationPersisted } from './sessionSchema';
import type { SlimPersistMessage } from './slimPersist';

const log = getLogger();

/** Set once the pass has run for this workspace, so 800 saved bodies are not reread on every start. */
export const PROVENANCE_REPAIR_KEY = 'forge.provenanceRepair.v1';

/** The part of `vscode.Memento` this pass needs, so a test can hand it a plain object. */
interface RepairStateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

/** What the pass needs from the caller. Not exported: it is one object literal at one call
 *  site, and an exported `*Deps` interface is a dependency bag the clone-ready ratchet
 *  (`test/unit/DepsBagSize.test.ts`) records and caps. */
interface ProvenanceRepairDeps {
  /** The workspace storage folder that holds `open/`, `history/` and `archive/`. */
  storageDirectory: string;
  /** Per-workspace state: the archive is per-workspace, so a global flag would mark every
   *  other folder done after the first one was repaired. */
  state: RepairStateStore;
  /** The overflow archive, for its rows and its one batched index write. */
  overflow: Pick<ArchivedSessions, 'list' | 'writeIndexRows'>;
  /** Overridable so a test can run a second pass with a clean slate. */
  stateKey?: string;
}

/** One stamped chat, in the shape a caller can apply to a chat already loaded in memory. */
export interface ProvenanceStamp {
  id: string;
  /** One of the agent names `agentKindSchema` accepts; stored as a string, as the schema does. */
  origin_agent: string;
  title_source: TitleSource;
}

export interface ProvenanceRepairReport {
  bodiesStamped: number;
  indexRowsStamped: number;
  alreadyStamped: number;
  unknownStarter: number;
  unreadable: number;
  /** A body whose `id` disagrees with its file name: patching it could stamp another chat's row. */
  mismatchedId: number;
  /** A body whose only bad field was `compaction`; stamping it would throw those notes away. */
  compactionDropped: number;
  /** A body another writer changed between the read and the write. The flag stays unset, so
   *  the next start tries it again instead of calling the workspace done with a gap. */
  deferred: number;
  /** Stamps for `open/` and `history/` — the stores the sidebar has already read into
   *  runtimes by the time this pass runs. Their runtimes must be told, or the next save
   *  of that chat rewrites the body from the runtime and erases the stamp. */
  loadedStamps: ProvenanceStamp[];
}

/** One body's patch, keyed by conversation id, so the index is written once at the end. */
interface BodyPatch {
  origin_agent: string;
  title_source: TitleSource;
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Who started a saved chat, read only from its opening message. `agentSender` wins where
 * the record carries one: it is schema-validated and needs no case fixing. Otherwise the
 * bus header `**Claude says:**` is parsed with the live path's own reader, and accepted
 * only when it names one of the four agents — a free-form peer name is left unstamped
 * rather than guessed at, because the repair runs on 800 files at once.
 *
 * The first user message decides. A later `**X says:**` is a reply, not provenance.
 */
export function starterOf(messages: readonly SlimPersistMessage[]): AgentKind | undefined {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    // Checked before the text test: an attachment-only message persists with
    // `content: null` and still carries the sender the bus wrote.
    if (message.agentSender) {
      const kind = agentKindSchema.safeParse(message.agentSender.kind);
      if (kind.success) return kind.data;
    }
    if (typeof message.content !== 'string') continue;
    const bus = parseForgeInboundPrompt(message.content);
    if (bus) {
      const kind = agentKindSchema.safeParse(bus.from.trim().toLowerCase());
      if (kind.success) return kind.data;
    }
    return undefined;
  }
  return undefined;
}

/** The stat a guarded write compares against, taken before the body is read. */
async function expectedStateOf(file: string): Promise<ExpectedFileState> {
  const stat = await fs.stat(file);
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

/**
 * Stamp one body directory: read every body, write only the ones missing their starter.
 * `rowTitleSource` is the archive index as it stands, so a chat the retitle job (or a
 * person) already named keeps that name's source instead of gaining `prompt`.
 */
async function stampBodies(
  directory: string,
  patches: Map<string, BodyPatch>,
  report: ProvenanceRepairReport,
  rowTitleSource: ReadonlyMap<string, TitleSource>,
): Promise<ProvenanceStamp[]> {
  const stamps: ProvenanceStamp[] = [];
  let names: string[];
  try {
    names = (await fs.readdir(directory)).filter(
      (name) => name.endsWith('.json') && name !== ARCHIVE_INDEX_FILE,
    );
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      log.error(`[provenanceRepair] could not list ${directory}: ${detailOf(error)}`);
    }
    return stamps;
  }
  for (const name of names) {
    const file = path.join(directory, name);
    let body: ConversationPersisted;
    let expected: ExpectedFileState;
    try {
      expected = await expectedStateOf(file);
      const parsed = parseConversationBody(parseJsonValue(await fs.readFile(file, 'utf8')));
      if (!parsed.ok) {
        report.unreadable += 1;
        log.error(`[provenanceRepair] invalid body ${file}: ${parsed.issue}`);
        continue;
      }
      if (parsed.dropped === 'compaction') {
        // That parse rescued the body by discarding its compaction notes; writing it back
        // would throw them away for good. The loader keeps the live file and copies the
        // damaged bytes aside, so leave this body to it.
        report.compactionDropped += 1;
        continue;
      }
      body = parsed.body;
    } catch (error) {
      report.unreadable += 1;
      log.error(`[provenanceRepair] unreadable body ${file}: ${detailOf(error)}`);
      continue;
    }
    if (body.id !== name.slice(0, -'.json'.length)) {
      // The body store quarantines such a file; this pass must not stamp the row that
      // matches the file name, because the body it read describes a different chat.
      report.mismatchedId += 1;
      continue;
    }
    // An already-stamped body still contributes its patch: if an earlier start stamped
    // the bodies and then failed on the index write, the rows are all that is left to
    // fix, and skipping these would leave them reading `You` on every later start.
    const kind = body.origin_agent ?? starterOf(body.messages);
    if (kind === undefined) {
      report.unknownStarter += 1;
      continue;
    }
    if (body.origin_agent) report.alreadyStamped += 1;
    // `prompt` is what the live naming path records for a chat named from its first
    // prompt; without it the daily retitle job offers this chat up again forever. A row
    // that already names its source wins, so body and row cannot disagree about a name
    // the retitle job chose — a later restore and re-archive rebuilds the row from the body.
    const titleSource: TitleSource = body.title_source ?? rowTitleSource.get(body.id) ?? 'prompt';
    if (body.origin_agent) {
      patches.set(body.id, { origin_agent: kind, title_source: titleSource });
      continue;
    }
    const next: ConversationPersisted = {
      ...body,
      origin_agent: kind,
      ...(body.title_source === undefined ? { title_source: titleSource } : {}),
    };
    try {
      await writeFileAtomic(file, JSON.stringify(next), { expected });
    } catch (error) {
      if (error instanceof FileChangedError) {
        // A chat save or a rename landed between the read and the write. The repair's
        // copy of the transcript is older, so this body is left alone and retried on the
        // next start; stamping it would have overwritten what that writer just wrote.
        report.deferred += 1;
        continue;
      }
      log.error(`[provenanceRepair] could not write ${file}: ${detailOf(error)}`);
      continue;
    }
    report.bodiesStamped += 1;
    const patch: BodyPatch = { origin_agent: kind, title_source: titleSource };
    patches.set(body.id, patch);
    stamps.push({ id: body.id, ...patch });
  }
  return stamps;
}

/** Apply the collected patches to the archive index in one write, so the panel row and the
 *  body agree the moment the pass ends. A row that already names its starter is left alone. */
async function stampIndex(
  overflow: ProvenanceRepairDeps['overflow'],
  patches: ReadonlyMap<string, BodyPatch>,
  report: ProvenanceRepairReport,
): Promise<void> {
  if (patches.size === 0) return;
  let stamped = 0;
  const rows: ArchivedSessionMeta[] = overflow.list().map((row) => {
    const patch = patches.get(row.id);
    if (!patch || row.origin_agent) return row;
    stamped += 1;
    return {
      ...row,
      origin_agent: patch.origin_agent,
      ...(row.title_source ? {} : { title_source: patch.title_source }),
    };
  });
  if (stamped === 0) return;
  await overflow.writeIndexRows(rows);
  report.indexRowsStamped = stamped;
}

/**
 * Run the repair once per workspace. Returns `undefined` when the flag says it already ran.
 *
 * Safe to crash anywhere: every body write is atomic and guarded against a concurrent
 * writer, a body that already names its starter is skipped, and the flag is set only after
 * the index write and only when nothing was deferred, so the next start finishes the job.
 * Idempotent — a second pass writes nothing.
 */
export async function repairMissingProvenance(
  deps: ProvenanceRepairDeps,
): Promise<ProvenanceRepairReport | undefined> {
  const key = deps.stateKey ?? PROVENANCE_REPAIR_KEY;
  if (deps.state.get<boolean>(key) === true) return undefined;
  const report: ProvenanceRepairReport = {
    bodiesStamped: 0,
    indexRowsStamped: 0,
    alreadyStamped: 0,
    unknownStarter: 0,
    unreadable: 0,
    mismatchedId: 0,
    compactionDropped: 0,
    deferred: 0,
    loadedStamps: [],
  };
  const patches = new Map<string, BodyPatch>();
  const rowTitleSource = new Map(
    deps.overflow
      .list()
      .flatMap((row) => (row.title_source ? [[row.id, row.title_source] as const] : [])),
  );
  for (const directory of [OPEN_BODIES_DIR, HISTORY_BODIES_DIR, ARCHIVE_BODIES_DIR]) {
    const stamps = await stampBodies(
      path.join(deps.storageDirectory, directory),
      patches,
      report,
      rowTitleSource,
    );
    // `open/` and `history/` bodies are already in this window's runtimes: only their
    // runtimes can keep the stamp through the next save.
    if (directory !== ARCHIVE_BODIES_DIR) report.loadedStamps.push(...stamps);
  }
  await stampIndex(deps.overflow, patches, report);
  if (report.deferred === 0) await deps.state.update(key, true);
  log.info(
    `[provenanceRepair] stamped ${report.bodiesStamped} bodies and ${report.indexRowsStamped} ` +
      `index rows; ${report.unknownStarter} chats named no starter, ${report.unreadable} bodies ` +
      `could not be read, ${report.mismatchedId} named a different chat, ${report.compactionDropped} ` +
      `kept their damaged compaction aside, ${report.deferred} were being written elsewhere${
        report.deferred === 0 ? '' : ' and will be retried on the next start'
      }`,
  );
  return report;
}
