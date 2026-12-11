import type { CliAdapter, CliAgentName, StreamJsonProtocol } from '../types';
import { antigravityAdapter } from './antigravityAdapter';
import { createAntigravityStreamProtocol } from './antigravityStreamProtocol';
import { claudeAdapter, createClaudeStreamProtocol } from './claudeAdapter';
import { codexAdapter } from './codexAdapter';
import { copilotAdapter } from './copilotAdapter';

const ADAPTERS: Partial<Record<CliAgentName, CliAdapter>> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  copilot: copilotAdapter,
  antigravity: antigravityAdapter,
};

export function getCliAdapter(name: CliAgentName): CliAdapter {
  const adapter = ADAPTERS[name];
  if (!adapter) {
    throw new Error(`No one-shot CLI adapter for "${name}".`);
  }
  return adapter;
}

/** The stream-json protocol a warm `CliAgentSession` speaks, chosen from the
 *  session's required `cliName`. Constructed fresh per session (a protocol
 *  remembers what it resumed), and there is no hidden default: a CLI with no
 *  protocol here has no warm stream-json session. Codex has its own warm
 *  class, `CodexAppServerSession`, so it refuses here rather than run the
 *  wrong one. */
export function getStreamJsonProtocol(
  cliName: Exclude<CliAgentName, 'copilot'>,
): StreamJsonProtocol {
  switch (cliName) {
    case 'claude':
      return createClaudeStreamProtocol();
    case 'antigravity':
      return createAntigravityStreamProtocol();
    case 'codex':
      throw new Error(
        'Codex warm sessions run CodexAppServerSession, not the stream-json CliAgentSession.',
      );
  }
}
