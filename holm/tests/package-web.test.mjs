import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const generator = fileURLToPath(new URL('../../tools/load-env.js', import.meta.url));

test('package build mode excludes values from both .env and the environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'holm-package-env-'));
  const fakeDotenvValue = 'synthetic-dotenv-value';
  const fakeShellValue = 'synthetic-shell-value';
  try {
    await writeFile(join(dir, '.env'), `TEST_PACKAGE_SENTINEL=${fakeDotenvValue}\n`);
    const generate = async (packageMode) => {
      const result = spawnSync(process.execPath, [generator], {
        cwd: dir,
        env: {
          WEBDAV_PASSWORD: fakeShellValue,
          ...(packageMode && { SP_BUILD_WITHOUT_LOCAL_ENV: '1' }),
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      return readFile(join(dir, 'src/app/config/env.generated.ts'), 'utf8');
    };
    const normal = await generate(false);
    assert.ok(normal.includes(fakeDotenvValue));
    assert.ok(normal.includes(fakeShellValue));
    assert.match(await generate(true), /export const ENV = \{\s*\} as const;/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
