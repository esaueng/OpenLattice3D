# OpenLattice3D architecture

OpenLattice3D turns either a procedural solid or an imported part into a
manufacturing-oriented lattice without sending geometry to a server. Geometry
uses millimetres throughout. Scalar fields are negative inside material,
positive outside, and are extracted at iso-value zero.

## Generation flow

1. `useModelImport` (the start screen, the menu and dropped files) imports a
   part, restores a project, or selects a procedural part.
2. `useStore` owns the source, sanitized lattice parameters, selection masks,
   viewer state, and undo/redo history.
3. `useLatticeGeneration` leases `lattice-worker` from `GenerationEngine`, which
   keeps it warm between runs, reports progress, and rejects malformed or stale
   run results after failure, cancellation, or replacement. A cancelled worker
   that is not idle within 100 ms is terminated.
4. The worker builds a signed-distance evaluator, samples it, extracts triangles
   with marching cubes, and removes disconnected artifacts.
5. `validation-worker` checks deviation, minimum thickness, manifoldness, and
   connectivity. The verdict accompanies the export buttons but never blocks them.

Live drafts and the comparison's tiles are runs of the same worker at a lower
resolution, leased from the same `GenerationEngine`:

- `live-drafts` watches the store and hands the wanted shape to `DraftRunner`,
  which runs one draft at a time, always towards the newest settings, and a finer
  one once they rest. `draft-plan` picks the resolution: fine enough that the
  thinnest wall holds together, as fine as the last run's time allows, and never
  finer than the full run would be. A removal of thin features is drafted on the
  full run's own grid or, where that is too fine, left out and said so. `shape-key`
  names a shape by the settings that change it, so a draft or an older result is
  recognised when they come back.
- `useCompareTiles` drafts the part in all twelve lattices, each with the settings
  `switchLatticeType` would give it.
- Drafts live in `useDraft`. They are never exported, validated or saved, and do
  not run while a full run or the comparison needs the worker.

Procedural parts use analytic object distances. Imported meshes use a triangle
BVH for nearest-surface queries and inside/outside classification. Both paths
combine the same lattice field, shell, surface-only band, and escape-hole
subtraction rules.

The solid part shown for a sample before its lattice is a disposable display mesh,
not the manufacturing representation. Smooth normals (`display-normals.ts`, made
in `finish-worker`) and the simplified outline used to frame the camera are for
display only too; exports use the generated mesh as it is.

## Geometry composition

Shell-bearing generation divides the part into an outer shell and a lattice
core, then joins those negative-inside fields with a smooth minimum. No-shell
generation intersects the lattice directly with the object. Surface-only mode
confines the lattice to a configurable band near the input surface. Escape
holes subtract infinite axis-aligned cylinder fields that are clipped by the
part, producing through-holes without changing the source mesh or units.

TPMS formulas are dimensionless periodic functions, but the exported wall
thickness is specified in millimetres. Each TPMS evaluator divides the function
magnitude by its analytic world-space gradient before applying half the target
wall thickness. This local distance approximation keeps thickness consistent
across cell sizes and formulas; tests cover finite values, periodicity, and
local roots.

## Worker backends

Three production paths are supported:

- `wasm-tiled` runs the Rust kernel (`kernel/`, bound in `src/workers/kernel/`)
  for sample shapes and imported meshes. `KernelEngine` keeps a pool of tile
  workers and the packed mesh between runs; `KernelPool` merges tiles by id.
  Every derived quantity is computed in TypeScript (`scene.ts`), and escape-hole
  centres are an input. Where the kernel cannot run, or a tile worker crashes,
  the run continues on the TypeScript paths below. If the generation worker
  itself crashes, the page retries the run there once. See
  `docs/performance/wasm-kernel.md`.
- `cpu-tiled` splits procedural and imported-mesh grids into bounded 32-cell
  tiles, skips tiles proven to be outside the active region, runs a capped
  worker pool, and merges results in deterministic tile order. Imported meshes
  ship their BVH (tree, triangle and pseudonormal tables) to the workers once,
  as a SharedArrayBuffer when the page is cross-origin isolated and as a
  transferred copy per worker otherwise. Mesh tiles are windows of the
  single-worker grid and are merged back in grid order, so their output is
  byte-identical to `cpu-single`.
- `cpu-single` handles perforated hex/triangle bands, thin-section
  filtering without the kernel, and serves as the universal fallback. After
  extraction, `sharp-perforations.ts` puts back the edges of a perforated band
  that marching cubes cuts off, from the band's own faces. It leaves the mesh
  alone when thin features were removed, which rounds those edges on purpose.

An inactive WebGPU placeholder was removed. Its reinstatement gates and a full
GPU marching-cubes design live under `docs/performance/`.
`src/backend/` makes those gates executable: deterministic fixtures, a
tolerance-documented parity comparison, fallback and promotion-gate tests, and
a warm-run benchmark (`npm run bench:backends`). GPU selection remains
disabled until parity, fallback, and speed evidence is committed.

## UI and persistence boundaries

`components/stage` holds what surrounds the part, `components/viewer` draws it, and
`components/panel` holds the settings. `useStageMesh` decides which mesh the stage
shows: the pinned run, else a full result or draft of the current shape, else the
nearest older one. `viewer/cut-material.ts` cuts the part in the shader: the mesh is
a closed surface, so a pixel that meets the back of a triangle lies on the cut face
and is painted white, with no geometry computed for the cap. `CompareGrid` draws its
twelve tiles with one shared renderer. Pure camera, slider, draft and material rules
sit in plain modules beside their hooks and components, with unit tests.

Light and dark are colour tokens in `App.css`, switched by `data-theme` on the page
(`store/useTheme.ts`, saved in the browser only once it differs from the system). The
default backdrop follows the theme when drawn; the stored value does not change, so
projects are the same in both.

Generation scheduling is separated into `tiled-generation`,
`generation-estimate`, and `progress-reporter`, and post-extraction cleanup
lives in `geometry/mesh-repair` (`closeBoundaryLoops`), so the worker entry
point remains an orchestrator.

Project JSON uses a versioned schema. It embeds imported source geometry as a
binary STL, fingerprints the decoded positions before applying selection masks,
and restores validated parameters plus viewer and validation state. Schema v3 adds
the versioned deterministic generation seed; v2 projects migrate to compatibility
seed `0`, and legacy parameter-only JSON remains readable. STL and 3MF exports
contain only generated geometry; 3MF uses millimetre model units and indexed
triangle resources. Metadata-capable mesh exports record the generation seed.
Automatic browser persistence is limited to parameters, viewer preferences and the theme;
source and generated mesh buffers remain in memory unless the user exports a
project JSON file.

### STEP import

The app has no CAD kernel: it works on triangles and distance fields. A STEP file
holds exact surfaces, so `src/workers/step/step-reader.ts` turns it into triangles
once, in the import worker, and everything after that is the same as for an STL.
It uses the file translator of [Remus](https://github.com/esaueng/remus), Rust
compiled to WebAssembly.

- The translator is 5.5 MB (about 1.8 MB compressed) and is fetched only when a
  STEP file is opened. A file is recognized by its first word, whatever its name.
- Curved faces are meshed with a chord tolerance of 0.02 mm (`STEP_TOLERANCE_MM`),
  an approximation of the CAD surface. A mesh at 0.16 mm comes first and tells
  whether the fine one fits the triangle limit; if not, or if the reader refuses
  the fine one, the 0.16 mm mesh is used and the import message says so. The same
  file always gives the same triangles.
- Lengths are converted from the unit the file names. A file that names none is
  refused, not guessed.
- Every solid body is read, placed by its assembly, into one mesh. More than one
  body is imported with a warning, because surfaces that touch or overlap confuse
  inside and outside. Surfaces that enclose no solid are left out.
- A saved project embeds the triangles, not the STEP file.
- `src/workers/step/remus/` is a copy of a published Remus build, never edited here;
  its license and notices are in `public/licenses/remus/`, served with the app.
  `npm run update:remus -- <commit>` replaces it; `SOURCE.json` records the commit
  and checksums, which a unit test compares with the files.

### Import budgets

All geometry enters the browser, so imports are bounded before memory is
allocated; the constants live in `src/geometry/mesh-limits.ts`:

- STL files: 128 MiB (`MAX_STL_FILE_BYTES`), checked from `File.size` before
  reading and again on the parse entry buffer.
- STEP files: 32 MiB (`MAX_STEP_FILE_BYTES`) and 2,000,000 entities
  (`MAX_STEP_ENTITIES`), refused before a model is built. The reader itself may
  take 1 GiB of memory (`READER_MEMORY_PAGES`); past that only the import fails.
- Triangles: 5,000,000 (`MAX_MESH_TRIANGLES`), checked on the binary header
  declaration before typed-array sizing and enforced per facet while scanning
  ASCII, so parser arrays never grow past the budget.
- Project JSON: 256 MiB (`MAX_PROJECT_FILE_BYTES`), checked from `File.size`.
- Embedded project STL: 128 MiB decoded (`MAX_EMBEDDED_STL_BYTES`); the base64
  payload is rejected on its decoded-size estimate before `atob()` runs and
  verified again after decoding.

Every rejection surfaces as a log message naming the file, its size, and the
limit it exceeded.

Generation randomness uses a versioned Mulberry32 stream with FNV-1a-derived
logical substreams. Stochastic lattice fields are coordinate-hashed from the root
seed, surface-sampling jobs use fixed stream identities, and tile results merge by
tile ID. Physical worker count and completion order therefore do not change output.
The guarantee is scoped to the same project data, application version, resolution,
backend, and JavaScript numeric runtime; the seed and algorithm version make future
algorithm migrations explicit rather than silently changing saved projects.

## Correctness contracts

- Do not compare floating-point geometry with exact equality; algorithms use
  explicit tolerances appropriate to their scale.
- Do not silently rescale imported or exported geometry.
- Reject non-finite STL coordinates and malformed project values.
- Preserve triangle winding and report topology defects rather than treating a
  nominal export as proof of printability.
- Keep computational geometry outside React components so it can be tested in
  deterministic Node-based unit tests.
