# OpenLattice3D

A browser-based tool for generating 3D-printable lattice structures inside arbitrary meshes. It supports twelve lattice types — TPMS sheets (Gyroid, Schwarz P, Schwarz D, Neovius, IWP), strut lattices (BCC, Octet, Diamond, Hexagon, Triangle), and stochastic structures (Voronoi foam, Spinodal) — with SDF-based geometry processing and marching-cubes mesh extraction. All model processing runs locally in browser Web Workers; no model-upload service is required.

**Live app:** [openlattice3d.com](https://openlattice3d.com) · **Health check:** [`GET /health`](https://openlattice3d.com/health)

## Main Features

- Import STEP parts straight from CAD, binary or ASCII STL, 3MF (declared units converted to millimetres, components and build transforms applied), or OBJ meshes, or start from a printable procedural sample shape.
- Generate twelve TPMS, strut, and stochastic lattice families with adjustable cell size, skin, feature, drainage-hole, and detail settings.
- See the inside as you work: the part is drawn cut open, and a live draft follows every change.
- Keep work local: generation and validation run in browser Web Workers, and projects can be saved and restored as JSON.
- Check printable-mesh properties including surface deviation, minimum thickness, manifoldness, watertightness, and connected components.
- Export validated results as STL, 3MF, or OBJ, with optional tolerance-bounded mesh simplification.
- Compare all twelve lattice types side by side on your part, cut open, before choosing one.

## Requirements

- Node.js 22.12 or later (CI uses the Node.js 22 line)
- npm 10 or newer
- A modern desktop browser with WebGL support

## Quick Start

```bash
npm ci
npm run dev
```

Open http://127.0.0.1:5176 in your browser.

## Local Development

```bash
npm run dev        # Vite dev server
npm run lint       # ESLint
npm run typecheck  # TypeScript project check
npm test           # Vitest unit tests (geometry core)
npm run build      # Typecheck + production build into dist/
npm run test:e2e   # Playwright end-to-end and axe checks against the production build
```

`npm run test:e2e` builds the app (without re-running unit tests), serves it
with `vite preview` on `127.0.0.1:4180`, and drives Chromium with SwiftShader
WebGL. Install the browser once with `npx playwright install chromium`, or point
`PLAYWRIGHT_CHROMIUM_EXECUTABLE` at an existing Chromium build.

`npm run dev` binds only to `127.0.0.1`. Use the generated `dist/` directory
with `npm run preview` to inspect the production bundle locally.

## Deploy to Cloudflare Workers

Production is a static Cloudflare Workers site. Cloudflare serves the Vite
bundle from `dist/`; the small Worker in `worker/index.ts` provides the
uncached health responses used by uptime monitors and a strictly allowlisted optional analytics relay. The application has
no configured application secrets. Optional Glimpse analytics have a rate-limit binding and two collection switches (`GLIMPSE_BASIC_ENABLED`, `GLIMPSE_USAGE_ENABLED`). `wrangler.jsonc` sets both to `"true"` for production and binds the `GLIMPSE` collector service; branch previews set both to `"false"`. Optional browser usage events additionally require each browser's opt-in consent, which is off by default. See [analytics and rollout](docs/glimpse.md).

```bash
npm ci
npm run build
npx wrangler deploy
```

Workers Builds gives every other branch a preview URL, posted on its pull
request. Each uploaded version, production's included, also has a URL of its own.
All of them are `workers.dev` addresses. For this project they ask for a sign-in
(a Cloudflare Access rule, not part of this repository; without one they are
public). The Worker sends no analytics from them, except for versions uploaded
before #137.

Before deploying your own copy, change the Worker name and routes in
`wrangler.jsonc`; do not reuse the public project domains. Authenticate
Wrangler using your Cloudflare account (for example, `npx wrangler login`) and
keep account credentials out of the repository. After deployment, verify both
the app and the health endpoint:

```bash
curl --fail --show-error --silent https://YOUR_DOMAIN/
curl --fail --show-error --silent https://YOUR_DOMAIN/health
```

## Self-Hosting

This is a client-side application: build it with `npm ci && npm run build`,
then serve the resulting `dist/` directory over HTTPS. For a non-Cloudflare
host, configure all of the following:

1. Rewrite unknown application routes to `index.html` so the single-page app can load.
2. Send `Cross-Origin-Opener-Policy: same-origin` and
   `Cross-Origin-Embedder-Policy: require-corp` headers for application assets.
3. Provide `GET /health` as a `200` JSON response (for example,
   `{"status":"ok"}`) with `Cache-Control: no-store`; do not rewrite this
   request to `index.html`.

The supplied `public/_headers` file configures the required cross-origin
isolation headers on Cloudflare, plus a same-origin-only
`Content-Security-Policy`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, and a restrictive `Permissions-Policy`.
`npm run preview` sends the same set; the dev server omits only the CSP
because Vite's hot reload injects inline code. Other hosts use their own equivalent header
and rewrite configuration. Avoid third-party embedded assets unless they send
headers compatible with the isolation policy described below.

### Cross-origin isolation

The app sends these headers in Vite dev, Vite preview, and Cloudflare static assets:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Isolation lets workers share an imported mesh through `SharedArrayBuffer` instead of each
copying it. Generation works without it. When generation starts, the app logs runtime support
for `crossOriginIsolated`, `SharedArrayBuffer`, and threaded-WASM readiness.

COEP can block third-party iframes, scripts, images, or worker resources unless those resources
send compatible CORS or `Cross-Origin-Resource-Policy` headers. Keep third-party embeds on a
non-isolated page or use an external link when the provider cannot opt in.

### Feedback form

Feedback is collected through an external form link rather than an embedded iframe. This avoids
COEP compatibility problems with third-party form resources.

## How to Use

The part stands on a stage, cut open so the lattice inside shows. The panel beside it holds
every setting in one scroll, over the one thing to do next. While you change settings, a live
draft of the lattice follows within a fraction of a second; **Generate full detail** makes the
lattice you can check and export. On a phone the panel follows the stage in the page.

### 1. Open a part

- **Open a part**: load a STEP, STL (binary or ASCII), 3MF, or OBJ file, from the picker or by
  dropping it onto the page. STEP and 3MF files declare their unit, which is converted to
  millimetres explicitly. A STEP part's curved faces become triangles to about 0.02 mm, and the
  bodies of an assembly are merged into one part. STL and OBJ carry no units, so a part under 5 mm or over 1 m across gets a prompt
  to keep it as millimetres or convert (from inches, ×10, ×0.1). Open or non-manifold meshes get
  their face normals recomputed and the panel says so plainly; **Close holes** fills the
  boundary loops so the mesh can be used. Your lattice settings survive a change of part.
- **Or try a sample**: a built-in procedural shape (sphere, cube, cylinder, torus, capsule).
- **Open a project**: resume a versioned project with its parameters, embedded source mesh,
  marked faces, validation results, and viewer state. Legacy parameter-only JSON files
  remain supported; malformed or out-of-range values are ignored.

Later, all of these are in the **OpenLattice3D** menu at the top left, with the sample parts,
camera views, the backdrop, keyboard shortcuts, privacy settings and the run log. Undo, redo,
the camera reset and the light/dark switch are at the top right of the stage. The app follows
the light or dark mode of your system until you switch; switching back to what the system shows
follows it again. A backdrop you chose yourself stays the same in both.

### 2. Look inside

- **Cut open** (`1`), **Whole** (`2`) and **X-ray** (`3`) above the part choose the view. Drag the handle
  on the cut, or focus it and use the arrow keys, to move the cut; X, Y, Z and Flip turn it.
- The numbers below the part are its weight, how much of it is filled, its thinnest wall and
  its sealed voids. A `≈` marks the weight of a live draft. Weights use a typical density for
  the chosen process (nylon 1.01, resin 1.15, PLA 1.24 g/cm³) until you set one under
  **Limits, density, seed**.
- `H` resets the camera. `Ctrl/Cmd+Z` and `Ctrl/Cmd+Shift+Z` undo and redo marked faces,
  settings, and seed changes on one history (rapid edits of one field collapse into one step).

### 3. Shape the lattice

- **Lattice**: TPMS sheet (Gyroid, Schwarz P/D, Neovius, IWP), strut (BCC, Octet, Diamond,
  Hexagon, Triangle), or stochastic (Voronoi, Spinodal), with **Cell size** and **Wall** or
  **Strut**. Rotation, stretch and a density gradient are in
  the fold below them.
- **Skin**: **Solid** keeps a closed skin of the given thickness, **Open** leaves the lattice
  bare, and **Band** confines it to a band under the surface (hollow inside).
- **Escape holes**: drainage cylinders along one axis, placed automatically or by clicking the
  part; the list under the control removes single holes.
- **Faces to keep solid** (imported parts): mark faces with a brush or by the direction they
  point, to keep solid material below them (**Solid**) or a closed skin over them (**Skin**).
- **Print**: the process (SLS / MJF, SLA / DLP or FDM), and **Detail**, the size of one sampling step in millimetres. The
  line below it estimates time, triangles and memory; warnings say when a wall is too thin for
  the detail, a cell does not fit, or the mesh is open, with a one-click fix where there is one.
  The finest levels run in tiles only and need roughly 1 GB of memory, see
  `docs/performance/large-parts.md`.
- **Limits, density, seed**: the thinnest wall allowed and the surface tolerance the checks
  measure against, **Remove thin features** (a morphological opening that removes features
  below the selected width without uniformly thinning what survives), material density, and the
  seed.

Choosing Hexagon or Triangle switches to a perforated surface band with its own recommended
values. **Wall between holes** is the least material kept between holes; holes that would leave
less are shrunk or left out. With the other two skins both types fill the part with straight
prisms; switching back restores what you had unless you changed it in the meantime.

### 4. Compare lattices

**Compare** (`4`) shows the part cut open in all twelve lattices, each with its weight,
fill and sealed voids, at the settings it would have if you chose it. Moving the cut or a
setting updates every tile. Click a tile to choose that lattice.

### 5. Generate and check

Press **Generate full detail** (or `G`). The run happens in background Web Workers with
progress and a time estimate; validation reports its own progress once the lattice lands. The
verdict stands under the export buttons and leads to the checks:

- **Out of date**: whenever a setting, the seed, the part, or the marked faces change after a
  run, its result is kept but marked out of date until you generate again. Cancelling a run
  keeps the previous result and its verdict.
- **Outer surface**: how far the result reaches outside the original faces and how far it
  falls short of them, vs. tolerance. Voxel sampling rounds sharp edges and corners, so those
  are measured separately and reported as a warning when they exceed the tolerance.
- **Thinnest wall**: must meet the thinnest wall allowed. **Show thin spots** marks the sampled
  spots that measured thinner directly on the part.
- **Closed surface**: manifold and watertight.
- **In one piece**: counts separate solid bodies by the volume each closed surface encloses.
  A skin around a sheet lattice legitimately has one outer surface plus one inner surface per
  enclosed void network; those are reported as sealed voids, not as fragments, with a
  trapped-powder warning for any void that is still enclosed, escape holes or not. Zero-volume
  slivers are listed as negligible.

**Compare runs**: pin a result, change settings, generate again, and flip the stage between
the pinned and current runs; the panel lists what differs.

### 6. Export

- **3MF**: indexed triangle mesh in a standards-based, millimetre-unit 3MF package
- **STL**: binary STL of the lattice result (outward-oriented triangles)
- **OBJ**: indexed Wavefront OBJ geometry (STL and OBJ do not declare units)
- **Project (part and settings)**: a resumable project with its source geometry and
  workspace state

Every project carries a versioned 32-bit generation seed. Repeated generation with the same
project, seed, application version, parameters, and resolution is byte-deterministic even when
tile completion order or the worker-pool size changes. Use **New seed** for an intentional new
stochastic result; it marks the current result out of date rather than discarding it. Generation never draws from ambient randomness. Project JSON preserves the
seed and PRNG version, while STL, 3MF, and OBJ exports include the seed in their available
metadata fields.

Mesh exports can optionally reduce triangle count while keeping simplification
error within the configured geometric tolerance.

## Architecture

```
src/
  geometry/                 # Core geometry engine (pure, fully unit-tested)
    vec3.ts                 # Vector math utilities
    bvh.ts                  # BVH acceleration for nearest-triangle / signed distance
    stl-parser.ts           # STL import/export (binary + ASCII, hardened against bad input)
    mesh-analysis.ts        # Watertight/manifold checks, repair, procedural meshes
    mesh-topology.ts        # Edge topology, manifold defects, connected components
    marching-cubes.ts       # Marching cubes iso-surface extraction
    mesh-repair.ts          # Post-generation cleanup: closes marching-cubes cracks and tile seams
    sharp-perforations.ts   # Puts the sharp hole edges back into perforated bands
    patched-surface.ts      # Untangles and checks the rebuilt places
    morphology.ts           # Thin-section opening on the sampled field before extraction
    lattice.ts              # Lattice SDFs + combined shell/core/surface builders
    validation.ts           # Deviation, thickness, manifold, connectivity checks
  workers/
    step/                   # STEP import: the Remus CAD translator (WebAssembly), copied from its repository
    lattice-worker.ts       # Generation orchestrator, for full runs, drafts and comparison tiles
    lattice-tile-worker.ts  # One marching-cubes tile per message (CPU tiled backend)
    tiled-generation.ts     # Bounded worker fan-out, sparse skipping, deterministic merge
    generation-estimate.ts  # Resolution and memory estimates
    progress-reporter.ts    # Throttled generation progress messages
    surface-sample-worker.ts# Poisson surface sampling for hex/tri surface lattices
    validation-worker.ts    # Post-generation validation
    finish-worker.ts        # Display normals, volume and sealed voids of a generated mesh
  components/
    stage/                  # Title, views, numbers, menu, start screen, run log
    viewer/                 # The 3D stage: cut shader and handle, camera, painting, comparison
    panel/                  # The settings panel, its checks, exports and next action
  hooks/
    useLatticeGeneration.ts # Worker lifecycle for generation + validation
    live-drafts.ts          # Coarse lattice of the current settings (draft-runner.ts, draft-plan.ts)
    useCompareTiles.ts      # The part in all twelve lattices
    useWorkspaceHotkeys.ts  # Keyboard shortcuts
    useModelImport.tsx      # Part, project and sample intake
  store/
    useStore.ts             # Zustand global state + preference-only persistence
    useDraft.ts             # The live draft, never exported or saved
    shape-key.ts            # Which settings change the shape
  types/
    project.ts              # Data model, params, presets, param sanitization
  utils/
    project-file.ts         # Versioned project serialization and restoration
    export.ts               # Browser download helpers
```

See [docs/architecture.md](./docs/architecture.md) for the data flow, geometry
contracts, and module boundaries. Generation runs in a WebAssembly kernel written in Rust
(`kernel/`), with TypeScript paths as its fallback; see [the kernel's decision
record](./docs/performance/wasm-kernel.md) and [the backend decision](./docs/performance/backend-decision.md).

### SDF Pipeline (Shell + Core)
1. Compute signed distance field from input mesh (BVH-accelerated) or analytic shape SDF
2. Define shell region: `max(d_obj, -(d_obj + shell_thickness))`
3. Evaluate lattice SDF inside core region
4. Smooth union of shell and core lattice (polynomial smooth-min)
5. Extract mesh via marching cubes at iso=0, drop disconnected fragments

### Validation
- Outer deviation: sample the result for distance outside the original, and the original for
  distance to the result where the design is solid
- Min thickness: ray march inward along normals to measure wall/strut width
- Manifold: edge-count analysis (each edge shared by exactly 2 triangles)
- Connectivity: flood-fill on triangle adjacency graph

## Privacy & data

The hosted app counts how often it is opened, as one daily total for everyone; nothing is stored in the browser for it, and Do Not Track or Global Privacy Control turn it off. Optional usage analytics start off. Opt in or withdraw under **OpenLattice3D menu → Privacy & data**; browser privacy signals suppress sends. Only fixed values can be collected: operation counts, fixed failure codes, and coarse ranges for durations, saved project size and lattice cell count, with no model contents, filenames, error messages, exact sizes, URLs or visitor IDs. The current notice is consent version 2; an earlier (version 1) choice keeps covering only the original counts until you allow the updated analytics. You can download this page's diagnostic counts as a JSON report to inspect and share yourself. Collection also requires a deliberately configured and enabled backend. See [the data boundary and rollout](docs/glimpse.md).

**Privacy & data → Count visits** is separate and off by default. With permission, the app sends a fixed `/` pageview without cookies, a project path or a referrer. Glimpse uses your IP address and browser information to make a temporary code for this site and UTC day. It deletes the code in the first hour of the next day and keeps visit totals for 25 months. Turn off Count visits to stop sending.

## Testing

Unit tests cover STEP and STL parsing (including malformed and shipped-asset round trips), marching
cubes, BVH distances, all lattice SDFs and TPMS thickness calibration, topology stress cases,
escape-hole subtraction, watertight repair, tolerance-bounded simplification, morphology,
3MF/OBJ packaging, project restoration and seed migration, repeatable geometry hashes,
worker-count independence, worker failure/cancellation races, state history, and parameter
sanitization.

```bash
npm test
```

## Test Assets

Pre-generated STL files in `public/assets/`:
- `sphere-25mm.stl` - 25mm radius sphere (3968 triangles)
- `sphere-10mm.stl` - 10mm radius sphere (2208 triangles)
- `cube-30mm.stl` - 30mm cube (12 triangles)

Regenerate with: `node scripts/generate-test-assets.mjs`

## License

Apache-2.0. See [LICENSE](./LICENSE). STEP import uses [Remus](https://github.com/esaueng/remus)
(Apache-2.0); its license and notices are in `public/licenses/remus/` and served with the app.

### Public liveness endpoint

`GET /healthz` returns HTTP 200 with JSON `status: "ok"` and a service name.
`HEAD /healthz` returns the same headers without a body; other methods return
405 with `Allow: GET, HEAD`. Responses use `Cache-Control: no-store`.
This endpoint requires no application credentials and performs no storage or
upstream requests. It reports Worker liveness, not dependency readiness or
browser geometry/solver health. Existing health endpoints keep their behavior.

Cloudflare Access, WAF, and bot challenges run before the Worker. If a monitor
receives a login redirect or challenge, configure a narrowly scoped exception
for GET/HEAD on the exact `/healthz` path and the intended app hostname, then
verify the JSON response from the monitor's network. Repository changes alone
do not alter those dashboard policies.
