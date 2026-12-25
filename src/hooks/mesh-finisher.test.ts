import { describe, expect, it } from 'vitest';
import { generateCubeMesh } from '../geometry/mesh-analysis';
import type { FinishRequest, FinishResponse } from '../workers/finish-worker';
import { MeshFinisher, type FinishWorkerLike } from './mesh-finisher';

class FakeWorker implements FinishWorkerLike {
  onmessage: ((event: { data: FinishResponse }) => void) | null = null;
  onerror: ((event: { preventDefault?: () => void }) => void) | null = null;
  requests: FinishRequest[] = [];
  terminated = false;
  postMessage(message: FinishRequest, transfer: Transferable[]): void { this.requests.push(structuredClone(message, { transfer })); }
  terminate(): void { this.terminated = true; }
  finish(index: number, volumeMm3 = 1): void {
    const { id, positions } = this.requests[index];
    this.onmessage?.({ data: { type: 'finished', id, positions, vertexNormals: new Float32Array(positions.length), volumeMm3 } });
  }
  count(index: number, voids: number): void {
    this.onmessage?.({ data: { type: 'topology', id: this.requests[index].id, topology: { closed: true, bodies: 1, voids } } });
  }
}

function setup() {
  const workers: FakeWorker[] = [];
  const finisher = new MeshFinisher(() => { workers.push(new FakeWorker()); return workers.at(-1)!; });
  return { finisher, workers };
}

const triangle = () => new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);

describe('mesh finisher', () => {
  it('answers each mesh with its own result, on one worker', async () => {
    const { finisher, workers } = setup();
    const first = finisher.finish(triangle(), 1);
    const second = finisher.finish(triangle(), 1);
    workers[0].finish(1, 20);
    workers[0].finish(0, 10);
    expect((await first).volumeMm3).toBe(10);
    expect((await second).volumeMm3).toBe(20);
    expect(workers).toHaveLength(1);
  });

  it('reports pieces and voids to the mesh they belong to, and forgets replaced ones', () => {
    const { finisher, workers } = setup();
    const reports: string[] = [];
    const count = (name: string) => ({ when: 'when-idle' as const, report: ({ voids }: { voids: number }) => reports.push(`${name} ${voids}`) });
    void finisher.finish(triangle(), 1, count('old'));
    void finisher.finish(triangle(), 1, count('new'));
    workers[0].count(1, 3);
    workers[0].count(0, 9);
    expect(reports).toEqual(['new 3']);
    expect(workers[0].requests.map((request) => request.topology)).toEqual(['when-idle', 'when-idle']);
  });

  it('fails what was waiting when the worker crashes, and starts another', async () => {
    const { finisher, workers } = setup();
    const lost = finisher.finish(triangle(), 1);
    workers[0].onerror?.({});
    await expect(lost).rejects.toThrow('could not be prepared');
    expect(workers[0].terminated).toBe(true);
    const next = finisher.finish(triangle(), 1);
    workers[1].finish(0);
    await expect(next).resolves.toMatchObject({ volumeMm3: 1 });
  });

  it('does the work itself where workers cannot start', async () => {
    const finisher = new MeshFinisher(() => { throw new Error('blocked'); });
    const cube = generateCubeMesh(10);
    const finished = await finisher.finish(cube.positions, cube.triCount);
    expect(finished.volumeMm3).toBeCloseTo(1000, 3);
    expect(finished.vertexNormals).toHaveLength(cube.positions.length);
  });
});
