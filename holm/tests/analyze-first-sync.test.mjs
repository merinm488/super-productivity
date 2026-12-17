import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { analyzeFirstSync } from '../tools/analyze-first-sync.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const fixture = JSON.parse(
  await readFile(join(repo, 'e2e/fixtures/test-backup.json'), 'utf8'),
);
const current = () => ({
  ...structuredClone(fixture),
  data: {
    ...structuredClone(fixture.data),
    section: { ids: [], entities: {} },
  },
});
const side = (id, title) => {
  const backup = current();
  const task = structuredClone(backup.data.task.entities['active-task-2']);
  task.id = id;
  task.title = title;
  backup.data.task.ids = [id];
  backup.data.task.entities = { [id]: task };
  backup.data.project.entities.INBOX_PROJECT.taskIds = [id];
  return backup;
};

const assertNoContent = (result, ...texts) => {
  const output = JSON.stringify(result);
  for (const value of texts)
    assert.ok(!output.includes(value), 'analyzer emitted private content');
};

test('old/incomplete fixture fails closed; an exact current-shape copy needs no merge', () => {
  assert.deepEqual(analyzeFirstSync(fixture, fixture).reasonCodes, [
    'UNSUPPORTED_SLICES',
  ]);
  const result = analyzeFirstSync(current(), current());
  assert.equal(result.status, 'IDENTICAL');
  assert.deepEqual(result.taskCounts, { left: 3, right: 3 });
});

test('disjoint simple inbox tasks are REVIEW_ONLY, not a generated merged backup', () => {
  const a = side('only-a', 'Sensitive task title A');
  const b = side('only-b', 'Sensitive task title B');
  b.data.globalConfig.sync.isEnabled = true; // device-local; not a merge reason
  const result = analyzeFirstSync(a, b);
  assert.equal(result.status, 'REVIEW_ONLY');
  assert.deepEqual(result.reasonCodes, ['NO_COMMON_CAUSAL_BASE', 'NO_MERGE_IMPLEMENTED']);
  assert.deepEqual(result.taskCounts, { left: 1, right: 1 });
  assertNoContent(
    result,
    a.data.task.entities['only-a'].title,
    b.data.task.entities['only-b'].title,
  );
  assert.deepEqual(a.data.project.entities.INBOX_PROJECT.taskIds, ['only-a']); // no mutation
});

test('shared ids, modified metadata and broken entity references refuse migration', () => {
  const a = side('shared', 'Secret first');
  const b = side('shared', 'Secret second');
  assert.deepEqual(analyzeFirstSync(a, b).reasonCodes, ['SHARED_TASK_ID']);
  const c = side('other', 'Private other');
  c.data.project.entities.INBOX_PROJECT.title = 'Changed';
  assert.deepEqual(analyzeFirstSync(a, c).reasonCodes, ['OTHER_STATE_DIFFERENT']);
  c.data.task.ids = ['missing'];
  assert.deepEqual(analyzeFirstSync(a, c).reasonCodes, ['INVALID_ENTITY_IDS']);
});

test('subtasks, archives, different schema and extra slices are refused', () => {
  const a = side('root', 'Hidden root');
  const b = side('other', 'Hidden other');
  b.data.task.entities.other.subTaskIds = ['missing-child'];
  assert.deepEqual(analyzeFirstSync(a, b).reasonCodes, ['COMPLEX_STATE']);
  b.data.task.entities.other.subTaskIds = [];
  b.data.archiveYoung.task.ids = ['archived'];
  assert.deepEqual(analyzeFirstSync(a, b).reasonCodes, ['COMPLEX_STATE']);
  b.data.archiveYoung.task.ids = [];
  b.data.timeTracking.project = { privateStats: { timeSpent: 2000 } };
  assert.deepEqual(analyzeFirstSync(a, b).reasonCodes, ['COMPLEX_STATE']);
  b.data.timeTracking.project = {};
  b.data.task.entities.other.repeatCfgId = 'repeat-unknown';
  assert.deepEqual(analyzeFirstSync(a, b).reasonCodes, ['COMPLEX_STATE']);
  delete b.data.task.entities.other.repeatCfgId;
  b.crossModelVersion = 100;
  assert.deepEqual(analyzeFirstSync(a, b).reasonCodes, ['UNSUPPORTED_FORMAT']);
  b.crossModelVersion = 4.5;
  b.data.unknown = {};
  assert.deepEqual(analyzeFirstSync(a, b).reasonCodes, ['UNSUPPORTED_SLICES']);
});

const auxiliaryTaskCases = {
  planner: (data, id) => {
    data.planner.days['2024-12-01'] = [id];
  },
  section: (data, id) => {
    data.section.ids = ['inbox-section'];
    data.section.entities['inbox-section'] = {
      id: 'inbox-section',
      contextId: 'INBOX_PROJECT',
      contextType: 'PROJECT',
      title: 'Private section name',
      taskIds: [id],
    };
  },
  boards: (data, id) => {
    data.boards.boardCfgs = [
      {
        id: 'board',
        title: 'Private board name',
        cols: 1,
        panels: [
          {
            id: 'panel',
            title: 'Private panel name',
            includedTagIds: [],
            excludedTagIds: [],
            projectIds: ['INBOX_PROJECT'],
            taskDoneState: 1,
            scheduledState: 1,
            isParentTasksOnly: true,
            taskIds: [id],
          },
        ],
      },
    ];
  },
  reminders: (data, id) => {
    data.reminders = [
      {
        id: 'reminder',
        remindAt: 1733000000000,
        title: 'Private reminder',
        type: 'TASK',
        relatedId: id,
      },
    ];
  },
};

for (const [slice, addReference] of Object.entries(auxiliaryTaskCases)) {
  test(`refuses matching ${slice} state that references a task missing on one side`, () => {
    const id = 'private-task-id';
    const a = side(id, 'Private title A');
    const b = side('other', 'Private title B');
    addReference(a.data, id);
    addReference(b.data, id);
    const originals = structuredClone([a, b]);
    for (const [left, right] of [
      [a, b],
      [b, a],
    ]) {
      const result = analyzeFirstSync(left, right);
      assert.equal(result.status, 'REFUSED');
      assert.deepEqual(result.reasonCodes, ['AUXILIARY_TASK_STATE']);
      assertNoContent(result, id, 'Private ');
    }
    assert.deepEqual([a, b], originals);
  });
}

test('equal board configuration with no explicit task order stays review-only', () => {
  const a = side('only-a', 'Private title A');
  const b = side('only-b', 'Private title B');
  for (const { data } of [a, b]) {
    auxiliaryTaskCases.boards(data, 'unused');
    data.boards.boardCfgs[0].panels[0].taskIds = [];
  }
  assert.equal(analyzeFirstSync(a, b).status, 'REVIEW_ONLY');
});

test('CLI reads without writing or echoing paths/contents and uses refusal exit codes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'holm-first-sync-analysis-'));
  try {
    const left = join(dir, 'first.json');
    const right = join(dir, 'second.json');
    await writeFile(left, JSON.stringify(side('only-a', 'PRIVATE ONE')));
    await writeFile(right, JSON.stringify(side('only-b', 'PRIVATE TWO')));
    const result = spawnSync(
      process.execPath,
      [join(repo, 'holm/tools/analyze-first-sync.mjs'), left, right],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1); // review only is deliberately not a success exit
    assert.equal(JSON.parse(result.stdout).status, 'REVIEW_ONLY');
    assertNoContent(result.stdout + result.stderr, 'PRIVATE ONE', 'PRIVATE TWO', dir);
    assert.deepEqual((await readFile(left, 'utf8')).includes('PRIVATE ONE'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
