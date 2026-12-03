import type { ExfilTaintStore } from './exfilTaint';
import { defuseMarkers } from './untrustedText';
import type { ForgeConfig } from '../config/types';

/** Per-chat fetch-host approvals; encoded payloads and secret-tainted fetches still require approval even for allowed hosts. Session approvals stay in memory, while persistent hosts must be configured in `fetch.allowed_hosts`. */

/** A query or path segment longer than this is carrying data, not naming a page. */
export const PAYLOAD_SEGMENT_LIMIT = 512;
/** A base64/hex run this long is not an accident of someone's URL: it is a payload. */
export const ENCODED_RUN_LIMIT = 64;
/** Lower threshold for URL locations that cannot reach `ENCODED_RUN_LIMIT`; 32 encoded characters already carry at least 20 bytes. */
export const ENCODED_LABEL_LIMIT = 32;

/**
 * The hostname a host rule is judged against: lower-cased, with the brackets
 * `[::1]` carries in a URL stripped. Owned here because both `web_fetch` and the
 * `render_html_to_image` preview gate need the same spelling, and two spellings
 * of a hostname is how a host check gets bypassed.
 */
export function normalizedHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
}

/** Matches exact hosts or `*.suffix` at label boundaries; the wildcard also includes the bare suffix host and never matches a lookalike tail. */
export function hostMatchesPattern(host: string, pattern: string): boolean {
  const wanted = pattern.trim().toLowerCase();
  if (wanted.length === 0) return false;
  if (wanted.startsWith('*.')) {
    const suffix = wanted.slice(2);
    return suffix.length > 0 && (host === suffix || host.endsWith(`.${suffix}`));
  }
  return host === wanted;
}

export function hostMatchesList(host: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => hostMatchesPattern(host, pattern));
}

/** `fetch.allowed_hosts`, whatever the owner typed; the default is empty, so
 *  everything asks until they say otherwise. */
export function allowedHostsFor(config: ForgeConfig | undefined): string[] {
  const raw = config?.fetch?.allowed_hosts;
  return Array.isArray(raw) ? raw.filter((value) => typeof value === 'string') : [];
}

/** The longest run of encoded-looking characters in one value. */
function longestEncodedRun(value: string): number {
  let best = 0;
  for (const run of value.match(/[A-Za-z0-9+/=_-]{64,}/gu) ?? []) best = Math.max(best, run.length);
  return best;
}

/** Returns the longest alphanumeric run containing a digit; punctuation breaks runs so ordinary hyphenated hostnames do not resemble encoded payloads. */
function longestDigitRun(value: string, alphabet: RegExp): number {
  let best = 0;
  for (const run of value.match(alphabet) ?? []) {
    if (run.length > best && /[0-9]/u.test(run)) best = run.length;
  }
  return best;
}

/**
 * A host label is measured lower-cased — `normalizedHostname` lower-cases the
 * whole host, as WHATWG `URL` does for every ASCII hostname — so case cannot be
 * part of its rule. Length and digits are all a label gives up: base32
 * (`a-z2-7`), the usual DNS exfil encoding, is all lower case, and so is a hex
 * hash, which is just the special case of this rule.
 */
const HOST_DATA_RUN = new RegExp(`[a-z0-9]{${ENCODED_LABEL_LIMIT},}`, 'gu');
/** User info keeps its case and can carry `+` and `/`, so its runs are measured
 *  over the base64 alphabet instead of being cut by them. */
const USER_DATA_RUN = new RegExp(`[A-Za-z0-9+/=_-]{${ENCODED_LABEL_LIMIT},}`, 'gu');

/** Flags user-info data with encoded-alphabet characters and digits; case is preserved here, and `+` or `/` do not break the candidate. */
function looksEncoded(value: string): boolean {
  if (!/[0-9]/u.test(value)) return false;
  return (/[A-Z]/u.test(value) && /^[A-Za-z0-9+/=_-]+$/u.test(value)) || /^[0-9a-f]+$/u.test(value);
}

/**
 * The user info, percent-decoded: `url.username` keeps `%2B` for a base64 `+`,
 * and a payload written that way is still the same payload — the query values
 * below are measured decoded for the same reason. A malformed escape is measured
 * as it stands, because a gate must not throw on a URL it is only judging.
 */
function decodedUserInfo(url: URL): string[] {
  return [url.username, url.password]
    .filter((field) => field.length > 0)
    .map((field) => {
      try {
        return decodeURIComponent(field);
      } catch {
        return field;
      }
    });
}

/** Detects encoded host payloads by total labels below the registrable domain or a long digit-bearing label; ordinary subdomains stay below these thresholds. Many short labels can evade this heuristic, but a new host still requires approval. */
function hostnameEncodedChars(host: string): number {
  const labels = host.split('.');
  if (labels.length <= 2) return 0;
  const sub = labels.slice(0, -2);
  let encoded = 0;
  for (const label of sub) {
    if (longestDigitRun(label, HOST_DATA_RUN) > 0) encoded += label.length;
  }
  const sum = sub.reduce((count, label) => count + label.length, 0);
  return Math.max(encoded, sum >= ENCODED_RUN_LIMIT ? sum : 0);
}

/** Counts encoded candidates per path/query value to avoid treating the parameter name or ordinary prose as data; hostname and user-info payloads use their own thresholds. */
export function encodedPayloadChars(url: URL): number {
  const user = decodedUserInfo(url);
  const segments = url.pathname.split('/').filter((part) => part.length > 0);
  const values = [...url.searchParams.values(), ...user];
  let runs = 0;
  let long = 0;
  for (const part of [...segments, ...values]) {
    runs += longestEncodedRun(part);
    if (part.length > PAYLOAD_SEGMENT_LIMIT) long += part.length;
  }
  let below = hostnameEncodedChars(normalizedHostname(url));
  for (const field of user) {
    if (
      field.length >= ENCODED_LABEL_LIMIT &&
      (looksEncoded(field) || longestDigitRun(field, USER_DATA_RUN) > 0)
    ) {
      below += field.length;
    }
  }
  return Math.max(runs, long, below);
}

export interface FetchApproval {
  detail: string;
  /** False for a host card: `/clanker` approves a new host card automatically;
   *  an unattended turn refuses it unless `net:<host>` is listed in
   *  `approvals.unattended_bus.allow` in `~/.forge/policy.yaml`. */
  dangerous: boolean;
  /** What made this card exist. Absent when this object is only the card's TEXT
   *  (`cardTextOnly`): a chat that cards this fetch for a different reason knows
   *  its own reason better, and `ToolDispatch` takes the card's reason from
   *  whichever gate raised it, so a line written here would overwrite the
   *  explanation of why the card was raised. */
  cardReason?: string;
  declineHint?: string;
  gateKind?: 'ownerGate' | 'taintGate';
  /** Returns approval-card metadata for an allowed host; it is not itself a gate, and untrusted-content policy may still require a card. */
  cardTextOnly?: boolean;
  /** `net:<normalized host>`. Ordinary host cards and secret-taint cards carry
   *  this key. Payload cards deliberately do not: a host rule must not answer a
   *  request carrying encoded data. Read by `approvalKey.ts`; ordinary approved
   *  hosts are also answered from the fetch store itself. */
  approvalKey?: string;
  /** True only for the secret-read taint gate, which Clanker cannot answer. */
  secretReadTaint?: boolean;
}

/** Orders fetch gates as secret taint, encoded payload, then host policy; secret and payload approvals remain dangerous even for allowed hosts. Unattended runs refuse them, and ordinary new hosts require a `net:<host>` policy key. */
export function fetchApprovalFor(
  rawUrl: string,
  config: ForgeConfig | undefined,
  conversationId: string | undefined,
  exfilTaint?: ExfilTaintStore,
): FetchApproval | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // `web_fetch`'s own SSRF check rejects a URL this cannot read, so there is
    // nothing here to judge: no card, and the handler says why.
    return undefined;
  }
  // The full URL, query string included: that is where stolen data travels, and
  // a card that showed only the host would hide exactly the thing to look at.
  const detail = `GET ${url.toString()}`;
  const host = normalizedHostname(url);
  const payload = encodedPayloadChars(url);
  if (exfilTaint?.hasConversationReadSecret(conversationId)) {
    return {
      detail,
      dangerous: true,
      cardReason: exfilTaint.secretReadCardReason(conversationId),
      declineHint:
        'tell the owner what you need from this host; a secret read taints the whole chat',
      gateKind: 'taintGate',
      ...(payload === 0 ? { approvalKey: `secret-net:${host}` } : {}),
      secretReadTaint: true,
    };
  }
  if (payload > 0) {
    return {
      detail,
      dangerous: true,
      cardReason: `URL carries ${String(payload)} characters of encoded data`,
      declineHint:
        'fetch the page without the encoded value in its query, or ask the owner to add this host to fetch.allowed_hosts',
      gateKind: 'ownerGate',
    };
  }
  // Already approved — by this chat, or by the owner's `fetch.allowed_hosts`.
  // There is nothing to ask, so this used to return nothing at all. It now returns
  // the card's text and the key with `cardTextOnly`, which is not a gate: a clean
  // chat still runs this fetch with no card, exactly as before. The key is returned
  // because a chat that HAS taken in outside content cards the same fetch through
  // the exit rule, and that card needs a key to be answerable by the approval this
  // chat already holds.
  if (isHostApproved(conversationId, host)) {
    return { detail, dangerous: false, cardTextOnly: true, approvalKey: `net:${host}` };
  }
  if (hostMatchesList(host, allowedHostsFor(config))) {
    return { detail, dangerous: false, cardTextOnly: true, approvalKey: `net:${host}` };
  }
  return {
    detail,
    dangerous: false,
    cardReason: `new host for this chat: ${host}`,
    approvalKey: `net:${host}`,
  };
}

// ── the per-chat set ──────────────────────────────────────────────────────────

const approvedHostsByChat = new Map<string, Set<string>>();

/** Has this chat already approved this host? */
export function isHostApproved(conversationId: string | undefined, host: string): boolean {
  if (!conversationId) return false;
  return approvedHostsByChat.get(conversationId)?.has(host.toLowerCase()) === true;
}

/**
 * Approve the host for the rest of this chat. Called by the handler, which only
 * runs on a call that was approved — so a declined card adds nothing, and the
 * host stays unapproved until somebody actually says yes.
 */
export function markHostApproved(conversationId: string | undefined, host: string): void {
  if (!conversationId) return;
  const normalized = host.toLowerCase();
  const set = approvedHostsByChat.get(conversationId);
  if (set) set.add(normalized);
  else approvedHostsByChat.set(conversationId, new Set([normalized]));
}

/** Every host this chat has approved — for the tests that prove clearing works. */
export function approvedHostsFor(conversationId: string | undefined): string[] {
  if (!conversationId) return [];
  return [...(approvedHostsByChat.get(conversationId) ?? [])];
}

const MAX_APPROVED_HOSTS_IN_REFUSAL = 10;

function approvedHostsSummary(
  config: ForgeConfig | undefined,
  conversationId: string | undefined,
): string {
  const hosts = [
    ...new Set(
      [...allowedHostsFor(config), ...approvedHostsFor(conversationId)]
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean),
    ),
  ].sort();
  const visible = hosts.slice(0, MAX_APPROVED_HOSTS_IN_REFUSAL);
  const omitted = hosts.length - visible.length;
  const list = visible.length > 0 ? visible.join(', ') : 'none';
  const more = omitted > 0 ? `, plus ${String(omitted)} more` : '';
  return `Hosts approved for this chat (from fetch.allowed_hosts or approved earlier in this chat): ${list}${more}.`;
}

/** Chat closed, `/clearChat`, window reload: the set goes with the chat. */
export function clearConversationHostApprovals(conversationId?: string): void {
  if (conversationId === undefined) approvedHostsByChat.clear();
  else approvedHostsByChat.delete(conversationId);
}

/** Checks the shared host-approval state used by both fetch redirects and HTML-preview requests. */
export function hostApprovedForChat(
  config: ForgeConfig | undefined,
  conversationId: string | undefined,
): (host: string) => boolean {
  const allowed = allowedHostsFor(config);
  return (host: string) =>
    hostMatchesList(host, allowed) || isHostApproved(conversationId, host.toLowerCase());
}

/** Rechecks redirect destinations before following them, preventing an approved host from redirecting bytes to an unapproved host. */
/**
 * A redirect target is server-written text, and a server can make it enormous:
 * one audited answer carried a 104 KB `Location` and the refusal quoted every
 * byte of it despite `max_chars`. Show what the owner needs to act on — the
 * whole URL when it is short, otherwise the origin and a bounded, marker-defused
 * path — and say when the rest was left out.
 */
function briefUrl(url: URL): { shown: string; clipped: boolean } {
  const full = defuseMarkers(url.toString());
  if (full.length <= 200) return { shown: full, clipped: false };
  const path = defuseMarkers(`${url.pathname}${url.search}`);
  return { shown: `${url.origin}${path.slice(0, 80)}…`, clipped: true };
}

export function redirectGate(
  config: ForgeConfig | undefined,
  conversationId: string | undefined,
): (url: URL) => string | undefined {
  const approved = hostApprovedForChat(config, conversationId);
  return (url: URL) => {
    const host = normalizedHostname(url);
    if (approved(host)) return undefined;
    const { shown, clipped } = briefUrl(url);
    return (
      `the redirect goes to ${host}, a host not approved in this chat, so it was ` +
      `not followed. ${approvedHostsSummary(config, conversationId)} ` +
      `To get another host approved, call web_fetch with ${shown} directly; that asks the user.` +
      (clipped ? ' The URL was longer than shown, so ask with the exact one you meant.' : '')
    );
  };
}
