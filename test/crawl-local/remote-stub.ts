/// <reference types="node" />
/**
 * Loaded before local mode: the made-up hosts of these tests are servers on this machine, any other host does not exist.
 * The name lookup answers from TEST_ADDRESSES. Local mode wraps this, so its own checks see the made-up names.
 */
import * as net from 'net';

const childProcess = require('child_process') as typeof import('child_process');
const addresses = JSON.parse(process.env.TEST_ADDRESSES ?? '{}') as Record<string, string>;
const real = childProcess.execFileSync;
(childProcess as { execFileSync: unknown }).execFileSync = (file: string, args: string[], options: object) =>
  (args[0] === '-e' && args[1].includes('dns.lookup') ? JSON.stringify((JSON.parse(args[2]) as string[]).map(h => (addresses[h] ? [addresses[h]] : ['203.0.113.250']))) : real(file, args, options));

if (process.env.WATCH_REDIS) {
  const { Redis } = require('ioredis') as typeof import('ioredis');
  const open = Redis.prototype.connect;
  Redis.prototype.connect = function watched(this: InstanceType<typeof Redis>, ...args) { process.stderr.write('REDIS-CONNECT\n'); return open.apply(this, args); };
}

const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
net.Socket.prototype.connect = function stub(this: net.Socket, ...args: unknown[]) {
  const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { host?: string; port?: number };
  if (process.env.WATCH_REDIS) process.stderr.write(`SOCKET ${options?.host}\n`);
  const callback = Array.isArray(args[0]) ? args[0][1] : args[1];
  // A copy: TLS compares the certificate with the host in the original
  const redirect = (to: object) => connect.apply(this, [{ ...options, ...to }, callback]);
  if (['www.amazon.ae', 'www.noon.com', 'www.carrefouruae.com'].includes(options?.host ?? '')) return redirect({ host: '127.0.0.1', port: Number(process.env.TEST_SHOP_PORT) });
  if (options?.host && addresses[options.host]) return redirect({ host: '127.0.0.1' });
  if (options?.host && !['127.0.0.1', 'localhost'].includes(options.host)) throw new Error(`The test tried to leave this machine: ${options.host}`);
  return connect.apply(this, args);
} as typeof net.Socket.prototype.connect;
