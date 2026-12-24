import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { exportBinarySTL, parseSTL } from './stl-parser';
import { DEFAULT_IMPORT_LIMITS, MAX_MESH_TRIANGLES, MAX_STL_FILE_BYTES, type ImportLimits } from './mesh-limits';

function makeBinarySTL(triangles: number[][][], declaredCount?: number): ArrayBuffer {
  const triCount = triangles.length;
  const buffer = new ArrayBuffer(84 + triCount * 50);
  const view = new DataView(buffer);
  view.setUint32(80, declaredCount ?? triCount, true);
  for (let i = 0; i < triCount; i++) {
    const offset = 84 + i * 50;
    for (let v = 0; v < 3; v++) {
      const vert = triangles[i][v];
      view.setFloat32(offset + 12 + v * 12, vert[0], true);
      view.setFloat32(offset + 12 + v * 12 + 4, vert[1], true);
      view.setFloat32(offset + 12 + v * 12 + 8, vert[2], true);
    }
  }
  return buffer;
}

const UNIT_TRI = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];

describe('parseSTL binary', () => {
  it('parses a single-triangle binary STL', () => {
    const mesh = parseSTL(makeBinarySTL([UNIT_TRI]));
    expect(mesh.triCount).toBe(1);
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  it('rejects files smaller than the binary header', () => {
    expect(() => parseSTL(new ArrayBuffer(10))).toThrow(/too small/);
  });

  it('rejects truncated binary files with an oversized declared count', () => {
    // Declares 1,000,000 triangles but contains one: must throw, not allocate.
    expect(() => parseSTL(makeBinarySTL([UNIT_TRI], 1_000_000))).toThrow(/declares 1000000 triangles/);
  });

  it('rejects binary files declaring zero triangles', () => {
    expect(() => parseSTL(makeBinarySTL([], 0))).toThrow(/no triangles/);
  });

  it('rejects binary meshes with unreasonable coordinates', () => {
    expect(() => parseSTL(makeBinarySTL([[[0, 0, 0], [1e20, 0, 0], [0, 1, 0]]]))).toThrow(/coordinate/);
  });

  it('parses a binary STL whose header begins with "solid"', () => {
    const buffer = makeBinarySTL([UNIT_TRI]);
    new Uint8Array(buffer, 0, 5).set(new TextEncoder().encode('solid'));
    const mesh = parseSTL(buffer);
    expect(mesh.triCount).toBe(1);
  });
});

describe('parseSTL import limits', () => {
  // Small budgets keep the boundary cases fast; the defaults have their own
  // oversized-declaration and byte-cap coverage below.
  const tinyLimits: ImportLimits = { ...DEFAULT_IMPORT_LIMITS, maxStlBytes: 1024, maxTriangles: 2, maxEmbeddedStlBytes: 1024, maxProjectBytes: 1024 };

  it('accepts a binary file at the byte budget and rejects one byte over', () => {
    const buffer = makeBinarySTL([UNIT_TRI]);
    expect(buffer.byteLength).toBe(134);
    const atBudget: ImportLimits = { ...tinyLimits, maxStlBytes: 134 };
    expect(parseSTL(buffer, atBudget).triCount).toBe(1);
    expect(() => parseSTL(buffer, { ...tinyLimits, maxStlBytes: 133 })).toThrow(/134 B, exceeding the 133 B import limit/);
  });

  it('rejects a file over the default byte budget before scanning it', () => {
    expect(() => parseSTL(new ArrayBuffer(MAX_STL_FILE_BYTES + 1))).toThrow(/exceeding the 128 MiB import limit/);
  });

  it('accepts a binary file at the triangle budget and rejects one triangle over', () => {
    const buffer = makeBinarySTL([UNIT_TRI, UNIT_TRI], 2);
    expect(parseSTL(buffer, tinyLimits).triCount).toBe(2);
    expect(() => parseSTL(buffer, { ...tinyLimits, maxTriangles: 1 })).toThrow(/declares 2 triangles, exceeding the supported limit of 1/);
  });

  it('rejects oversized declarations before sizing allocations, even with ample file bytes', () => {
    // Declared count above the default cap with a matching (sparse) byte
    // length must hit the triangle limit, not allocation or the byte check.
    expect(() => parseSTL(makeBinarySTL([UNIT_TRI], MAX_MESH_TRIANGLES + 1), tinyLimits))
      .toThrow(/declares 5000001 triangles, exceeding the supported limit of 2/);
    expect(() => parseSTL(makeBinarySTL([UNIT_TRI], MAX_MESH_TRIANGLES + 1)))
      .toThrow(/exceeding the supported limit of 5000000/);
  });

  it('stops ASCII parsing at the facet budget instead of growing unbounded arrays', () => {
    const facet = 'facet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\n';
    const ascii = `solid t\n${facet}${facet}${facet}endsolid t`;
    const buffer = new TextEncoder().encode(ascii).buffer as ArrayBuffer;
    expect(() => parseSTL(buffer, tinyLimits)).toThrow(/triangle count exceeds the supported limit of 2/);
    const twoFacets = `solid t\n${facet}${facet}endsolid t`;
    const okBuffer = new TextEncoder().encode(twoFacets).buffer as ArrayBuffer;
    expect(parseSTL(okBuffer, tinyLimits).triCount).toBe(2);
  });

  it('keeps the documented default budgets coherent', () => {
    expect(DEFAULT_IMPORT_LIMITS.maxStlBytes).toBe(MAX_STL_FILE_BYTES);
    expect(DEFAULT_IMPORT_LIMITS.maxTriangles).toBe(MAX_MESH_TRIANGLES);
  });

  it('rejects ASCII input above the default byte budget before decoding text', () => {
    // A >128 MiB ASCII document never reaches the facet loop: the entry byte
    // cap fires first, so oversized text is neither decoded nor scanned.
    const buffer = new ArrayBuffer(MAX_STL_FILE_BYTES + 1);
    new Uint8Array(buffer, 0, 5).set(new TextEncoder().encode('solid'));
    expect(() => parseSTL(buffer)).toThrow(/exceeding the 128 MiB import limit/);
  });
});

describe('parseSTL ascii', () => {
  const ascii = `solid test
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 1 0 0
      vertex 0 1 0
    endloop
  endfacet
endsolid test`;

  const facetAt = (x: number) => `facet normal 0 0 1\nouter loop\nvertex ${x} 0 0\nvertex ${x + 1} 0 0\nvertex ${x} 1 0\nendloop\nendfacet\n`;
  const parseText = (text: string) => parseSTL(new TextEncoder().encode(text).buffer as ArrayBuffer);

  it('reads every solid in a multi-solid file', () => {
    const mesh = parseText(`solid base\n${facetAt(0)}${facetAt(2)}endsolid base\nsolid lid\n${facetAt(4)}endsolid lid\n\nsolid\n${facetAt(6)}endsolid\n`);
    expect(mesh.triCount).toBe(4);
    expect([0, 1, 2, 3].map((i) => mesh.positions[i * 9])).toEqual([0, 2, 4, 6]);
  });

  it('does not mistake the word facet in a solid name for geometry', () => {
    const mesh = parseText(`solid facet plate\n${facetAt(0)}endsolid facet plate\nsolid outer facet\n${facetAt(2)}endsolid outer facet`);
    expect(mesh.triCount).toBe(2);
  });

  it('reads "facet normal" in a name as part of the name', () => {
    const mesh = parseText(`solid facet normal plate\n${facetAt(0)}endsolid plate facet normal model\nsolid b\n${facetAt(2)}endsolid b facet normal`);
    expect([0, 1].map((i) => mesh.positions[i * 9])).toEqual([0, 2]);
    expect(mesh.triCount).toBe(2);
  });

  it.each([
    'plate facet normal model', 'B facet normal 2024', 'B facet normal 0 0 1', 'facet facet normal 1 facet', 'outer facet normal loop',
    'panel facet normal exterior outer loop', 'facet normal 0 0 1 outer loop', 'facet outer loop endfacet',
    'mesh facet vertex 12 34', 'facet normal 0 0 1 outer loop vertex 1 2 3', 'solid facet normal 0 0 solid',
    'mesh endsolid facet normal 2 3', 'facet normal infill',
  ])('reads the name "%s" as a name', (name) => {
    const multiline = parseText(`solid ${name}\n${facetAt(0)}endsolid ${name}\nsolid ${name}\n${facetAt(2)}endsolid ${name}`);
    expect([0, 1].map((i) => multiline.positions[i * 9])).toEqual([0, 2]);
    expect(multiline.triCount).toBe(2);
  });

  it.each([
    ['facet normal NaN 0 1 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet', /invalid normal x/],
    ['facet normal 0 0 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet', /invalid normal z/],
    ['facet normal 0 0 1 outer vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet', /expected loop/],
    ['facet normal 0 0 1 outer loop vertex 0 0 0 vertex 1 0 0 endloop endfacet', /expected vertex/],
  ])('reports a malformed facet on the line that names its solid: %s', (broken, message) => {
    const oneLine = (text: string) => text.replace(/\n/g, ' ');
    const first = oneLine(`solid a\n${facetAt(0)}endsolid a`);
    // Alone in its solid, after a good facet, and split over lines after the name.
    expect(() => parseText(`${first} solid b ${broken} endsolid b`)).toThrow(message);
    expect(() => parseText(`${first} solid b ${oneLine(facetAt(2))}${broken} endsolid b`)).toThrow(message);
    expect(() => parseText(`${first}\nsolid b ${broken.replace(' outer', '\nouter')}\nendsolid b`)).toThrow(message);
  });

  it('reports a facet that breaks off before its vertices when nothing else is in its solid', () => {
    const first = `solid a\n${facetAt(0)}endsolid a\n`;
    for (const [broken, message] of [
      ['facet normal 0 0 1 outer', /expected loop/],
      ['facet normal 0 0 1 outer loop', /expected vertex/],
      ['facet normal x 0 1 outer loop', /invalid normal x/],
      ['facet normal outer loop vertex', /invalid normal x/],
      ['facet normal 0 0 1', /expected outer/],
    ] as const) {
      expect(() => parseText(`${first}solid B ${broken} endsolid B`)).toThrow(message);
      expect(() => parseText(`${first}solid B ${broken}\nendsolid B`)).toThrow(message);
      expect(() => parseText(`${first}solid B ${broken}\nsolid C\n${facetAt(2)}endsolid C`)).toThrow(message);
    }
    expect(() => parseText(`solid B facet normal 0 0 1 outer ${facetAt(0)}endsolid B`)).toThrow(/expected loop/);
  });

  it('reports a facet whose body stands on the lines below the name', () => {
    const first = `solid a\n${facetAt(0)}endsolid a\n`;
    const body = 'x 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\n';
    expect(() => parseText(`${first}solid B facet normal\n${body}endsolid B`)).toThrow(/line 11: invalid normal x/);
    // Repeating the words as the name does not make up for a facet without a start.
    expect(() => parseText(`${first}solid B facet normal\n${body}endsolid B facet normal`)).toThrow(/invalid normal x/);
  });

  it('reports a facet that lost its normal and its loop', () => {
    const broken = 'facet vertex 0 0 0 vertex 1 0 0 vertex 0 1 0';
    for (const more of ['', facetAt(4)]) {
      expect(() => parseText(`solid A\n${facetAt(0)}endsolid A\nsolid B ${broken}\n${more}endsolid B`)).toThrow(/line 10: expected normal after facet/);
    }
  });

  it('reports a broken facet that is followed by millions of words', () => {
    const text = `solid A\n${facetAt(0)}endsolid A\nsolid B facet normal 0 0 1 outer loop vertex 0 0 0\n${'x '.repeat(4_000_000)}\nendsolid B`;
    expect(() => parseText(text)).toThrow(/line 11: expected vertex for vertex 2, found x/);
  });

  it('reports a facet broken at any token, wherever the line of the name ends', () => {
    const tokens = facetAt(2).trim().split(/\s+/);
    const accepted = new Set<string>();
    let checked = 0;
    for (let at = 1; at < tokens.length; at++) {
      for (const broken of [tokens.slice(0, at), tokens.filter((_, i) => i !== at), tokens.map((word, i) => (i === at ? 'x' : word))]) {
        for (let wrap = 0; wrap <= broken.length; wrap++) {
          for (const more of ['', facetAt(4)]) {
            const facet = `${broken.slice(0, wrap).join(' ')}\n${broken.slice(wrap).join(' ')}`;
            const text = `solid a\n${facetAt(0)}endsolid a\nsolid B ${facet}\n${more}endsolid B\n`;
            for (const file of [text, text.replace(/\n/g, ' ')]) {
              checked++;
              try {
                parseText(file);
                accepted.add(broken.join(' '));
              } catch (error) {
                expect((error as Error).message).toMatch(/^STL parse failed at line \d+/);
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(4000);
    // Without a number nothing tells these from a name.
    expect([...accepted].sort()).toEqual(['facet', 'facet normal']);
  });

  it('separates a name from the facets that follow it on the same line', () => {
    const oneLine = (name: string) => `solid ${name} ${facetAt(0)}${facetAt(2)}endsolid ${name} solid b ${facetAt(4)}endsolid b`.replace(/\n/g, ' ');
    for (const name of ['facet', 'facet normal', 'B facet normal 2024', 'B facet normal 0 0 1', 'panel facet normal exterior outer loop']) {
      expect(parseText(oneLine(name)).triCount).toBe(3);
    }
  });

  it('rejects a single-line solid that is cut off inside its first facet', () => {
    const whole = `solid a ${facetAt(0)}endsolid a solid b ${facetAt(2)}endsolid b`.replace(/\n/g, ' ');
    expect(parseText(whole).triCount).toBe(2);
    const second = whole.lastIndexOf('facet normal');
    for (const cut of ['facet normal', 'facet normal 0 0', 'facet normal 0 0 1 outer', 'facet normal 0 0 1 outer loop vertex 2']) {
      expect(() => parseText(whole.slice(0, second + cut.length))).toThrow(/STL parse failed at line 1/);
    }
  });

  it('applies the triangle budget across solids and rejects a broken later solid', () => {
    const second = `solid a\n${facetAt(0)}${facetAt(1)}endsolid a\nsolid b\n${facetAt(2)}endsolid b`;
    expect(() => parseSTL(new TextEncoder().encode(second).buffer as ArrayBuffer, { ...DEFAULT_IMPORT_LIMITS, maxTriangles: 2 }))
      .toThrow(/triangle count exceeds/);
    expect(() => parseText(`solid a\n${facetAt(0)}endsolid a\nsolid b\nfacet normal 0 0 1\nouter loop\nvertex 0 0`)).toThrow(/STL parse failed at line/);
  });

  it('parses an ASCII STL', () => {
    const mesh = parseSTL(new TextEncoder().encode(ascii).buffer as ArrayBuffer);
    expect(mesh.triCount).toBe(1);
    expect(mesh.normals[2]).toBe(1);
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  it('parses an ASCII STL smaller than the 84-byte binary header', () => {
    const tiny = 'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid';
    const mesh = parseSTL(new TextEncoder().encode(tiny).buffer as ArrayBuffer);
    expect(mesh.triCount).toBe(1);
  });

  it('rejects a "solid"-prefixed file with no facets and no binary payload', () => {
    const empty = new TextEncoder().encode('solid nothing here endsolid').buffer as ArrayBuffer;
    expect(() => parseSTL(empty)).toThrow(/no facets/);
  });

  it('reports malformed facets with a useful location', () => {
    const malformed = `solid broken\nfacet normal 0 nope 1\nouter loop\nendsolid broken`;
    const buffer = new TextEncoder().encode(malformed).buffer as ArrayBuffer;
    expect(() => parseSTL(buffer)).toThrow(/line 2: invalid normal y/);
  });

  it('accepts arbitrary whitespace without a whole-file facet expression', () => {
    const compact = 'solid t facet normal 0 0 1 outer loop vertex 0 0 0 vertex 2 0 0 vertex 0 2 0 endloop endfacet endsolid t';
    const mesh = parseSTL(new TextEncoder().encode(compact).buffer as ArrayBuffer);
    expect(mesh.triCount).toBe(1);
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 2, 0, 0, 0, 2, 0]);
  });
});

describe('export round trip', () => {
  it('round-trips positions, normals, and triCount through binary export', () => {
    const positions = new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0, 1, 1, 1, 2, 1, 1, 1, 2, 1]);
    const normals = new Float32Array([0, 0, 1, 0, 0, -1]);
    const buffer = exportBinarySTL(positions, normals, 2);
    const mesh = parseSTL(buffer);
    expect(mesh.triCount).toBe(2);
    expect(Array.from(mesh.positions)).toEqual(Array.from(positions));
    expect(Array.from(mesh.normals)).toEqual(Array.from(normals));
  });

  it('accepts a bounded reproducibility header', () => {
    const buffer = exportBinarySTL(
      new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0]),
      new Float32Array([0, 0, 1]),
      1,
      'OpenLattice3D seed-v1:0x1234abcd',
    );
    const header = new TextDecoder().decode(new Uint8Array(buffer, 0, 80));
    expect(header).toContain('seed-v1:0x1234abcd');
  });

  it.each(['sphere-25mm.stl', 'cube-30mm.stl'])('round-trips the shipped %s asset', (assetName) => {
    const source = readFileSync(new URL(`../../public/assets/${assetName}`, import.meta.url));
    const sourceBuffer = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer;
    const parsed = parseSTL(sourceBuffer);
    const reparsed = parseSTL(exportBinarySTL(parsed.positions, parsed.normals, parsed.triCount));
    expect(reparsed.triCount).toBe(parsed.triCount);
    expect(reparsed.positions).toEqual(parsed.positions);
    expect(reparsed.normals).toEqual(parsed.normals);
  });
});
