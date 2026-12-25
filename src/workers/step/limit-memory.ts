// WebAssembly lets a page limit only the memories it creates itself. A module
// that brings its own, as the STEP reader does, can otherwise grow to 4 GiB.

const MEMORY_SECTION = 5;

/** Read an unsigned LEB128 number; returns it and the offset after it. */
function readNumber(bytes: Uint8Array, offset: number): [value: number, next: number] {
  let value = 0;
  for (let scale = 1; offset < bytes.length; scale *= 128) {
    const byte = bytes[offset++];
    value += (byte & 127) * scale;
    if (byte < 128) return [value, offset];
  }
  throw new Error('The WebAssembly file ends early');
}

function writeNumber(value: number): number[] {
  return value < 128 ? [value] : [(value % 128) | 128, ...writeNumber(Math.floor(value / 128))];
}

/** A copy of a WebAssembly binary whose one memory cannot grow past `maxPages` (64 KiB each). */
export function limitMemory(binary: Uint8Array, maxPages: number): Uint8Array<ArrayBuffer> {
  if (String.fromCharCode(...binary.subarray(0, 4)) !== '\0asm') throw new Error('Not a WebAssembly file');
  for (let start = 8; start < binary.length;) {
    const [size, body] = readNumber(binary, start + 1);
    const end = body + size;
    if (binary[start] !== MEMORY_SECTION) { start = end; continue; }
    const [count, flagsAt] = readNumber(binary, body);
    const flags = binary[flagsAt];
    // 0: no maximum; 1: a maximum follows. Shared and 64-bit memories use the other bits.
    if (count !== 1 || flags > 1) throw new Error('Unexpected WebAssembly memory');
    const [initial, maximumAt] = readNumber(binary, flagsAt + 1);
    const maximum = flags === 1 ? Math.min(maxPages, readNumber(binary, maximumAt)[0]) : maxPages;
    const memory = [1, 1, ...writeNumber(initial), ...writeNumber(maximum)];
    const section = [MEMORY_SECTION, ...writeNumber(memory.length), ...memory];
    const limited = new Uint8Array(start + section.length + binary.length - end);
    limited.set(binary.subarray(0, start));
    limited.set(section, start);
    limited.set(binary.subarray(end), start + section.length);
    return limited;
  }
  throw new Error('The WebAssembly file has no memory of its own');
}
