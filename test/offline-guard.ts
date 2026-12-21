/// <reference types="node" />
/**
 * Preloaded (after db-guard) into the real service when a test starts it as a child process:
 * any connection that leaves this machine fails before a socket is opened.
 */
import * as net from 'net';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1']);
const originalConnect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: any[]) {
  // net.connect() passes its normalized argument array as one value; other callers pass options or (port, host)
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
  if (host && !LOCAL.has(host)) {
    process.nextTick(() => this.destroy(new Error(`Tests may not connect to ${host}`)));
    return this;
  }
  return (originalConnect as any).apply(this, args);
} as typeof originalConnect;
