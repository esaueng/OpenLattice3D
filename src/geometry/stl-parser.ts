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

/** Keywords that only occur inside a facet, apart from `vertex`. */
const FACET_WORDS: ReadonlySet<string> = new Set(['outer', 'loop', 'endloop', 'endfacet']);

/** Whether a word stands where a number is expected, including the ones that do not count as valid. */
function isNumberLike(word: string | undefined): boolean {
  return word !== undefined && /^[-+]?(?:\.?\d|nan|inf)/.test(word);
}

/**
 * How much the words after an unreadable `facet` on a name line look like a
 * broken facet: 3 is a facet, 2 is one unless `endsolid` repeats the words as
 * the name, 1 is one only if the solid also has no other facets, 0 is a name.
 * `below` holds the words on later lines, up to the next facet or the end of
 * the solid.
 */
function facetLikeness(words: string[], below: string[], cutOff: boolean): number {
  const all = [...words, ...below];
  const normal = all[0] === 'normal';
  const hasCoordinates = (list: string[]) => list.some((word, index) => word === 'vertex' && isNumberLike(list[index + 1]));
  // Between a name line and the first facet there is nothing in a sound file.
  const goesOnBelow = below.length > 0 && (
    FACET_WORDS.has(below[0]) || below[0] === 'vertex' || hasCoordinates(below)
    || (normal && words.length < 4 && (words.length === 0 || all.slice(1, 4).some(isNumberLike)))
  );
  if (goesOnBelow || (cutOff && normal)) return 3;
  const facetWord = words.some((word) => FACET_WORDS.has(word));
  if (hasCoordinates(words) && (normal || facetWord)) return 2;
  const numbers = normal ? words.slice(1, 4).filter(isNumberLike).length : 0;
  if (numbers > 1 || (numbers === 1 && facetWord)) return 2;
  return numbers;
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
  // either broken or part of the name, which `endsolid` settles by repeating it.
  let solid: { name: string[]; firstFacet: number; suspect: { error: Error; likeness: number } | null } | null = null;

  /** Reads a name up to the end of its line, the next solid or the first facet that can be read. */
  const readName = (nameLine: number, opensSolid: boolean) => {
    const name: string[] = [];
    let suspect: { error: Error; likeness: number } | null = null;
    // Reads on to the next word that can end a name or a facet.
    const isBoundary = (token: { value: string; line: number }) => {
      const word = token.value.toLowerCase();
      // "solid" may be a word of the name of a solid.
      return word === 'endsolid' || (word === 'solid' && !(opensSolid && token.line === nameLine));
    };
    for (;;) {
      const start = { offset, line };
      const token = nextToken();
      if (!token || token.line !== nameLine || isBoundary(token)) {
        ({ offset, line } = start);
        return { name, suspect };
      }
      name.push(token.value);
      if (token.value.toLowerCase() !== 'facet') continue;

      const afterFacet = { offset, line };
      let facet: ReturnType<typeof readFacet>;
      try {
        facet = readFacet();
      } catch (error) {
        ({ offset, line } = afterFacet);
        const words: string[] = [];
        const below: string[] = [];
        let next = nextToken();
        while (next && !isBoundary(next) && next.value.toLowerCase() !== 'facet') {
          (next.line === nameLine ? words : below).push(next.value.toLowerCase());
          next = nextToken();
        }
        ({ offset, line } = afterFacet);
        const likeness = facetLikeness(words, below, opensSolid && next === null);
        if (likeness > (suspect?.likeness ?? 0)) suspect = { error: error as Error, likeness };
        continue;
      }
      name.pop();
      addFacet(facet, token.line);
      return { name, suspect };
    }
  };

  /** Whether the words that follow repeat the name. Consumes them if so. */
  const repeatsName = (name: string[], nameLine: number): boolean => {
    const start = { offset, line };
    for (const word of name) {
      const token = nextToken();
      if (token?.line === nameLine && token.value === word) continue;
      ({ offset, line } = start);
      return false;
    }
    return true;
  };

  const closeSolid = (nameRepeated: boolean) => {
    if (solid?.suspect) {
      const needed = nameRepeated ? 3 : normalValues.length > solid.firstFacet ? 2 : 1;
      if (solid.suspect.likeness >= needed) throw solid.suspect.error;
    }
    solid = null;
  };

  let token: { value: string; line: number } | null;
  while ((token = nextToken()) !== null) {
    const keyword = token.value.toLowerCase();
    // A file may hold several solids, so `endsolid` does not end the scan.
    if (keyword === 'solid') {
      closeSolid(false);
      const firstFacet = normalValues.length;
      solid = { ...readName(token.line, true), firstFacet };
    } else if (keyword === 'endsolid') {
      closeSolid(solid !== null && repeatsName(solid.name, token.line));
      const { suspect } = readName(token.line, false);
      if (suspect && suspect.likeness > 1) throw suspect.error;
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
