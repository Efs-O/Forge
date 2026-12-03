/** Before a turn, refuse attached images when the selected model lacks vision capability.
 * Return the user-facing fix and skipped-turn outcome; this check starts and sends nothing.
 */
import { deriveStaticCapabilities } from '../../config/ConfigResolver';
import type { ModelConfig } from '../../config/types';
import type { HostToWebview } from '../messageBridge';
import type { ForgeTurnOutcome } from './turnOutcome';

/** The refusal for an image sent to a model with no vision capability, or
 *  `undefined` when the turn may run. Both halves come out together on purpose:
 *  the sentence the owner reads and the error the agent gets are the same
 *  complaint, and a version of one that drifts from the other is how a refusal
 *  starts lying about what happened.
 */
export function visionTurnPreflight(
  model: ModelConfig,
  hasImage: boolean,
): { notice: HostToWebview; outcome: ForgeTurnOutcome } | undefined {
  if (!hasImage || deriveStaticCapabilities(model).includes('vision')) return undefined;
  return {
    notice: {
      type: 'error',
      message:
        `Forge: model "${model.name}" is not configured for image input. ` +
        'Choose a vision-capable model. For llama.cpp, set mmproj_path to its compatible ' +
        'projector; for other providers, declare the vision capability only when supported.',
    },
    outcome: {
      kind: 'failed',
      error: `Forge: model "${model.name}" is not configured for image input.`,
      finalText: '',
    },
  };
}
