import { readFileSync } from 'node:fs';
import { vi } from 'vitest';

const read = (name: string) => new Uint8Array(readFileSync(new URL(name, import.meta.url)));

/** A 40 × 24 × 10 mm plate with a bore of 5 mm radius through it, in millimetres. */
export const boredPlate = () => read('./fixtures/bored-plate.step');
/** Five placed bodies, 48 × 38 × 17 mm together, written in inches. */
export const assemblyInInches = () => read('./fixtures/assembly-inch.step');

export const edited = (bytes: Uint8Array, edit: (text: string) => string) => new TextEncoder().encode(edit(new TextDecoder().decode(bytes)));

/** Serve the reader's WebAssembly from disk, as the site does from its assets. */
export function serveTranslator() {
  const serve = vi.fn(async (url: string | URL | Request) => new Response(new Uint8Array(readFileSync(new URL(String(url))))));
  vi.stubGlobal('fetch', serve);
  return serve;
}

/** What remus/SOURCE.json records, beside the checksums of the files as they are. */
export async function copiedTranslator() {
  const { commit, sha256: recorded } = JSON.parse(new TextDecoder().decode(read('../remus/SOURCE.json'))) as { commit: string; sha256: Record<string, string> };
  const actual: Record<string, string> = {};
  for (const name of Object.keys(recorded)) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', read(`../../../../${name}`)));
    actual[name] = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return { commit, recorded, actual };
}
