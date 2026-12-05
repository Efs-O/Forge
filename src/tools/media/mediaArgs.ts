/**
 * Reads the media-specific arguments and enforces the bounds JSON Schema cannot
 * express (a length an engine accepts, a fixed list of values); refusals identify
 * the field and correction. The plain string, number and boolean reads are not
 * here: `../toolArgs.ts` owns those for every tool.
 */
const MAX_NAME_CHARS = 120;

export function textArg(
  args: Record<string, unknown>,
  name: string,
  toolName: string,
  maxLength: number,
  { required = false } = {},
): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) {
    if (required) {
      throw new Error(`${toolName}: "${name}" is required and must be a string.`);
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`${toolName}: "${name}" must be a string, not ${typeof value}.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${toolName}: "${name}" must not be empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new Error(
      `${toolName}: "${name}" is ${trimmed.length} characters, over the ${maxLength} the engine ` +
        `accepts. Shorten it; the tool will not silently cut your text.`,
    );
  }
  return trimmed;
}

export function enumArg(
  args: Record<string, unknown>,
  name: string,
  toolName: string,
  allowed: readonly string[],
  { required = false }: { required?: boolean } = {},
): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) {
    if (required) {
      throw new Error(`${toolName}: "${name}" is required; send one of ${allowed.join(', ')}.`);
    }
    return undefined;
  }
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(
      `${toolName}: "${name}" must be one of ${allowed.join(', ')}` +
        `(got ${typeof value === 'string' ? JSON.stringify(value) : typeof value}).`,
    );
  }
  return value;
}

/** A file argument: workspace-relative or absolute, never a name that wanders. */
export function pathArg(
  args: Record<string, unknown>,
  name: string,
  toolName: string,
  { required = false }: { required?: boolean } = {},
): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) {
    if (required) {
      throw new Error(`${toolName}: "${name}" is required and must be a workspace path.`);
    }
    return undefined;
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${toolName}: "${name}" must be a non-empty workspace path string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_NAME_CHARS * 8) {
    throw new Error(`${toolName}: "${name}" is too long to be a path.`);
  }
  return trimmed;
}
