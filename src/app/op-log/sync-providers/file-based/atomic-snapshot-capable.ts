// Structural transport capability. App-side only: the generic provider contract
// does not need to know about Holm's atomic snapshot-and-backup API.
export interface AtomicSnapshotCapable {
  uploadSnapshotPair(
    primaryPath: 'sync-data.json' | 'sync-ops.json',
    dataStr: string,
    revToMatch: string | null,
  ): Promise<{ rev: string }>;
}

export const hasAtomicSnapshotPair = <T extends object>(
  provider: T,
): provider is T & AtomicSnapshotCapable =>
  'uploadSnapshotPair' in provider && typeof provider.uploadSnapshotPair === 'function';
