import * as vscode from 'vscode';
import type { BackendStatusBar } from '../vscode/BackendStatusBar';
import { runFirstRunWizard } from './FirstRunWizard';
import { SidebarProvider } from './SidebarProvider';
import { SETUP_WITH_AGENT_COMMAND } from '../vscode/agentSetupCommand';
import { resolveCliExecutable } from '../cliAgents/resolveCliExecutable';
import { parseWebviewMessage } from '../util/webviewMessageBoundary';
import { setupPlaceholderToHostSchema } from './setupMessages';
import type { CliAgentName } from '../cliAgents/types';
import { logDetachedRejection } from '../util/detachedPromise';

export type SetupAgentName = Exclude<CliAgentName, 'antigravity'>;

/** Display names for the setup screen, in the order they are tried. */
export const SETUP_AGENT_LABELS: Readonly<Record<SetupAgentName, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  copilot: 'GitHub Copilot',
};

/** The same order as `SETUP_AGENT_LABELS`: claude, then codex, then copilot.
 *  Written out rather than read back from the labels, because `Object.keys` answers
 *  `string[]` and every user of it needs a `SetupAgentName`. A name added to
 *  `CliAgentName` lands here by the compiler: the labels above are a
 *  `Record<SetupAgentName, string>`, so they refuse to build until it is added, and
 *  an entry here that is not a real agent name fails to compile too. */
const SETUP_AGENT_ORDER: readonly SetupAgentName[] = ['claude', 'codex', 'copilot'];

/** The first coding agent CLI on PATH (claude, then codex, then copilot), or
 *  undefined. Runs on every activation; nothing is cached, so an agent
 *  installed later is found on the next start. */
export async function detectSetupAgent(
  resolve: (cli: string, name: SetupAgentName) => Promise<string> = resolveCliExecutable,
): Promise<SetupAgentName | undefined> {
  for (const name of SETUP_AGENT_ORDER) {
    try {
      await resolve(name, name);
      return name;
    } catch {
      // Cannot matter: a miss is an answer, not an error — with no config this runs
      // on every activation, so an absent agent must never reach the log. The next
      // name is tried, and no agent found is reported by the caller.
    }
  }
  return undefined;
}

const BUTTON_STYLE = 'padding:8px 16px;cursor:pointer;';

/** The placeholder webview. `detecting` while the PATH lookup is still running,
 *  then the agent it found, or `undefined` when nothing was found. The found
 *  agent is the one primary button and the wizard a link under it; with no
 *  agent the wizard is primary and the AI setup prompt the link. */
export function setupPlaceholderHtml(agent: SetupAgentName | undefined | 'detecting'): string {
  const parts: string[] = [];
  if (agent === 'detecting') {
    parts.push('<p>Looking for Claude Code, Codex or Copilot…</p>');
  } else if (agent !== undefined) {
    const label = SETUP_AGENT_LABELS[agent];
    parts.push(
      `<button onclick="vscode.postMessage({type:'agent'})" style="${BUTTON_STYLE}">Set up with an AI agent</button>`,
      `<p style="margin-top:12px;font-size:90%;">Found ${label} on this PC. The button copies a setup prompt to paste into it.</p>`,
      `<a href="#" onclick="vscode.postMessage({type:'wizard'})">Set up without an AI agent</a>`,
    );
  } else {
    parts.push(
      `<button onclick="vscode.postMessage({type:'wizard'})" style="${BUTTON_STYLE}">Run Setup Wizard</button>`,
      `<a href="#" onclick="vscode.postMessage({type:'agent'})">Copy the AI agent setup prompt instead</a>`,
    );
  }
  return `<!DOCTYPE html><html><body style="padding:20px;font-family:sans-serif;">
      <p style="margin-bottom:12px;">No <code>config.yaml</code> found.</p>
      ${parts.join('\n      ')}
      <script>const vscode = acquireVsCodeApi();</script>
    </body></html>`;
}

class SetupPlaceholderProvider implements vscode.WebviewViewProvider {
  constructor(private readonly agent: Promise<SetupAgentName | undefined>) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true };
    view.webview.html = setupPlaceholderHtml('detecting');
    // `detectSetupAgent` never rejects, so this only ever swaps in the real screen.
    logDetachedRejection(
      this.agent.then((found) => {
        view.webview.html = setupPlaceholderHtml(found);
      }),
      'sidebar: show the detected setup agent',
    );
    view.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseWebviewMessage('setup', raw, setupPlaceholderToHostSchema);
      if (message === undefined) return;
      if (message.type === 'wizard') void vscode.commands.executeCommand('forge.setupWizard');
      if (message.type === 'agent') void vscode.commands.executeCommand(SETUP_WITH_AGENT_COMMAND);
    });
  }
}

export function enterSetupMode(
  context: vscode.ExtensionContext,
  statusBar: BackendStatusBar,
  message: string,
): void {
  // One PATH lookup feeds both the sidebar screen and the toast: the screen can
  // paint while the toast waits for the same answer.
  const agent = detectSetupAgent();
  statusBar.setNoConfig();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      SidebarProvider.viewId,
      new SetupPlaceholderProvider(agent),
    ),
    // The wizard offers the reload itself, after its setup check: reloading here
    // too would fire after "Open config" or a dismissed warning as well.
    vscode.commands.registerCommand('forge.setupWizard', async () => {
      await runFirstRunWizard(context);
    }),
  );
  logDetachedRejection(
    agent.then(async (found) => {
      const wizardLabel = 'Setup Wizard';
      const agentLabel = 'Set up with an AI agent';
      const buttons = found ? [agentLabel, wizardLabel] : [wizardLabel, agentLabel];
      const choice = await vscode.window.showInformationMessage(message, ...buttons);
      if (choice === wizardLabel) void vscode.commands.executeCommand('forge.setupWizard');
      else if (choice === agentLabel) void vscode.commands.executeCommand(SETUP_WITH_AGENT_COMMAND);
    }),
    'sidebar: offer the setup wizard',
  );
}
