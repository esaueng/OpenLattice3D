//! One tile: decide which samples matter, evaluate those exactly, and extract.
//!
//! Distance to the object is the expensive term, so it is first bounded from
//! one exact query per 4x4x4 block (a distance changes by at most the distance
//! moved). Those bounds settle most samples. An exact query follows only where
//! the bounds leave the sign open, or where the sample is an end of an edge
//! that crosses the surface and its value sets the crossing point.
use crate::bvh::Mesh;
use crate::scene::*;
use crate::simd::*;
use crate::table;
use core::arch::wasm32::*;

const G: usize = N / 4;
const ROWS: usize = N * N;

pub struct Tile {
    tables: Tables,
    value: Vec<f32>,
    lattice: Vec<f32>,
    lattice_done: Vec<u8>,
    /// One bit per sample, one word per row.
    inside: Vec<u32>,
    exact: Vec<u32>,
    open: Vec<u32>,
    blocks: [Vec<f32>; 3],
    edges: [Vec<u32>; 3],
    first: [Vec<u32>; 3],
    vertices: Vec<f32>,
    triangles: Vec<u32>,
    pub soup: Vec<f32>,
    pub normals: Vec<f32>,
    /// Face normals repeated for each corner, as the viewer draws them.
    pub shading: Vec<f32>,
    /// Set by `sample`: the samples next to the surface, one bit each, and
    /// their exact values in the order of the bits.
    pub beside: Vec<u32>,
    pub values: Vec<f32>,
    /// Last nearest triangle in each mesh.
    near: [u32; 3],
}

/// What a tile needs to know about where it is.
pub struct Place {
    pub frame: Frame,
    /// Grid cells per axis; samples on the grid's outer faces are sealed.
    pub grid: [i32; 3],
    pub origin: [i32; 3],
    /// Samples per axis, at most `N`.
    pub count: [usize; 3],
}
impl Place {
    /// Centre of a full tile; a partial one lies within the same reach of it.
    fn middle(&self) -> [f64; 3] {
        let [i, j, l] = self.origin.map(|o| o as f64 + 15.5);
        self.frame.at(i, j, l)
    }
}

struct Work<'a> {
    s: &'a Scene,
    p: &'a Place,
    holes: Vec<[f32; 3]>,
    /// Distance from a block's centre to its samples, one group per (j, l).
    spread: [V; 16],
    /// Values nearer zero than this are treated as just outside.
    snap: f32,
    sure: f32,
}

impl Tile {
    pub fn new() -> Tile {
        Tile {
            tables: Tables::new(),
            value: vec![0.0; ROWS * N],
            lattice: vec![0.0; ROWS * N],
            lattice_done: vec![0; ROWS],
            inside: vec![0; ROWS],
            exact: vec![0; ROWS],
            open: vec![0; ROWS],
            blocks: core::array::from_fn(|_| vec![0.0; G * G * G]),
            edges: core::array::from_fn(|_| vec![0; ROWS]),
            first: core::array::from_fn(|_| vec![0; ROWS]),
            vertices: Vec::new(),
            triangles: Vec::new(),
            soup: Vec::new(),
            normals: Vec::new(),
            shading: Vec::new(),
            beside: vec![0; ROWS],
            values: Vec::new(),
            near: [0; 3],
        }
    }

    /// Returns the triangle count; vertices, triangles, soup and normals hold the mesh.
    pub fn extract(&mut self, s: &Scene, p: &Place) -> usize {
        self.vertices.clear();
        self.triangles.clear();
        self.soup.clear();
        self.normals.clear();
        self.shading.clear();
        let step = [len(p.frame.u), len(p.frame.v), len(p.frame.w)];
        let w = Work::new(s, p, snap_for(step));
        if !self.classify(&w) {
            return 0;
        }
        self.settle(&w);
        self.seal(p);
        self.cross(&w);
        self.polygonise(p, step);
        self.triangles.len() / 3
    }

    /// Which samples are inside, one word per row, for filters that work on the
    /// sampled solid. `beside` and `values` say where its surface runs. The
    /// grid's faces are not sealed.
    pub fn sample(&mut self, s: &Scene, p: &Place) -> &[u32] {
        let w = Work::new(s, p, snap_for([len(p.frame.u), len(p.frame.v), len(p.frame.w)]));
        self.classify(&w);
        self.settle(&w);
        self.cross(&w);
        self.values.clear();
        for row in 0..ROWS {
            let mut rest = self.beside[row];
            while rest != 0 {
                self.values.push(self.value[row * N + rest.trailing_zeros() as usize]);
                rest &= rest - 1;
            }
        }
        &self.inside
    }

    fn block_at(p: &Place, b: [usize; 3]) -> [f64; 3] {
        let at = |a: usize| p.origin[a] as f64 + b[a] as f64 * 4.0 + 1.5;
        p.frame.at(at(0), at(1), at(2))
    }

    /// Bound every sample. Returns false when nothing in the tile can cross.
    fn classify(&mut self, w: &Work) -> bool {
        let (s, p) = (w.s, w.p);
        let all = !0u32 >> (N - p.count[0]);
        let mid = p.middle();
        let reach = w.radius(15.5, 15.5, 15.5);
        let meshes = [s.mesh.as_ref(), s.keep_in.as_ref(), s.keep_out.as_ref()];
        let mut around = [Span::between(splat(0.0), splat(0.0)); 3];
        // Hints must name triangles of this scene's meshes.
        self.near = [0; 3];
        for k in 0..3 {
            if let Some(m) = meshes[k] {
                let d = m.measure_at(mid, &mut self.near[k], k == 0 && m.reliable);
                around[k] = w.bound(m, d, splat(reach), k == 0);
            }
        }
        let every = Span::between(splat(f32::NEG_INFINITY), splat(f32::INFINITY));
        let bounds = |d: [Span; 3]| s.combine(d[0], every, s.keep_in.as_ref().map(|_| d[1]), s.keep_out.as_ref().map(|_| d[2]), None);
        // A built-in shape's distance is cheap and exact at every sample, but
        // the same bounds still tell which blocks need no lattice.
        let object = matches!(s.object, Object::Mesh);
        let shape_at = |q: [f64; 3]| lanes(s.shape(&q.map(|x| splat(x as f32))))[0];
        let shape_noise = q_noise(p);
        let near_shape = |d: f32, r: f32| Span::between(splat(d - r - shape_noise), splat(d + r + shape_noise));
        if !object {
            around[0] = near_shape(shape_at(mid), reach);
        }
        // Far enough inside that only the lattice is left: skip per-block bounds.
        let mut deep = false;
        let f = bounds(around);
        if lanes(f.lo)[0] > w.sure {
            self.fill(p, 0);
            return false;
        }
        if w.holes.is_empty() && lanes(f.hi)[0] < -w.sure {
            self.fill(p, all);
            let capped = w.on_grid_face();
            if capped {
                // Sealing evaluates the samples behind the cap.
                self.tables.fill(s, &p.frame, p.origin);
            }
            return capped;
        }
        if s.keep_in.is_none() && s.keep_out.is_none() && lanes(around[0].hi)[0] < -s.settled_depth(w.radius(4.0, 0.0, 0.0)) {
            deep = true;
        }
        self.tables.fill(s, &p.frame, p.origin);
        self.lattice_done.fill(0);

        // Per-block bounds and verdicts: 1 outside, 2 inside, 0 undecided.
        let nb = [p.count[0].div_ceil(4), p.count[1].div_ceil(4), p.count[2].div_ceil(4)];
        let mut verdict = [0u8; G * G * G];
        if !deep {
            let r = w.radius(1.5, 1.5, 1.5);
            for bl in 0..nb[2] {
                for bj in 0..nb[1] {
                    for bi in 0..nb[0] {
                        let b = bi + G * (bj + G * bl);
                        let c = Self::block_at(p, [bi, bj, bl]);
                        let mut d = around;
                        if !object {
                            d[0] = near_shape(shape_at(c), r);
                        }
                        for k in 0..3 {
                            if let Some(m) = meshes[k] {
                                let v = m.measure_at(c, &mut self.near[k], k == 0 && m.reliable);
                                self.blocks[k][b] = v;
                                d[k] = w.bound(m, v, splat(r), k == 0);
                            }
                        }
                        let f = bounds(d);
                        verdict[b] = if lanes(f.lo)[0] > w.sure {
                            1
                        } else if w.holes.is_empty() && lanes(f.hi)[0] < -w.sure {
                            2
                        } else {
                            0
                        };
                    }
                }
            }
        }

        for l in 0..p.count[2] {
            for j in 0..p.count[1] {
                let row = l * N + j;
                let blocks = &verdict[G * (j / 4 + G * (l / 4))..][..G];
                let mut need = 0u32;
                let mut inside = 0u32;
                for (g, v) in blocks.iter().enumerate().take(nb[0]) {
                    match v {
                        0 => need |= 1 << g,
                        2 => inside |= 15 << (g * 4),
                        _ => {}
                    }
                }
                let (mut exact, mut open) = (0u32, 0u32);
                if need != 0 {
                    self.tables.lattice_row(s, j, l, need, &mut self.lattice[row * N..row * N + N]);
                    self.lattice_done[row] = need as u8;
                }
                let at = self.tables.row_position(&p.frame, (p.origin[1] + j as i32) as f64, (p.origin[2] + l as i32) as f64);
                let mut rest = need;
                while rest != 0 {
                    let g = rest.trailing_zeros() as usize;
                    rest &= rest - 1;
                    let pos = self.tables.positions(&at, g);
                    let mut d = around;
                    if !object {
                        d[0] = Span::exact(s.shape(&pos));
                    } else if !deep {
                        let b = g + G * (j / 4 + G * (l / 4));
                        for k in 0..3 {
                            if let Some(m) = meshes[k] {
                                d[k] = w.bound(m, self.blocks[k][b], w.spread[(j & 3) + 4 * (l & 3)], k == 0);
                            }
                        }
                    }
                    let hole = if w.holes.is_empty() { None } else { Some(s.hole_value(&w.holes, &pos)) };
                    let f = s.combine(
                        d[0],
                        Span::exact(load(&self.lattice, row * N + g * 4)),
                        s.keep_in.as_ref().map(|_| d[1]),
                        s.keep_out.as_ref().map(|_| d[2]),
                        hole,
                    );
                    let v = w.snapped(f.lo);
                    let neg = v128_bitselect(f32x4_lt(v, splat(0.0)), f32x4_lt(f.hi, splat(-w.sure)), f.ex);
                    let known = v128_or(f.ex, v128_or(neg, f32x4_gt(f.lo, splat(w.sure))));
                    store(&mut self.value, row * N + g * 4, select(v128_or(f.ex, v128_not(neg)), v, f.hi));
                    inside |= (i32x4_bitmask(neg) as u32) << (g * 4);
                    exact |= (i32x4_bitmask(f.ex) as u32) << (g * 4);
                    open |= (!i32x4_bitmask(known) as u32 & 15) << (g * 4);
                }
                self.inside[row] = inside & all;
                self.exact[row] = exact;
                self.open[row] = open & all;
            }
        }
        true
    }

    /// Give every row the same samples `inside`, with no values yet.
    fn fill(&mut self, p: &Place, inside: u32) {
        self.lattice_done.fill(0);
        for l in 0..p.count[2] {
            for j in 0..p.count[1] {
                let row = l * N + j;
                self.inside[row] = inside;
                self.exact[row] = 0;
                self.open[row] = 0;
            }
        }
    }

    /// Evaluate the samples whose sign the bounds left open.
    fn settle(&mut self, w: &Work) {
        for l in 0..w.p.count[2] {
            for j in 0..w.p.count[1] {
                let open = self.open[l * N + j];
                if open != 0 {
                    self.measure(w, j, l, open, true);
                }
            }
        }
    }

    /// Exact values for the samples of row (j, l) in `mask`.
    fn measure(&mut self, w: &Work, j: usize, l: usize, mask: u32, decide: bool) {
        let (s, p) = (w.s, w.p);
        let row = l * N + j;
        let mut need = 0u32;
        for g in 0..G {
            if mask >> (g * 4) & 15 != 0 {
                need |= 1 << g;
            }
        }
        let missing = need & !(self.lattice_done[row] as u32);
        if missing != 0 {
            self.tables.lattice_row(s, j, l, missing, &mut self.lattice[row * N..row * N + N]);
            self.lattice_done[row] |= missing as u8;
        }
        let (gj, gl) = ((p.origin[1] + j as i32) as f64, (p.origin[2] + l as i32) as f64);
        let at = self.tables.row_position(&p.frame, gj, gl);
        let meshes = [s.mesh.as_ref(), s.keep_in.as_ref(), s.keep_out.as_ref()];
        while need != 0 {
            let g = need.trailing_zeros() as usize;
            need &= need - 1;
            let pos = self.tables.positions(&at, g);
            let some = mask >> (g * 4) & 15;
            let mut d = [[0f32; 4]; 3];
            for i in 0..4 {
                if some >> i & 1 == 0 {
                    continue;
                }
                let q = p.frame.at((p.origin[0] + (g * 4 + i) as i32) as f64, gj, gl);
                for k in 0..3 {
                    if let Some(m) = meshes[k] {
                        d[k][i] = m.measure_at(q, &mut self.near[k], k == 0);
                    }
                }
            }
            let object = if s.mesh.is_some() { from(d[0]) } else { s.shape(&pos) };
            let hole = if w.holes.is_empty() { None } else { Some(s.hole_value(&w.holes, &pos)) };
            let f = s.combine(
                Span::exact(object),
                Span::exact(load(&self.lattice, row * N + g * 4)),
                s.keep_in.as_ref().map(|_| Span::exact(from(d[1]))),
                s.keep_out.as_ref().map(|_| Span::exact(from(d[2]))),
                hole,
            );
            let v = lanes(w.snapped(f.lo));
            for i in 0..4 {
                if some >> i & 1 == 0 {
                    continue;
                }
                let bit = 1u32 << (g * 4 + i);
                let mut x = v[i];
                if decide {
                    if x < 0.0 {
                        self.inside[row] |= bit;
                    } else {
                        self.inside[row] &= !bit;
                    }
                } else if (x < 0.0) != (self.inside[row] & bit != 0) {
                    // Rounding at the edge of a bound: keep the settled sign.
                    x = if x < 0.0 { w.snap } else { -w.snap };
                }
                self.value[row * N + g * 4 + i] = x;
                self.exact[row] |= bit;
            }
        }
    }

    /// Put every sample on the grid's outer faces outside.
    fn seal(&mut self, p: &Place) {
        let [ni, nj, nl] = p.count;
        let all = !0u32 >> (N - ni);
        let mut ends = 0u32;
        if p.origin[0] == 0 {
            ends |= 1;
        }
        if p.origin[0] + ni as i32 - 1 == p.grid[0] {
            ends |= 1 << (ni - 1);
        }
        for l in 0..nl {
            for j in 0..nj {
                let (gj, gl) = (p.origin[1] + j as i32, p.origin[2] + l as i32);
                let face = gj == 0 || gj == p.grid[1] || gl == 0 || gl == p.grid[2];
                let row = l * N + j;
                let mut cut = self.inside[row] & if face { all } else { ends };
                self.inside[row] &= !cut;
                self.exact[row] |= cut;
                while cut != 0 {
                    self.value[row * N + cut.trailing_zeros() as usize] = 1.0;
                    cut &= cut - 1;
                }
            }
        }
    }

    /// Find the edges that cross the surface and evaluate their ends.
    fn cross(&mut self, w: &Work) {
        let [ni, nj, nl] = w.p.count;
        let wide = !0u32 >> (N - ni) >> 1;
        self.beside.fill(0);
        for l in 0..nl {
            for j in 0..nj {
                let row = l * N + j;
                let a = self.inside[row];
                self.edges[0][row] = (a ^ (a >> 1)) & wide;
                self.edges[1][row] = if j + 1 < nj { a ^ self.inside[row + 1] } else { 0 };
                self.edges[2][row] = if l + 1 < nl { a ^ self.inside[row + N] } else { 0 };
            }
        }
        for l in 0..nl {
            for j in 0..nj {
                let row = l * N + j;
                let x = self.edges[0][row];
                let mut ends = x | (x << 1) | self.edges[1][row] | self.edges[2][row];
                if j > 0 {
                    ends |= self.edges[1][row - 1];
                }
                if l > 0 {
                    ends |= self.edges[2][row - N];
                }
                self.beside[row] = ends;
                let missing = ends & !self.exact[row];
                if missing != 0 {
                    self.measure(w, j, l, missing, false);
                }
            }
        }
    }

    fn polygonise(&mut self, p: &Place, step: [f64; 3]) {
        let [ni, nj, nl] = p.count;
        let f = &p.frame;
        let strides = [1usize, N, N * N];
        for l in 0..nl {
            for j in 0..nj {
                let row = l * N + j;
                let (gj, gl) = ((p.origin[1] + j as i32) as f64, (p.origin[2] + l as i32) as f64);
                for a in 0..3 {
                    self.first[a][row] = (self.vertices.len() / 3) as u32;
                    let dir = [f.u, f.v, f.w][a];
                    // Keep crossings off the grid points, so no two coincide,
                    // but never by more than half the tolerance. (Not `clamp`:
                    // its panic message would link in float formatting.)
                    let least = (1.0 / 4096.0f64).min(5e-4 / step[a]) as f32;
                    let mut mask = self.edges[a][row];
                    while mask != 0 {
                        let i = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        let at = row * N + i;
                        let (va, vb) = (self.value[at], self.value[at + strides[a]]);
                        let t = (va / (va - vb)).max(least).min(1.0 - least) as f64;
                        let o = f.at((p.origin[0] + i as i32) as f64, gj, gl);
                        let to = [(1, 0, 0), (0, 1, 0), (0, 0, 1)][a];
                        let end = f.at((p.origin[0] + i as i32 + to.0) as f64, gj + to.1 as f64, gl + to.2 as f64);
                        for k in 0..3 {
                            self.vertices.push(between(o[k] + t * dir[k], o[k], end[k]));
                        }
                    }
                }
            }
        }
        for l in 0..nl - 1 {
            for j in 0..nj - 1 {
                let r = [l * N + j, l * N + j + 1, (l + 1) * N + j, (l + 1) * N + j + 1];
                let m = r.map(|r| self.inside[r]);
                let any = m[0] | m[1] | m[2] | m[3];
                let every = m[0] & m[1] & m[2] & m[3];
                let mut active = (any | any >> 1) & !(every & every >> 1) & (!0u32 >> (N - ni)) >> 1;
                while active != 0 {
                    let i = active.trailing_zeros();
                    active &= active - 1;
                    let pair = |m: u32| m >> i & 3;
                    // Corners run round the cube: 0,1 on row 0; 3,2 on row 1.
                    let turn = |m: u32| (m >> 1 | m << 1) & 3;
                    let cube = pair(m[0]) | turn(pair(m[1])) << 2 | pair(m[2]) << 4 | turn(pair(m[3])) << 6;
                    let (from, to) = (table::START[cube as usize] as usize, table::START[cube as usize + 1] as usize);
                    let id = |edge: u8| {
                        const EDGE: [(u8, u8, u8); 12] = [
                            (0, 0, 0), (1, 0, 1), (0, 1, 0), (1, 0, 0), (0, 2, 0), (1, 2, 1),
                            (0, 3, 0), (1, 2, 0), (2, 0, 0), (2, 0, 1), (2, 1, 1), (2, 1, 0),
                        ];
                        let (a, q, di) = EDGE[edge as usize];
                        let row = r[q as usize];
                        let below = (1u32 << (i + di as u32)) - 1;
                        self.first[a as usize][row] + (self.edges[a as usize][row] & below).count_ones()
                    };
                    for t in from..to {
                        let e = &table::TRIANGLES[t * 3..t * 3 + 3];
                        self.triangles.extend_from_slice(&[id(e[0]), id(e[1]), id(e[2])]);
                    }
                }
            }
        }
        self.expand();
    }

    /// Unindexed positions and unit face normals.
    fn expand(&mut self) {
        let n = self.triangles.len() / 3;
        self.soup.reserve(n * 9);
        self.normals.reserve(n * 3);
        self.shading.reserve(n * 9);
        for t in self.triangles.chunks_exact(3) {
            let v: [[f32; 3]; 3] = core::array::from_fn(|k| {
                let o = t[k] as usize * 3;
                [self.vertices[o], self.vertices[o + 1], self.vertices[o + 2]]
            });
            for c in &v {
                self.soup.extend_from_slice(c);
            }
            let e = |k: usize| [(v[k][0] - v[0][0]) as f64, (v[k][1] - v[0][1]) as f64, (v[k][2] - v[0][2]) as f64];
            let (a, b) = (e(1), e(2));
            let c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
            let size = len(c);
            let inv = if size > 1e-12 { 1.0 / size } else { 0.0 };
            let c = c.map(|x| (x * inv) as f32);
            self.normals.extend_from_slice(&c);
            for _ in 0..3 {
                self.shading.extend_from_slice(&c);
            }
        }
    }
}

/// Bound on the f32 error of a built-in shape's distance.
fn q_noise(p: &Place) -> f32 {
    let f = &p.frame;
    let size = |k: usize| f.o[k].abs() + (p.origin[0] as f64 + 32.0) * f.u[k].abs() + (p.origin[1] as f64 + 32.0) * f.v[k].abs() + (p.origin[2] as f64 + 32.0) * f.w[k].abs();
    ((size(0) + size(1) + size(2)) * 2e-6) as f32
}

/// Values nearer zero than this, in mm, are treated as just outside.
fn snap_for(step: [f64; 3]) -> f32 {
    (step[0].min(step[1]).min(step[2]) * 1e-4).min(1e-4) as f32
}

/// Round `x` to single precision without reaching either end of its edge. This
/// moves it by at most one f32 step, which the caller keeps below tolerance.
fn between(x: f64, from: f64, to: f64) -> f32 {
    let (lo, hi) = (from.min(to) as f32, from.max(to) as f32);
    let x = x as f32;
    if lo == hi { x } else { x.max(lo.next_up()).min(hi.next_down()) }
}

fn len(a: [f64; 3]) -> f64 {
    (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt()
}

impl Work<'_> {
    fn new<'a>(s: &'a Scene, p: &'a Place, snap: f32) -> Work<'a> {
        let mut w = Work { s, p, holes: Vec::new(), spread: [splat(0.0); 16], snap, sure: snap.max(1e-5) };
        for l in 0..4 {
            for j in 0..4 {
                w.spread[j + 4 * l] = from(core::array::from_fn(|i| w.radius(i as f64 - 1.5, j as f64 - 1.5, l as f64 - 1.5)));
            }
        }
        if s.has_holes() {
            w.holes = s.holes_near(p.middle(), w.radius(15.5, 15.5, 15.5) as f64);
        }
        w
    }
    /// Upper bound on the length of a step of (i, j, l) samples, for either sign of each.
    fn radius(&self, i: f64, j: f64, l: f64) -> f32 {
        let f = &self.p.frame;
        let mut r = 0f64;
        for (y, z) in [(j, l), (-j, l), (j, -l), (-j, -l)] {
            r = r.max(len(core::array::from_fn(|k| i * f.u[k] + y * f.v[k] + z * f.w[k])));
        }
        (r * 1.000001) as f32
    }
    /// Distance bounds `r` away from a point at distance `d`.
    #[inline(always)]
    fn bound(&self, m: &Mesh, d: f32, r: V, signed: bool) -> Span {
        let r = add(r, splat(m.noise));
        if signed && !m.reliable {
            // The sign may flip off the surface: only the magnitude is bounded.
            let far = add(splat(d), r);
            return Span::between(neg(far), far);
        }
        let lo = sub(splat(d), r);
        Span::between(if signed { lo } else { max(lo, splat(0.0)) }, add(splat(d), r))
    }
    #[inline(always)]
    fn snapped(&self, v: V) -> V {
        select(f32x4_lt(abs(v), splat(self.snap)), splat(self.snap), v)
    }
    fn on_grid_face(&self) -> bool {
        (0..3).any(|a| self.p.origin[a] == 0 || self.p.origin[a] + self.p.count[a] as i32 - 1 == self.p.grid[a])
    }
}
