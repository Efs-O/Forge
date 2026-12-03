import { ToolRegistry } from '../../src/tools/ToolRegistry';
import { exfilTaintTestStore, lazyToolGroupTestState } from './stateStores';

export function createTestToolRegistry(): ToolRegistry {
  return new ToolRegistry(exfilTaintTestStore, lazyToolGroupTestState);
}
