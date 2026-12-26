import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../../geometry/vec3';
import { KernelPool, planKernelTiles, type KernelWorkerLike } from './kernel-pool';
import { KERNEL_TILE_SAMPLES } from './kernel';
import type { KernelRun, KernelTileRequest } from './tile-messages';
import { kernelModule } from './__tests__/kernel-module';

class FakeWorker implements KernelWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  sent: KernelTileRequest[] = [];
  terminated = false;
  postMessage(message: KernelTileRequest) { this.sent.push(message); }
  terminate() { this.terminated = true; }
  tiles(runId: number) {
    return this.sent.filter((m): m is Extract<KernelTileRequest, { type: 'tile' }> => m.type === 'tile' && m.runId === runId);
  }
  reply(runId: number, tileId: number, triCount = 1) {
    this.onmessage?.({
      data: {
        type: 'tile', runId, tileId, triCount,
        positions: new Float32Array(triCount * 9).fill(tileId),
        normals: new Float32Array(triCount * 3),
        vertexNormals: new Float32Array(triCount * 9),
      },
    });
  }
}

function setup(workerCount: number) {
  const workers: FakeWorker[] = [];
  const pool = new KernelPool(kernelModule, workerCount, () => {
    workers.push(new FakeWorker());
    return workers.at(-1)!;
  });
  return { pool, workers };
}

/** A sample tile's words, all zero but for one. */
const words = (at = 0, word = 0) => new Uint32Array(KERNEL_TILE_SAMPLES ** 2).fill(word, at, at + 1);

const run = (gridCells: Vec3, mesh: KernelRun['mesh'] = null): KernelRun => ({
  config: new Float64Array(32), frame: new Float64Array(12), gridCells, mesh, keepIn: null, keepOut: null, output: 'mesh',
});
const ignore = () => {};

describe('planKernelTiles', () => {
  it('covers every cell once, with partial tiles at the end', () => {
    const tiles = planKernelTiles([70, 31, 1]);
    expect(tiles.map((tile) => tile.origin)).toEqual([[0, 0, 0], [31, 0, 0], [62, 0, 0]]);
    expect(tiles.at(-1)!.cells).toEqual([8, 31, 1]);
  });
});

describe('KernelPool', () => {
  it('orders results by tile whatever order they arrive in', async () => {
    const { pool, workers } = setup(2);
    const progress: number[] = [];
    const done = pool.run(run([90, 31, 31]), (completed) => progress.push(completed));
    workers[1].reply(1, 1);
    workers[0].reply(1, 2);
    workers[0].reply(1, 0);
    expect((await done).map((tile) => tile.positions[0])).toEqual([0, 1, 2]);
    expect(progress).toEqual([1, 2, 3]);
  });

  it('keeps its workers and sends an imported mesh once', async () => {
    const { pool, workers } = setup(1);
    const mesh = { key: 5, bytes: new Uint8Array(4) };
    for (const [runId, next] of [[1, mesh], [2, mesh], [3, { key: 6, bytes: new Uint8Array(4) }]] as const) {
      const done = pool.run(run([10, 10, 10], next), ignore);
      workers[0].reply(runId, 0);
      await done;
    }
    const starts = workers[0].sent.filter((message) => message.type === 'run');
    expect(starts.map((message) => message.run.mesh?.bytes !== undefined)).toEqual([true, false, true]);
    expect(workers).toHaveLength(1);
  });

  it('ignores tiles of a cancelled run and still serves the next one', async () => {
    const { pool, workers } = setup(1);
    const first = pool.run(run([62, 10, 10]), ignore);
    pool.cancel();
    await expect(first).rejects.toThrow('Cancelled');
    const second = pool.run(run([10, 10, 10]), ignore);
    workers[0].reply(1, 0, 7);
    workers[0].reply(2, 0);
    expect((await second)[0].triCount).toBe(1);
    expect(pool.usable).toBe(true);
  });

  it.each(['finishes', 'is cancelled'])('frees a mesh let go of during a run once the run %s', async (how) => {
    const { pool, workers } = setup(1);
    const done = pool.run(run([62, 10, 10], { key: 1, bytes: new Uint8Array(4) }), ignore);
    const released = () => workers[0].sent.filter((message) => message.type === 'release').length;
    workers[0].reply(1, 0);
    pool.releaseMeshesExcept(null);
    // The tiles still to come need it.
    expect(released()).toBe(0);
    if (how === 'finishes') {
      workers[0].reply(1, 1);
      await done;
    } else {
      pool.cancel();
      await expect(done).rejects.toThrow('Cancelled');
    }
    expect(released()).toBe(1);
    pool.cancel();
    expect(released()).toBe(1);
  });

  it('hands a worker no further tiles after a cancel', async () => {
    const { pool, workers } = setup(1);
    const done = pool.run(run([310, 10, 10]), ignore);
    expect(workers[0].tiles(1)).toHaveLength(2);
    pool.cancel();
    workers[0].reply(1, 0);
    expect(workers[0].tiles(1)).toHaveLength(2);
    await expect(done).rejects.toThrow('Cancelled');
  });

  it.each([
    ['a non-object', 'tile'],
    ['an unknown tile', { type: 'tile', runId: 1, tileId: 9, triCount: 0, positions: new Float32Array(), normals: new Float32Array(), vertexNormals: new Float32Array() }],
    ['short buffers', { type: 'tile', runId: 1, tileId: 0, triCount: 2, positions: new Float32Array(9), normals: new Float32Array(6), vertexNormals: new Float32Array(18) }],
  ])('fails and stops every worker on %s', async (_name, data) => {
    const { pool, workers } = setup(2);
    const done = pool.run(run([10, 10, 10]), ignore);
    workers[0].onmessage?.({ data });
    await expect(done).rejects.toThrow('malformed response');
    expect(pool.usable).toBe(false);
    expect(workers.every((worker) => worker.terminated)).toBe(true);
    await expect(pool.run(run([10, 10, 10]), ignore)).rejects.toThrow('not available');
  });

  it.each([
    ['no samples', null],
    ['no signs', { signs: undefined }],
    ['too few words', { signs: new Uint32Array([7]) }],
    ['too many words', { signs: new Uint32Array(KERNEL_TILE_SAMPLES ** 2 + 1) }],
    ['another array type', { signs: new Float32Array(KERNEL_TILE_SAMPLES ** 2) }],
    ['no places for its values', { beside: undefined }],
    ['a value missing', { values: new Float32Array(1) }],
    ['a value too many', { values: new Float32Array(3) }],
    ['values of another type', { values: new Uint32Array(2) }],
    ['a value that is not a number', { values: new Float32Array([1, NaN]) }],
    ['a value past the end of a row', { beside: words(0, 0b1001) }],
    ['a value past the last row', { beside: words(3, 0b11) }],
    ['a value past the last layer', { beside: words(3 * KERNEL_TILE_SAMPLES, 0b11) }],
  ])('fails a samples run on %s', async (_name, wrong) => {
    const { pool, workers } = setup(1);
    const done = pool.run({ ...run([2, 2, 2]), output: 'samples' }, ignore);
    const empty = new Float32Array(0);
    const samples = wrong && { signs: words(), beside: words(0, 0b101), values: new Float32Array(2), ...wrong };
    workers[0].onmessage?.({
      data: { type: 'tile', runId: 1, tileId: 0, triCount: 0, positions: empty, normals: empty, vertexNormals: empty, samples },
    });
    await expect(done).rejects.toThrow('malformed response');
    expect(pool.usable).toBe(false);
  });

  it('fails a samples run on a tile that is not a number', async () => {
    const { pool, workers } = setup(1);
    const done = pool.run({ ...run([2, 2, 2]), output: 'samples' }, ignore);
    // Regression: arrays have this one, so it was looked up as a tile.
    workers[0].onmessage?.({ data: { type: 'tile', runId: 1, tileId: 'length' } });
    await expect(done).rejects.toThrow('malformed response');
    expect(pool.usable).toBe(false);
  });

  it('is broken by a trapped or crashed worker', async () => {
    const trapped = setup(1);
    const first = trapped.pool.run(run([10, 10, 10]), ignore);
    trapped.workers[0].onmessage?.({ data: { type: 'error', runId: 1, message: 'unreachable' } });
    await expect(first).rejects.toThrow('unreachable');
    expect(trapped.pool.usable).toBe(false);

    const crashed = setup(1);
    const second = crashed.pool.run(run([10, 10, 10]), ignore);
    crashed.workers[0].onerror?.({});
    await expect(second).rejects.toThrow('failed');
    expect(crashed.pool.usable).toBe(false);
  });

  it('refuses a mesh over the triangle budget without losing its workers', async () => {
    const { pool, workers } = setup(1);
    const done = pool.run(run([10, 10, 10]), ignore);
    const triCount = 40_000_000;
    // Sized to match without allocating it.
    const sized = (length: number) => Object.defineProperty(new Float32Array(0), 'length', { value: length });
    workers[0].onmessage?.({
      data: {
        type: 'tile', runId: 1, tileId: 0, triCount,
        positions: sized(triCount * 9), normals: sized(triCount * 3), vertexNormals: sized(triCount * 9),
      },
    });
    await expect(done).rejects.toThrow();
    expect(pool.usable).toBe(true);
  });
});
