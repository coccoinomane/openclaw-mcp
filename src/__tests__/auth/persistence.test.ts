import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Response } from 'express';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { OpenClawAuthProvider } from '../../auth/provider.js';
import { serverOAuthDirectory } from '../../auth/state.js';
import { parseArguments } from '../../cli.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));

const config = { clientId: 'test-client', clientSecret: 'never-persist-this-client-secret' };
const day = 24 * 60 * 60 * 1000;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
let root: string;
let stateDir: string;
let statePath: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'oauth-persistence-'));
  stateDir = join(root, 'state');
  statePath = join(stateDir, 'oauth-state.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

const provider = () => new OpenClawAuthProvider({ ...config, stateDir });
const disk = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
async function code(p: OpenClawAuthProvider, client?: OAuthClientInformationFull) {
  client ??= (await p.clientsStore.getClient(config.clientId))!;
  let redirect = '';
  await p.authorize(
    client,
    {
      codeChallenge: 'challenge',
      redirectUri: 'http://localhost/cb',
      scopes: ['mcp:tools'],
      resource: new URL('https://mcp.example/mcp'),
    },
    {
      redirect: (url: string) => {
        redirect = url;
      },
    } as Response
  );
  return { client, code: new URL(redirect).searchParams.get('code')! };
}
async function issue(p: OpenClawAuthProvider, client?: OAuthClientInformationFull) {
  const grant = await code(p, client);
  return {
    client: grant.client,
    tokens: await p.exchangeAuthorizationCode(grant.client, grant.code),
  };
}

describe('OAuth disk persistence', () => {
  it('stores only SHA256 tokens and metadata, privately, before resolving issuance', async () => {
    const p = provider();
    const { tokens } = await issue(p);
    expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(stateDir)).toEqual(['oauth-state.json']);
    const raw = fs.readFileSync(statePath, 'utf8');
    for (const secret of [config.clientSecret, tokens.access_token, tokens.refresh_token!]) {
      expect(raw).not.toContain(secret);
    }
    expect(disk().tokens[0].hash).toBe(hash(tokens.access_token));
    expect(disk().refreshTokens[0].hash).toBe(hash(tokens.refresh_token!));
    expect(disk().tokens[0].expiresAt - Date.now()).toBe(3600000);
    expect(disk().refreshTokens[0].expiresAt - Date.now()).toBe(30 * day);
    const restarted = provider();
    expect(await restarted.verifyAccessToken(tokens.access_token)).toMatchObject({
      token: tokens.access_token,
      clientId: config.clientId,
      scopes: ['mcp:tools'],
      resource: new URL('https://mcp.example/mcp'),
    });
  });

  it('keeps rotation and revocations across provider restarts', async () => {
    const { client, tokens } = await issue(provider());
    const second = provider();
    const rotated = await second.exchangeRefreshToken(client, tokens.refresh_token!);
    const third = provider();
    await expect(third.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
      'Invalid refresh'
    );
    await expect(third.verifyAccessToken(rotated.access_token)).resolves.toBeDefined();
    await third.revokeToken(client, { token: rotated.access_token });
    await third.revokeToken(client, { token: rotated.refresh_token! });
    const fourth = provider();
    await expect(fourth.verifyAccessToken(rotated.access_token)).rejects.toThrow(
      'Invalid or expired'
    );
    await expect(fourth.exchangeRefreshToken(client, rotated.refresh_token!)).rejects.toThrow(
      'Invalid refresh'
    );
    // Existing access tokens retain the original independent lifetime.
    await expect(fourth.verifyAccessToken(tokens.access_token)).resolves.toBeDefined();
  });

  it('does not allow another client to rotate or revoke persisted grants', async () => {
    const { client, tokens } = await issue(provider());
    const p = provider();
    const other = { ...client, client_id: 'other' };
    await expect(p.exchangeRefreshToken(other, tokens.refresh_token!)).rejects.toThrow(
      'not issued'
    );
    await p.revokeToken(other, { token: tokens.access_token });
    await p.revokeToken(other, { token: tokens.refresh_token! });
    const restarted = provider();
    await expect(restarted.verifyAccessToken(tokens.access_token)).resolves.toBeDefined();
    await expect(
      restarted.exchangeRefreshToken(client, tokens.refresh_token!)
    ).resolves.toBeDefined();
  });

  it('expires access at one hour and slides refresh expiry with no absolute maximum', async () => {
    let p = provider();
    const initial = await issue(p);
    vi.setSystemTime(Date.now() + 3600000);
    await expect(p.verifyAccessToken(initial.tokens.access_token)).rejects.toThrow();
    let refresh = initial.tokens.refresh_token!;
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + 29 * day);
      p = provider();
      const tokens = await p.exchangeRefreshToken(initial.client, refresh);
      expect(tokens.expires_in).toBe(3600);
      refresh = tokens.refresh_token!;
      expect(disk().refreshTokens[0].expiresAt).toBe(Date.now() + 30 * day);
    }
    vi.setSystemTime(Date.now() + 30 * day);
    await expect(provider().exchangeRefreshToken(initial.client, refresh)).rejects.toThrow(
      'Invalid refresh'
    );
  });

  it('allows exactly one concurrent refresh and persists only its replacement', async () => {
    const p = provider();
    const { client, tokens } = await issue(p);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => p.exchangeRefreshToken(client, tokens.refresh_token!))
    );
    const successes = results.filter((r) => r.status === 'fulfilled');
    expect(successes).toHaveLength(1);
    expect(disk().refreshTokens).toHaveLength(1);
    const winner = successes[0];
    if (winner.status !== 'fulfilled') throw new Error('No winner');
    expect(disk().refreshTokens[0].hash).toBe(hash(winner.value.refresh_token!));
    const restarted = provider();
    await expect(restarted.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow();
    await expect(
      restarted.exchangeRefreshToken(client, winner.value.refresh_token!)
    ).resolves.toBeDefined();
  });

  it('keeps auth codes and dynamic clients and their tokens ephemeral', async () => {
    const p = new OpenClawAuthProvider({ ...config, stateDir, allowDynamicRegistration: true });
    const pending = await code(p);
    const dynamic = await p.clientsStore.registerClient!({
      client_id: 'dynamic',
      client_secret: 'dynamic-secret',
      redirect_uris: ['http://localhost/cb'],
    });
    const { tokens } = await issue(p, dynamic);
    const raw = fs.readFileSync(statePath, 'utf8');
    for (const value of [
      'dynamic',
      'dynamic-secret',
      hash(tokens.access_token),
      hash(tokens.refresh_token!),
    ]) {
      expect(raw).not.toContain(value);
    }
    await expect(p.verifyAccessToken(tokens.access_token)).resolves.toBeDefined();
    const restarted = provider();
    expect(await restarted.clientsStore.getClient('dynamic')).toBeUndefined();
    await expect(restarted.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    await expect(
      restarted.exchangeAuthorizationCode(pending.client, pending.code)
    ).rejects.toThrow();
  });

  it('does not reuse grants when the configured client ID changes', async () => {
    const { tokens } = await issue(provider());
    const changed = new OpenClawAuthProvider({ ...config, clientId: 'replacement', stateDir });
    await expect(changed.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    expect(disk().tokens).toEqual([]);
  });

  it('has no filesystem effects when configuration is absent', async () => {
    const mkdir = vi.spyOn(fs, 'mkdirSync');
    const open = vi.spyOn(fs, 'openSync');
    await issue(new OpenClawAuthProvider(config));
    expect(mkdir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['', 'relative/state'])('rejects invalid configured directory %j', (stateDir) => {
    expect(() => new OpenClawAuthProvider({ ...config, stateDir })).toThrow('refusing to start');
  });

  it.each([
    '{',
    'null',
    JSON.stringify({ version: 2, tokens: [], refreshTokens: [] }),
    JSON.stringify({ version: 1, tokens: [{ hash: 'plaintext-token' }], refreshTokens: [] }),
  ])('refuses corrupt state without replacing it (%s)', (contents) => {
    provider();
    fs.writeFileSync(statePath, contents);
    expect(() => provider()).toThrow('refusing to start');
    expect(fs.readFileSync(statePath, 'utf8')).toBe(contents);
  });

  it.each(['hash', 'clientId', 'scopes', 'expiresAt', 'resource', 'extra', 'duplicate'])(
    'validates persisted %s metadata',
    async (field) => {
      await issue(provider());
      const state = disk();
      const entry = state.tokens[0];
      if (field === 'hash') entry.hash = 'not-a-hash';
      if (field === 'clientId') entry.clientId = 42;
      if (field === 'scopes') entry.scopes = [null];
      if (field === 'expiresAt') entry.expiresAt = 'never';
      if (field === 'resource') entry.resource = 'not a URL';
      if (field === 'extra') entry.client_secret = 'secret';
      if (field === 'duplicate') state.tokens.push(entry);
      const contents = JSON.stringify(state);
      fs.writeFileSync(statePath, contents);
      expect(() => provider()).toThrow('refusing to start');
      expect(fs.readFileSync(statePath, 'utf8')).toBe(contents);
    }
  );

  it.each([
    'directory-permissions',
    'file-permissions',
    'directory-symlink',
    'file-symlink',
    'file-directory',
    'hardlink',
  ])('rejects unsafe %s', (kind) => {
    provider();
    if (kind === 'directory-permissions') fs.chmodSync(stateDir, 0o755);
    if (kind === 'file-permissions') fs.chmodSync(statePath, 0o644);
    if (kind === 'directory-symlink') {
      fs.renameSync(stateDir, join(root, 'real'));
      fs.symlinkSync(join(root, 'real'), stateDir);
    }
    if (kind === 'file-symlink') {
      fs.renameSync(statePath, join(root, 'real.json'));
      fs.symlinkSync(join(root, 'real.json'), statePath);
    }
    if (kind === 'file-directory') {
      fs.unlinkSync(statePath);
      fs.mkdirSync(statePath, { mode: 0o700 });
    }
    if (kind === 'hardlink') fs.linkSync(statePath, join(root, 'alias.json'));
    expect(() => provider()).toThrow('refusing to start');
  });

  it('rejects a file owned by another user', () => {
    provider();
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike) => {
      const stats = lstat(path);
      if (path === statePath) stats.uid += 1;
      return stats;
    }) as typeof fs.lstatSync);
    expect(() => provider()).toThrow('refusing to start');
  });

  it.each(['writeFileSync', 'fsyncSync'] as const)(
    'fails closed on %s failure before rename',
    async (method) => {
      const p = provider();
      const { client, tokens } = await issue(p);
      const before = fs.readFileSync(statePath, 'utf8');
      vi.spyOn(fs, method).mockImplementationOnce(() => {
        throw new Error('ENOSPC');
      });
      await expect(p.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
        'OAuth state unavailable'
      );
      expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
      expect(fs.readdirSync(stateDir)).toEqual(['oauth-state.json']);
      await expect(p.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        'OAuth state unavailable'
      );
    }
  );

  it('rejects a symlink ancestor', () => {
    fs.mkdirSync(join(root, 'real'), { mode: 0o700 });
    fs.symlinkSync(join(root, 'real'), join(root, 'alias'));
    expect(
      () => new OpenClawAuthProvider({ ...config, stateDir: join(root, 'alias', 'state') })
    ).toThrow('refusing to start');
  });

  it('does not reset on a read error or a missing file in a nonempty directory', () => {
    provider();
    const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw new Error('EIO');
    });
    expect(() => provider()).toThrow('refusing to start');
    read.mockRestore();
    fs.unlinkSync(statePath);
    fs.writeFileSync(join(stateDir, '.oauth-state-interrupted.tmp'), 'incomplete', { mode: 0o600 });
    expect(() => provider()).toThrow('refusing to start');
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it('checks writability at startup even when loaded state is valid', () => {
    provider();
    const original = fs.readFileSync(statePath, 'utf8');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EROFS');
    });
    expect(() => provider()).toThrow('refusing to start');
    expect(fs.readFileSync(statePath, 'utf8')).toBe(original);
  });

  it.each(['issue', 'refresh', 'revoke'])(
    'poisons the provider after failed %s persistence',
    async (operation) => {
      const p = provider();
      const { client, tokens } = await issue(p);
      const pending = await code(p);
      vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
        throw new Error('EIO');
      });
      const request =
        operation === 'issue'
          ? p.exchangeAuthorizationCode(client, pending.code)
          : operation === 'refresh'
            ? p.exchangeRefreshToken(client, tokens.refresh_token!)
            : p.revokeToken(client, { token: tokens.access_token });
      await expect(request).rejects.toThrow('OAuth state unavailable');
      await expect(p.verifyAccessToken(tokens.access_token)).rejects.toThrow(
        'OAuth state unavailable'
      );
      await expect(p.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
        'OAuth state unavailable'
      );
      await expect(issue(p)).rejects.toThrow('OAuth state unavailable');
      expect((p as any).tokens.size).toBe(0);
      expect((p as any).refreshTokens.size).toBe(0);
    }
  );

  it('rejects writes after permissions change and remains failed after repair', async () => {
    const p = provider();
    const { client, tokens } = await issue(p);
    fs.chmodSync(stateDir, 0o500);
    await expect(p.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
      'OAuth state unavailable'
    );
    fs.chmodSync(stateDir, 0o700);
    await expect(p.verifyAccessToken(tokens.access_token)).rejects.toThrow(
      'OAuth state unavailable'
    );
  });

  it('fails closed after directory fsync failure and reads the renamed state on restart', async () => {
    const p = provider();
    const { client, tokens } = await issue(p);
    const sync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error('EIO');
      sync(fd);
    });
    await expect(p.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
      'OAuth state unavailable'
    );
    await expect(p.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
      'OAuth state unavailable'
    );
    vi.restoreAllMocks();
    await expect(provider().exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow(
      'Invalid refresh'
    );
  });

  it('fsyncs file, renames, and fsyncs directory before returning credentials', async () => {
    const p = provider();
    const events: string[] = [];
    const sync = fs.fsyncSync;
    const rename = fs.renameSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      events.push(fs.fstatSync(fd).isDirectory() ? 'directory-sync' : 'file-sync');
      sync(fd);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      events.push('rename');
      rename(from, to);
    });
    await issue(p);
    events.push('response');
    expect(events).toEqual(['file-sync', 'rename', 'directory-sync', 'response']);
  });
});

describe('OAuth state CLI configuration', () => {
  it('creates a private default in a fresh service home and reuses its grants', async () => {
    vi.stubEnv('HOME', root);
    const open = () => new OpenClawAuthProvider({ ...config, stateDir: serverOAuthDirectory() });
    const { tokens } = await issue(open());
    const base = join(root, '.openclaw-mcp');
    expect(serverOAuthDirectory()).toBe(join(base, 'oauth'));
    for (const dir of [base, join(base, 'oauth')])
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(join(base, 'oauth', 'oauth-state.json')).mode & 0o777).toBe(0o600);
    await expect(open().verifyAccessToken(tokens.access_token)).resolves.toBeDefined();
  });

  it('uses an explicit override without touching the service home', () => {
    vi.stubEnv('HOME', root);
    expect(serverOAuthDirectory(stateDir)).toBe(stateDir);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('refuses an unsafe or symlinked default parent', () => {
    vi.stubEnv('HOME', root);
    const base = join(root, '.openclaw-mcp');
    fs.mkdirSync(base);
    fs.chmodSync(base, 0o777);
    expect(() => serverOAuthDirectory()).toThrow();
    fs.rmdirSync(base);
    fs.mkdirSync(stateDir, { mode: 0o700 });
    fs.symlinkSync(stateDir, base);
    expect(() => serverOAuthDirectory()).toThrow();
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it('reads the env override and permits an explicit CLI override', () => {
    const argv = process.argv;
    try {
      vi.stubEnv('MCP_OAUTH_STATE_DIR', stateDir);
      process.argv = ['node', 'server'];
      expect(parseArguments('test').oauthStateDir).toBe(stateDir);
      process.argv = ['node', 'server', '--oauth-state-dir', join(root, 'override')];
      expect(parseArguments('test').oauthStateDir).toBe(join(root, 'override'));
    } finally {
      process.argv = argv;
    }
  });
});
