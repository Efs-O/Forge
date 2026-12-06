/**
 * The host side of the webview boundary: what a panel does with a message it
 * cannot trust.
 *
 * A webview is a separate process the host cannot type-check, so every
 * `onDidReceiveMessage` handler used to take the message on faith (`raw as
 * WebviewToHost`). A field the webview got wrong then travelled into the host's
 * dispatch and failed later, far from the message that caused it, usually as a
 * `TypeError` nobody could tie to a click. Every panel now parses against a
 * schema first, and this file owns what happens when that parse fails: one
 * warning line naming the panel, the `type` it looked like, and the first thing
 * the schema objected to. Nothing is posted back — a malformed message is
 * evidence about the webview build, not an error the person in front of it can
 * act on.
 */
import { z } from 'zod';
import { isJsonObject } from './jsonInput';
import { getLogger } from './logger';

const log = getLogger();

/** Which host panel a message arrived on; names it in the dropped-message line. */
export type WebviewPanelName = 'sidebar' | 'monitor' | 'board' | 'model-manager' | 'setup';

/**
 * Compile-time equality between a message union and what its schema infers, so
 * a schema file fails `tsc` when either side moves alone. `never` cannot hold
 * `true`, which is what each schema file assigns it.
 */
export type UnionMatchesSchema<Union, FromSchema> = [Union] extends [FromSchema]
  ? [FromSchema] extends [Union]
    ? true
    : never
  : never;

/**
 * The issue worth naming. A top-level `z.union` says only `Invalid input` for
 * the whole message and keeps the real detail one level down, in the branch the
 * `type` selected — so descend until an issue names something.
 */
function firstNamedIssue(issues: z.ZodIssue[]): z.ZodIssue | undefined {
  const first = issues[0];
  if (first?.code === 'invalid_union') {
    const nested = first.errors.flat()[0];
    return nested ? firstNamedIssue([nested]) : first;
  }
  return first;
}

/**
 * The one line a panel writes when a webview message fails its schema.
 *
 * `<type>` is the message's own `type` when it carries one, so a reader can
 * tell a bad field on a known message from a message this host does not know;
 * `?` when the value is not an object at all. `<path>` is where in the message
 * the schema found the problem, `(root)` when it had no key to name (the whole
 * message was wrong).
 */
function malformedWebviewMessageLine(
  panel: WebviewPanelName,
  raw: unknown,
  error: z.ZodError,
): string {
  const candidate: unknown = isJsonObject(raw) ? raw.type : undefined;
  const type = typeof candidate === 'string' ? candidate : '?';
  const issue = firstNamedIssue(error.issues);
  const path = issue && issue.path.length > 0 ? issue.path.join('.') : '(root)';
  return `[webview] ${panel} dropped a malformed message (type ${type}): ${path} ${issue?.message ?? 'no detail'}`;
}

/**
 * The message this panel may act on, or `undefined` when it must be dropped.
 *
 * `safeParse` never throws, so a handler cannot fail on a message the webview
 * posted during teardown; the caller's job is only to return early.
 */
export function parseWebviewMessage<Shape>(
  panel: WebviewPanelName,
  raw: unknown,
  schema: z.ZodType<Shape>,
): Shape | undefined {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  log.warn(malformedWebviewMessageLine(panel, raw, parsed.error));
  return undefined;
}
