# WebAssembly geometry kernel

Decision record for `kernel/`, the Rust crate that samples a lattice field and
extracts its surface in the browser's workers. The TypeScript path it replaces
stays as the fallback and as the reference it is tested against.

## Where the time went

Chromium 159 (headless, GPU rendering), Ryzen 5 5600 (12 threads), Radeon RX
6600, Linux; default settings, level 4. "Bracket" is an imported STL part.
Times are approximate, come from CPU profiles and predate the size and
shortfall checks that validation has since gained.

| Phase (ms) | bracket gyroid | bracket spinodal | sphere gyroid |
| --- | ---: | ---: | ---: |
| Start workers, build the BVH | 140 | 133 | 36 |
| Tile workers, wall clock | 960 | 1500 | 122 |
| of which distance to the mesh, per worker | 782 | 829 | none |
| of which lattice formula, per worker | 42 | 565 | most |
| Merge, close pinholes, expand normals | 190 | 140 | 176 |
| Validation (after the result is shown) | 1078 | 1299 | 745 |

Three things follow. Distance queries dominate imported parts, at 1.77 million
exact queries for this grid. Fixed costs (threads, search tree, pinhole repair,
copies) dominate small ones. Validation spends about half its time hashing
edges to count defects.

## Options

| Option | Result |
| --- | --- |
| **Rust compiled to WebAssembly with fixed-width SIMD, one instance per worker** | Chosen. Measured below. |
| Better algorithms in TypeScript only | The kernel's block bounds would also cut JavaScript's distance queries about 4.4 times. Not built: that is an estimate, and it leaves scalar arithmetic and the edge hashing. |
| WebGPU compute | Prototyped on the RX 6600. Evaluating a 121³ field took about 3 ms, but reading a level 4 mesh back took about 40 ms, more than the kernel's whole tile phase (about 35 ms), and starting the device about 60 ms. WGSL permits `sin`/`cos` errors up to 2⁻¹¹ and reordered arithmetic, so output would differ between machines. No adapter in software rendering, and gaps on Linux and Android, so a CPU path is needed anyway. |
| WebAssembly threads over shared memory | Not needed. Tiles are independent, so workers with their own memory scale the same way without requiring cross-origin isolation or a nightly standard library. |
| Relaxed SIMD | Rejected. Results may differ between processors, which breaks determinism, and Safari support is not established. |

## How the kernel works

- The grid is cut into tiles of 31³ cells (32³ samples), so a row of samples is
  one machine word and inside/outside is a bitmask.
- One exact distance is measured per 4×4×4 block. The field cannot change
  faster than the distance does, so that value bounds the whole block and most
  blocks are settled without sampling them. Bounds are carried through shell,
  grading, painted regions and holes.
- Samples whose sign stays open, and both ends of every edge the surface
  crosses, are evaluated exactly. Skipping therefore cannot move the surface.
- Distances to an imported mesh use a four-wide search tree with four triangles
  per SIMD step, and the same signs, tie-breaks and crack handling as `MeshBVH`.
  Where a mesh is too open for a reliable sign, every sample is exact.
- Triangles come out closed, so no repair pass runs afterwards (see "Marching
  cubes table").

It has no dependencies, no imports, no threads and no shared memory. All
arithmetic is fixed-width, so the same input gives the same bytes in every
browser. Tiles are merged by id, so worker count and timing do not matter.

The generation worker and its tile workers stay alive between runs, and an
imported mesh is packed once when it is opened.

## Results

Same machine; median ms from the click to **results shown / lattice drawn /
validation verdict**, production build and headers, 2 page loads with 1 cold
and 3 warm runs each. Rerun with `npm run bench:browser`.

| Case | Before, cold | After, cold | Before, warm | After, warm |
| --- | ---: | ---: | ---: | ---: |
| 20 mm cube STL, gyroid, level 1 | 118 / 150 / 478 | 39 / 63 / 185 | 103 / 128 / 432 | 19 / 43 / 146 |
| 20 mm cube STL, octet, level 1 | 142 / 170 / 559 | 37 / 54 / 222 | 125 / 144 / 524 | 16 / 27 / 190 |
| 20 mm cube STL, Voronoi, level 1 | 139 / 165 / 616 | 37 / 54 / 273 | 114 / 136 / 575 | 20 / 46 / 241 |
| 20 mm cube STL, Schwarz P, level 1 | 115 / 143 / 467 | 38 / 55 / 176 | 96 / 109 / 431 | 16 / 26 / 139 |
| Bracket, gyroid, level 1 | 348 / 382 / 910 | 62 / 82 / 303 | 330 / 349 / 839 | 29 / 59 / 254 |
| Bracket, gyroid, level 2 | 580 / 643 / 1289 | 119 / 164 / 427 | 559 / 593 / 1212 | 60 / 89 / 329 |
| Bracket, gyroid, level 3 | 856 / 948 / 1864 | 115 / 163 / 488 | 843 / 893 / 1734 | 67 / 98 / 386 |
| Bracket, gyroid, level 4 | 1141 / 1282 / 2478 | 121 / 195 / 578 | 1124 / 1213 / 2453 | 89 / 139 / 481 |

Other cases, warm; one page load with 3 warm runs (level 10 and the perforated
band: 1 warm run, so rougher):

| Case | Before | After |
| --- | ---: | ---: |
| Bracket, spinodal, level 4 | 1600 / 1669 / 3106 | 80 / 121 / 815 |
| Bracket, octet, level 4 | 1156 / 1230 / 2301 | 76 / 117 / 471 |
| Bracket, Voronoi, level 4 | 1201 / 1269 / 2247 | 87 / 127 / 491 |
| Bracket, gyroid, level 4, 3 mm thin-feature filter | 6581 / 6628 / 7738 | 338 / 362 / 848 |
| Bracket, gyroid, level 10 (3.3 M triangles) | 7636 / 8102 / 13145 | 381 / 633 / 2147 |
| Sphere, gyroid, level 4 | 316 / 407 / 1308 | 63 / 112 / 397 |
| Sphere, octet, level 4 | 424 / 508 / 1291 | 53 / 97 / 386 |
| Sphere, spinodal, level 4 | 1019 / 1092 / 2095 | 65 / 108 / 591 |
| Sphere, gyroid, level 10 | 1368 / 1817 / 5968 | 267 / 551 / 1646 |
| Bracket, perforated hexagon band, level 4 (still TypeScript) | 7648 / 7710 / 8940 | 7486 / 7515 / 8006 |

The machine was shared, and timings vary by about 10% between sessions.

Firefox (Playwright build, same machine), bracket gyroid level 4, warm: about
155 / 210 / 690 with cross-origin isolation and 165 / 220 / 715 without. Not
measured: Safari or WebKit (its libraries are missing on this machine), Windows,
macOS, phones, and processors with few cores.

## Cut plane

`CutPlaneSampler` (`src/workers/kernel/cut-plane.ts`) evaluates the field on one
plane, without a mesh, for a cut view that follows a slider. It takes the
parameters, the object and a plane, and an `AbortSignal` cancels it. While one
cut is being computed only the newest request waits, so a drag keeps drawing.

Median ms per 900 × 720 cut, same machine, one worker:

| Lattice | Bracket | Sphere |
| --- | ---: | ---: |
| Gyroid | 17 | 7 |
| Octet | 15 | not measured |
| Voronoi | 21 | not measured |
| Spinodal | 38 | 56 |

The first cut of a session took 43 to 72 ms on the bracket. The TypeScript
fallback is about a hundred times slower per sample, so callers should ask it
for fewer: 90 × 72 took 26 to 43 ms on the bracket.

## Fallback

The kernel needs WebAssembly SIMD (Chrome 91, Firefox 89, Safari 16.4) and a
content security policy with `'wasm-unsafe-eval'`. Without either, or if a tile
worker crashes, generation continues on the TypeScript path and the run log
names the backend that was used (`wasm-tiled`, `cpu-tiled` or `cpu-single`).

Perforated hexagon and triangle bands and the comparison grid always
use TypeScript: they are built from a global set of relaxed surface points. A
perforated hexagon band on the bracket still takes about 7.5 seconds.

## Differences from the TypeScript output

Every sample's sign agrees with the TypeScript field except within 0.0003 mm of
the surface (12 lattices in 11 modes on the bracket), and vertices lie within
0.001 mm of where the TypeScript samples cross zero. The parity gate in
`parity-gates.md` passes unchanged. The mesh is still not byte-identical, so a
part generated again after this change can differ in these ways:

- **Marching cubes table.** Entry 189 of `TRI_TABLE` in `marching-cubes.ts` has
  two of its four triangles missing. That is the only source of the pinholes
  `closeExtractedBoundaryLoops` repairs, with a patch that is slightly off the
  field. The kernel uses the full entry. On the bracket at level 1 this changes
  the volume by 0.09%.
- **Flat faces on a grid layer.** Where a face of the part lies exactly on a
  layer of samples, the TypeScript path drops the zero-area triangles, which can
  leave edges shared by more than two triangles (325 on the bracket at level 1).
  The kernel keeps crossings just off the sample instead: no such edges, but 1 to
  3% more triangles there. Off the layer, counts agree to 0.01%.

Some parts that failed the manifold check for these reasons now pass it.

## Building it

`npm run build:kernel` needs `rustup` with the version in
`kernel/rust-toolchain.toml`. The binary (178 kB, 71 kB compressed) is
committed, because the Cloudflare Workers Builds image has no Rust toolchain.
The compiler is pinned and source paths are remapped, so rebuilding gives the
same bytes; CI rebuilds it and fails on any difference.

## Sources

- [Workers Builds image](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)
- [WebAssembly SIMD support](https://caniuse.com/wasm-simd)
- [`script-src` and `'wasm-unsafe-eval'`](https://developer.mozilla.org/docs/Web/HTTP/Headers/Content-Security-Policy/script-src)
- [WGSL accuracy and reordering rules](https://www.w3.org/TR/WGSL/)
- [WebGPU support](https://web.dev/blog/webgpu-supported-major-browsers)
- Keeter, [Massively Parallel Rendering of Complex Closed-Form Implicit Surfaces](https://www.mattkeeter.com/research/mpr/keeter_mpr20.pdf) (interval bounds over blocks)
- Bærentzen and Aanæs, Signed Distance Computation Using the Angle Weighted Pseudonormal (2005)
