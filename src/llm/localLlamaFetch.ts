import { Agent, fetch as undiciFetch } from 'undici';

/** Maximum wait for response headers from a local llama-server. */
export const LOCAL_HEADERS_TIMEOUT_MS = 30 * 60_000;

/** Maximum idle interval between chunks in a local streaming response. */
export const LOCAL_BODY_TIMEOUT_MS = 30 * 60_000;

// shared resource: one HTTP keep-alive pool per host, so every local server call reuses it.
let agent: Agent | undefined;

/** fetch for local llama.cpp chat requests; one Agent is shared by all of them. */
export function localLlamaFetch(url: string, init: RequestInit): Promise<Response> {
  agent ??= new Agent({
    headersTimeout: LOCAL_HEADERS_TIMEOUT_MS,
    bodyTimeout: LOCAL_BODY_TIMEOUT_MS,
  });
  // undici types its RequestInit/Response separately from the DOM lib's; at
  // runtime they are the same web-standard shapes Node's own fetch uses. The
  // assertions are that bridge: `tsconfig.json` (no DOM lib) resolves the global
  // `Response` to undici's and reads them as no-ops, while
  // `webview-ui/tsconfig.json` and `tsconfig.test.json` (both lib DOM) refuse the
  // value without them, so this file is exempted from
  // `no-unnecessary-type-assertion` in `eslint.config.mjs`.
  return undiciFetch(url, {
    ...(init as unknown as Parameters<typeof undiciFetch>[1]),
    dispatcher: agent,
  }) as unknown as Promise<Response>;
}

/** Closes the shared Agent's sockets on deactivation. */
export async function disposeLocalLlamaFetch(): Promise<void> {
  const current = agent;
  agent = undefined;
  await current?.close();
}
