/// <reference types="node" />
import * as dns from 'dns';
import * as net from 'net';

/**
 * Image addresses come from scraped pages, and a page can name any address. These helpers keep downloads on the public
 * internet, so a page (or a redirect) can never make us read this server's own network or the cloud metadata service.
 */

// Two lists: Node also compares IPv4 addresses with IPv6 rules, and ::ffff:0:0/96 would then match all of them
const blockedV4 = new net.BlockList();
const blockedV6 = new net.BlockList();
for (const [range, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blockedV4.addSubnet(range, bits, 'ipv4');
for (const [range, bits] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32],
  // Notations that carry an IPv4 address inside (mapped, NAT64, 6to4)
  ['::ffff:0:0', 96], ['64:ff9b::', 96], ['2002::', 16],
] as const) blockedV6.addSubnet(range, bits, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]);
  }
  return family === 6 ? !blockedV6.check(address, 'ipv6') : !blockedV4.check(address, 'ipv4');
}

export class PrivateAddressError extends Error {
  readonly code = 'EPRIVATEADDRESS';
  constructor(target: string) {
    super(`Refused to download from a non-public address: ${target}`);
    this.name = 'PrivateAddressError';
  }
}

/** Throws unless `url` is http(s) and does not name a private address directly. Names are checked by publicLookup. */
export function assertPublicUrl(url: string): void {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new PrivateAddressError('invalid URL'); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new PrivateAddressError(parsed.protocol);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw new PrivateAddressError(host);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: any, family?: number) => void;

/** dns.lookup for connections: looks a name up once and only hands out public addresses. */
export function publicLookup(hostname: string, options: any, callback: LookupCallback, resolve: typeof dns.lookup = dns.lookup): void {
  const opts = typeof options === 'object' && options ? options : { family: options };
  resolve(hostname, { ...opts, all: true }, (err: NodeJS.ErrnoException | null, found: any) => {
    if (err) return callback(err, opts.all ? [] : '');
    const usable = (found as dns.LookupAddress[]).filter(a => isPublicAddress(a.address));
    if (!usable.length) return callback(new PrivateAddressError(hostname), opts.all ? [] : '');
    if (opts.all) return callback(null, usable);
    callback(null, usable[0].address, usable[0].family);
  });
}
