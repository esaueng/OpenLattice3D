//! Browser geometry kernel: samples a lattice field and extracts its surface,
//! one tile at a time, with no imports and no shared state. See
//! `docs/performance/wasm-kernel.md`.
//!
//! The interface is plain numbers and pointers; `src/workers/kernel/kernel.ts`
//! is the only caller.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
compile_error!("build for wasm32-unknown-unknown with +simd128 (see scripts/build-kernel.mjs)");

mod bvh;
mod scene;
mod simd;
mod table;
mod tile;
mod topology;

use bvh::Mesh;
use scene::{Frame, Scene};
use tile::{Place, Tile};

struct State {
    tile: Tile,
    blobs: Vec<Vec<u128>>,
    plane: Vec<f32>,
    census: Vec<f64>,
    near: u32,
}
static mut STATE: Option<State> = None;

fn state() -> &'static mut State {
    // SAFETY: a worker runs one call at a time and the module has no threads.
    unsafe { (*(&raw mut STATE)).get_or_insert_with(|| State { tile: Tile::new(), blobs: Vec::new(), plane: Vec::new(), census: Vec::new(), near: 0 }) }
}

/// Reserve 16-byte aligned memory for the caller to fill.
#[no_mangle]
pub extern "C" fn alloc(bytes: usize) -> *mut u8 {
    let block = vec![0u128; bytes.div_ceil(16).max(1)];
    let blobs = &mut state().blobs;
    blobs.push(block);
    blobs.last_mut().unwrap().as_mut_ptr() as *mut u8
}

/// Release memory from `alloc` or `mesh_build`.
#[no_mangle]
pub extern "C" fn release(ptr: *const u8) {
    state().blobs.retain(|b| b.as_ptr() as *const u8 != ptr);
}

/// Pack a triangle soup for distance queries. The result is position-free:
/// its `mesh_bytes` bytes may be copied to another instance.
#[no_mangle]
pub unsafe extern "C" fn mesh_build(positions: *const f32, triangles: usize) -> *const u8 {
    let blob = bvh::build(core::slice::from_raw_parts(positions, triangles * 9));
    let blobs = &mut state().blobs;
    blobs.push(blob);
    blobs.last().unwrap().as_ptr() as *const u8
}
#[no_mangle]
pub unsafe extern "C" fn mesh_bytes(mesh: *const u8) -> usize {
    Mesh::blob_bytes(mesh)
}
#[no_mangle]
pub unsafe extern "C" fn scene_new(config: *const f64, len: usize, mesh: *const u8, keep_in: *const u8, keep_out: *const u8) -> *mut Scene {
    if len < 32 {
        return core::ptr::null_mut();
    }
    let view = |p: *const u8| if p.is_null() { None } else { Mesh::view(p) };
    match Scene::parse(core::slice::from_raw_parts(config, len), view(mesh), view(keep_in), view(keep_out)) {
        Some(s) => Box::into_raw(Box::new(s)),
        None => core::ptr::null_mut(),
    }
}
#[no_mangle]
pub unsafe extern "C" fn scene_free(scene: *mut Scene) {
    if !scene.is_null() {
        drop(Box::from_raw(scene));
    }
}

unsafe fn frame(f: *const f64) -> Frame {
    let f = core::slice::from_raw_parts(f, 12);
    let v = |i: usize| [f[i], f[i + 1], f[i + 2]];
    Frame { o: v(0), u: v(3), v: v(6), w: v(9) }
}

unsafe fn tile_place(frame_ptr: *const f64, place: *const i32) -> Place {
    let p = core::slice::from_raw_parts(place, 9);
    let count = [p[6], p[7], p[8]].map(|c| (c as usize + 1).clamp(2, scene::N));
    Place { frame: frame(frame_ptr), grid: [p[0], p[1], p[2]], origin: [p[3], p[4], p[5]], count, seal: true }
}

/// Extract the cells `origin .. origin + cells` of a grid. `place` is nine
/// i32: grid cells, origin, cells. Returns the triangle count.
#[no_mangle]
pub unsafe extern "C" fn tile_extract(scene: *const Scene, frame_ptr: *const f64, place: *const i32) -> usize {
    state().tile.extract(&*scene, &tile_place(frame_ptr, place))
}
/// Which samples of a tile are inside: one u32 per row, 32 rows per layer.
#[no_mangle]
pub unsafe extern "C" fn tile_signs(scene: *const Scene, frame_ptr: *const f64, place: *const i32) -> *const u32 {
    state().tile.signs(&*scene, &tile_place(frame_ptr, place)).as_ptr()
}
/// 0 positions, 1 normals, 2 normals repeated per corner of the last tile.
#[no_mangle]
pub extern "C" fn tile_output(which: u32) -> *const u8 {
    let t = &state().tile;
    match which {
        0 => t.soup.as_ptr() as *const u8,
        1 => t.normals.as_ptr() as *const u8,
        _ => t.shading.as_ptr() as *const u8,
    }
}
/// Distance from a point to a packed mesh; negative inside when `signed` is set.
#[no_mangle]
pub unsafe extern "C" fn mesh_distance(mesh: *const u8, x: f64, y: f64, z: f64, signed: u32) -> f64 {
    match Mesh::view(mesh) {
        Some(m) => m.measure_exact([x, y, z], &mut state().near, signed != 0),
        None => f64::NAN,
    }
}

/// Field values on rows `from .. to` of a plane `width` samples wide, exact
/// wherever they are within `band` mm of the surface.
#[no_mangle]
pub unsafe extern "C" fn plane_sample(scene: *const Scene, frame_ptr: *const f64, width: usize, from: usize, to: usize, band: f32) -> *const f32 {
    let state = state();
    state.plane.resize(width * (to - from), 0.0);
    let frame = frame(frame_ptr);
    for j in (from..to).step_by(scene::N) {
        for i in (0..width).step_by(scene::N) {
            let count = [(width - i).min(scene::N), (to - j).min(scene::N), 1];
            let place = Place { frame, grid: [0; 3], origin: [i as i32, j as i32, 0], count, seal: false };
            state.tile.plane(&*scene, &place, band, &mut state.plane[(j - from) * width + i..], width);
        }
    }
    state.plane.as_ptr()
}

/// Edge and component census of a triangle soup: boundary edges, non-manifold
/// edges, component count, then each component's signed volume.
#[no_mangle]
pub unsafe extern "C" fn mesh_census(positions: *const f32, triangles: usize) -> *const f64 {
    let c = topology::census(core::slice::from_raw_parts(positions, triangles * 9));
    let out = &mut state().census;
    out.clear();
    out.extend([c.boundary as f64, c.non_manifold as f64, c.volumes.len() as f64]);
    out.extend(c.volumes);
    out.as_ptr()
}
