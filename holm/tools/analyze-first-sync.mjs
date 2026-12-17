// Read-only, deliberately conservative first-sync backup triage.
// No output file, no remote API, and NEVER an automatic merge/import decision.
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const CURRENT_MODEL_VERSION = 4.5; // src/app/op-log/model/model-config.ts
const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const SLICES = [
  'project',
  'menuTree',
  'globalConfig',
  'planner',
  'boards',
  'note',
  'issueProvider',
  'metric',
  'task',
  'tag',
  'simpleCounter',
  'section',
  'taskRepeatCfg',
  'reminders',
  'timeTracking',
  'pluginUserData',
  'pluginMetadata',
  'archiveYoung',
  'archiveOld',
];
const SIMPLE_TASK_KEYS = new Set([
  'id',
  'title',
  'subTaskIds',
  'timeSpentOnDay',
  'timeSpent',
  'timeEstimate',
  'isDone',
  'notes',
  'tagIds',
  'created',
  'attachments',
  'dueDay',
  'projectId',
]);
const plain = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
const same = (a, b) => {
  const stable = (v) =>
    Array.isArray(v)
      ? v.map(stable)
      : plain(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, stable(v[k])]),
          )
        : v;
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
};
const outcome = (status, reasonCodes, left = 0, right = 0) => ({
  status,
  reasonCodes,
  taskCounts: { left, right },
  // REVIEW_ONLY is explicitly not a green light to import either backup.
  nextStep:
    status === 'IDENTICAL'
      ? 'No migration needed; verify both originals.'
      : 'Keep both original backups and both devices. Do not import or overwrite either dataset.',
});
const uniqueIds = (state) =>
  plain(state) &&
  Array.isArray(state.ids) &&
  plain(state.entities) &&
  state.ids.every((id) => typeof id === 'string' && id) &&
  new Set(state.ids).size === state.ids.length &&
  Object.keys(state.entities).length === state.ids.length &&
  state.ids.every((id) => plain(state.entities[id]) && state.entities[id].id === id);

function inspect(backup) {
  if (
    !plain(backup) ||
    Object.keys(backup).some(
      (key) => !['timestamp', 'lastUpdate', 'crossModelVersion', 'data'].includes(key),
    ) ||
    backup.crossModelVersion !== CURRENT_MODEL_VERSION ||
    !Number.isFinite(backup.timestamp) ||
    !Number.isFinite(backup.lastUpdate) ||
    !plain(backup.data)
  )
    return 'UNSUPPORTED_FORMAT';
  if (
    Object.keys(backup.data).some((key) => !SLICES.includes(key)) ||
    SLICES.some((key) => !(key in backup.data))
  )
    return 'UNSUPPORTED_SLICES';
  const d = backup.data;
  if (!uniqueIds(d.task) || !uniqueIds(d.project) || !uniqueIds(d.tag))
    return 'INVALID_ENTITY_IDS';
  if (!d.project.entities.INBOX_PROJECT || !d.tag.entities.TODAY)
    return 'MISSING_DEFAULT_ENTITIES';
  return null;
}

function simpleInbox(data) {
  const { task, project, tag, archiveYoung, archiveOld } = data;
  if (!same(project.ids, ['INBOX_PROJECT']) || !same(tag.ids, ['TODAY'])) return false;
  const inbox = project.entities.INBOX_PROJECT;
  if (
    !Array.isArray(inbox.taskIds) ||
    new Set(inbox.taskIds).size !== inbox.taskIds.length ||
    !same([...inbox.taskIds].sort(), [...task.ids].sort()) ||
    !same(inbox.backlogTaskIds, []) ||
    !same(inbox.noteIds, [])
  )
    return false;
  if (
    !same(tag.entities.TODAY.taskIds, []) ||
    task.currentTaskId ||
    task.selectedTaskId ||
    task.lastCurrentTaskId ||
    !same(data.timeTracking?.project, {}) ||
    !same(data.timeTracking?.tag, {})
  )
    return false;
  for (const archive of [archiveYoung, archiveOld]) {
    if (
      !plain(archive) ||
      !plain(archive.task) ||
      !same(archive.task.ids, []) ||
      !same(archive.task.entities, {}) ||
      !same(archive.timeTracking?.project, {}) ||
      !same(archive.timeTracking?.tag, {})
    )
      return false;
  }
  return task.ids.every((id) => {
    const t = task.entities[id];
    return (
      Object.keys(t).every((key) => SIMPLE_TASK_KEYS.has(key)) &&
      t.projectId === 'INBOX_PROJECT' &&
      typeof t.title === 'string' &&
      typeof t.notes === 'string' &&
      Number.isFinite(t.created) &&
      Number.isFinite(t.timeEstimate) &&
      t.timeEstimate >= 0 &&
      (t.dueDay === undefined || typeof t.dueDay === 'string') &&
      same(t.subTaskIds, []) &&
      same(t.tagIds, []) &&
      same(t.attachments, []) &&
      same(t.timeSpentOnDay, {}) &&
      t.timeSpent === 0 &&
      t.isDone === false &&
      !t.parentId
    );
  });
}

// Equality is not enough: a stale task reference can acquire meaning if that
// task exists on the other side. Refuse these relationships rather than repair
// them or infer what either device meant. This is not full import validation.
function hasSimpleAuxiliaryTaskState(data) {
  const { planner, section, boards, reminders } = data;
  return (
    plain(planner) &&
    same(planner.days, {}) &&
    same(section, { ids: [], entities: {} }) &&
    plain(boards) &&
    Array.isArray(boards.boardCfgs) &&
    boards.boardCfgs.every(
      (board) =>
        plain(board) &&
        Array.isArray(board.panels) &&
        board.panels.every((panel) => plain(panel) && same(panel.taskIds, [])),
    ) &&
    same(reminders, [])
  );
}

export function analyzeFirstSync(left, right) {
  try {
    const leftProblem = inspect(left);
    const rightProblem = inspect(right);
    if (leftProblem || rightProblem)
      return outcome('REFUSED', [
        ...new Set([leftProblem, rightProblem].filter(Boolean)),
      ]);
    const a = left.data;
    const b = right.data;
    const l = a.task.ids.length;
    const r = b.task.ids.length;
    if (same(a, b)) return outcome('IDENTICAL', [], l, r);
    if (!simpleInbox(a) || !simpleInbox(b))
      return outcome('REFUSED', ['COMPLEX_STATE'], l, r);
    if (!hasSimpleAuxiliaryTaskState(a) || !hasSimpleAuxiliaryTaskState(b))
      return outcome('REFUSED', ['AUXILIARY_TASK_STATE'], l, r);
    if (a.task.ids.some((id) => id in b.task.entities)) {
      return outcome('REFUSED', ['SHARED_TASK_ID'], l, r);
    }
    const nonTask = (d) => ({
      ...d,
      task: undefined,
      project: {
        ...d.project,
        entities: {
          INBOX_PROJECT: {
            ...d.project.entities.INBOX_PROJECT,
            taskIds: [],
          },
        },
      },
      globalConfig: { ...d.globalConfig, sync: undefined },
    });
    if (!same(nonTask(a), nonTask(b)))
      return outcome('REFUSED', ['OTHER_STATE_DIFFERENT'], l, r);
    return outcome(
      'REVIEW_ONLY',
      ['NO_COMMON_CAUSAL_BASE', 'NO_MERGE_IMPLEMENTED'],
      l,
      r,
    );
  } catch {
    // Malformed/deep/cyclic programmatic input is refused without printing data.
    return outcome('REFUSED', ['INVALID_BACKUP']);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  let result;
  try {
    if (process.argv.length !== 4) throw new Error('ARGS');
    const load = async (path) => {
      if ((await stat(path)).size > MAX_INPUT_BYTES) throw new Error('TOO_LARGE');
      return JSON.parse(await readFile(path, 'utf8'));
    };
    result = analyzeFirstSync(await load(process.argv[2]), await load(process.argv[3]));
  } catch {
    result = outcome('REFUSED', ['INVALID_INPUT']);
  }
  console.log(JSON.stringify(result)); // Never print paths, raw fields or task titles.
  process.exitCode =
    result.status === 'IDENTICAL' ? 0 : result.status === 'REVIEW_ONLY' ? 1 : 2;
}
