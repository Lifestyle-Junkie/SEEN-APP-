// Runs on every website deploy, on the published copy only.
//  1. Stamps the release, so phones notice each update without anyone having to
//     change a version by hand.
//  2. Builds the Tailwind styles ahead of time. The CDN script otherwise rebuilds
//     them on the phone every time a page opens.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(process.argv[2] || '.');
const release = String(process.argv[3] || Date.now()).slice(0, 12);
const CDN = '<script src="https://cdn.tailwindcss.com"></script>';
const LOCAL_SCRIPT = /src="(api-config\.js|api-client\.js|nav-haptics\.bundle\.js)(\?[^"]*)?"/g;

function tailwindFor(file) {
  const work = mkdtempSync(path.join(tmpdir(), 'seen-css-'));
  const input = path.join(work, 'in.css');
  const output = path.join(work, 'out.css');
  writeFileSync(input, '@tailwind base;@tailwind components;@tailwind utilities;');
  execFileSync('npx', ['--yes', 'tailwindcss@3.4.17', '-i', input, '-o', output,
    '--content', `${file},${path.join(root, 'api-client.js')}`, '--minify'], { stdio: ['ignore', 'ignore', 'pipe'], cwd: work });
  const css = readFileSync(output, 'utf8');
  if (css.length < 3000 || css.includes('</style')) throw new Error('unexpected Tailwind output');
  return css;
}

for (const name of readdirSync(root).filter(item => item.endsWith('.html'))) {
  const file = path.join(root, name);
  const original = readFileSync(file, 'utf8');
  let page = original.replace(LOCAL_SCRIPT, `src="$1?v=${release}"`);
  if (page.includes(CDN) && page.includes('</head>')) {
    try {
      const css = tailwindFor(file);
      // The CDN adds its styles at the end of <head>, so keep the same order.
      page = page.replace(CDN, '').replace('</head>', () => `<style>${css}</style>\n</head>`);
      console.log(`${name}: styles built (${css.length} bytes)`);
    } catch (error) {
      console.warn(`${name}: kept the Tailwind CDN. ${error.message}`);
    }
  }
  if (page !== original) writeFileSync(file, page);
}

const workerFile = path.join(root, 'service-worker.js');
const worker = readFileSync(workerFile, 'utf8');
const stamped = worker.replace(/const APP_SHELL_CACHE = '[^']*'/, `const APP_SHELL_CACHE = 'seen-shell-${release}'`);
if (stamped === worker) throw new Error('Could not stamp service-worker.js');
writeFileSync(workerFile, stamped);
console.log(`Release ${release} ready.`);
