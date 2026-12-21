/** Host classification for model endpoints. Pure: no `fs`, so the classifier can run
 *  in any bundle. Used by the policy/config readers and the cloud-vs-local route rule. */

/** Loopback models need no `model_hosts` entry; use the shared host classifier. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '0.0.0.0', 'localhost', '::1', '[::1]']);

/** The host an `endpoint` names, lowercased and without IPv6 brackets, or undefined
 *  when the string is not a URL. An endpoint this cannot read is not a host the
 *  owner could have allowed, and `modelSchema.ts` refuses the shape elsewhere, so
 *  nothing is being let through here — only judged. */
export function endpointHostOf(endpoint: unknown): string | undefined {
  if (typeof endpoint !== 'string') return undefined;
  try {
    const host = new URL(endpoint).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host.length > 0 ? host : undefined;
  } catch {
    return undefined;
  }
}

/** Is this host this machine? The 127.0.0.0/8 block whole, not only `127.0.0.1`. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  return bare.length > 0 && (LOOPBACK_HOSTS.has(bare) || bare.startsWith('127.'));
}

/** Is this host on a private network: RFC 1918 (10/8, 172.16/12, 192.168/16), a
 *  tailnet or other CGNAT address (100.64/10), an IPv6 unique-local or link-local
 *  address, or a `.local` name. Loopback is `isLoopbackHost`; a caller wants both. */
export function isPrivateHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare.endsWith('.local')) return true;
  if (bare.includes(':')) return /^(f[cd]|fe80)/.test(bare);
  const octets = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(bare);
  if (!octets) return false;
  const first = Number(octets[1]);
  const second = Number(octets[2]);
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}
