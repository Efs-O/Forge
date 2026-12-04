import type { ToolDispatchRoundContext } from '../../src/sidebar/toolDispatch/toolDispatchTypes';
import type { ToolPermission } from '../../src/tools/ToolRegistry';

export function toolDispatchRoundContext(
  allowed: Set<ToolPermission>,
  overrides: Partial<Omit<ToolDispatchRoundContext, 'allowed'>> = {},
): ToolDispatchRoundContext {
  return {
    allowed,
    convId: undefined,
    signal: undefined,
    checkpoint: undefined,
    budget: undefined,
    recordFileDiff: undefined,
    unavailableTools: undefined,
    setPlan: undefined,
    tellArrived: undefined,
    modelContext: undefined,
    ...overrides,
  };
}
