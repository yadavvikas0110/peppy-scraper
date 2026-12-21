/// <reference types="node" />
/**
 * Loaded before local mode: www.amazon.ae is a server of the test on this machine, everything else outside does not exist.
 * Local mode wraps this, so its own check still sees the shop's real host name.
 */
import * as net from 'net';

const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
net.Socket.prototype.connect = function stub(this: net.Socket, ...args: unknown[]) {
  const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { host?: string; port?: number };
  if (options?.host === 'www.amazon.ae') Object.assign(options, { host: '127.0.0.1', port: Number(process.env.TEST_SHOP_PORT) });
  else if (options?.host && !['127.0.0.1', 'localhost'].includes(options.host)) throw new Error(`The test tried to leave this machine: ${options.host}`);
  return connect.apply(this, args);
} as typeof net.Socket.prototype.connect;
