/**
 * The two schema walks `ToolTextAudit.test.ts` gates on, extracted so the test
 * can check the walkers themselves too. A walker that quietly skips part of a
 * schema makes its gate pass on text it never read: the first version of
 * `collectDescriptions` handed the `properties` map to itself as if it were one
 * schema, read `map['description']` (the schema of a parameter *named*
 * `description`) and never visited the map's values — so jargon in any
 * parameter description passed.
 *
 * Both walks take a JSON-schema-shaped node, not a `ToolDefinition`.
 */

type Node = Record<string, unknown>;

export const asObject = (value: unknown): Node | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Node)
    : undefined;

/**
 * Collect `tool.parameter` paths for every named property schema with no
 * description. An array's element shape, `additionalProperties` and the
 * `allOf`/`anyOf`/`oneOf`/`prefixItems` branches are not parameters themselves,
 * so they are walked into but never reported; the named properties inside them
 * are.
 */
export function collectUndescribed(node: unknown, path: string, out: string[]): void {
  const current = asObject(node);
  if (!current) return;
  const properties = asObject(current['properties']);
  if (properties) {
    for (const [name, child] of Object.entries(properties)) {
      const childPath = `${path}.${name}`;
      const description = asObject(child)?.['description'];
      if (typeof description !== 'string' || description.trim().length === 0) out.push(childPath);
      collectUndescribed(child, childPath, out);
    }
  }
  for (const key of ['items', 'additionalItems', 'additionalProperties']) {
    collectUndescribed(current[key], `${path}[]`, out);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    const list = current[key];
    if (Array.isArray(list)) for (const child of list) collectUndescribed(child, path, out);
  }
  const patternProperties = asObject(current['patternProperties']);
  if (patternProperties) {
    for (const child of Object.values(patternProperties)) collectUndescribed(child, path, out);
  }
}

/** Every description string a model can read for this schema: its own and each parameter's. */
export function collectDescriptions(node: unknown, out: string[]): void {
  const current = asObject(node);
  if (!current) return;
  const description = current['description'];
  if (typeof description === 'string') out.push(description);
  // `properties` and `patternProperties` are maps of schema, not schemas: their
  // VALUES are what a model reads, so the map itself must never be visited.
  for (const key of ['properties', 'patternProperties']) {
    const map = asObject(current[key]);
    if (map) for (const child of Object.values(map)) collectDescriptions(child, out);
  }
  for (const key of ['items', 'additionalItems', 'additionalProperties']) {
    collectDescriptions(current[key], out);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    const list = current[key];
    if (Array.isArray(list)) for (const item of list) collectDescriptions(item, out);
  }
}
