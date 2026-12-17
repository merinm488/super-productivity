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

## What import validates (and what it doesn't)

[`BackupService.importCompleteBackup`](../src/app/op-log/backup/backup.service.ts)
unwraps the backup, can migrate or default slices, normalizes the day boundary,
and runs [`validateFull`](../src/app/op-log/validation/validation-fn.ts). If
validation fails, it can repair the data and try again. Success then **replaces**
state via `BACKUP_IMPORT` and `loadAllData`. Neither a successful import nor
successful repair proves that the input was preserved unchanged.

`validateFull` combines a Typia shape check (excluding both archive slices) and
[`isRelatedModelDataValid`](../src/app/op-log/validation/is-related-model-data-valid.ts).
Per-slice validators are separate; for example, the archive validator's shape
and entity consistency checks are not part of this full-import call.

| Relationships                                                           | What the full import validator covers                                                                                                                                                                                                              | Offline migration implication                                                                                                                                          |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active tasks, projects, tags, repeat configs, issue providers, subtasks | Checks active task references, project list entries against the task's project, and existence of active parent/child targets. This is not a full bidirectional membership, order, or acyclicity check.                                             | Keep Inbox ordering separate from entity IDs. Do not infer that disjoint IDs imply independent histories.                                                              |
| Ordinary tag lists, Today, menu tree, notes, issue providers            | Checks ordinary tag list IDs, menu tree project/tag targets, project-listed notes and their project IDs, Today note order, and provider default project IDs. `TODAY.taskIds` may contain stale IDs; due fields determine virtual Today membership. | A tolerated stale ID is not permission to reattach it.                                                                                                                 |
| Planner, section, boards, reminders                                     | Does not check planner-day or board-panel task IDs; section orphans are handled by repair, not validation; legacy reminder relationship validation is a no-op.                                                                                     | Even identical lists can resolve differently across backups. Board filters can also change derived views without explicit task IDs.                                    |
| Archives and time tracking                                              | Checks listed archive tasks exist and parent/child targets can live in either archive. Stale archived project/tag/repeat refs are tolerated. No full archive-shape check or time-tracking ownership reconciliation.                                | Check active/archive identity, historical ownership and tracking totals separately. Do not use repair to choose which copy survives.                                   |
| Config, repeat templates, counters, metrics, plugins                    | Shape validation does not reconcile settings, repeat-template targets, or opaque plugin data. The config reducer preserves selected sync fields when local provider settings exist, not the whole incoming `sync` object on a fresh profile.       | Analyzer equality checks for differing pairs ignore `globalConfig.sync`; that is not authority to carry either side's configuration or credentials into a new profile. |

Synthetic tests reproduce four pairs with equal auxiliary state but an ID
missing from one side. The app validator test specifically confirms that
`validateFull` accepts dangling planner and section IDs. Adding the other
backup's task can make a previously dangling ID resolve to a task without the
user choosing that relationship.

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
`AUXILIARY_TASK_STATE` means a differing pair is outside the narrow triage set:
planner days or sections are not empty, a board panel has explicit task order,
legacy reminders are present, or one of those structures has an unexpected
shape. Equal nonempty auxiliary state is not an exception.

`REVIEW_ONLY` means only “eligible for further _manual analysis_”; it is not
permission to choose either destructive conflict action, generate a combined
file, or use Import from File. `IDENTICAL` is equality, not full backup-schema
validation. A backup can be structurally suspect even if both copies match.
The analyzer is intentionally conservative; a refusal is not a verdict that
recovery is impossible.

## Next implementation gate

**Result of the first relationship pass:** no safe third-artifact subset has
been proven. Import validation can miss references, matching non-task data does
not prove equivalent relationships, and the backup envelope does not establish
whether a task missing from one side is a deletion or was never present there.
Two separate Inbox lists also supply no cross-list ordering. Keep the
export-and-stop workflow. The next experiment is validation-only and offline:
run the app validator without repair on synthetic current exports, then check
explicit invariants for a proposed subset before considering an artifact writer.

Before any automatic first-sync merge or import, a client-side, **offline-only**
merger would need to create a **third** artifact without touching its two input
backups or the remote. It must either:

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
