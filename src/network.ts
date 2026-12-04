import ipaddr from 'ipaddr.js';
import type { Row } from './types';

export function parseIP(value: unknown): ipaddr.IPv4 | ipaddr.IPv6 | null {
  let text = String(value ?? '').trim();
  if (text.startsWith('[')) text = text.slice(1, text.indexOf(']'));
  else if (text.includes('.') && text.split(':').length === 2) text = text.split(':')[0];
  try {
    const ip = ipaddr.parse(text);
    return ip.kind() === 'ipv6' && (ip as ipaddr.IPv6).isIPv4MappedAddress()
      ? (ip as ipaddr.IPv6).toIPv4Address()
      : ip;
  } catch {
    return null;
  }
}
export function clientIP(request: Request): string {
  const value = (request as Request & { cf?: unknown }).cf
    ? request.headers.get('cf-connecting-ipv6') || request.headers.get('cf-connecting-ip')
    : '127.0.0.1';
  return parseIP(value)?.toString() ?? '';
}
export const ipVersion = (value: unknown): number | null => {
  const ip = parseIP(value);
  return ip ? (ip.kind() === 'ipv4' ? 4 : 6) : null;
};
export const isPublicIP = (value: unknown): boolean => parseIP(value)?.range() === 'unicast';
export type IPRule = {
  source: string;
  kind: string;
  version: number;
  network?: string;
  start?: string;
  end?: string;
  contains: (ip: ipaddr.IPv4 | ipaddr.IPv6) => boolean;
};
export function parseWhitelist(text: string): { rules: IPRule[]; errors: Row[] } {
  const rules: IPRule[] = [],
    errors: Row[] = [];
  text.split(/\r?\n/).forEach((raw, line) => {
    const value = raw.split('#')[0].trim();
    if (!value) return;
    try {
      const values = value.toLowerCase() === 'localhost' ? ['127.0.0.1', '::1'] : [value];
      for (const item of values) {
        if (item.includes('-')) {
          const [a, b] = item.split('-').map(parseIP);
          if (!a || !b || a.kind() !== b.kind()) throw new Error('无效 IP 区间');
          const numeric = (ip: ipaddr.IPv4 | ipaddr.IPv6) =>
            ip.toByteArray().reduce((n, v) => n * 256n + BigInt(v), 0n);
          const start = numeric(a),
            end = numeric(b);
          if (start > end) throw new Error('区间起点大于终点');
          rules.push({
            source: value,
            kind: 'range',
            version: a.kind() === 'ipv4' ? 4 : 6,
            start: a.toString(),
            end: b.toString(),
            contains: (ip) => ip.kind() === a.kind() && numeric(ip) >= start && numeric(ip) <= end,
          });
        } else {
          let cidr = item;
          if (item.includes('*')) {
            const segments = item.split('.');
            if (
              segments.length !== 4 ||
              segments.some(
                (s, i) => s !== '*' && (segments.slice(0, i).includes('*') || !/^\d+$/.test(s)),
              )
            )
              throw new Error('无效 IPv4 通配符');
            const prefix = segments.indexOf('*') * 8;
            cidr = segments.map((s) => (s === '*' ? '0' : s)).join('.') + '/' + prefix;
          } else if (!item.includes('/')) cidr = `${item}/${ipVersion(item) === 6 ? 128 : 32}`;
          const network = ipaddr.parseCIDR(cidr);
          rules.push({
            source: value,
            kind: item.includes('*') ? 'wildcard' : item.includes('/') ? 'cidr' : 'ip',
            version: network[0].kind() === 'ipv4' ? 4 : 6,
            network: cidr,
            contains: (ip) => ip.kind() === network[0].kind() && ip.match(network),
          });
        }
      }
    } catch (e) {
      errors.push({ line_no: line + 1, source: raw, message: (e as Error).message });
    }
  });
  return { rules, errors };
}
export function checkIP(
  text: string,
  value: string,
): { allowed: boolean; rule: IPRule | null; parsed: string | null } {
  const ip = parseIP(value),
    { rules, errors } = parseWhitelist(text);
  if (!rules.length && !errors.length)
    return { allowed: true, rule: null, parsed: ip?.toString() ?? null };
  const rule = ip ? rules.find((r) => r.contains(ip)) : null;
  return { allowed: !!rule, rule: rule ?? null, parsed: ip?.toString() ?? null };
}
