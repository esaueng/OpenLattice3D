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
const FACET_KEYWORDS: ReadonlySet<string> = new Set(['normal', 'outer', 'loop', 'vertex', 'endloop', 'endfacet']);

/** Whether a word stands where a number is expected, including the ones that do not count as valid. */
function isNumberLike(word: string): boolean {
  return /^[-+]?(?:\.?\d|(?:nan|inf|infinity)$)/.test(word);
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

  const positionValues: number[] = [];
  const normalValues: number[] = [];

  /** Reads what has to follow `facet`, and throws at the first token that does not belong there. */
  const readFacet = (): { normal: Vec3; vertices: Vec3[] } => {
    requireToken('normal', 'after facet');
    const normal: Vec3 = [readNumber('normal x'), readNumber('normal y'), readNumber('normal z')];
    requireToken('outer', 'after facet normal');
    requireToken('loop', 'after outer');
    const vertices: Vec3[] = [];
    for (let vertex = 1; vertex <= 3; vertex++) {
      requireToken('vertex', `for vertex ${vertex}`);
      vertices.push([readNumber(`vertex ${vertex} x`), readNumber(`vertex ${vertex} y`), readNumber(`vertex ${vertex} z`)]);
    }
    requireToken('endloop', 'after three vertices');
    requireToken('endfacet', 'after endloop');
    return { normal, vertices };
  };

  const addFacet = ({ normal, vertices }: { normal: Vec3; vertices: Vec3[] }, facetLine: number) => {
    // The position/normal arrays grow per facet, so enforce the triangle
    // budget during the scan instead of after unbounded growth.
    if (normalValues.length / 3 >= limits.maxTriangles) {
      throw new Error(
        `STL parse failed at line ${facetLine}: triangle count exceeds the supported limit of ${limits.maxTriangles}`
      );
    }
    normalValues.push(normal[0], normal[1], normal[2]);
    for (const vertex of vertices) positionValues.push(vertex[0], vertex[1], vertex[2]);
  };

  // The rest of a `solid` or `endsolid` line is a free-form name that may
  // contain any word, "facet" included, while a file without line breaks has
  // its facets there. A facet that can be read is geometry. One that cannot is
  // broken if a facet keyword and a number follow it, or "outer loop vertex",
  // unless `endsolid` shows that it is a name by repeating it.
  let solid: { name: { offset: number; end: number }; doubt: unknown } | null = null;

  const at = (position: { offset: number; line: number }) => ({ offset, line } = position);

  /**
   * Looks at the words after a `facet` that cannot be read, up to the next
   * facet or the end of the solid. 'broken' is a facet for certain, 'doubtful'
   * may still be a name. Consumes nothing, and keeps no words: a malformed file
   * can hold millions of them.
   */
  const judgeFacet = (nameLine: number, opensSolid: boolean): 'broken' | 'doubtful' | 'name' => {
    const start = { offset, line };
    let keyword = false;
    let number = false;
    let coordinate = false;
    let loopStart = false;
    // Whether the lines below the name add to it. In a sound file they start with `facet`.
    let goesOnBelow = false;
    let previous = '';
    let beforePrevious = '';
    let token = nextToken();
    for (; token; token = nextToken()) {
      const word = token.value.toLowerCase();
      if (word === 'facet' || word === 'endsolid' || word === 'solid') break;
      const below = token.line !== nameLine;
      if (FACET_KEYWORDS.has(word)) {
        keyword = true;
        loopStart ||= beforePrevious === 'outer' && previous === 'loop' && word === 'vertex';
        goesOnBelow ||= below;
      } else if (isNumberLike(word)) {
        number = true;
        coordinate ||= previous === 'vertex';
        goesOnBelow ||= below && keyword;
      }
      beforePrevious = previous;
      previous = word;
    }
    at(start);
    if (goesOnBelow || (opensSolid && keyword && token === null)) return 'broken';
    // Nothing is expected after `endsolid`, so only coordinates speak against a name there.
    if (!opensSolid) return coordinate || loopStart ? 'doubtful' : 'name';
    return loopStart || (keyword && number) ? 'doubtful' : 'name';
  };

  /**
   * Reads a name up to the end of its line or the first facet that can be read,
   * after `endsolid` also up to the next solid. `doubt` is the error of a facet
   * in it that may be broken.
   */
  const readName = (nameLine: number, opensSolid: boolean) => {
    const name = { offset, end: offset };
    let doubt: unknown = null;
    for (;;) {
      const start = { offset, line };
      const token = nextToken();
      const word = token?.value.toLowerCase();
      if (!token || token.line !== nameLine || (word === 'solid' && !opensSolid)) {
        at(start);
        return { name, doubt };
      }
      if (word === 'facet') {
        const afterFacet = { offset, line };
        let facet: ReturnType<typeof readFacet> | null = null;
        try {
          facet = readFacet();
        } catch (error) {
          at(afterFacet);
          const verdict = judgeFacet(nameLine, opensSolid);
          if (verdict === 'broken') throw doubt ?? error;
          if (verdict === 'doubtful') doubt ??= error;
        }
        if (facet) {
          addFacet(facet, token.line);
          return { name, doubt };
        }
      }
      name.end = offset;
    }
  };

  /** Whether the words that follow on this line repeat the name. Consumes them if so. */
  const repeatsName = (name: { offset: number; end: number }, nameLine: number): boolean => {
    const start = { offset, line };
    let read = name.offset;
    for (;;) {
      const here = { offset, line };
      at({ offset: read, line: 0 });
      const expected = nextToken();
      read = offset;
      at(here);
      if (!expected || read > name.end) return true;
      const token = nextToken();
      if (token?.line === nameLine && token.value === expected.value) continue;
      at(start);
      return false;
    }
  };

  const closeSolid = (nameRepeated: boolean) => {
    if (solid?.doubt && !nameRepeated) throw solid.doubt;
    solid = null;
  };

  let token: { value: string; line: number } | null;
  while ((token = nextToken()) !== null) {
    const keyword = token.value.toLowerCase();
    // A file may hold several solids, so `endsolid` does not end the scan.
    if (keyword === 'solid') {
      closeSolid(false);
      solid = readName(token.line, true);
    } else if (keyword === 'endsolid') {
      closeSolid(solid !== null && repeatsName(solid.name, token.line));
      const { doubt } = readName(token.line, false);
      if (doubt) throw doubt;
    } else if (keyword === 'facet') {
      addFacet(readFacet(), token.line);
    }
  }
  closeSolid(false);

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
