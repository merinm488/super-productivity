import { HolmFileSyncProvider } from '@sp/sync-providers/holm';
import { mapHolmError } from '../holm/holm';
import {
  AuthFailSPError,
  RemoteFileNotFoundAPIError,
  UploadRevToMatchMismatchAPIError,
} from '../../core/errors/sync-errors';
import { discoverFileSyncFormat } from './file-based-sync-format';
import { FileSyncProvider } from '../provider.interface';
import { SyncProviderId } from '../provider.const';

describe('Holm transport in app file-sync discovery', () => {
  it('recognizes a missing file as an empty remote, not a sync failure', async () => {
    const provider = new HolmFileSyncProvider({
      webFetch: () => async () => new Response(null, { status: 404 }),
      mapError: mapHolmError,
      credentialStore: {
        load: async () => ({ memberId: 'test-member' }),
        setComplete: async () => {},
        updatePartial: async () => {},
        upsertPartial: async () => {},
        clear: async () => {},
      },
    });
    try {
      await provider.getFileRev('sync-ops.json', null);
      fail('missing file should throw');
    } catch (e) {
      expect(e instanceof RemoteFileNotFoundAPIError).toBeTrue();
    }
    expect(
      await discoverFileSyncFormat(
        provider as unknown as FileSyncProvider<SyncProviderId>,
      ),
    ).toBe('empty');
  });

  it('maps conflict and auth errors to the app error identity', () => {
    const conflict = mapHolmError(
      Object.assign(new Error(''), { name: 'UploadRevToMatchMismatchAPIError' }),
    );
    const auth = mapHolmError(Object.assign(new Error(''), { name: 'AuthFailSPError' }));
    expect(conflict instanceof UploadRevToMatchMismatchAPIError).toBeTrue();
    expect(auth instanceof AuthFailSPError).toBeTrue();
  });
});
