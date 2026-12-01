// tools/mesh-sim/build.mjs  — Node.js SEA builder (Node 20+)
// Usage: node tools/mesh-sim/build.mjs
import { execSync } from 'child_process';
import { copyFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT     = resolve(__dirname, '../..');
const DIST     = join(__dirname, 'dist');
const EXE      = join(DIST, 'extended-range.exe');
const BLOB     = join(__dirname, 'sea-prep.blob');
const CFG      = join(__dirname, 'sea-config.json');
const SERVER   = join(__dirname, 'server.js');

mkdirSync(DIST, { recursive: true });

// 1 — Write SEA config (paths must be absolute for the blob generator)
writeFileSync(CFG, JSON.stringify({
  main: SERVER,
  output: BLOB,
  disableExperimentalSEAWarning: true
}, null, 2));
console.log('  [1/4] sea-config.json written');

// 2 — Generate blob  (flag name stabilised to --sea-config in Node ≥22;
//     Node 20 still uses --experimental-sea-config — try both)
let blobCmd = 'node --sea-config "' + CFG + '"';
try {
  execSync(blobCmd, { stdio: 'inherit', cwd: ROOT });
} catch (_) {
  blobCmd = 'node --experimental-sea-config "' + CFG + '"';
  execSync(blobCmd, { stdio: 'inherit', cwd: ROOT });
}
console.log('  [2/4] blob generated');

// 3 — Copy the host node.exe as the base executable
copyFileSync(process.execPath, EXE);
console.log('  [3/4] node.exe copied → ' + EXE);

// 4 — Inject blob with postject
const postjectCmd = [
  'npx --yes postject',
  '"' + EXE + '"',
  'NODE_SEA_BLOB',
  '"' + BLOB + '"',
  '--sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  '--overwrite'
].join(' ');
execSync(postjectCmd, { stdio: 'inherit', cwd: ROOT });
console.log('  [4/4] blob injected');

// Clean up temp files
rmSync(BLOB, { force: true });
rmSync(CFG,  { force: true });

const { size } = (await import('fs')).statSync(EXE);
console.log('\n  ✓  Build complete: ' + EXE);
console.log('     Size: ' + (size / 1024 / 1024).toFixed(1) + ' MB');
console.log('     Run:  .\\tools\\mesh-sim\\dist\\extended-range.exe\n');
