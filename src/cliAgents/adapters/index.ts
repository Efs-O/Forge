import type { CliAdapter, CliAgentName } from '../types';
import { antigravityAdapter } from './antigravityAdapter';
import { claudeAdapter } from './claudeAdapter';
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
