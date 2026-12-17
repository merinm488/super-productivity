import type { SyncCredentialStorePort } from '../../credential-store-port';
import type { FileSyncProvider } from '../../provider-types';
import type { WebFetchFactory } from '../../platform/web-fetch-factory';
import {
  AuthFailSPError,
  HttpNotOkAPIError,
  InvalidDataSPError,
  RemoteFileNotFoundAPIError,
  TooManyRequestsAPIError,
  UploadRevToMatchMismatchAPIError,
} from '../../errors';

export const PROVIDER_ID_HOLM = 'Holm' as const;
export interface HolmPrivateCfg {
  /** Pinned Holm member identity; an account switch must not reuse sync cursors. */
  memberId?: string;
  encryptKey?: string;
  isEncryptionEnabled?: boolean;
}

export interface HolmDeps {
  /** Must use the browser's current same-origin fetch, never an external API URL. */
  webFetch: WebFetchFactory;
  credentialStore: SyncCredentialStorePort<typeof PROVIDER_ID_HOLM, HolmPrivateCfg>;
  /** App-side bridge for error class identity across separately bundled entry points. */
  mapError?: (error: Error) => Error;
}

const FILE_ENDPOINT = '/api/holm-sync/file';
const SESSION_ENDPOINT = '/api/holm-sync/session';
const isRevision = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]*$/.test(value);

// The server performs the same *structural* check. It cannot prove E2EE;
// the calling file-based adapter MUST encrypt before invoking uploadFile.
const isEncryptedFile = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const match = /^pf_C?E\d+(?:\.\d+)?__([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[1].length % 4 !== 0) return false;
  const padding = match[1].endsWith('==') ? 2 : match[1].endsWith('=') ? 1 : 0;
  const byteLength = (match[1].length / 4) * 3;
  return byteLength - padding >= 28;
};

const forceSafePath = (path: string): boolean =>
  ['sync-data.json.bak', 'sync-ops.json.bak', 'sync-state.json.bak'].includes(path) ||
  /^sync-state__[0-9]+__[A-Za-z0-9_-]+\.json$/.test(path);

/**
 * Browser-only Holm file transport; deliberately NOT registered in the app yet.
 * No session cookie or credential is copied to another origin. The existing
 * file-sync adapter owns encryption, envelope format and conflict resolution.
 * This transport owns only conditional HTTP file operations.
 */
export class HolmFileSyncProvider implements FileSyncProvider<
  typeof PROVIDER_ID_HOLM,
  HolmPrivateCfg
> {
  readonly id = PROVIDER_ID_HOLM;
  readonly isUploadForcePossible = false; // Primary force overwrite needs a recovery design.
  readonly maxConcurrentRequests = 1;
  readonly privateCfg: HolmDeps['credentialStore'];

  constructor(private readonly _deps: HolmDeps) {
    this.privateCfg = _deps.credentialStore;
  }

  async isReady(): Promise<boolean> {
    const cfg = await this.privateCfg.load();
    if (!cfg?.memberId) return false;
    const response = await this._sessionRequest();
    if (response.status === 401) return false;
    await this._assertOk(response);
    const body: unknown = await response.json();
    return (
      !!body &&
      typeof body === 'object' &&
      (body as { memberId?: unknown }).memberId === cfg.memberId
    );
  }

  /** Called deliberately at first setup; never silently rebind an existing sync target. */
  async bindCurrentMember(): Promise<string> {
    const response = await this._sessionRequest();
    await this._assertOk(response);
    const body: unknown = await response.json();
    const id = (body as { memberId?: unknown } | null)?.memberId;
    if (typeof id !== 'string' || !id)
      this._throw(new InvalidDataSPError('Holm session has no member ID'));
    const cfg = await this.privateCfg.load();
    if (cfg?.memberId && cfg.memberId !== id) {
      this._throw(
        new AuthFailSPError('Holm account changed; use a deliberate new sync target'),
      );
    }
    await this.privateCfg.setComplete({ ...cfg, memberId: id });
    return id;
  }

  async setPrivateCfg(cfg: HolmPrivateCfg): Promise<void> {
    const current = await this.privateCfg.load();
    if (!cfg.memberId || (current?.memberId && current.memberId !== cfg.memberId)) {
      this._throw(new AuthFailSPError('Holm target identity must be bound explicitly'));
    }
    await this.privateCfg.setComplete(cfg);
  }

  async getFileRev(
    targetPath: string,
    _localRev: string | null,
  ): Promise<{ rev: string }> {
    const response = await this._request(this._fileUrl(targetPath), { method: 'HEAD' });
    await this._assertOk(response);
    const rev = response.headers.get('X-Sync-Revision');
    if (!isRevision(rev)) this._throw(new InvalidDataSPError('Holm revision is missing'));
    return { rev };
  }

  async downloadFile(targetPath: string): Promise<{ rev: string; dataStr: string }> {
    const response = await this._request(this._fileUrl(targetPath), { method: 'GET' });
    await this._assertOk(response);
    const body: unknown = await response.json();
    const data = body as { rev?: unknown; dataStr?: unknown } | null;
    if (!data || !isRevision(data.rev) || !isEncryptedFile(data.dataStr)) {
      this._throw(new InvalidDataSPError('Holm sync file has an invalid envelope'));
    }
    return { rev: data.rev, dataStr: data.dataStr };
  }

  async uploadFile(
    targetPath: string,
    dataStr: string,
    revToMatch: string | null,
    isForceOverwrite = false,
  ): Promise<{ rev: string }> {
    if (!isEncryptedFile(dataStr))
      this._throw(new InvalidDataSPError('Holm requires an encrypted sync file'));
    if (revToMatch !== null && !isRevision(revToMatch)) {
      this._throw(new InvalidDataSPError('Holm requires a valid revision'));
    }
    if (isForceOverwrite && !forceSafePath(targetPath)) {
      this._throw(
        new InvalidDataSPError('Holm primary sync files cannot be force overwritten'),
      );
    }
    const response = await this._request(this._fileUrl(targetPath), {
      method: 'PUT',
      headers: new Headers([['Content-Type', 'application/json']]),
      body: JSON.stringify({ dataStr, revToMatch, force: isForceOverwrite }),
    });
    await this._assertOk(response);
    const body: unknown = await response.json();
    const rev = (body as { rev?: unknown } | null)?.rev;
    if (!isRevision(rev))
      this._throw(new InvalidDataSPError('Holm upload response has no revision'));
    return { rev };
  }

  /**
   * Holm-only atomic snapshot commit. Unlike the generic file adapter's
   * backup-first force upload, the pair is CAS-checked before either write.
   * Null means "create only"; it NEVER overwrites an existing primary.
   */
  async uploadSnapshotPair(
    primaryPath: 'sync-data.json' | 'sync-ops.json',
    dataStr: string,
    revToMatch: string | null,
  ): Promise<{ rev: string }> {
    if (primaryPath !== 'sync-data.json' && primaryPath !== 'sync-ops.json') {
      this._throw(new InvalidDataSPError('Invalid Holm primary snapshot path'));
    }
    if (!isEncryptedFile(dataStr) || (revToMatch !== null && !isRevision(revToMatch))) {
      this._throw(
        new InvalidDataSPError('Holm requires an encrypted snapshot and valid revision'),
      );
    }
    const response = await this._request('/api/holm-sync/snapshot', {
      method: 'PUT',
      headers: new Headers([['Content-Type', 'application/json']]),
      body: JSON.stringify({ primaryPath, dataStr, revToMatch }),
    });
    await this._assertOk(response);
    const body: unknown = await response.json();
    const rev = (body as { rev?: unknown } | null)?.rev;
    if (!isRevision(rev))
      this._throw(new InvalidDataSPError('Holm snapshot response has no revision'));
    return { rev };
  }

  async removeFile(targetPath: string): Promise<void> {
    const { rev } = await this.getFileRev(targetPath, null);
    const response = await this._request(this._fileUrl(targetPath), {
      method: 'DELETE',
      headers: new Headers([['X-Sync-Revision', rev]]),
    });
    await this._assertOk(response);
  }

  private _fileUrl(path: string): string {
    if (
      !path ||
      path.length > 256 ||
      path.startsWith('/') ||
      path.endsWith('/') ||
      !path
        .split('/')
        .every(
          (segment) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(segment) && segment !== '..',
        )
    ) {
      this._throw(new InvalidDataSPError('Invalid Holm sync file path'));
    }
    return `${FILE_ENDPOINT}?path=${encodeURIComponent(path)}`;
  }

  private _sessionRequest(): Promise<Response> {
    return this._deps.webFetch()(SESSION_ENDPOINT, {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
    });
  }

  private async _request(path: string, init: RequestInit): Promise<Response> {
    const cfg = await this.privateCfg.load();
    if (!cfg?.memberId)
      this._throw(new AuthFailSPError('Holm sync account is not bound'));
    const headers = new Headers(init.headers);
    headers.set('X-SP-Sync-Member', cfg.memberId);
    return this._deps.webFetch()(path, {
      ...init,
      headers,
      credentials: 'same-origin',
      redirect: 'error',
    });
  }

  private _throw(error: Error): never {
    throw this._deps.mapError?.(error) ?? error;
  }

  private async _assertOk(response: Response): Promise<void> {
    if (response.ok) return;
    if (response.status === 404) this._throw(new RemoteFileNotFoundAPIError());
    if (response.status === 409) this._throw(new UploadRevToMatchMismatchAPIError());
    if (response.status === 401 || response.status === 403)
      this._throw(new AuthFailSPError());
    if (response.status === 429)
      this._throw(new TooManyRequestsAPIError({ status: 429 }));
    // Do not read/log body: server replies and file paths may contain user data.
    this._throw(new HttpNotOkAPIError(response));
  }
}
