import * as vscode from 'vscode';
import type { AgentBridgeConfig } from '../config/agentBridgeSchema';
import {
  BRIDGE_PAIRING_KEY,
  BridgeId,
  PairingSchema,
  createBridgePairing,
  workspaceFor,
  type BridgePairing,
} from '../agentMesh/bridge/agentBridgeProtocol';
import { parseJsonValue } from '../tools/jsonInput';

export const BRIDGE_PAIRING_WARNING =
  "Pairing lets the other machine start native Forge work under this machine's tool policy. If allow_unrestricted_cli is enabled, it can also start unrestricted Codex tasks; Forge approval cards do not gate those tasks.";
export const BRIDGE_PAIR_COMMAND = 'forge.pairAgentBridge';
export const BRIDGE_UNPAIR_COMMAND = 'forge.unpairAgentBridge';
type Secrets = Pick<vscode.SecretStorage, 'get' | 'store' | 'delete' | 'onDidChange'>;

/** Cache invalidation fences operations BEFORE asynchronous SecretStorage reads. */
export class AgentBridgePairingVault implements vscode.Disposable {
  private current: BridgePairing | undefined;
  private revision = 0;
  private readonly subscription: vscode.Disposable;
  constructor(
    private readonly secrets: Secrets,
    private readonly changed: () => void,
    private readonly reportError: (error: unknown) => void,
  ) {
    this.subscription = secrets.onDidChange((event) => {
      if (event.key === BRIDGE_PAIRING_KEY) {
        this.invalidate();
        void this.reload().catch(this.reportError);
      }
    });
  }
  get pairing(): BridgePairing | undefined {
    return this.current;
  }
  get generation(): number {
    return this.revision;
  }
  private invalidate(): void {
    this.revision++;
    this.current = undefined;
    this.changed();
  }
  async reload(): Promise<void> {
    const revision = this.revision;
    const raw = await this.secrets.get(BRIDGE_PAIRING_KEY);
    if (revision !== this.revision) return;
    try {
      this.current = raw === undefined ? undefined : PairingSchema.parse(parseJsonValue(raw));
    } catch {
      this.current = undefined;
      throw new Error('Stored bridge pairing is invalid. Re-pair using the owner command.');
    }
    this.changed();
  }
  async save(pairing: BridgePairing): Promise<void> {
    const parsed = PairingSchema.parse(pairing);
    if (parsed.pair_id === this.current?.pair_id)
      throw new Error('Re-pairing requires a new pairing id and token.');
    this.invalidate();
    await this.secrets.store(BRIDGE_PAIRING_KEY, JSON.stringify(parsed));
    await this.reload();
  }
  async unpair(): Promise<void> {
    this.invalidate();
    await this.secrets.delete(BRIDGE_PAIRING_KEY);
  }
  dispose(): void {
    this.invalidate();
    this.subscription.dispose();
  }
}
export function importBridgePairing(encoded: string): BridgePairing {
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded) || encoded.length > 2048)
    throw new Error('Invalid bridge pairing bundle.');
  return PairingSchema.parse(parseJsonValue(Buffer.from(encoded, 'base64url').toString('utf8')));
}
export function validatePairingWorkspace(pair: BridgePairing, config: AgentBridgeConfig): void {
  if (
    !config.machine ||
    !config.workspace ||
    workspaceFor(pair, config.machine) !== config.workspace.id
  )
    throw new Error("Pairing workspace does not match this machine's owner policy.");
}

/** Registers owner-only UI commands. Never edits policy, ACLs or Tailscale. */
export function registerAgentBridgeSetup(
  context: vscode.ExtensionContext,
  getConfig: () => AgentBridgeConfig,
  changed: () => void,
  reportError: (error: unknown) => void,
): AgentBridgePairingVault {
  const vault = new AgentBridgePairingVault(context.secrets, changed, reportError);
  context.subscriptions.push(vault);
  void vault.reload().catch(reportError);
  context.subscriptions.push(
    vscode.commands.registerCommand(BRIDGE_PAIR_COMMAND, async () => {
      const config = getConfig();
      if (!config.machine || !config.workspace)
        throw new Error('Configure agent_bridge machine/workspace in owner policy first.');
      const mode = await vscode.window.showQuickPick(['Generate', 'Import'], {
        title: 'Pair agent bridge',
      });
      if (!mode) return;
      let pair: BridgePairing;
      if (mode === 'Import') {
        const raw = await vscode.window.showInputBox({
          title: 'Import bridge pairing',
          password: true,
          ignoreFocusOut: true,
        });
        if (!raw) return;
        pair = importBridgePairing(raw);
      } else {
        const other = await vscode.window.showInputBox({
          title: 'Other machine workspace UUID from its owner policy',
          ignoreFocusOut: true,
        });
        if (!other) return;
        BridgeId.parse(other);
        pair =
          config.machine === 'desktop'
            ? createBridgePairing(config.workspace.id, other)
            : createBridgePairing(other, config.workspace.id);
      }
      validatePairingWorkspace(pair, config);
      const yes = await vscode.window.showWarningMessage(
        `${BRIDGE_PAIRING_WARNING}\n\nThis machine: ${config.machine}; workspace: ${config.workspace.id}.`,
        { modal: true },
        'Save pairing',
      );
      if (yes !== 'Save pairing') return;
      await vault.save(pair);
      if (mode === 'Generate')
        await vscode.window.showInputBox({
          title: 'Copy this pairing bundle once to the other machine',
          prompt: 'Treat this as a secret. Pairing does not enable policy or prove connectivity.',
          value: Buffer.from(JSON.stringify(pair)).toString('base64url'),
          password: true,
          ignoreFocusOut: true,
        });
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand(BRIDGE_UNPAIR_COMMAND, async () => {
      await vault.unpair();
      void vscode.window.showInformationMessage(
        'Agent bridge unpaired here. Unpair the other machine to revoke its copy too.',
      );
    }),
  );
  return vault;
}
