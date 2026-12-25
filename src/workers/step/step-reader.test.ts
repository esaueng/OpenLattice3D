import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeMesh, computeSignedVolume } from '../../geometry/mesh-analysis';
import { DEFAULT_IMPORT_LIMITS } from '../../geometry/mesh-limits';
import { failureCause } from '../../utils/failure-cause';
import { RemusIo } from './remus/remus_wasm_io_bg.js';
import { hasStepSignature, readStep, STEP_TOLERANCE_MM } from './step-reader';
import { assemblyInInches, boredPlate, copiedTranslator, edited, serveTranslator } from './__tests__/step-files';

const size = (positions: Float32Array) => {
  const { min, max } = analyzeMesh({ positions, normals: new Float32Array(positions.length / 3), triCount: positions.length / 9 }).boundingBox;
  return max.map((value, axis) => Number((value - min[axis]).toFixed(4)));
};

describe('STEP reader', () => {
  beforeEach(() => { serveTranslator(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  // First: the reader is loaded once per worker, so later tests no longer fetch it.
  it('says when it cannot be loaded, and loads on the next try', async () => {
    vi.stubGlobal('fetch', async () => new Response('gone', { status: 404 }));
    await expect(readStep(boredPlate())).rejects.toThrow(/could not be loaded.*reload the page/);
    // A stale asset address can answer with the app's page instead.
    vi.stubGlobal('fetch', async () => new Response('<!doctype html>'));
    await expect(readStep(boredPlate())).rejects.toThrow(/could not be loaded/);
    const serve = serveTranslator();
    expect((await readStep(boredPlate())).bodies).toBe(1);
    expect((await readStep(boredPlate())).bodies).toBe(1);
    expect(serve).toHaveBeenCalledOnce();
  });

  it('ships the translator as Remus published it', async () => {
    const { commit, recorded, actual } = await copiedTranslator();
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(recorded)).toContain('remus_wasm_io_bg.wasm');
    expect(actual).toEqual(recorded);
  });

  it('makes a closed mesh of a CAD part, within the tolerance of its curved faces', async () => {
    const { mesh, bodies, hasSurfaces } = await readStep(boredPlate());
    expect({ bodies, hasSurfaces }).toEqual({ bodies: 1, hasSurfaces: false });
    expect(size(mesh.positions)).toEqual([40, 24, 10]);
    expect(analyzeMesh(mesh)).toMatchObject({ isWatertight: true, isManifold: true });
    // The bore's facets are chords of a 5 mm circle: they may only cut into it by the tolerance.
    const exact = 40 * 24 * 10 - Math.PI * 25 * 10;
    const volume = computeSignedVolume(mesh);
    expect(volume).toBeGreaterThan(exact);
    expect(volume - exact).toBeLessThan(2 * Math.PI * 5 * 10 * STEP_TOLERANCE_MM);
  });

  it('places the bodies of an assembly and converts inches to millimetres', async () => {
    const { mesh, bodies } = await readStep(assemblyInInches());
    expect(bodies).toBe(5);
    expect(size(mesh.positions)).toEqual([48, 38, 17]);
    expect(analyzeMesh(mesh).isWatertight).toBe(true);
  });

  it('gives the same triangles every time', async () => {
    const [first, second] = [await readStep(assemblyInInches()), await readStep(assemblyInInches())];
    expect(second.mesh.positions).toEqual(first.mesh.positions);
  });

  it('refuses a file without a length unit instead of guessing millimetres', async () => {
    const unitless = edited(boredPlate(), (text) => text.replaceAll('LENGTH_UNIT', 'OTHER_UNIT'));
    await expect(readStep(unitless)).rejects.toThrow(/could not be read \(.*length unit is unknown\)/);
  });

  it('tells surfaces from solids', async () => {
    const surface = "#201 = SHELL_BASED_SURFACE_MODEL('', (#200));";
    const solid = "#201 = MANIFOLD_SOLID_BREP('', #200);";
    const onlySurfaces = edited(boredPlate(), (text) => text.replace(solid, surface)
      .replace('ADVANCED_BREP_SHAPE_REPRESENTATION', 'MANIFOLD_SURFACE_SHAPE_REPRESENTATION'));
    await expect(readStep(onlySurfaces)).rejects.toThrow('It holds surfaces but no solid body.');
    const both = edited(boredPlate(), (text) => text.replace(solid, `${solid}\n${surface.replace('#201', '#9001')}`));
    expect(await readStep(both)).toMatchObject({ bodies: 1, hasSurfaces: true });
    const neither = edited(boredPlate(), () => 'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n');
    await expect(readStep(neither)).rejects.toThrow('It holds no solid body.');
  });

  it('reads files whose names are in an older encoding', async () => {
    const text = new TextDecoder().decode(boredPlate()).replaceAll('brepkit_solid', 'Geh\u00e4use');
    const latin1 = Uint8Array.from(text, (letter) => letter.charCodeAt(0));
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(latin1)).toThrow();
    expect((await readStep(latin1)).bodies).toBe(1);
  });

  it('stops at the import limits', async () => {
    const limited = (limits: Partial<typeof DEFAULT_IMPORT_LIMITS>) => readStep(boredPlate(), { ...DEFAULT_IMPORT_LIMITS, ...limits });
    await expect(limited({ maxStepBytes: 100 })).rejects.toThrow('import limit');
    await expect(limited({ maxStepEntities: 10 })).rejects.toThrow('import limit');
    await expect(limited({ maxTriangles: 20 })).rejects.toThrow(/needs \d+ triangles, exceeding the 20 triangle import limit/);
  });

  it('explains a damaged file, and a reader that crashes on one', async () => {
    await expect(readStep(boredPlate().slice(0, 5000))).rejects.toThrow(/could not be read \(.*\)\. Try exporting it again/);
    vi.spyOn(RemusIo.prototype, 'exportStl').mockImplementation(() => { throw new WebAssembly.RuntimeError('unreachable'); });
    const crash = await readStep(boredPlate()).catch((error: unknown) => error);
    expect(String(crash)).toContain('The STEP reader stopped on this file');
    expect(failureCause(crash)).toBe('worker');
  });

  it('recognizes STEP by its first word', async () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(hasStepSignature(boredPlate())).toBe(true);
    expect(hasStepSignature(encode('\ufeff\r\n ISO-10303-21;\n'))).toBe(true);
    for (const text of ['', '   ', 'ISO-10303', 'solid ISO-10303-21', 'ISO-10303-28']) expect(hasStepSignature(encode(text)), text).toBe(false);
    await expect(readStep(encode('solid cube'))).rejects.toThrow('This is not a STEP file');
  });
});
