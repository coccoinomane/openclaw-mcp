import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';

export interface TokenData {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: URL;
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function validateMetadata(stats: fs.Stats, directory: boolean): void {
  if (
    (directory ? !stats.isDirectory() : !stats.isFile()) ||
    (stats.mode & 0o7777) !== (directory ? 0o700 : 0o600) ||
    stats.uid !== process.getuid?.() ||
    (!directory && stats.nlink !== 1)
  ) {
    throw new Error('Unsafe OAuth state metadata');
  }
}

function validateEntries(value: unknown): Map<string, TokenData> {
  if (!Array.isArray(value)) throw new Error('Invalid OAuth state entries');
  const result = new Map<string, TokenData>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid OAuth state entry');
    }
    const { hash, clientId, scopes, expiresAt, resource } = entry;
    if (
      Object.keys(entry).some(
        (key) => !['hash', 'clientId', 'scopes', 'expiresAt', 'resource'].includes(key)
      ) ||
      typeof hash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      result.has(hash) ||
      typeof clientId !== 'string' ||
      !clientId ||
      !Array.isArray(scopes) ||
      !scopes.every((scope) => typeof scope === 'string') ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt < 0 ||
      (resource !== undefined && typeof resource !== 'string')
    ) {
      throw new Error('Invalid OAuth token metadata');
    }
    result.set(hash, {
      clientId,
      scopes,
      expiresAt,
      ...(resource !== undefined ? { resource: new URL(resource) } : {}),
    });
  }
  return result;
}

function checkParents(directory: string): void {
  // Reject symlinks in every component, not only the final directory.
  let current = parse(directory).root;
  for (const part of directory.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    if (current === directory) break;
    if (!fs.lstatSync(current).isDirectory()) throw new Error('Unsafe OAuth state path');
  }
}

function privateDirectory(directory: string): fs.Stats {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
    const parent = fs.openSync(dirname(directory), fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(parent);
    } finally {
      fs.closeSync(parent);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stats = fs.lstatSync(directory);
  validateMetadata(stats, true);
  return stats;
}

export function serverOAuthDirectory(configured?: string): string {
  if (configured !== undefined) return configured;
  const home = homedir();
  if (!isAbsolute(home) || resolve(home) !== home)
    throw new Error('OAuth requires a canonical home directory or MCP_OAUTH_STATE_DIR');
  const base = join(home, '.openclaw-mcp');
  checkParents(base);
  privateDirectory(base);
  return join(base, 'oauth');
}

/** Single-process store. Synchronous commits keep refresh rotation indivisible. */
export class OAuthStateFile {
  private readonly directory: string;
  private readonly path: string;
  private readonly device: number;
  private readonly inode: number;

  constructor(directory: string) {
    if (!isAbsolute(directory)) throw new Error('OAuth state directory must be absolute');
    this.directory = resolve(directory);
    this.path = join(this.directory, 'oauth-state.json');
    checkParents(this.directory);
    const stats = privateDirectory(this.directory);
    this.device = stats.dev;
    this.inode = stats.ino;
  }

  private checkDirectory(): void {
    checkParents(this.directory);
    const stats = fs.lstatSync(this.directory);
    validateMetadata(stats, true);
    if (stats.dev !== this.device || stats.ino !== this.inode) {
      throw new Error('OAuth state directory replaced');
    }
  }

  load(): { tokens: Map<string, TokenData>; refreshTokens: Map<string, TokenData> } {
    this.checkDirectory();
    let fd: number;
    try {
      // lstat before open also rejects FIFOs/devices without blocking on them.
      validateMetadata(fs.lstatSync(this.path), false);
      fd = fs.openSync(
        this.path,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Only a genuinely new, empty directory may initialize an empty store.
      if (fs.readdirSync(this.directory).length !== 0) {
        throw new Error('Missing OAuth state in nonempty directory');
      }
      const state = {
        tokens: new Map<string, TokenData>(),
        refreshTokens: new Map<string, TokenData>(),
      };
      this.save(state.tokens, state.refreshTokens, true);
      return state;
    }
    try {
      validateMetadata(fs.fstatSync(fd), false);
      const state = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (
        !state ||
        state.version !== 1 ||
        Object.keys(state).sort().join(',') !== 'refreshTokens,tokens,version'
      ) {
        throw new Error('Invalid OAuth state format');
      }
      const tokens = validateEntries(state.tokens);
      const refreshTokens = validateEntries(state.refreshTokens);
      if ([...tokens.keys()].some((hash) => refreshTokens.has(hash))) {
        throw new Error('Duplicate OAuth token hash');
      }
      return { tokens, refreshTokens };
    } finally {
      fs.closeSync(fd);
    }
  }

  save(
    tokens: Map<string, TokenData>,
    refreshTokens: Map<string, TokenData>,
    initial = false
  ): void {
    this.checkDirectory();
    if (!initial) validateMetadata(fs.lstatSync(this.path), false);
    const entries = (map: Map<string, TokenData>) =>
      [...map].map(([hash, data]) => ({
        hash,
        clientId: data.clientId,
        scopes: data.scopes,
        expiresAt: data.expiresAt,
        ...(data.resource ? { resource: data.resource.href } : {}),
      }));
    const contents = JSON.stringify({
      version: 1,
      tokens: entries(tokens),
      refreshTokens: entries(refreshTokens),
    });
    const temporary = join(this.directory, '.oauth-state-' + randomUUID() + '.tmp');
    let fd: number | undefined;
    try {
      fd = fs.openSync(
        temporary,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
        0o600
      );
      validateMetadata(fs.fstatSync(fd), false);
      fs.writeFileSync(fd, contents, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      this.checkDirectory();
      if (!initial) validateMetadata(fs.lstatSync(this.path), false);
      fs.renameSync(temporary, this.path);
      const directoryFd = fs.openSync(
        this.directory,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
      );
      try {
        fs.fsyncSync(directoryFd);
      } finally {
        fs.closeSync(directoryFd);
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try {
        fs.unlinkSync(temporary);
      } catch {
        // A leftover private temp file contains hashes only; never mask a commit error.
      }
    }
  }
}
