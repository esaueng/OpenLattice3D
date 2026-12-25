import { describe, expect, it } from 'vitest';
import { limitMemory } from './limit-memory';

const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
/** One page of memory with the given limits, exported as "m". */
const moduleWith = (memory: number[]) => new Uint8Array([...HEADER, 5, memory.length, ...memory, 7, 5, 1, 1, 0x6d, 2, 0]);

async function memoryOf(binary: Uint8Array<ArrayBuffer>) {
  const { instance } = await WebAssembly.instantiate(binary);
  return instance.exports.m as WebAssembly.Memory;
}

describe('limitMemory', () => {
  it('stops a memory without a maximum at the limit, and leaves the rest of the module alone', async () => {
    const memory = await memoryOf(limitMemory(moduleWith([1, 0, 1]), 300));
    expect(memory.grow(299)).toBe(1);
    expect(() => memory.grow(1)).toThrow(RangeError);
  });

  it('lowers a maximum but never raises one', async () => {
    const lowered = await memoryOf(limitMemory(moduleWith([1, 1, 1, 9]), 3));
    expect(() => lowered.grow(3)).toThrow(RangeError);
    const kept = await memoryOf(limitMemory(moduleWith([1, 1, 1, 2]), 9));
    expect(() => kept.grow(2)).toThrow(RangeError);
  });

  it('refuses what it does not understand instead of leaving it unlimited', () => {
    expect(() => limitMemory(new TextEncoder().encode('<!doctype html>'), 9)).toThrow('Not a WebAssembly file');
    expect(() => limitMemory(new Uint8Array(HEADER), 9)).toThrow('no memory of its own');
    expect(() => limitMemory(moduleWith([1, 3, 1, 2]), 9)).toThrow('Unexpected WebAssembly memory');
    expect(() => limitMemory(new Uint8Array([...HEADER, 5, 0x80]), 9)).toThrow('ends early');
  });
});
