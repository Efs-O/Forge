import type { ModelConfig } from '../config/types';
import {
  ALL_FORMS,
  MARKER_FORMS,
  NO_FORMS,
  type StructuredOutputForms,
} from './StructuredOutputParser';

/**
 * True when the model is set to read native tool events only. Such a model has
 * no text channel, so a round whose native arguments the server could not parse
 * has no usable retry: the text-format retry would ask for fenced JSON and then
 * refuse to read it, ending the turn as ordinary text that ran nothing.
 */
export function nativeOnlyToolCalls(
  model: Pick<ModelConfig, 'text_tool_calls'> | undefined,
): boolean {
  return model?.text_tool_calls === 'native';
}

/** Selects accepted call shapes per round: fenced JSON is parsed only when offered, while unambiguous provider markers remain available in native rounds. `text_tool_calls: native` disables text fallback. */
export function textToolCallForms(
  model: Pick<ModelConfig, 'text_tool_calls'> | undefined,
  usedNativeTools: boolean,
): StructuredOutputForms {
  switch (model?.text_tool_calls) {
    case 'text':
      // Explicit opt-in: this backend never emits native calls, so text is its
      // only channel even when Forge offered tools it will ignore.
      return ALL_FORMS;
    case 'native':
      return NO_FORMS;
    default:
      return usedNativeTools ? MARKER_FORMS : ALL_FORMS;
  }
}

/**
 * What the user sees when a model set to native-only tool calls has its native
 * arguments rejected by the server: the text-format retry would ask for fenced
 * JSON and then refuse to read any of it, so Forge names the setting instead of
 * sending a retry that could not run anything.
 */
export const NATIVE_ONLY_PARSE_ERROR =
  "Forge: the server could not parse this model's native tool-call arguments, and this model is " +
  'set to text_tool_calls: native, so Forge has no text channel to retry in and did not retry. ' +
  'Remove that setting (or set it to auto) to let Forge fall back to its text tool format.';
