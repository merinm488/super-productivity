import { describe, expect, it, vi } from 'vitest';
import {
  HolmFileSyncProvider,
  type HolmDeps,
  type HolmPrivateCfg,
} from '../../../src/file-based/holm/holm';
import {
  AuthFailSPError,
  InvalidDataSPError,
  RemoteFileNotFoundAPIError,
  UploadRevToMatchMismatchAPIError,
} from '../../../src/errors';

const cipher = `pf_CE3__${Buffer.from('test'.repeat(12)).toString('base64')}`;

const makeProvider = (
  mockFetch: ReturnType<typeof vi.fn>,
  memberId: string | null = 'member-1',
): HolmFileSyncProvider => {
  let cfg: HolmPrivateCfg | null = memberId ? { memberId } : null;
  const deps: HolmDeps = {
    webFetch: () => mockFetch as typeof fetch,
    credentialStore: {
      load: async () => cfg,
      setComplete: async (next) => {
        cfg = next;
      },
      updatePartial: async (changes) => {
        cfg = { ...cfg, ...changes };
      },
      upsertPartial: async (changes) => {
        cfg = { ...cfg, ...changes };
      },
      clear: async () => {
        cfg = null;
      },
    },
  };
  return new HolmFileSyncProvider(deps);
};

describe('Holm browser file transport (not wired into sync UI)', () => {
  it('probes the session without sending credentials to another host', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ memberId: 'member-1' }))
      .mockResolvedValueOnce(Response.json({ error: 'UNAUTHORIZED' }, { status: 401 }));
    const provider = makeProvider(request);
    expect(await provider.isReady()).toBe(true);
    expect(await provider.isReady()).toBe(false);
    expect(request.mock.calls[0][0]).toBe('/api/holm-sync/session');
    expect(request.mock.calls[0][1]).toMatchObject({
      credentials: 'same-origin',
      redirect: 'error',
    });
  });

  it('fails closed on a changed session and pins the member on every file request', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ memberId: 'other-member' }))
      .mockResolvedValueOnce(
        Response.json({ error: 'MEMBER_MISMATCH' }, { status: 403 }),
      );
    const provider = makeProvider(request);
    expect(await provider.isReady()).toBe(false);
    await expect(provider.getFileRev('sync-data.json', null)).rejects.toBeInstanceOf(
      AuthFailSPError,
    );
    expect((request.mock.calls[1][1].headers as Headers).get('X-SP-Sync-Member')).toBe(
      'member-1',
    );
  });

  it('binds only once to a deliberate first member and refuses silent account switching', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ memberId: 'member-1' }))
      .mockResolvedValueOnce(Response.json({ memberId: 'member-2' }));
    const provider = makeProvider(request, null);
    await expect(
      provider.uploadFile('sync-data.json', cipher, null),
    ).rejects.toBeInstanceOf(AuthFailSPError);
    expect(request).not.toHaveBeenCalled();
    expect(await provider.bindCurrentMember()).toBe('member-1');
    await expect(provider.bindCurrentMember()).rejects.toBeInstanceOf(AuthFailSPError);
    await expect(provider.setPrivateCfg({ memberId: 'member-2' })).rejects.toBeInstanceOf(
      AuthFailSPError,
    );
  });

  it('reads a revision without downloading and validates encrypted file downloads', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          headers: new Headers([['X-Sync-Revision', '5']]),
        }),
      )
      .mockResolvedValueOnce(Response.json({ rev: '5', dataStr: cipher }));
    const provider = makeProvider(request);
    expect(await provider.getFileRev('sync-data.json', null)).toEqual({ rev: '5' });
    expect(request.mock.calls[0][1]).toMatchObject({ method: 'HEAD' });
    expect(await provider.downloadFile('sync-data.json')).toEqual({
      rev: '5',
      dataStr: cipher,
    });
    expect(request.mock.calls[1][1]).toMatchObject({ method: 'GET' });
    expect(request.mock.calls[1][0]).toBe('/api/holm-sync/file?path=sync-data.json');
  });

  it('commits an encrypted snapshot pair with CAS, never by two file requests', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ rev: '2' }));
    const provider = makeProvider(request);
    expect(await provider.uploadSnapshotPair('sync-data.json', cipher, '1')).toEqual({
      rev: '2',
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('/api/holm-sync/snapshot');
    expect(JSON.parse(request.mock.calls[0][1].body as string)).toEqual({
      primaryPath: 'sync-data.json',
      dataStr: cipher,
      revToMatch: '1',
    });
    await expect(
      provider.uploadSnapshotPair('sync-data.json', 'pf_3__plaintext', null),
    ).rejects.toBeInstanceOf(InvalidDataSPError);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('sends compare-and-swap revision and permits force only for backup artifacts', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ rev: '6' }))
      .mockResolvedValueOnce(Response.json({ rev: '2' }));
    const provider = makeProvider(request);
    expect(await provider.uploadFile('sync-data.json', cipher, '5')).toEqual({
      rev: '6',
    });
    expect(JSON.parse(request.mock.calls[0][1].body as string)).toEqual({
      dataStr: cipher,
      revToMatch: '5',
      force: false,
    });
    await expect(
      provider.uploadFile('sync-data.json', cipher, null, true),
    ).rejects.toBeInstanceOf(InvalidDataSPError);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await provider.uploadFile('sync-data.json.bak', cipher, null, true)).toEqual({
      rev: '2',
    });
    expect(JSON.parse(request.mock.calls[1][1].body as string).force).toBe(true);
  });

  it('refuses plaintext locally and fails closed on plaintext returned by server', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(Response.json({ rev: '1', dataStr: 'pf_3__plaintext' }));
    const provider = makeProvider(request);
    await expect(
      provider.uploadFile('sync-data.json', 'pf_3__plaintext', null),
    ).rejects.toBeInstanceOf(InvalidDataSPError);
    expect(request).not.toHaveBeenCalled();
    await expect(provider.downloadFile('sync-data.json')).rejects.toBeInstanceOf(
      InvalidDataSPError,
    );
  });

  it('maps 404, 409 and 401 to the existing sync error categories', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json({}, { status: 409 }))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }));
    const provider = makeProvider(request);
    await expect(provider.downloadFile('sync-data.json')).rejects.toBeInstanceOf(
      RemoteFileNotFoundAPIError,
    );
    await expect(
      provider.uploadFile('sync-data.json', cipher, '1'),
    ).rejects.toBeInstanceOf(UploadRevToMatchMismatchAPIError);
    await expect(provider.getFileRev('sync-data.json', null)).rejects.toBeInstanceOf(
      AuthFailSPError,
    );
  });

  it('removes with a read revision then conditional DELETE', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          headers: new Headers([['X-Sync-Revision', '3']]),
        }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    await makeProvider(request).removeFile('sync-data.json.bak');
    expect(request.mock.calls[1][1]).toMatchObject({ method: 'DELETE' });
    expect((request.mock.calls[1][1].headers as Headers).get('X-Sync-Revision')).toBe(
      '3',
    );
  });
});
