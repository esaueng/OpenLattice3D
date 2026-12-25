// Copies the STEP reader (the Remus file translator) from its repository.
//
//   node scripts/update-remus.mjs <commit>   copy the package built at that commit
//   node scripts/update-remus.mjs            copy it again at the recorded commit
//
// The files are committed as Remus publishes them, so the production build needs
// no Rust toolchain and no network. After a run at the recorded commit, a clean
// `git diff` shows that nothing here was edited. remus/SOURCE.json records the
// commit and checksums, which step-reader.test.ts compares with the files.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'esaueng/remus';
const PACKAGE = 'crates/wasm-io/pkg';
// Where each file goes. The licences are public files: they are served with the
// app, because visitors get a copy of the reader.
const FILES = {
  'remus_wasm_io_bg.wasm': 'src/workers/step/remus/remus_wasm_io_bg.wasm',
  'remus_wasm_io_bg.js': 'src/workers/step/remus/remus_wasm_io_bg.js',
  'remus_wasm_io.d.ts': 'src/workers/step/remus/remus_wasm_io.d.ts',
  'LICENSE-APACHE': 'public/licenses/remus/LICENSE.txt',
  NOTICE: 'public/licenses/remus/NOTICE.txt',
  'THIRD-PARTY-NOTICES.txt': 'public/licenses/remus/THIRD-PARTY-NOTICES.txt',
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const record = path.join(root, 'src/workers/step/remus/SOURCE.json');
const commit = process.argv[2] ?? JSON.parse(readFileSync(record, 'utf8')).commit;
if (!/^[0-9a-f]{40}$/.test(commit)) {
  console.error('Give the full 40-character commit of the Remus package to copy.');
  process.exit(1);
}

async function download(name) {
  const url = `https://raw.githubusercontent.com/${REPOSITORY}/${commit}/${PACKAGE}/${name}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const [manifest, ...contents] = await Promise.all(['package.json', ...Object.keys(FILES)].map(download));
const sha256 = {};
Object.values(FILES).forEach((file, i) => {
  sha256[file] = createHash('sha256').update(contents[i]).digest('hex');
  writeFileSync(path.join(root, file), contents[i]);
});
const { version } = JSON.parse(manifest.toString('utf8'));
writeFileSync(record, `${JSON.stringify({ repository: `https://github.com/${REPOSITORY}`, path: PACKAGE, commit, version, sha256 }, null, 2)}\n`);
console.log(`Copied Remus ${version} (${commit.slice(0, 9)}).`);
