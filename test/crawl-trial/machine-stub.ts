/// <reference types="node" />
/**
 * Preloaded into the trial command by its tests: gives this computer a fixed name and machine id, because macOS has no
 * /etc/machine-id. The command itself has no setting for either.
 */
import * as fs from 'fs';
import * as os from 'os';

const read = fs.readFileSync;
const real = { fs: require('fs') as typeof fs, os: require('os') as typeof os };
real.os.hostname = () => 'trial-test-host';
real.fs.readFileSync = ((file: fs.PathOrFileDescriptor, options?: any) => (
  file === '/etc/machine-id' ? '0123456789abcdef0123456789abcdef\n' : read(file, options)
)) as typeof fs.readFileSync;
