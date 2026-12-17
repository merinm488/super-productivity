import {
  HolmFileSyncProvider,
  PROVIDER_ID_HOLM,
  type HolmDeps,
} from '@sp/sync-providers/holm';
import { SyncProviderId } from '../provider.const';
import { SyncCredentialStore } from '../credential-store.service';
import { APP_WEB_FETCH } from '../platform/app-web-fetch';
import {
  AuthFailSPError,
  HttpNotOkAPIError,
  InvalidDataSPError,
  RemoteFileNotFoundAPIError,
  TooManyRequestsAPIError,
  UploadRevToMatchMismatchAPIError,
} from '../../core/errors/sync-errors';

/**
 * Separate package entry points can be bundled twice by Angular. Map only the
 * provider's own, known error classes into the app's shared class identity so
 * `instanceof` in file-sync discovery, CAS retry and auth handling stays sound.
 */
export const mapHolmError = (error: Error): Error => {
  switch (error.name) {
    case 'RemoteFileNotFoundAPIError':
      return new RemoteFileNotFoundAPIError();
    case 'UploadRevToMatchMismatchAPIError':
      return new UploadRevToMatchMismatchAPIError();
    case 'AuthFailSPError':
      return new AuthFailSPError();
    case 'InvalidDataSPError':
      return new InvalidDataSPError(error.message);
    case 'TooManyRequestsAPIError':
      return new TooManyRequestsAPIError({ status: 429 });
    case 'HttpNotOkAPIError':
      return new HttpNotOkAPIError((error as HttpNotOkAPIError).response);
    default:
      return error;
  }
};

type AssertHolmId = SyncProviderId.Holm extends typeof PROVIDER_ID_HOLM ? true : never;
const _idCheck: AssertHolmId = true;
void _idCheck;

export const createHolmProvider = (): HolmFileSyncProvider =>
  new HolmFileSyncProvider({
    webFetch: APP_WEB_FETCH,
    mapError: mapHolmError,
    credentialStore: new SyncCredentialStore(
      SyncProviderId.Holm,
    ) as HolmDeps['credentialStore'],
  });
