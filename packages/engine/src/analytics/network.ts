/**
 * The client's network from the edge's `cloudfront-viewer-address` (`ip:port`,
 * IPv6 unbracketed): an IPv4 address, or an IPv6 /64, which one client
 * rotates its addresses through (as the SDK's `ClientInfo.network`).
 * Undefined when the value isn't an address.
 */
export function clientNetwork(viewerAddress: string | undefined): string | undefined {
  if (!viewerAddress) return undefined;
  const value = viewerAddress.trim();
  const colon = value.lastIndexOf(':');
  if (colon < 0 || !/^\d{1,5}$/.test(value.slice(colon + 1))) return undefined;
  let host = value.slice(0, colon);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (isIpv4(host)) return host;
  const groups = ipv6Groups(host);
  if (!groups) return undefined;
  // An IPv4 client on a dual-stack socket (`::ffff:203.0.113.7`).
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff)
    return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join('.');
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

function isIpv4(s: string): boolean {
  const parts = s.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** The eight 16-bit groups of an IPv6 address (with an embedded IPv4 tail, if any), or undefined. */
function ipv6Groups(s: string): number[] | undefined {
  if (!s.includes(':') || s.includes('%')) return undefined;
  let text = s;
  const lastColon = text.lastIndexOf(':');
  const last = text.slice(lastColon + 1);
  if (last.includes('.')) {
    if (!isIpv4(last)) return undefined;
    const [a, b, c, d] = last.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parse = (part: string) => (part ? part.split(':') : []);
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (![...head, ...rest].every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return undefined;
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  return [
    ...head.map((g) => Number.parseInt(g, 16)),
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => 0),
    ...rest.map((g) => Number.parseInt(g, 16)),
  ];
}
