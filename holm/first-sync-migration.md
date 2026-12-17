# First-sync migration research (no merger yet)

**Status:** read-only triage. Nothing here imports a backup or modifies a Holm node.
`holm/tests/app-first-upload.e2e.mjs` reproduced two independent first uploads:
one 200, one 409. The losing device kept its local task and the accepted
remote ciphertext did not change. Its conflict dialog cannot merge those
histories. Keep local/Keep remote are hidden for this Holm-only first conflict;
Cancel and a plaintext **Download this device's backup** remain available.

## The data boundary

`BackupService.loadCompleteBackup(true)` returns
`{timestamp,lastUpdate,crossModelVersion,data}`. `data` is the app's
`AppDataComplete`, not a bag of independent tasks. Current
`CROSS_MODEL_VERSION` is **4.5** (`src/app/op-log/model/model-config.ts`).
The 19 model slices in `MODEL_CONFIGS` are:

| Role                      | Slices                                                                              | Why a union of JSON files is unsafe                                                                                                         |
| ------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity and membership   | `task`, `project`, `tag`, `section`, `taskRepeatCfg`, `menuTree`                    | IDs cross-reference each other; Inbox and TODAY IDs occur in both backups. Task lists/order, subtasks and repeats must agree with entities. |
| Work and schedule         | `planner`, `boards`, `note`, `reminders`, `timeTracking`, `simpleCounter`, `metric` | Tasks can be scheduled, timed, referenced or ordered here. Merging tasks alone silently drops that work.                                    |
| Settings and integrations | `globalConfig`, `issueProvider`, `pluginUserData`, `pluginMetadata`                 | Sync settings are device-local, but other settings and provider/plugin data can differ. Never copy one credential/identity into the other.  |
| History                   | `archiveYoung`, `archiveOld`                                                        | Archived tasks, time tracking and references must survive, not just active tasks.                                                           |

These are classification groups, **not** a merge schema. An older fixture at
`e2e/fixtures/test-backup.json` has version 4.5 but no `section`; the app's
importer can fill missing slices, but this experimental analyzer deliberately
refuses them rather than inventing a merge default. A real exported current
backup passed the analyzer's exact-copy structural check.

## Read-only triage

Run locally, with two **plaintext** exports you control:

```sh
node holm/tools/analyze-first-sync.mjs /private/path/device-a.json /private/path/device-b.json
node --test holm/tests/analyze-first-sync.test.mjs
```

The CLI reads up to 10 MiB per file, writes nothing, makes no HTTP requests,
and prints only status, fixed reason codes and task counts—never paths, task
titles or backup content. Do not paste backups into an issue, logs, or AI chat.
Exit codes: 0 = `IDENTICAL` data (still verify the originals), 1 =
`REVIEW_ONLY` (a highly restricted simple-Inbox pair with no known shared task
IDs, still **not mergeable by this tool**), 2 = `REFUSED` (unsupported version,
incomplete/invalid shape, shared IDs, related data or other differences).

`REVIEW_ONLY` means only “eligible for further _manual analysis_”; it is not
permission to choose either destructive conflict action, generate a combined
file, or use Import from File. `IDENTICAL` is equality, not full backup-schema
validation. A backup can be structurally suspect even if both copies match.
The analyzer is intentionally conservative; a refusal is not a verdict that
recovery is impossible.

## Next implementation gate

Before any automatic first-sync merge or import, build a client-side,
**offline-only** merger that creates a **third** artifact without touching its
two input backups or the remote. It must either:

1. Validate each input using the app's current import validators and inventory
   every cross-reference, including archives, timing, notes, sections and
   plugin/provider data. Prove a narrowly defined overlap-free subset can
   preserve _all_ represented data and ordering; or
2. Refuse with a named, privacy-safe reason. Unknown slices/fields, incompatible
   versions, shared entity IDs with differences, or conflicting relationships
   must never become best-effort last-writer-wins merges.

The proposed output needs an independent import-validation pass and a dry-run
preview listing counts, never task content in logs. A human must keep verified
copies of both originals, explicitly approve a disposable-node trial, and
verify two-client sync and restart **without** choosing a data-discarding
conflict action. If no subset can satisfy those requirements, keep first-sync
as an export-and-stop workflow rather than promising automatic merging.
