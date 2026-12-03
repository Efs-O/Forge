/** Wires the activation-scoped skills service with live config, template, and
 * workspace getters so reloads take effect without re-registering the tool.
 */
import { getLogger } from '../util/logger';
import type { ForgeConfig } from '../config/types';
import type { TemplateEngine } from '../llm/TemplateEngine';
import { SkillsService } from './skillsService';

export interface SkillsServiceWiring {
  extensionPath: string;
  getConfig: () => ForgeConfig;
  getTemplateEngine: () => TemplateEngine | undefined;
  getWorkspaceRoot: () => string;
  /** Defaults to the extension log; injectable for tests. */
  log?: (message: string) => void;
}

export function createSkillsService(wiring: SkillsServiceWiring): SkillsService {
  return new SkillsService({
    extensionPath: wiring.extensionPath,
    getConfig: wiring.getConfig,
    getTemplateEngine: wiring.getTemplateEngine,
    getWorkspaceRoot: wiring.getWorkspaceRoot,
    log: wiring.log ?? ((message: string) => getLogger().warn(message)),
  });
}
