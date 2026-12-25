// Types for the copied glue code. Written here: Remus types only its entry
// module, which imports the .wasm as a module and so needs a bundler plugin.
export * from './remus_wasm_io';
export function __wbg_set_wasm(exports: WebAssembly.Exports): void;
