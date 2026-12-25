import { readFileSync } from 'node:fs';

/** The committed kernel, compiled once for the whole test file. */
export const kernelModule = new WebAssembly.Module(
  new Uint8Array(readFileSync(new URL('../lattice-kernel.wasm', import.meta.url))),
);
