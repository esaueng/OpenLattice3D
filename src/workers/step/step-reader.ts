// Turns a STEP part into triangles with the Remus file translator (remus/, copied
// by scripts/update-remus.mjs). It runs in the import worker, on this device, and
// its 5.5 MB of WebAssembly is fetched only once a STEP file is opened.
import { assertFileSizeWithinBudget, DEFAULT_IMPORT_LIMITS, type ImportLimits } from '../../geometry/mesh-limits';
import { parseSTL, type TriangleMesh } from '../../geometry/stl-parser';
import { DiagnosedError } from '../../utils/failure-cause';
import { limitMemory } from './limit-memory';
import * as remus from './remus/remus_wasm_io_bg.js';

/**
 * How far a triangle may stray from the curved CAD surface it stands for, in mm.
 * Well under what a printer resolves and what the finest lattice detail samples.
 */
export const STEP_TOLERANCE_MM = 0.02;

/**
 * Every part is meshed this much more coarsely first. Triangles grow no faster
 * than the tolerance shrinks (8 times measured 8 to 9 times as many), so that
 * tells whether the fine mesh fits the triangle limit before it is made.
 */
const ROUGH_TOLERANCE_MM = 8 * STEP_TOLERANCE_MM;
const FINE_GROWTH = 10;

/**
 * The most memory the reader may take, whatever a file asks of it: 1 GiB. The
 * largest file allowed needs less to be read, and a mesh at the triangle limit
 * about 600 MiB. Past it the reader stops, and so does only this import.
 */
export const READER_MEMORY_PAGES = 1024 * 16;

const SIGNATURE = 'ISO-10303-21';
const OTHER_FORMATS = 'Try exporting it again, or export an STL or 3MF instead.';

export interface StepPart {
  mesh: TriangleMesh;
  /** Solid bodies in the file, each placed where its assembly puts it. */
  bodies: number;
  /** How closely the triangles follow the CAD surfaces: coarser for a very large or detailed part. */
  toleranceMm: number;
  /** The file also holds surfaces that enclose nothing; they are left out. */
  hasSurfaces: boolean;
}

/** Whether the content is a STEP file: its first word, after any byte-order mark or blank lines. */
export function hasStepSignature(bytes: Uint8Array): boolean {
  let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (bytes[start] === 0x20 || (bytes[start] >= 0x09 && bytes[start] <= 0x0d)) start++;
  for (let i = 0; i < SIGNATURE.length; i++) {
    if (bytes[start + i] !== SIGNATURE.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * The reader takes UTF-8 only. Older programs write accented part names in a
 * Windows code page; those names are not used, so any reading of them will do.
 */
function decode(bytes: Uint8Array): { text: string; utf8: Uint8Array } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), utf8: bytes };
  } catch {
    const text = new TextDecoder('windows-1252').decode(bytes);
    return { text, utf8: new TextEncoder().encode(text) };
  }
}

// One instance per worker, and one worker per import: a crashed instance is never used again.
let translator: Promise<remus.RemusIo> | null = null;

function loadTranslator(): Promise<remus.RemusIo> {
  translator ??= (async () => {
    const response = await fetch(new URL('./remus/remus_wasm_io_bg.wasm', import.meta.url));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const binary = limitMemory(new Uint8Array(await response.arrayBuffer()), READER_MEMORY_PAGES);
    const { instance: { exports } } = await WebAssembly.instantiate(binary, { './remus_wasm_io_bg.js': remus });
    remus.__wbg_set_wasm(exports);
    (exports.__wbindgen_start as () => void)();
    return new remus.RemusIo();
  })().catch((cause: unknown) => {
    translator = null;
    throw new Error('The STEP reader could not be loaded. Check your connection, then reload the page and try again.', { cause });
  });
  return translator;
}

/** Run one translator call, with its refusals in words that say what to do next. */
function attempt<T>(call: () => T): T {
  try {
    return call();
  } catch (cause) {
    if (cause instanceof WebAssembly.RuntimeError) {
      throw new DiagnosedError(`The STEP reader stopped on this file, which may be too large or damaged. ${OTHER_FORMATS}`, 'worker');
    }
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Its STEP data could not be read (${reason}). ${OTHER_FORMATS}`, { cause });
  }
}

/** Whether the file has a surface model, as opposed to those words in a name or a comment. */
function holdsSurfaces(text: string): boolean {
  const entity = 'SHELL_BASED_SURFACE_MODEL';
  if (!text.includes(entity)) return false;
  for (const [token] of text.matchAll(/'[^']*'|\/\*[^]*?\*\/|\bSHELL_BASED_SURFACE_MODEL\s*\(/g)) {
    if (token.startsWith(entity)) return true;
  }
  return false;
}

const triangleCount = (binaryStl: Uint8Array) => (binaryStl.byteLength - 84) / 50;

/**
 * Read every solid body of a STEP file into one mesh. The reader converts the
 * file's own length unit to millimetres and refuses a file that names none.
 */
export async function readStep(bytes: Uint8Array, limits: ImportLimits = DEFAULT_IMPORT_LIMITS): Promise<StepPart> {
  if (!hasStepSignature(bytes)) throw new Error(`This is not a STEP file: it does not start with ${SIGNATURE}.`);
  assertFileSizeWithinBudget(bytes.byteLength, limits.maxStepBytes, 'STEP data');
  const reader = await loadTranslator();
  const { text, utf8 } = decode(bytes);
  // No byte limit here: re-encoding may add to a size that has passed the check above.
  const solids = attempt(() => reader.importStepStructure(utf8, undefined, limits.maxStepEntities));
  const { solidCount } = JSON.parse(solids.report) as { solidCount: number };
  const hasSurfaces = holdsSurfaces(text);
  if (solidCount === 0) {
    throw new Error(hasSurfaces
      ? 'It holds surfaces but no solid body. Join them into a closed solid in your CAD program first.'
      : `It holds no solid body. ${OTHER_FORMATS}`);
  }

  const bodies = solids.solids;
  let toleranceMm = ROUGH_TOLERANCE_MM;
  let stl = attempt(() => reader.exportStl(bodies, toleranceMm));
  const rough = triangleCount(stl);
  if (rough > limits.maxTriangles) {
    throw new Error(
      `It needs ${rough.toLocaleString('en-US')} triangles, exceeding the ${limits.maxTriangles.toLocaleString('en-US')} triangle import limit. Export a coarser STL or 3MF instead.`,
    );
  }
  if (rough * FINE_GROWTH <= limits.maxTriangles) {
    try {
      stl = reader.exportStl(bodies, STEP_TOLERANCE_MM);
      toleranceMm = STEP_TOLERANCE_MM;
    } catch {
      // Out of memory after all, or past the reader's own limit for one face,
      // which a very large curved face is at this tolerance. The rough mesh is
      // complete, so it stands.
    }
  }
  return {
    mesh: parseSTL(stl.buffer as ArrayBuffer, { ...limits, maxStlBytes: stl.byteLength }),
    bodies: solidCount,
    toleranceMm,
    hasSurfaces,
  };
}
