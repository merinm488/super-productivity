// Produce the opt-in Holm web build. The default npm/Docker builds stay unchanged.
// This experimental build exposes the Holm provider ONLY in a browser on this host.
import { spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = join(root, 'dist/browser');
const destination = join(root, 'holm/web');

const result = spawnSync(
  'npm',
  ['run', 'buildFrontend:prodWeb', '--', '--define', 'HOLM_WEB_BUILD=true'],
  {
    cwd: root,
    stdio: 'inherit',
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
