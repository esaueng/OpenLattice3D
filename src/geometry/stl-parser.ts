// STL import/export: supports binary and ASCII STL
import type { Vec3 } from './vec3';
import {
  DEFAULT_IMPORT_LIMITS,
  formatByteCount,
  validateMeshPositions,
  type ImportLimits,
} from './mesh-limits';

export interface TriangleMesh {
  positions: Float32Array;  // flat xyz, 3 floats per vertex, 9 per triangle
  normals: Float32Array;    // per-face normal, 3 floats per triangle
  triCount: number;
}

const BINARY_HEADER_BYTES = 84;
const BINARY_TRIANGLE_BYTES = 50;

/** Parse binary or ASCII STL from ArrayBuffer.
 *  Throws on truncated, empty, oversized, or unrecognizable input. */
export function parseSTL(buffer: ArrayBuffer, limits: ImportLimits = DEFAULT_IMPORT_LIMITS): TriangleMesh {
  if (buffer.byteLength > limits.maxStlBytes) {
    throw new Error(
      `STL parse failed: file is ${formatByteCount(buffer.byteLength)}, exceeding the ${formatByteCount(limits.maxStlBytes)} import limit`
    );
  }
  const header = new Uint8Array(buffer, 0, Math.min(80, buffer.byteLength));
  const headerStr = String.fromCharCode(...header);

  if (headerStr.startsWith('solid')) {
    // Could be ASCII, or binary with a "solid" header - check expected binary size
    if (buffer.byteLength >= BINARY_HEADER_BYTES) {
      const view = new DataView(buffer);
      const triCount = view.getUint32(80, true);
      const expectedBinarySize = BINARY_HEADER_BYTES + triCount * BINARY_TRIANGLE_BYTES;
      if (Math.abs(expectedBinarySize - buffer.byteLength) <= 1) {
        return parseBinarySTL(buffer, limits);
      }
    }
    const ascii = parseASCIISTL(buffer, limits);
    if (ascii.triCount > 0) return ascii;
    if (buffer.byteLength >= BINARY_HEADER_BYTES) return parseBinarySTL(buffer, limits);
    throw new Error('STL parse failed: no facets found in ASCII STL');
  }
  return parseBinarySTL(buffer, limits);
}

function parseBinarySTL(buffer: ArrayBuffer, limits: ImportLimits): TriangleMesh {
  if (buffer.byteLength < BINARY_HEADER_BYTES) {
    throw new Error(`STL parse failed: file too small for binary STL (${buffer.byteLength} bytes)`);
  }
  const view = new DataView(buffer);
  const triCount = view.getUint32(80, true);
  if (triCount === 0) {
    throw new Error('STL parse failed: file contains no triangles');
  }
  // The declared count drives typed-array allocation below, so it is capped
  // before any allocation is sized from it. triCount * BINARY_TRIANGLE_BYTES
  // stays an exact integer in doubles for any uint32, so this also covers
  // multiplication overflow.
  if (triCount > limits.maxTriangles) {
    throw new Error(
      `STL parse failed: header declares ${triCount} triangles, exceeding the supported limit of ${limits.maxTriangles}`
    );
  }
  const requiredBytes = BINARY_HEADER_BYTES + triCount * BINARY_TRIANGLE_BYTES;
  if (requiredBytes > buffer.byteLength) {
    throw new Error(
      `STL parse failed: header declares ${triCount} triangles (${requiredBytes} bytes) but file is ${buffer.byteLength} bytes`
    );
  }
  const positions = new Float32Array(triCount * 9);
  const normals = new Float32Array(triCount * 3);

  for (let i = 0; i < triCount; i++) {
    const offset = BINARY_HEADER_BYTES + i * BINARY_TRIANGLE_BYTES;
    normals[i * 3]     = view.getFloat32(offset, true);
    normals[i * 3 + 1] = view.getFloat32(offset + 4, true);
    normals[i * 3 + 2] = view.getFloat32(offset + 8, true);
    for (let v = 0; v < 3; v++) {
      const vOff = offset + 12 + v * 12;
      positions[i * 9 + v * 3]     = view.getFloat32(vOff, true);
      positions[i * 9 + v * 3 + 1] = view.getFloat32(vOff + 4, true);
      positions[i * 9 + v * 3 + 2] = view.getFloat32(vOff + 8, true);
    }
  }
  validateMeshPositions(positions);
  return { positions, normals, triCount };
}

/** Keywords that only occur inside a facet. */
const FACET_BODY_WORDS: ReadonlySet<string> = new Set(['outer', 'loop', 'vertex', 'endloop', 'endfacet']);

/** Whether a word stands where a number is expected, including the ones that do not count as valid. */
function isNumberLike(word: string | undefined): boolean {
  return word !== undefined && /^[-+]?(?:\.?\d|nan|inf)/.test(word);
}

function parseASCIISTL(buffer: ArrayBuffer, limits: ImportLimits): TriangleMesh {
  const text = new TextDecoder().decode(buffer);
  let offset = 0;
  let line = 1;

  // A manual token scanner keeps parsing linear and avoids one backtracking
  // regular expression plus a second object representation of every facet.
  const nextToken = (): { value: string; line: number } | null => {
    while (offset < text.length) {
      const code = text.charCodeAt(offset);
      if (code === 10) line++;
      if (code > 32) break;
      offset++;
    }
    if (offset >= text.length) return null;
    const tokenLine = line;
    const start = offset;
    while (offset < text.length && text.charCodeAt(offset) > 32) offset++;
    return { value: text.slice(start, offset), line: tokenLine };
  };

  const requireToken = (expected: string, context: string) => {
    const token = nextToken();
    if (!token || token.value.toLowerCase() !== expected) {
      const actual = token?.value ?? 'end of file';
      throw new Error(`STL parse failed at line ${token?.line ?? line}: expected ${expected} ${context}, found ${actual}`);
    }
  };

  const readNumber = (context: string): number => {
    const token = nextToken();
    const value = token ? Number(token.value) : Number.NaN;
    if (!Number.isFinite(value)) {
      throw new Error(`STL parse failed at line ${token?.line ?? line}: invalid ${context}`);
    }
    return value;
  };

  /**
   * Whether the `facet` just read on a name line starts geometry instead of
   * being part of the name. Coordinates are never a name. Otherwise it depends
   * on where the facets of the solid are: when they follow, the rest of the
   * line is the name; when nothing else is in the solid, a facet that breaks
   * off here has to be reported and not skipped. Consumes nothing.
   */
  const startsGeometry = (openSolid: boolean): boolean => {
    const savedOffset = offset;
    const savedLine = line;
    // The words after `facet`, up to the next facet, the end of the solid or the end of the line.
    const words: string[] = [];
    let next: string | undefined;
    let sameLine = true;
    while (sameLine) {
      const token = nextToken();
      next = token?.value.toLowerCase();
      sameLine = token?.line === savedLine;
      if (next === undefined || next === 'facet' || next === 'endsolid' || (next === 'solid' && !openSolid)) break;
      if (sameLine) words.push(next);
    }
    offset = savedOffset;
    line = savedLine;

    const coordinates = words.some((word, index) => word === 'vertex' && (
      (words[index - 2] === 'outer' && words[index - 1] === 'loop')
      || (isNumberLike(words[index + 1]) && isNumberLike(words[index + 2]))
    ));
    if (coordinates || !openSolid) return coordinates;
    const normal = words[0] === 'normal';
    const loop = words.some((word) => FACET_BODY_WORDS.has(word));
    // Cut off in the middle of a facet.
    if (next === undefined) return normal;
    const normalWithNumbers = normal && words.slice(1, 4).some(isNumberLike);
    if (next === 'facet') return sameLine && normalWithNumbers && loop;
    if (next === 'endsolid' || next === 'solid') return normalWithNumbers && (loop || words.slice(1, 4).every(isNumberLike));
    // The facet goes on in the next line.
    return FACET_BODY_WORDS.has(next) || (normal && isNumberLike(next)) || (words.length === 0 && next === 'normal');
  };

  const positionValues: number[] = [];
  const normalValues: number[] = [];
  let facetCount = 0;
  // Line of the last `solid`/`endsolid`: the rest of it is a free-form name,
  // which may itself contain "facet" or "facet normal".
  let nameLine = 0;
  let openSolid = false;
  let token: { value: string; line: number } | null;
  while ((token = nextToken()) !== null) {
    const keyword = token.value.toLowerCase();
    // A file may hold several solids, so `endsolid` does not end the scan.
    if (keyword === 'solid' || keyword === 'endsolid') {
      nameLine = token.line;
      openSolid = keyword === 'solid';
      continue;
    }
    if (keyword !== 'facet') continue;
    if (token.line === nameLine && !startsGeometry(openSolid)) continue;
    // Geometry ends the name, so every later facet of this solid is parsed strictly.
    nameLine = 0;

    // The position/normal arrays grow per facet, so enforce the triangle
    // budget during the scan instead of after unbounded growth.
    facetCount++;
    if (facetCount > limits.maxTriangles) {
      throw new Error(
        `STL parse failed at line ${token.line}: triangle count exceeds the supported limit of ${limits.maxTriangles}`
      );
    }

    requireToken('normal', 'after facet');
    const normal: Vec3 = [readNumber('normal x'), readNumber('normal y'), readNumber('normal z')];
    requireToken('outer', 'after facet normal');
    requireToken('loop', 'after outer');
    const vertices: [Vec3, Vec3, Vec3] = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (let vertexIndex = 0; vertexIndex < 3; vertexIndex++) {
      requireToken('vertex', `for vertex ${vertexIndex + 1}`);
      vertices[vertexIndex] = [
        readNumber(`vertex ${vertexIndex + 1} x`),
        readNumber(`vertex ${vertexIndex + 1} y`),
        readNumber(`vertex ${vertexIndex + 1} z`),
      ];
    }
    requireToken('endloop', 'after three vertices');
    requireToken('endfacet', 'after endloop');
    normalValues.push(normal[0], normal[1], normal[2]);
    for (const vertex of vertices) positionValues.push(vertex[0], vertex[1], vertex[2]);
  }

  const triCount = normalValues.length / 3;
  const positions = Float32Array.from(positionValues);
  validateMeshPositions(positions);
  return {
    positions,
    normals: Float32Array.from(normalValues),
    triCount,
  };
}

/** Export binary STL from flat position + normal arrays */
export function exportBinarySTL(
  positions: Float32Array,
  normals: Float32Array,
  triCount: number,
  header = 'OpenLattice3D Export',
): ArrayBuffer {
  const bufSize = BINARY_HEADER_BYTES + triCount * BINARY_TRIANGLE_BYTES;
  const buffer = new ArrayBuffer(bufSize);
  const view = new DataView(buffer);
  // header - 80 bytes
  const headerBytes = new TextEncoder().encode(header).subarray(0, 80);
  new Uint8Array(buffer, 0, headerBytes.length).set(headerBytes);
  view.setUint32(80, triCount, true);

  for (let i = 0; i < triCount; i++) {
    const offset = BINARY_HEADER_BYTES + i * BINARY_TRIANGLE_BYTES;
    view.setFloat32(offset, normals[i * 3], true);
    view.setFloat32(offset + 4, normals[i * 3 + 1], true);
    view.setFloat32(offset + 8, normals[i * 3 + 2], true);
    for (let v = 0; v < 3; v++) {
      const vOff = offset + 12 + v * 12;
      view.setFloat32(vOff, positions[i * 9 + v * 3], true);
      view.setFloat32(vOff + 4, positions[i * 9 + v * 3 + 1], true);
      view.setFloat32(vOff + 8, positions[i * 9 + v * 3 + 2], true);
    }
    view.setUint16(offset + 48, 0, true); // attribute byte count
  }
  return buffer;
}
