/**
 * One model-provider turn dispatched to cloud or local, moved out of AgentLoop
 * for its line limit: lifecycle registration, usage stamping, the cloud/local
 * choice, and the stop reason a cancelled turn carries. The AgentLoop class
 * owns the collaborators and passes them in the params object.
 */
import * as vscode from 'vscode';
import { isCloudProvider } from '../../llm/CloudProviders';
import { recordModelUsage } from '../modelManager/usageTracker';
import { isPathInside } from '../../util/pathContainment';
import { getLogger } from '../../util/logger';
import { runLocalProviderTurn } from './ProviderTurn';
import { runCloudProviderTurn } from './cloudProviderTurn';
import type { TurnLifecycle } from './TurnLifecycle';
import type { TurnServices } from './turnServices';
import type { ForgeTurnOutcome } from './turnOutcome';
import type { ConversationRuntime } from '../conversation/sessionTypes';
import type { ModelConfig } from '../../config/types';
import type { AttachmentData, HostToWebview } from '../messageBridge';
import type { UserPromptOptions } from '../transcriptMutations';

const log = getLogger();

export interface ModelProviderTurnParams {
  services: TurnServices;
  lifecycle: TurnLifecycle;
  getConfigPath: (() => string) | undefined;
  conv: ConversationRuntime;
  model: ModelConfig;
  text: string;
  attachments: AttachmentData[] | undefined;
  promptOptions: UserPromptOptions | undefined;
  postC: (msg: HostToWebview) => void;
}

export async function dispatchModelProviderTurn(
  params: ModelProviderTurnParams,
): Promise<ForgeTurnOutcome> {
  const {
    services,
    lifecycle,
    getConfigPath,
    conv,
    model,
    text,
    attachments,
    promptOptions,
    postC,
  } = params;
  const convId = conv.id;
  const ctrl = new AbortController();
  lifecycle.register(convId, ctrl);
  // conv.active_model is set by the caller (SidebarProvider) to the full
  // selection id, incl. any @profile — don't clobber it with the base name (F6).
  conv.active_model ??= model.name;
  conv.updatedAt = Date.now();

  const editorFile = vscode.window.activeTextEditor?.document.uri.fsPath;
  const activeFile =
    conv.workFolder && editorFile && !isPathInside(conv.workFolder, editorFile)
      ? undefined
      : editorFile;
  log.debug(`[AgentLoop] runTurn model=${model.name} conv=${convId}`);
  // Usage tracking (F7/2.3): single choke point for every provider.
  const configPath = getConfigPath?.();
  if (configPath) recordModelUsage(configPath, model.name);

  const request = {
    conv,
    model,
    text,
    attachments,
    ...(promptOptions ? { promptOptions } : {}),
    activeFile,
    ctrl,
    postC,
  };
  const outcome = await (isCloudProvider(model.provider)
    ? runCloudProviderTurn(services, request)
    : runLocalProviderTurn(services, request));
  if (
    (outcome.kind === 'cancelled' || outcome.kind === 'interrupted') &&
    ctrl.signal.reason instanceof Error
  ) {
    return { ...outcome, stopReason: ctrl.signal.reason.message };
  }
  return outcome;
}
