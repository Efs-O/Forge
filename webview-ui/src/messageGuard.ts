/**
 * Guards an incoming `window` `message` payload before reading `.type`.
 * Browser extensions, VS Code webview hosts, or test noise can dispatch
 * `null`, primitives, arrays, or objects without a string `type` property.
 */
export function isTypedMessage(value: unknown): value is { type: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'type' in value &&
    typeof value.type === 'string'
  );
}
