// Produce the opt-in Holm web build. The default npm/Docker builds stay unchanged.
// This experimental build exposes the Holm provider ONLY in a browser on this host.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = join(root, 'dist/browser');
const destination = join(root, 'holm/web');
const args = process.argv.slice(2);
const packageCandidate = args.length === 1 && args[0] === '--package';
if (args.length && !packageCandidate)
  throw new Error('Expected no arguments or --package');

let revision;
if (packageCandidate) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--untracked-files=all')) {
    throw new Error(
      'Package from a clean, committed checkout. The source tree was not changed.',
    );
  }
  revision = git('rev-parse', '--short=12', 'HEAD');
}

const result = spawnSync(
  'npm',
  ['run', 'buildFrontend:prodWeb', '--', '--define', 'HOLM_WEB_BUILD=true'],
  {
    cwd: root,
    stdio: 'inherit',
    ...(packageCandidate && {
      env: { ...process.env, SP_BUILD_WITHOUT_LOCAL_ENV: '1', GITHUB_SHA: '' },
    }),
  },
);
if (result.status !== 0) process.exit(result.status || 1);

// Holm's v1 deployment limits (do not spend time copying an invalid build).
let count = 0;
let total = 0;
async function check(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in web build: ${path}`);
    if (entry.isFile() && entry.name.endsWith('.map')) continue;
    if (entry.isDirectory()) await check(path);
    else if (entry.isFile()) {
      const size = (await stat(path)).size;
      count++;
      total += size;
      if (size > 64 * 1024 * 1024) throw new Error(`Holm file limit exceeded: ${path}`);
    }
  }
}
await check(source);
if (count > 10_000 || total > 256 * 1024 * 1024) {
  throw new Error(`Holm bundle limit exceeded: ${count} files, ${total} bytes`);
}
await stat(join(source, 'index.html'));
// Only this generated directory is replaced; Holm app state lives in node storage.
try {
  if ((await lstat(destination)).isSymbolicLink())
    throw new Error('Refusing symlink at holm/web');
  await rm(destination, { recursive: true });
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
await mkdir(destination, { recursive: true });
await cp(source, destination, {
  recursive: true,
  filter: (path) => !path.endsWith('.map'),
});
console.log(`Built holm/web: ${count} files, ${total} bytes`);

if (packageCandidate) {
  const output = join(root, '.tmp');
  await mkdir(output, { recursive: true });
  const candidate = await mkdtemp(join(output, `holm-candidate-${revision}-`));
  const app = join(candidate, 'holm');
  const archiveName = 'holm-app.tar.gz';
  const archive = join(candidate, archiveName);
  try {
    await mkdir(join(app, 'api'), { recursive: true });
    await copyFile(join(root, 'holm/holm.json'), join(app, 'holm.json'));
    await copyFile(join(root, 'holm/api/main.js'), join(app, 'api/main.js'));
    await cp(destination, join(app, 'web'), { recursive: true });
    const licenses = join(app, 'web/licenses');
    await mkdir(licenses);
    await copyFile(join(root, 'LICENSE'), join(licenses, 'LICENSE.txt'));
    await copyFile(
      join(root, 'dist/3rdpartylicenses.txt'),
      join(licenses, '3rdpartylicenses.txt'),
    );
    execFileSync('holm', ['app', 'validate', app, '--spec-v1'], { stdio: 'inherit' });

    execFileSync('tar', ['-czf', archive, '-C', candidate, 'holm'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: 'inherit',
    });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    await writeFile(`${archive}.sha256`, `${hash.digest('hex')}  ${archiveName}\n`);
    await rm(app, { recursive: true });
    console.log(`Experimental candidate from ${revision}: ${relative(root, archive)}`);
    console.log(`SHA-256 file: ${relative(root, `${archive}.sha256`)}`);
  } catch (error) {
    await rm(candidate, { recursive: true, force: true });
    throw error;
  }
}
