import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'www');
const excluded = new Set([
  '.git',
  '.github',
  'android',
  'ios',
  'node_modules',
  'scripts',
  'server',
  'src',
  'www',
  'package.json',
  'package-lock.json',
  'capacitor.config.json',
  'README.md',
  'BACKEND_SETUP.md',
  'RAILWAY_DEPLOY.md',
  'NATIVE_IOS_SETUP.md',
  'render.yaml',
  'nav-haptics.js'
]);

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

for (const entry of await readdir(root, { withFileTypes: true })) {
  if (excluded.has(entry.name)) continue;
  const source = path.join(root, entry.name);
  const destination = path.join(output, entry.name);

  if (entry.isDirectory()) {
    await cp(source, destination, { recursive: true });
  } else if (entry.isFile()) {
    await cp(source, destination);
  }
}

for (const required of ['index.html', 'api-config.js', 'nav-haptics.bundle.js']) {
  const target = path.join(output, required);
  try {
    await stat(target);
  } catch {
    throw new Error(`Mobile build is missing required asset: ${required}`);
  }
}

console.log('Prepared SEEN native web bundle at www/.');
