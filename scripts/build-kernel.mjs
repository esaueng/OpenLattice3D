// Builds kernel/ (Rust) into the WebAssembly binary the app ships.
//
//   node scripts/build-kernel.mjs           rebuild the checked-in binary
//   node scripts/build-kernel.mjs --check   fail if it differs from its source
//
// The binary is committed because the production build image has no Rust
// toolchain. The compiler version is pinned and paths are remapped, so the same
// source gives the same bytes on any machine; CI runs --check.
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const crate = path.join(root, 'kernel');
const shipped = path.join(root, 'src/workers/kernel/lattice-kernel.wasm');
const toolchain = readFileSync(path.join(crate, 'rust-toolchain.toml'), 'utf8').match(/channel = "([^"]+)"/)[1];
const flags = ['-Ctarget-feature=+simd128', `--remap-path-prefix=${crate}=/kernel`];

const cargo = process.env.CARGO ?? 'cargo';
const build = spawnSync(
  cargo,
  [`+${toolchain}`, 'build', '--release', '--locked', '--target', 'wasm32-unknown-unknown', '--target-dir', 'target'],
  { cwd: crate, stdio: 'inherit', env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') } },
);
if (build.error || build.status !== 0) {
  console.error(build.error?.message ?? `cargo exited with status ${build.status}`);
  console.error(`Needs Rust ${toolchain} with the wasm32-unknown-unknown target (rustup reads kernel/rust-toolchain.toml).`);
  process.exit(1);
}

const built = path.join(crate, 'target/wasm32-unknown-unknown/release/lattice_kernel.wasm');
if (process.argv.includes('--check')) {
  if (!readFileSync(built).equals(readFileSync(shipped))) {
    console.error('src/workers/kernel/lattice-kernel.wasm does not match kernel/. Run: npm run build:kernel');
    process.exit(1);
  }
  console.log('The shipped kernel matches its source.');
} else {
  copyFileSync(built, shipped);
  console.log(`Wrote ${path.relative(root, shipped)} (${readFileSync(shipped).length} bytes)`);
}
