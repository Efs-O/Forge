import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  discoverWorkspaceRepositoryRoots,
  ensureForgeInstructionsFile,
} from '../llm/ForgeInstructionsLoader';
import {
  NOTE_INSTALLED_MARKER,
  agentBusDirForPaths,
  refreshAgentMeshNote,
  planNoteInstall,
  hashAgentMeshNote,
  NOTE_HASH_MARKER,
  registerAgentMeshNoteCommand,
  describeAgentMeshNoteInstall,
  mayRememberNoteHash,
} from './agentMeshNoteSetup';
import { buildAgentMeshNote } from '../agentMesh/bus/agentMeshNote';
import {
  noteFilesRegistryPath,
  recordNoteFiles,
  removeWorkspaceAgentNotes,
} from '../agentMesh/bus/agentNoteRemoval';
import { describeSkillInstall, installCliSkills } from '../agentMesh/bus/agentSkillInstall';
import { reconcileAgentMcpRegistrations } from '../agentMesh/bus/agentMcpRegistration';
import { registerDesktopConnectCommands } from './desktopConnect';
import { registerDesktopShareCommands } from './desktopShare';
import { registerDesktopCheckConnectionCommands } from './desktopCheckConnection';
import {
  createDesktopRefreshService,
  registerDesktopRefreshCommands,
} from './desktopRefreshService';
import { registerAgentUserNoteCommand, refreshUserNote } from './agentUserNote';
import { wireDesktopKeepingUp } from './desktopKeepingUp';
import type { ForgeConfig } from '../config/types';
import { getLogger } from '../util/logger';

async function registerDesktopAndUserCommands(
  context: vscode.ExtensionContext,
  config: ForgeConfig,
  configPath: string,
  getConfig: () => ForgeConfig,
): Promise<void> {
  const log = getLogger();
  // Register desktop commands before the no-folder return; they use machine config, not workspace state.
  const desktopDeps = { getConfig, getConfigPath: () => configPath };
  registerDesktopConnectCommands(context, desktopDeps);
  registerDesktopShareCommands(context, desktopDeps);
  // One refresh service for all three triggers (docs/plans/
  // DESKTOP_MODEL_REFRESH_PLAN.md): the `Forge: Refresh desktop models` command,
  // the opt-in run at start-up, and the trigger `Forge: Check connection` fires
  // the moment its starter link has answered — which hands the refresh the
  // inventory the check already read, so the laptop dials the desktop once, not
  // twice. The abort is the window's: a refresh still in flight when this window
  // closes writes nothing and says nothing.
  const desktopRefreshAbort = new AbortController();
  context.subscriptions.push({ dispose: () => desktopRefreshAbort.abort() });
  const desktopRefresh = createDesktopRefreshService(desktopDeps, desktopRefreshAbort.signal);
  registerDesktopRefreshCommands(context, desktopRefresh);
  registerDesktopCheckConnectionCommands(context, {
    ...desktopDeps,
    onStarterSnapshot: (snapshot) =>
      desktopRefresh.refresh({ trigger: 'check', snapshot }).then(() => undefined),
  });
  // The opt-in start-up refresh: `remote_models.auto_refresh: true` on the
  // laptop. Off — the default — costs no fetch, no write and no message, so this
  // line is free on every machine that never turned it on. Never awaited: it
  // belongs to activation the way the keeping-up notice does, and activation must
  // not wait on a tailnet round trip.
  void desktopRefresh
    .refresh({ trigger: 'startup' })
    .catch((error: unknown) =>
      log.warn(`desktop refresh at start-up: ${error instanceof Error ? error.message : error}`),
    );
  // `Forge: Add Agent Note to My User Files` writes the note into the owner's
  // own `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and
  // `~/.gemini/config/GEMINI.md` (that last only when Antigravity's folder is
  // already there). Registered here, above the no-folder return, for the same
  // reason as the four desktop commands: neither the command nor the files it
  // writes belong to a workspace, so a window with no folder open must still
  // offer it. `agentBusDirForPaths` owns how a path is spelled, so the bus
  // folder comes from it.
  registerAgentUserNoteCommand(context, {
    getBusDir: agentBusDirForPaths,
    getExtensionRoot: () => context.extensionPath,
  });
  // User-scope CLI registrations do not belong to a workspace. Reconcile them
  // before the no-folder return so `agent_bus.enabled: false` also opts out in
  // an empty VS Code window.
  const mcpBusDir = agentBusDirForPaths();
  await reconcileAgentMcpRegistrations(
    os.homedir(),
    path.join(mcpBusDir, 'forge-mesh-mcp.mjs'),
    config.agent_bus?.enabled === true,
    { log: (message) => log.info(message) },
  );
}

function ensureInstructionsInRoots(repositoryRoots: string[]): void {
  const log = getLogger();
  for (const repositoryRoot of repositoryRoots) {
    const bootstrap = ensureForgeInstructionsFile(repositoryRoot);
    if (bootstrap.status === 'error') {
      const message = `Forge: could not create ${path.basename(bootstrap.path)} in ${repositoryRoot} — ${bootstrap.error.message}`;
      log.warn(message);
      void vscode.window.showWarningMessage(message);
    }
  }
}

function refreshUserNotesAndCliSkills(context: vscode.ExtensionContext, busDir: string): void {
  const log = getLogger();
  const userResults = refreshUserNote(os.homedir());
  const userRecordError = recordNoteFiles(noteFilesRegistryPath(), userResults);
  if (userRecordError) log.warn(`user agent note: ${userRecordError}`);
  const refreshed = userResults.filter((result) => result.status === 'replaced');
  if (refreshed.length) log.info(describeAgentMeshNoteInstall(refreshed));
  for (const failure of userResults.filter((result) => result.status === 'error')) {
    log.warn(`user agent note: ${failure.path} — ${failure.reason}`);
  }
  // The same report as the workspace note gets: a file whose markers cannot be
  // paired is left byte for byte as it is, and only the owner can repair it, so
  // name it instead of letting it sit inside the `skipped` count.
  for (const torn of userResults.filter((result) => result.torn === true)) {
    log.warn(
      `user agent note: ${torn.path} — ${torn.reason}; markers torn, so the note was not refreshed and a start will try again`,
    );
  }
  // The CLI-agent skills, under the same consent as the note: an owner who
  // turned the mesh on asked for the agent-mesh instructions, and the skill
  // that holds the verbs is the other half of them. Each folder is marked, so
  // a same-named folder the owner wrote is reported and left alone, and each
  // is recorded in the same registry, so the uninstall takes them back out.
  const skillResults = installCliSkills(os.homedir(), context.extensionPath, busDir);
  const skillRecordError = recordNoteFiles(noteFilesRegistryPath(), skillResults);
  if (skillRecordError) log.warn(`agent skills: ${skillRecordError}`);
  const changedSkills = skillResults.filter(
    (result) => result.status === 'created' || result.status === 'replaced',
  );
  if (changedSkills.length) log.info(describeSkillInstall(changedSkills));
  for (const failure of skillResults.filter(
    (result) => result.status === 'skipped' || result.status === 'error',
  )) {
    log.warn(`CLI-agent skills: ${failure.path} — ${failure.reason}`);
  }
}

async function refreshWorkspaceAgentNote(
  context: vscode.ExtensionContext,
  repositoryRoots: string[],
  noteHash: string,
): Promise<void> {
  const log = getLogger();
  // A start only replaces a section that is already there: it creates no file,
  // appends to no file, and re-adds nothing the owner deleted, so an owner who
  // deleted the note keeps it deleted (phase B row C9, criterion 8b). This is
  // also how an older build's long note becomes the short one.
  const results = refreshAgentMeshNote(repositoryRoots, noteFilesRegistryPath());
  // Which files Forge wrote, so a later mesh-off start or an uninstall can
  // find them again — including the ones this run only found already there.
  const recordError = recordNoteFiles(noteFilesRegistryPath(), results);
  if (recordError) log.warn(`agent note: ${recordError}`);
  const failures = results.filter((r) => r.status === 'error');
  for (const failure of failures) log.warn(`agent note: ${failure.path} — ${failure.reason}`);
  // A file whose markers cannot be paired is unfinished work too, and only the
  // owner can repair it, so name the file and the reason instead of letting it
  // hide inside the `skipped` count.
  for (const torn of results.filter((r) => r.torn === true)) {
    log.warn(
      `agent note: ${torn.path} — ${torn.reason}; markers torn, so the note was not refreshed and a start will try again`,
    );
  }
  // Only mark it done when nothing failed and nothing was left torn: an
  // all-error run (a read-only share, a locked file) must be retried next start
  // rather than silently never happen again, and so must a run that wrote one
  // file and refused another, or gave up on markers the owner can repair — the
  // hash is what decides "nothing to do", so an unfinished workspace may not
  // carry it. The hash is stored after the writes, so a crash between the two
  // leaves the old hash and the refresh repeats — the same text, so repeating
  // costs nothing.
  if (mayRememberNoteHash(results)) {
    await context.workspaceState.update(NOTE_INSTALLED_MARKER, true);
    await context.workspaceState.update(NOTE_HASH_MARKER, noteHash);
    log.info(describeAgentMeshNoteInstall(results));
  }
  if (failures.length) {
    // A note that silently failed to land is the F9 problem again, so say so
    // and name the way to retry it, rather than only writing to the log.
    void vscode.window.showWarningMessage(
      `Forge could not write the agent note into ${failures.map((f) => `${path.basename(f.path)} (${f.reason})`).join('; ')}. Run "Forge: Set Up Agent Note" to try again.`,
    );
  }
}

async function removeStaleWorkspaceAgentNotes(
  context: vscode.ExtensionContext,
  repositoryRoots: string[],
): Promise<void> {
  const log = getLogger();
  // The mesh is off, so the note is Forge's to remove: it instructs agents to
  // message chats that no longer listen. Everything outside the markers stays
  // byte for byte, and a file Forge did not create keeps its file.
  const removed = removeWorkspaceAgentNotes(repositoryRoots, noteFilesRegistryPath());
  const gone = removed.filter((r) => r.status === 'removed' || r.status === 'deleted');
  if (gone.length) {
    // Both markers go: the note is not here any more, so a later mesh-on start
    // does not go looking for a section that is gone. Nothing re-adds it by
    // itself — the owner gets it back with "Forge: Set Up Agent Note", or the AI
    // setup agent after they say yes.
    await context.workspaceState.update(NOTE_INSTALLED_MARKER, undefined);
    await context.workspaceState.update(NOTE_HASH_MARKER, undefined);
    const names = [...new Set(gone.map((r) => path.basename(r.path)))].join(' and ');
    const message =
      `Forge removed its agent note from ${names} because the agent mesh is off ` +
      '(agent_bus: { enabled: false }).';
    log.info(message);
    void vscode.window.showInformationMessage(message);
  }
  for (const failure of removed.filter((r) => r.status === 'registry-error')) {
    log.warn(`agent note registry: ${failure.path} — ${failure.reason}`);
  }
  const stuck = removed.filter((r) => r.status === 'error' || r.status === 'skipped');
  for (const failure of stuck) log.warn(`agent note: ${failure.path} — ${failure.reason}`);
  if (stuck.length) {
    const names = stuck.map((f) => `${path.basename(f.path)} (${f.reason})`).join('; ');
    void vscode.window.showWarningMessage(
      `Forge could not remove its agent note from ${names}. The mesh is off, so agents are still told to message a Forge that does not listen.`,
    );
  }
}

/** Run idempotent workspace setup once; preserve deleted note sections and remove them when mesh is disabled.
 * Desktop commands receive the live config getter because they run after activation.
 */
export async function bootstrapWorkspace(
  context: vscode.ExtensionContext,
  workspaceRoot: string,
  config: ForgeConfig,
  configPath: string,
  getConfig: () => ForgeConfig,
): Promise<void> {
  const autoCreate = config.forge_instructions?.auto_create;
  // Retire the old import: it seeded every new project with the same global
  // chats. Keep the legacy data untouched, and the marker for older builds.
  if (!context.workspaceState.get<boolean>('forge.migrated.sessions.v2')) {
    await context.workspaceState.update('forge.migrated.sessions.v2', true);
  }
  await registerDesktopAndUserCommands(context, config, configPath, getConfig);
  if (!workspaceRoot) return;
  const meshOn = config.agent_bus?.enabled === true;
  const repositoryRoots =
    autoCreate || meshOn || context.workspaceState.get(NOTE_INSTALLED_MARKER)
      ? await discoverWorkspaceRepositoryRoots(workspaceRoot)
      : [];

  if (autoCreate) ensureInstructionsInRoots(repositoryRoots);

  registerAgentMeshNoteCommand(context, {
    // The same reason as the desktop bridge above: this is a palette command, so
    // it runs long after this call returned, and what it does follows the config
    // as it stands now, not the one activation was handed.
    getConfig,
  });
  // The keeping-up notice stays behind the no-folder return: it is not a palette
  // command, and in a window with no folder it would dial the desktop at
  // activation and offer to write the machine config with nobody having asked.
  wireDesktopKeepingUp(context, { getConfig, getConfigPath: () => configPath });
  const noteHash = hashAgentMeshNote(buildAgentMeshNote());
  const noteAction = planNoteInstall(
    context.workspaceState.get(NOTE_INSTALLED_MARKER) === true,
    context.workspaceState.get<string>(NOTE_HASH_MARKER),
    noteHash,
  );
  if (meshOn) refreshUserNotesAndCliSkills(context, agentBusDirForPaths());
  if (meshOn && noteAction === 'refresh') {
    await refreshWorkspaceAgentNote(context, repositoryRoots, noteHash);
  } else if (!meshOn && repositoryRoots.length) {
    await removeStaleWorkspaceAgentNotes(context, repositoryRoots);
  }
}
