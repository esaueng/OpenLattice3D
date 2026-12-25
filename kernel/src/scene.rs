//! The material field: object distance combined with a lattice, matching
//! `src/geometry/lattice.ts`. Values are mm-scaled, negative inside.
//!
//! Every quantity a sample depends on is computed from whole-grid indices, so
//! a sample shared by two tiles has the same bits in both.
use crate::bvh::Mesh;
use crate::simd::*;
use core::arch::wasm32::*;
use core::f64::consts::PI;

/// Samples per axis of one tile.
pub const N: usize = 32;
const WAVES: usize = 64;
const TAU: f64 = 2.0 * PI;
const GRADIENT_FLOOR: f64 = 1e-4;

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Gyroid,
    SchwarzP,
    SchwarzD,
    Neovius,
    Iwp,
    Spinodal,
    Bcc,
    Octet,
    Diamond,
    Voronoi,
    Hexagon,
    Triangle,
}
#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    SurfaceOnly,
    NoShell,
    ShellCore,
    Conformal,
}
#[derive(Clone, Copy)]
pub enum Object {
    Mesh,
    Sphere(f32),
    Cube(f32),
    Cylinder(f32, f32),
    Torus(f32, f32),
    Capsule(f32, f32),
}

/// Where samples are: `o + i·u + j·v + l·w`, in whole-grid indices.
#[derive(Clone, Copy)]
pub struct Frame {
    pub o: [f64; 3],
    pub u: [f64; 3],
    pub v: [f64; 3],
    pub w: [f64; 3],
}
impl Frame {
    #[inline(always)]
    pub fn at(&self, i: f64, j: f64, l: f64) -> [f64; 3] {
        let f = |a: usize| self.o[a] + i * self.u[a] + j * self.v[a] + l * self.w[a];
        [f(0), f(1), f(2)]
    }
}

pub struct Scene {
    pub kind: Kind,
    cell: f64,
    half: f32,
    pub mode: Mode,
    shell: f32,
    depth: f32,
    blend: f32,
    grade_amplitude: f32,
    grade_falloff: f32,
    grade_skin: f32,
    /// World mm to lattice cell coordinates (mm), row-major.
    m: [f64; 9],
    scale: [f64; 3],
    seed: u32,
    pub object: Object,
    pub mesh: Option<Mesh>,
    pub keep_in: Option<Mesh>,
    pub keep_out: Option<Mesh>,
    keep_in_depth: f32,
    keep_out_skin: f32,
    hole_axis: usize,
    hole_radius: f32,
    holes: Vec<[f64; 3]>,
    /// Wave vectors (rad/mm in world space) and phases.
    waves: Vec<[f64; 4]>,
    segments: Vec<Segment>,
    odd_segments: Vec<Segment>,
}

/// JS `ToInt32` of a double that is known to fit in i64.
fn to_i32(x: f64) -> i32 {
    x as i64 as i32
}
fn seeded(h: f64, seed: u32) -> f64 {
    if seed == 0 { h } else { h + (seed as i32).wrapping_mul(-1640531527) as f64 }
}
fn hash_wave(index: usize, comp: usize, seed: u32) -> f64 {
    let h = to_i32(seeded(index as f64 * 1597334677.0 + comp as f64 * 3812015801.0, seed));
    let h = to_i32((h ^ (h >> 13)) as f64 * 2654435761.0);
    ((h ^ (h >> 16)) & 0x7fff_ffff) as f64 / 0x7fff_ffff as f64
}
fn hash_site(c: [i64; 3], comp: usize, seed: u32) -> f64 {
    let h = c[0] as f64 * 374761393.0 + c[1] as f64 * 668265263.0 + c[2] as f64 * 1274126177.0 + comp as f64 * 1911520717.0;
    let h = to_i32(seeded(h, seed));
    let h = to_i32((h ^ (h >> 13)) as f64 * 1274126177.0);
    ((h ^ (h >> 16)) & 0x7fff_ffff) as f64 / 0x7fff_ffff as f64 * 0.8 + 0.1
}

/// A strut in lattice millimetres, relative to a symmetry centre.
struct Segment {
    a: [f32; 3],
    d: [f32; 3],
    inv: f32,
}
impl Segment {
    fn new(a: [f64; 3], b: [f64; 3], s: [f64; 3]) -> Segment {
        let a = [a[0] * s[0], a[1] * s[1], a[2] * s[2]];
        let d = [b[0] * s[0] - a[0], b[1] * s[1] - a[1], b[2] * s[2] - a[2]];
        Segment {
            a: a.map(|x| x as f32),
            d: d.map(|x| x as f32),
            inv: (1.0 / (d[0] * d[0] + d[1] * d[1] + d[2] * d[2])) as f32,
        }
    }
    #[inline(always)]
    fn dist2(&self, p: &[V; 3]) -> V {
        let r = [sub(p[0], splat(self.a[0])), sub(p[1], splat(self.a[1])), sub(p[2], splat(self.a[2]))];
        let d = [splat(self.d[0]), splat(self.d[1]), splat(self.d[2])];
        let t = mul(dot(&r, &d), splat(self.inv));
        let t = min(max(t, splat(0.0)), splat(1.0));
        let g = [sub(r[0], mul(t, d[0])), sub(r[1], mul(t, d[1])), sub(r[2], mul(t, d[2]))];
        dot(&g, &g)
    }
}

/// The diamond cell splits into 8 octants. Those at an even step from each
/// other hold an atom at their centre bonded to four alternate corners; the
/// rest are empty. Returns, relative to an octant's centre, every bond that is
/// nearest to some point of it; `odd` is 1 for an empty octant.
fn diamond_bonds(cell: f64, scale: [f64; 3], odd: i32) -> Vec<Segment> {
    let q = cell / 4.0;
    let bonds = |reach: [i32; 3], keep: &dyn Fn(i32) -> bool| {
        let mut list: Vec<([f64; 3], [f64; 3])> = Vec::new();
        for x in -reach[0]..=reach[0] {
            for y in -reach[1]..=reach[1] {
                for z in -reach[2]..=reach[2] {
                    if (x + y + z + odd) & 1 != 0 || !keep(x.abs() + y.abs() + z.abs()) {
                        continue;
                    }
                    let c = [x, y, z].map(|i| i as f64 * 2.0 * q);
                    for d in [[-q, -q, -q], [q, q, -q], [q, -q, q], [-q, q, q]] {
                        list.push((c, [c[0] + d[0], c[1] + d[1], c[2] + d[2]]));
                    }
                }
            }
        }
        list
    };
    let pack = |list: &[([f64; 3], [f64; 3])]| list.iter().map(|b| Segment::new(b.0, b.1, scale)).collect();
    // Bonds of the octant itself, or those of its face neighbours that touch it.
    let mut own = bonds([1; 3], &|steps| steps == odd);
    own.retain(|b| b.1.iter().all(|x| x.abs() < 1.5 * q));
    let (low, high) = (scale.iter().fold(f64::MAX, |a, &b| a.min(b)), scale.iter().fold(0f64, |a, &b| a.max(b)));
    if high - low < 1e-9 * high {
        return pack(&own);
    }
    // Stretched, a bond of a farther octant can be nearer. Cut the octant into
    // small boxes; in each, a bond counts unless it is certainly not nearest.
    let octant = scale.map(|s| 2.0 * q * s);
    let side = (octant[0] * octant[1] * octant[2] / 512.0).cbrt();
    let count = octant.map(|o| (o / side).ceil() as i32);
    let step: [f64; 3] = core::array::from_fn(|a| octant[a] / count[a] as f64);
    let slack = (step[0] * step[0] + step[1] * step[1] + step[2] * step[2]).sqrt() / 2.0;
    let mut centres = Vec::new();
    for i in 0..count[0] {
        for j in 0..count[1] {
            for k in 0..count[2] {
                centres.push(core::array::from_fn::<f64, 3, _>(|a| ([i, j, k][a] as f64 + 0.5) * step[a] - octant[a] / 2.0));
            }
        }
    }
    let distance = |p: &[f64; 3], b: &([f64; 3], [f64; 3])| {
        let d: [f64; 3] = core::array::from_fn(|a| (b.1[a] - b.0[a]) * scale[a]);
        let r: [f64; 3] = core::array::from_fn(|a| p[a] - b.0[a] * scale[a]);
        let t = (r[0] * d[0] + r[1] * d[1] + r[2] * d[2]) / (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
        let t = t.clamp(0.0, 1.0);
        (0..3).map(|a| (r[a] - t * d[a]).powi(2)).sum::<f64>().sqrt()
    };
    let nearest = |p: &[f64; 3], list: &[([f64; 3], [f64; 3])]| list.iter().map(|b| distance(p, b)).fold(f64::MAX, f64::min);
    let farthest = centres.iter().map(|p| nearest(p, &own)).fold(0.0, f64::max) + 2.0 * slack;
    let all = bonds(octant.map(|o| (farthest / o) as i32 + 2), &|_| true);
    let mut used = vec![false; all.len()];
    for p in &centres {
        let limit = nearest(p, &all) + 2.0 * slack;
        for (b, used) in all.iter().zip(&mut used) {
            *used = *used || distance(p, b) <= limit;
        }
    }
    let list: Vec<_> = all.into_iter().zip(used).filter(|b| b.1).map(|b| b.0).collect();
    pack(&list)
}

#[inline(always)]
fn dot(a: &[V; 3], b: &[V; 3]) -> V {
    add(add(mul(a[0], b[0]), mul(a[1], b[1])), mul(a[2], b[2]))
}

/// e^x for x <= 0, by a degree-6 polynomial (relative error below 1e-6).
fn exp_neg(x: V) -> V {
    let x = max(x, splat(-80.0));
    let n = f32x4_nearest(mul(x, splat(core::f32::consts::LOG2_E)));
    let r = sub(sub(x, mul(n, splat(0.693_359_4))), mul(n, splat(-2.121_944_4e-4)));
    let mut p = splat(1.0 / 720.0);
    for c in [1.0 / 120.0, 1.0 / 24.0, 1.0 / 6.0, 0.5, 1.0, 1.0] {
        p = add(mul(p, r), splat(c));
    }
    let e = i32x4_shl(i32x4_add(i32x4_trunc_sat_f32x4(n), i32x4_splat(127)), 23);
    mul(p, e)
}

/// A value known only to lie in `lo..=hi`; exact where `ex` is set, and then `lo` is it.
#[derive(Clone, Copy)]
pub struct Span {
    pub lo: V,
    pub hi: V,
    pub ex: V,
}
impl Span {
    #[inline(always)]
    pub fn exact(v: V) -> Span {
        Span { lo: v, hi: v, ex: i32x4_splat(-1) }
    }
    #[inline(always)]
    pub fn between(lo: V, hi: V) -> Span {
        Span { lo, hi, ex: i32x4_splat(0) }
    }
    #[inline(always)]
    fn plus(self, c: f32) -> Span {
        Span { lo: add(self.lo, splat(c)), hi: add(self.hi, splat(c)), ex: self.ex }
    }
    #[inline(always)]
    fn negated(self) -> Span {
        Span { lo: neg(self.hi), hi: neg(self.lo), ex: self.ex }
    }
    #[inline(always)]
    fn max(self, b: Span) -> Span {
        let ex = v128_or(
            v128_and(self.ex, b.ex),
            v128_or(v128_and(self.ex, f32x4_ge(self.lo, b.hi)), v128_and(b.ex, f32x4_ge(b.lo, self.hi))),
        );
        Span { lo: max(self.lo, b.lo), hi: max(self.hi, b.hi), ex }
    }
    /// `smoothMin` of lattice.ts; exactly the smaller value once the two are `k` apart.
    #[inline(always)]
    fn smooth_min(self, b: Span, k: f32) -> Span {
        let kv = splat(k);
        let s = |x: V, y: V| {
            if k <= 0.0 {
                return min(x, y);
            }
            let h = div(max(sub(kv, abs(sub(x, y))), splat(0.0)), kv);
            sub(min(x, y), mul(mul(mul(h, h), h), splat(k / 6.0)))
        };
        let clear = |x: V, y: V| f32x4_ge(sub(y, x), kv);
        let ex = v128_or(
            v128_and(self.ex, b.ex),
            v128_or(v128_and(self.ex, clear(self.hi, b.lo)), v128_and(b.ex, clear(b.hi, self.lo))),
        );
        Span { lo: s(self.lo, b.lo), hi: s(self.hi, b.hi), ex }
    }
}

impl Scene {
    /// Layout written by `encodeScene` in `src/workers/kernel/scene.ts`.
    pub fn parse(c: &[f64], mesh: Option<Mesh>, keep_in: Option<Mesh>, keep_out: Option<Mesh>) -> Option<Scene> {
        let kind = [
            Kind::Gyroid, Kind::SchwarzP, Kind::SchwarzD, Kind::Neovius, Kind::Iwp, Kind::Spinodal,
            Kind::Bcc, Kind::Octet, Kind::Diamond, Kind::Voronoi, Kind::Hexagon, Kind::Triangle,
        ][c[0] as usize];
        let sheet = matches!(kind, Kind::Gyroid | Kind::SchwarzP | Kind::SchwarzD | Kind::Neovius | Kind::Iwp | Kind::Spinodal);
        let (a, b) = (c[25] as f32, c[26] as f32);
        let holes = c[31] as usize;
        let mut s = Scene {
            kind,
            cell: c[1],
            half: ((if sheet { c[2] } else { c[3] }) * 0.5) as f32,
            mode: [Mode::SurfaceOnly, Mode::NoShell, Mode::ShellCore, Mode::Conformal][c[4] as usize],
            shell: c[5] as f32,
            depth: c[6] as f32,
            blend: c[7] as f32,
            grade_amplitude: c[8] as f32,
            grade_falloff: c[9] as f32,
            grade_skin: c[10] as f32,
            m: core::array::from_fn(|i| c[11 + i]),
            scale: [c[20], c[21], c[22]],
            seed: c[23] as u32,
            object: match c[24] as u32 {
                0 => Object::Mesh,
                1 => Object::Sphere(a),
                2 => Object::Cube(a),
                3 => Object::Cylinder(a, b),
                4 => Object::Torus(a, b),
                _ => Object::Capsule(a, b),
            },
            mesh,
            keep_in,
            keep_out,
            keep_in_depth: c[27] as f32,
            keep_out_skin: c[28] as f32,
            hole_axis: c[29] as usize,
            hole_radius: c[30] as f32,
            holes: (0..holes).map(|i| [c[32 + i * 3], c[33 + i * 3], c[34 + i * 3]]).collect(),
            waves: Vec::new(),
            segments: Vec::new(),
            odd_segments: Vec::new(),
        };
        if matches!(s.object, Object::Mesh) && s.mesh.is_none() {
            return None;
        }
        s.build_lattice();
        Some(s)
    }

    fn build_lattice(&mut self) {
        let (m, l) = (self.m, self.cell);
        let k0 = TAU / l;
        // A wave along lattice vector k is the world wave mᵀk.
        let world = |k: [f64; 3], phase: f64| {
            [m[0] * k[0] + m[3] * k[1] + m[6] * k[2], m[1] * k[0] + m[4] * k[1] + m[7] * k[2], m[2] * k[0] + m[5] * k[1] + m[8] * k[2], phase]
        };
        match self.kind {
            Kind::Gyroid | Kind::SchwarzP | Kind::SchwarzD | Kind::Neovius | Kind::Iwp => {
                self.waves = vec![world([k0, 0.0, 0.0], 0.0), world([0.0, k0, 0.0], 0.0), world([0.0, 0.0, k0], 0.0)];
            }
            Kind::Spinodal => {
                self.waves = (0..WAVES)
                    .map(|i| {
                        let phi = TAU * hash_wave(i, 0, self.seed);
                        let c = 1.0 - 2.0 * hash_wave(i, 1, self.seed);
                        let s = (1.0 - c * c).sqrt();
                        world([k0 * s * phi.cos(), k0 * s * phi.sin(), k0 * c], TAU * hash_wave(i, 2, self.seed))
                    })
                    .collect();
            }
            Kind::Bcc | Kind::Octet => {
                // Folded into the positive octant about the cell centre: the
                // cell is mirror-symmetric in all three axes.
                let h = l / 2.0;
                let (o, x, y, z, c) = ([0.0; 3], [h, 0.0, 0.0], [0.0, h, 0.0], [0.0, 0.0, h], [h, h, h]);
                let list = if self.kind == Kind::Bcc {
                    vec![(o, c), ([0.0, h, h], c), ([h, 0.0, h], c), ([h, h, 0.0], c)]
                } else {
                    vec![(x, c), (y, c), (z, c), (x, y), (y, z), (z, x)]
                };
                self.segments = list.iter().map(|s| Segment::new(s.0, s.1, self.scale)).collect();
            }
            Kind::Diamond => {
                self.segments = diamond_bonds(l, self.scale, 0);
                self.odd_segments = diamond_bonds(l, self.scale, 1);
            }
            _ => {}
        }
    }

    /// Depth below which the shell and band no longer touch lattice values up to `margin` mm.
    pub fn settled_depth(&self, margin: f32) -> f32 {
        self.shell.max(self.depth) + self.blend + margin
    }

    pub fn has_holes(&self) -> bool {
        !self.holes.is_empty()
    }

    /// Combine an object distance, lattice value and constraint distances.
    #[inline(always)]
    pub fn combine(&self, d: Span, lat: Span, e_in: Option<Span>, e_out: Option<Span>, hole: Option<V>) -> Span {
        let mut lat = lat;
        if self.grade_amplitude > 0.0 {
            // Thicker toward the skin: the offset grows with d.
            let offset = |d: V| {
                let depth = max(neg(add(d, splat(self.grade_skin))), splat(0.0));
                mul(splat(self.grade_amplitude), exp_neg(div(neg(depth), splat(self.grade_falloff))))
            };
            let pad = v128_andnot(splat(self.grade_amplitude * 4e-6), d.ex);
            lat = Span {
                lo: sub(sub(lat.lo, offset(d.hi)), pad),
                hi: add(sub(lat.hi, offset(d.lo)), pad),
                ex: v128_and(lat.ex, d.ex),
            };
        }
        let band = |t: f32| d.max(d.plus(t).negated());
        let mut f = match self.mode {
            Mode::SurfaceOnly => lat.max(band(self.depth)),
            Mode::NoShell => lat.max(d),
            Mode::ShellCore => band(self.shell).smooth_min(d.plus(self.shell).max(lat), self.blend),
            Mode::Conformal => band(self.shell).smooth_min(lat.max(d), self.blend),
        };
        if let Some(e) = e_in {
            f = f.smooth_min(d.max(e.plus(-self.keep_in_depth)), self.blend);
        }
        if let Some(e) = e_out {
            f = f.smooth_min(band(self.keep_out_skin).max(e.plus(-self.keep_out_skin)), self.blend);
        }
        if let Some(h) = hole {
            f = f.max(Span::exact(h));
        }
        f
    }

    /// Distance to a built-in shape.
    #[inline(always)]
    pub fn shape(&self, p: &[V; 3]) -> V {
        let zero = splat(0.0);
        let len2 = |a: V, b: V| sqrt(add(mul(a, a), mul(b, b)));
        match self.object {
            Object::Mesh => splat(f32::INFINITY),
            Object::Sphere(r) => sub(sqrt(dot(p, p)), splat(r)),
            Object::Cube(h) => {
                let q = [sub(abs(p[0]), splat(h)), sub(abs(p[1]), splat(h)), sub(abs(p[2]), splat(h))];
                let o = [max(q[0], zero), max(q[1], zero), max(q[2], zero)];
                add(sqrt(dot(&o, &o)), min(max(max(q[0], q[1]), q[2]), zero))
            }
            Object::Cylinder(r, h) => {
                let a = sub(len2(p[0], p[1]), splat(r));
                let b = sub(abs(p[2]), splat(h));
                add(len2(max(a, zero), max(b, zero)), min(max(a, b), zero))
            }
            Object::Torus(big, r) => sub(len2(sub(len2(p[0], p[1]), splat(big)), p[2]), splat(r)),
            Object::Capsule(r, h) => {
                let z = sub(p[2], max(splat(-h), min(splat(h), p[2])));
                sub(sqrt(dot(&[p[0], p[1], z], &[p[0], p[1], z])), splat(r))
            }
        }
    }
}

/// Per-axis tables for one tile.
pub struct Tables {
    /// Position offsets along i, per world axis.
    pi: [[f32; N]; 3],
    /// Wave factors e^{i phase} along i, j and l: `[wave][re|im][index]`.
    wi: Vec<[[f32; N]; 2]>,
    wj: Vec<[[f32; N]; 2]>,
    wl: Vec<[[f32; N]; 2]>,
    /// Fractions of a period along i, j and l for the cell-based lattices.
    ci: [[f32; N]; 3],
    cj: [[f64; N]; 3],
    cl: [[f64; N]; 3],
    /// Unwrapped period counts along i (Voronoi needs whole cells too).
    cu: [[f64; N]; 3],
    sites: Sites,
    /// Wave factors of the current row.
    base: Vec<[f32; 2]>,
}

const SITE_SLOTS: usize = 4096;
/// Direct-mapped cache of hashed Voronoi sites (position within the cell, 0..1).
struct Sites {
    keys: Vec<[i64; 3]>,
    jitter: Vec<[f32; 3]>,
    seed: u32,
}
impl Sites {
    #[inline(always)]
    fn get(&mut self, c: [i64; 3]) -> [f32; 3] {
        let h = (c[0].wrapping_mul(73856093) ^ c[1].wrapping_mul(19349663) ^ c[2].wrapping_mul(83492791)) as usize & (SITE_SLOTS - 1);
        if self.keys[h] != c {
            self.keys[h] = c;
            self.jitter[h] = core::array::from_fn(|a| hash_site(c, a, self.seed) as f32);
        }
        self.jitter[h]
    }
}

/// Largest neighbour-cell search per axis for stretched Voronoi cells.
const FOAM_REACH: f64 = 4.0;

fn frac(x: f64) -> f64 {
    let f = x - x.floor();
    if f >= 1.0 { 0.0 } else { f }
}
/// Wrap a sum of two fractions back into one period.
#[inline(always)]
fn wrap1(x: V) -> V {
    sub(x, v128_and(f32x4_ge(x, splat(1.0)), splat(1.0)))
}

impl Tables {
    pub fn new() -> Tables {
        Tables {
            pi: [[0.0; N]; 3], wi: Vec::new(), wj: Vec::new(), wl: Vec::new(),
            ci: [[0.0; N]; 3], cu: [[0.0; N]; 3], cj: [[0.0; N]; 3], cl: [[0.0; N]; 3],
            sites: Sites { keys: Vec::new(), jitter: Vec::new(), seed: 0 },
            base: Vec::new(),
        }
    }

    /// Periodic directions (cycles per mm, world space) of the cell-based lattices.
    fn cycles(s: &Scene) -> Option<[[f64; 3]; 3]> {
        let (m, l) = (&s.m, s.cell);
        let row = |a: usize, c: f64| [m[a * 3] * c, m[a * 3 + 1] * c, m[a * 3 + 2] * c];
        let mix = |a: f64, b: f64| core::array::from_fn(|k| m[k] * a + m[3 + k] * b);
        match s.kind {
            Kind::Bcc | Kind::Octet | Kind::Diamond | Kind::Voronoi => Some([row(0, 1.0 / l), row(1, 1.0 / l), row(2, 1.0 / l)]),
            // Rows of hexagons repeat every two rows; columns every `cell`.
            Kind::Hexagon => Some([row(0, 1.0 / l), row(1, 1.0 / (l * 3f64.sqrt())), [0.0; 3]]),
            Kind::Triangle => {
                let c = 2.0 / (l * 3f64.sqrt());
                let h = 3f64.sqrt() / 2.0;
                Some([mix(0.0, c), mix(-h * c, 0.5 * c), mix(h * c, 0.5 * c)])
            }
            _ => None,
        }
    }

    pub fn fill(&mut self, s: &Scene, f: &Frame, origin: [i32; 3]) {
        let along = |k: &[f64; 3], d: &[f64; 3]| k[0] * d[0] + k[1] * d[1] + k[2] * d[2];
        for a in 0..3 {
            for i in 0..N {
                self.pi[a][i] = ((origin[0] as f64 + i as f64) * f.u[a]) as f32;
            }
        }
        for (table, dir, at, base) in [(&mut self.wi, f.u, origin[0], false), (&mut self.wj, f.v, origin[1], false), (&mut self.wl, f.w, origin[2], true)] {
            table.resize(s.waves.len(), [[0.0; N]; 2]);
            for (t, w) in table.iter_mut().zip(&s.waves) {
                let k = [w[0], w[1], w[2]];
                let step = along(&k, &dir);
                let start = if base { along(&k, &f.o) + w[3] } else { 0.0 };
                for i in 0..N {
                    let (sin, cos) = (start + (at as f64 + i as f64) * step).sin_cos();
                    t[0][i] = cos as f32;
                    t[1][i] = sin as f32;
                }
            }
        }
        if let Some(cycles) = Self::cycles(s) {
            for a in 0..3 {
                let (si, sj, sl) = (along(&cycles[a], &f.u), along(&cycles[a], &f.v), along(&cycles[a], &f.w));
                let o = along(&cycles[a], &f.o);
                for i in 0..N {
                    self.cu[a][i] = (origin[0] as f64 + i as f64) * si;
                    self.ci[a][i] = frac(self.cu[a][i]) as f32;
                    self.cj[a][i] = (origin[1] as f64 + i as f64) * sj;
                    self.cl[a][i] = o + (origin[2] as f64 + i as f64) * sl;
                }
            }
        }
    }

    /// World position of a row's first sample offset; add `pi` for each sample.
    #[inline(always)]
    pub fn row_position(&self, f: &Frame, j: f64, l: f64) -> [f32; 3] {
        core::array::from_fn(|a| (f.o[a] + j * f.v[a] + l * f.w[a]) as f32)
    }
    #[inline(always)]
    pub fn positions(&self, row: &[f32; 3], g: usize) -> [V; 3] {
        core::array::from_fn(|a| add(splat(row[a]), load(&self.pi[a], g * 4)))
    }

    /// Lattice values for the groups of four in `need`, along row (j, l).
    pub fn lattice_row(&mut self, s: &Scene, j: usize, l: usize, need: u32, out: &mut [f32]) {
        if s.kind == Kind::Voronoi {
            return self.foam_row(s, j, l, need, out);
        }
        self.base.clear();
        for (a, b) in self.wj.iter().zip(&self.wl) {
            let (ar, ai, br, bi) = (a[0][j], a[1][j], b[0][l], b[1][l]);
            self.base.push([ar * br - ai * bi, ar * bi + ai * br]);
        }
        let c: [V; 3] = core::array::from_fn(|a| splat({
            let f = frac(self.cj[a][j] + self.cl[a][l]) as f32;
            if f >= 1.0 { 0.0 } else { f }
        }));
        let half = splat(s.half);
        let mut need = need;
        while need != 0 {
            let g = need.trailing_zeros() as usize;
            need &= need - 1;
            let v = match s.kind {
                Kind::Spinodal => self.spinodal(s, g),
                Kind::Bcc | Kind::Octet | Kind::Diamond | Kind::Hexagon | Kind::Triangle => {
                    let t = core::array::from_fn(|a| wrap1(add(c[a], load(&self.ci[a], g * 4))));
                    cell_distance(s, &t)
                }
                _ => self.sheet(s, g),
            };
            store(out, g * 4, sub(v, half));
        }
    }

    /// (cos, sin) of a wave's phase for four samples of the current row.
    #[inline(always)]
    fn wave(&self, w: usize, g: usize) -> (V, V) {
        let (t, b) = (&self.wi[w], &self.base[w]);
        let (tr, ti, br, bi) = (load(&t[0], g * 4), load(&t[1], g * 4), splat(b[0]), splat(b[1]));
        (sub(mul(tr, br), mul(ti, bi)), add(mul(tr, bi), mul(ti, br)))
    }

    fn spinodal(&self, s: &Scene, g: usize) -> V {
        let z = splat(0.0);
        let (mut sum, mut gx, mut gy, mut gz) = (z, z, z, z);
        for (i, k) in s.waves.iter().enumerate() {
            let (c, n) = self.wave(i, g);
            sum = add(sum, c);
            gx = add(gx, mul(n, splat(k[0] as f32)));
            gy = add(gy, mul(n, splat(k[1] as f32)));
            gz = add(gz, mul(n, splat(k[2] as f32)));
        }
        let scale = 1.0 / (WAVES as f32).sqrt();
        let widest = s.scale[0].max(s.scale[1]).max(s.scale[2]);
        let floor = (TAU / s.cell / widest * GRADIENT_FLOOR) as f32;
        let grad = mul(sqrt(dot(&[gx, gy, gz], &[gx, gy, gz])), splat(scale));
        div(mul(abs(sum), splat(scale)), max(grad, splat(floor)))
    }

    /// First-order distance |f| / |grad f| to a triply periodic surface.
    #[inline(always)]
    fn sheet(&self, s: &Scene, g: usize) -> V {
        let ((cx, sx), (cy, sy), (cz, sz)) = (self.wave(0, g), self.wave(1, g), self.wave(2, g));
        let m3 = |a: V, b: V, c: V| mul(mul(a, b), c);
        let n = |x: f32| splat(x);
        let (f, d) = match s.kind {
            Kind::Gyroid => (
                add(add(mul(sx, cy), mul(sy, cz)), mul(sz, cx)),
                [sub(mul(cx, cy), mul(sz, sx)), sub(mul(cy, cz), mul(sx, sy)), sub(mul(cz, cx), mul(sy, sz))],
            ),
            Kind::SchwarzP => (add(add(cx, cy), cz), [sx, sy, sz]),
            Kind::SchwarzD => (
                add(add(m3(sx, sy, sz), m3(sx, cy, cz)), add(m3(cx, sy, cz), m3(cx, cy, sz))),
                [
                    sub(add(m3(cx, sy, sz), m3(cx, cy, cz)), add(m3(sx, sy, cz), m3(sx, cy, sz))),
                    add(sub(m3(sx, cy, sz), m3(sx, sy, cz)), sub(m3(cx, cy, cz), m3(cx, sy, sz))),
                    add(sub(m3(sx, sy, cz), m3(sx, cy, sz)), sub(m3(cx, cy, cz), m3(cx, sy, sz))),
                ],
            ),
            Kind::Neovius => (
                add(mul(n(3.0), add(add(cx, cy), cz)), mul(n(4.0), m3(cx, cy, cz))),
                [
                    mul(sx, add(n(3.0), mul(n(4.0), mul(cy, cz)))),
                    mul(sy, add(n(3.0), mul(n(4.0), mul(cx, cz)))),
                    mul(sz, add(n(3.0), mul(n(4.0), mul(cx, cy)))),
                ],
            ),
            _ => {
                let c2 = |c: V| sub(mul(n(2.0), mul(c, c)), n(1.0));
                let part = |s: V, a: V, b: V, c: V| mul(mul(n(2.0), s), sub(sub(mul(n(2.0), a), b), c));
                (
                    sub(mul(n(2.0), add(add(mul(cx, cy), mul(cy, cz)), mul(cz, cx))), add(add(c2(cx), c2(cy)), c2(cz))),
                    [part(sx, cx, cy, cz), part(sy, cy, cx, cz), part(sz, cz, cx, cy)],
                )
            }
        };
        let d = [
            mul(d[0], n((1.0 / s.scale[0]) as f32)),
            mul(d[1], n((1.0 / s.scale[1]) as f32)),
            mul(d[2], n((1.0 / s.scale[2]) as f32)),
        ];
        let k = (TAU / s.cell) as f32;
        div(abs(f), mul(n(k), max(sqrt(dot(&d, &d)), n(GRADIENT_FLOOR as f32))))
    }

    /// Voronoi foam, one run of samples per lattice cell: half the gap between
    /// the nearest two of the sites in the surrounding cells.
    fn foam_row(&mut self, s: &Scene, j: usize, l: usize, need: u32, out: &mut [f32]) {
        if self.sites.keys.is_empty() || self.sites.seed != s.seed {
            self.sites = Sites { keys: vec![[i64::MAX; 3]; SITE_SLOTS], jitter: vec![[0.0; 3]; SITE_SLOTS], seed: s.seed };
        }
        let widest = s.scale[0].max(s.scale[1]).max(s.scale[2]);
        let reach = s.scale.map(|x| FOAM_REACH.min(1f64.max((widest / x - 1e-9).ceil())) as i64);
        let mm: [f32; 3] = core::array::from_fn(|a| (s.cell * s.scale[a]) as f32);
        let mut cell = [[0i64; 3]; N];
        let mut at = [[0f32; N + 4]; 3];
        for i in 0..N {
            for a in 0..3 {
                let u = self.cj[a][j] + self.cl[a][l] + self.cu[a][i];
                let f = u.floor();
                cell[i][a] = f as i64;
                at[a][i] = (u - f) as f32 * mm[a];
            }
        }
        let mut row = [0f32; N + 4];
        let half = splat(s.half);
        let mut from = 0;
        while from < N {
            let c = cell[from];
            let mut to = from + 1;
            while to < N && cell[to] == c {
                to += 1;
            }
            let groups = (from / 4)..=((to - 1) / 4);
            if groups.into_iter().any(|g| need >> g & 1 != 0) {
                // Only sites within a run's length of being nearest matter.
                let mid: [f32; 3] = core::array::from_fn(|a| 0.5 * (at[a][from] + at[a][to - 1]));
                let r = (0..3).map(|a| (at[a][to - 1] - mid[a]).powi(2)).sum::<f32>().sqrt();
                let mut site = [[0f32; 4]; 729];
                let mut n = 0;
                let (mut f1, mut f2) = (f32::INFINITY, f32::INFINITY);
                for z in -reach[2]..=reach[2] {
                    for y in -reach[1]..=reach[1] {
                        for x in -reach[0]..=reach[0] {
                            let q = self.sites.get([c[0] + x, c[1] + y, c[2] + z]);
                            let p = [(x as f32 + q[0]) * mm[0], (y as f32 + q[1]) * mm[1], (z as f32 + q[2]) * mm[2]];
                            let d = ((p[0] - mid[0]).powi(2) + (p[1] - mid[1]).powi(2) + (p[2] - mid[2]).powi(2)).sqrt();
                            if d < f1 {
                                f2 = f1;
                                f1 = d;
                            } else if d < f2 {
                                f2 = d;
                            }
                            site[n] = [p[0], p[1], p[2], d];
                            n += 1;
                        }
                    }
                }
                let limit = (f2 + 2.0 * r) * 1.0001;
                let mut kept = 0;
                for i in 0..n {
                    if site[i][3] <= limit {
                        site[kept] = site[i];
                        kept += 1;
                    }
                }
                let mut i = from;
                while i < to {
                    let p = [load(&at[0], i), load(&at[1], i), load(&at[2], i)];
                    let (mut f1, mut f2) = (splat(f32::INFINITY), splat(f32::INFINITY));
                    for q in &site[..kept] {
                        let d = [sub(p[0], splat(q[0])), sub(p[1], splat(q[1])), sub(p[2], splat(q[2]))];
                        let d = dot(&d, &d);
                        f2 = min(f2, max(d, f1));
                        f1 = min(f1, d);
                    }
                    store(&mut row, i, sub(mul(sub(sqrt(f2), sqrt(f1)), splat(0.5)), half));
                    i += 4;
                }
            }
            from = to;
        }
        for g in 0..N / 4 {
            if need >> g & 1 != 0 {
                store(out, g * 4, load(&row, g * 4));
            }
        }
    }
}

/// Distance to the skeleton of a lattice given by its unit cell; `t` is the
/// position within one period, 0..1 per direction.
#[inline(always)]
fn cell_distance(s: &Scene, t: &[V; 3]) -> V {
    let l = s.cell;
    let axis = |t: V, period: f64, a: usize| mul(sub(t, splat(0.5)), splat((period * s.scale[a]) as f32));
    let nearest = |list: &[Segment], p: &[V; 3]| {
        let mut d = splat(f32::INFINITY);
        for q in list {
            d = min(d, q.dist2(p));
        }
        d
    };
    match s.kind {
        Kind::Bcc | Kind::Octet => {
            let p = [abs(axis(t[0], l, 0)), abs(axis(t[1], l, 1)), abs(axis(t[2], l, 2))];
            sqrt(nearest(&s.segments, &p))
        }
        Kind::Diamond => {
            // Octant centres, and whether an odd number of upper halves is taken.
            let h = splat(0.5);
            let up: [V; 3] = core::array::from_fn(|a| f32x4_ge(t[a], h));
            let p: [V; 3] = core::array::from_fn(|a| {
                let u = sub(sub(t[a], v128_and(up[a], h)), splat(0.25));
                mul(u, splat((l * s.scale[a]) as f32))
            });
            let odd = v128_xor(v128_xor(up[0], up[1]), up[2]);
            sqrt(select(odd, nearest(&s.odd_segments, &p), nearest(&s.segments, &p)))
        }
        Kind::Hexagon => {
            // Two interleaved rectangular grids of cell centres; the nearest
            // centre is chosen in unstretched cell coordinates.
            let tall = l * 3f64.sqrt();
            let near = |x: V| sub(x, f32x4_nearest(x));
            let (ax, ay) = (near(t[0]), near(t[1]));
            let (bx, by) = (near(sub(t[0], splat(0.5))), near(sub(t[1], splat(0.5))));
            let size = |x: V, y: V| {
                let (x, y) = (mul(x, splat(l as f32)), mul(y, splat(tall as f32)));
                add(mul(x, x), mul(y, y))
            };
            let first = f32x4_le(size(ax, ay), size(bx, by));
            let x = abs(mul(select(first, ax, bx), splat((l * s.scale[0]) as f32)));
            let y = abs(mul(select(first, ay, by), splat((tall * s.scale[1]) as f32)));
            // Outline: vertices on the y axis and 60 degrees from it, folded
            // into one quadrant. Turned so that axis is the first coordinate.
            let (x, y) = (y, x);
            let side = l / 3f64.sqrt();
            let (sx, hx, hy) = (side * s.scale[1], side * 0.5 * s.scale[1], side * 3f64.sqrt() / 2.0 * s.scale[0]);
            let (dx, dy) = (hx - sx, hy);
            let rx = sub(x, splat(sx as f32));
            let u = mul(add(mul(rx, splat(dx as f32)), mul(y, splat(dy as f32))), splat((1.0 / (dx * dx + dy * dy)) as f32));
            let u = min(max(u, splat(0.0)), splat(1.0));
            let (ex, ey) = (sub(rx, mul(u, splat(dx as f32))), sub(y, mul(u, splat(dy as f32))));
            let (fx, fy) = (max(sub(x, splat(hx as f32)), splat(0.0)), sub(y, splat(hy as f32)));
            sqrt(min(add(mul(ex, ex), mul(ey, ey)), add(mul(fx, fx), mul(fy, fy))))
        }
        _ => {
            let spacing = l * 3f64.sqrt() / 2.0;
            let half = 3f64.sqrt() / 2.0;
            let mut d = splat(f32::INFINITY);
            for (a, n) in [[0.0, 1.0], [-half, 0.5], [half, 0.5]].iter().enumerate() {
                let len = ((n[0] / s.scale[0]).powi(2) + (n[1] / s.scale[1]).powi(2)).sqrt();
                let m = min(t[a], sub(splat(1.0), t[a]));
                d = min(d, mul(m, splat((spacing / len) as f32)));
            }
            d
        }
    }
}

impl Scene {
    /// Escape holes as a field: positive inside a hole, or None far from any.
    pub fn holes_near(&self, centre: [f64; 3], radius: f64) -> Vec<[f32; 3]> {
        let (a, b) = self.hole_plane();
        // The field never goes below this, so farther holes cannot raise it.
        let deepest = self.shell.max(self.depth) + self.half + self.grade_amplitude + self.keep_in_depth + self.keep_out_skin + self.blend;
        self.holes
            .iter()
            .filter(|h| (h[a] - centre[a]).hypot(h[b] - centre[b]) - radius <= (self.hole_radius + deepest) as f64)
            .map(|h| h.map(|x| x as f32))
            .collect()
    }
    fn hole_plane(&self) -> (usize, usize) {
        match self.hole_axis {
            0 => (1, 2),
            1 => (0, 2),
            _ => (0, 1),
        }
    }
    #[inline(always)]
    pub fn hole_value(&self, near: &[[f32; 3]], p: &[V; 3]) -> V {
        let (a, b) = self.hole_plane();
        let mut d = splat(f32::INFINITY);
        for h in near {
            let (x, y) = (sub(p[a], splat(h[a])), sub(p[b], splat(h[b])));
            d = min(d, add(mul(x, x), mul(y, y)));
        }
        sub(splat(self.hole_radius), sqrt(d))
    }
}
