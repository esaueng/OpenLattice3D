//! Signed distance to a triangle soup.
//!
//! A 4-wide tree over packs of four triangles is searched in f32 SIMD with
//! conservative bounds; every triangle within rounding error of the nearest is
//! then measured again in f64 and the closest one wins (lowest index on an
//! exact tie). The result therefore does not depend on traversal order or on
//! the search radius a caller supplies.
//!
//! The sign uses angle-weighted pseudonormals of the nearest feature
//! (Baerentzen & Aanaes 2005), with the snapping rules of `src/geometry/bvh.ts`.
use crate::simd::*;
use core::arch::wasm32::*;
use std::collections::HashMap;

pub const LEAF: u32 = 0x8000_0000;
const NONE: u32 = 0xffff_ffff;
const SNAP_REL: f64 = 1e-6;
/// Cracks narrower than this fraction of the bounding diagonal are bridged.
const CRACK_REL: f64 = 1e-6;

#[repr(C, align(16))]
#[derive(Clone, Copy)]
pub struct Node {
    lo: [V; 3],
    hi: [V; 3],
    child: [u32; 4],
}

#[repr(C, align(16))]
#[derive(Clone, Copy)]
pub struct Pack {
    a: [V; 3],
    ab: [V; 3],
    ac: [V; 3],
    n: [V; 3],
    /// 1 / |n|², 1 / |ab|², 1 / |ac|², 1 / |bc|² (0 when the length is 0).
    inv: [V; 4],
    tri: [u32; 4],
}

#[repr(C, align(16))]
#[derive(Clone, Copy)]
struct Header {
    words: [u32; 8], // tris, nodes, packs, vertices, edges, reliable, blob units, magic
    lo: [f32; 4],
    hi: [f32; 4],
}
const MAGIC: u32 = 0x4c4b_4d31;
const UNIT: usize = 16;

/// Read-only view of a packed mesh. The blob holds no pointers, so its bytes
/// can be copied to another worker's memory and used there unchanged.
#[derive(Clone, Copy)]
pub struct Mesh {
    nodes: &'static [Node],
    packs: &'static [Pack],
    tris: &'static [f32],
    tri_vertex: &'static [u32],
    tri_edge: &'static [u32],
    vertex_normals: &'static [f32],
    edge_normals: &'static [f32],
    pub reliable: bool,
    pub lo: [f32; 3],
    pub hi: [f32; 3],
    /// Bound on the f32 error of a distance, in mm.
    pub noise: f32,
}

fn units(bytes: usize) -> usize {
    bytes.div_ceil(UNIT)
}

impl Mesh {
    /// # Safety
    /// `ptr` must point at a blob written by `build`, kept alive for the view's lifetime.
    pub unsafe fn view(ptr: *const u8) -> Option<Mesh> {
        let h = &*(ptr as *const Header);
        if h.words[7] != MAGIC {
            return None;
        }
        let [tris, nodes, packs, verts, edges, reliable, _, _] = h.words.map(|w| w as usize);
        let mut at = units(size_of::<Header>());
        let mut take = |bytes: usize| {
            let p = ptr.add(at * UNIT);
            at += units(bytes);
            p
        };
        let m = |i: usize| h.lo[i].abs().max(h.hi[i].abs());
        Some(Mesh {
            nodes: core::slice::from_raw_parts(take(nodes * size_of::<Node>()) as *const Node, nodes),
            packs: core::slice::from_raw_parts(take(packs * size_of::<Pack>()) as *const Pack, packs),
            tris: core::slice::from_raw_parts(take(tris * 36) as *const f32, tris * 9),
            tri_vertex: core::slice::from_raw_parts(take(tris * 12) as *const u32, tris * 3),
            tri_edge: core::slice::from_raw_parts(take(tris * 12) as *const u32, tris * 3),
            vertex_normals: core::slice::from_raw_parts(take(verts * 12) as *const f32, verts * 3),
            edge_normals: core::slice::from_raw_parts(take(edges * 12) as *const f32, edges * 3),
            reliable: reliable != 0,
            lo: [h.lo[0], h.lo[1], h.lo[2]],
            hi: [h.hi[0], h.hi[1], h.hi[2]],
            noise: (m(0) + m(1) + m(2)) * 2e-6,
        })
    }

    /// # Safety
    /// As `view`.
    pub unsafe fn blob_bytes(ptr: *const u8) -> usize {
        (*(ptr as *const Header)).words[6] as usize * UNIT
    }

    #[inline(always)]
    fn corner(&self, t: usize, k: usize) -> [f64; 3] {
        let o = t * 9 + k * 3;
        [self.tris[o] as f64, self.tris[o + 1] as f64, self.tris[o + 2] as f64]
    }

    /// Nearest triangle to `p`, searching within `within` mm (which must be at
    /// least the true distance; an unusable bound is retried without one).
    ///
    /// Of the triangles that tie with the nearest, it is the one with the lowest
    /// index, in whatever order they are visited.
    pub fn nearest(&self, p: [f64; 3], within: f32) -> Hit {
        let find = |within: f32, least: f64| match self.search(p, within, least) {
            (hit, _) if hit.tri == NONE => self.search(p, f32::INFINITY, least),
            found => found,
        };
        let (mut hit, least) = find(within, f64::INFINITY);
        // The least distance can move away from the triangle kept. No tied
        // triangle has a lower index than that one, so if it still ties it is
        // the answer; if not, search again knowing the least distance.
        if hit.d2 > least * TIE {
            hit = find(least.sqrt() as f32 * 1.000_001, least).0;
        }
        hit.d2 = least;
        hit
    }

    /// The nearest triangle and the least squared distance, given a bound on
    /// the latter. Exact if the triangle ties with it; see `nearest`.
    fn search(&self, p: [f64; 3], within: f32, mut least: f64) -> (Hit, f64) {
        let q = [splat(p[0] as f32), splat(p[1] as f32), splat(p[2] as f32)];
        let zero = splat(0.0);
        // `noise` covers queries within the mesh's extents; farther out the
        // query's own rounding is larger.
        let slack = self.noise.max((p[0].abs() + p[1].abs() + p[2].abs()) as f32 * 2e-6);
        let far = |d2: f32| {
            let r = d2.sqrt() + slack;
            r * r
        };
        let mut limit = if within.is_finite() { (within + slack) * (within + slack) } else { f32::INFINITY };
        let mut best = Hit { d2: f64::INFINITY, tri: NONE, q: [0.0; 3], v: 0.0, w: 0.0 };
        let mut cand = [(0f32, 0u32); 16];
        let mut n = 0usize;
        let mut stack = [(0f32, 0u32); 96];
        let mut top = 1usize;
        while top > 0 {
            top -= 1;
            let (dist, id) = stack[top];
            if dist > limit {
                continue;
            }
            if id & LEAF != 0 {
                let pack = &self.packs[(id & !LEAF) as usize];
                let d2 = pack.dist2(&q);
                let mut mask = i32x4_bitmask(f32x4_le(d2, splat(limit)));
                if mask == 0 {
                    continue;
                }
                let d = lanes(d2);
                while mask != 0 {
                    let i = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    if pack.tri[i] == NONE || d[i] > limit {
                        continue;
                    }
                    let f = far(d[i]);
                    if f < limit {
                        limit = f;
                    }
                    if n == cand.len() {
                        // Compact, and measure exactly if everything is a near tie.
                        let mut m = 0;
                        for c in 0..n {
                            if cand[c].0 <= limit {
                                cand[m] = cand[c];
                                m += 1;
                            }
                        }
                        n = m;
                        if n == cand.len() {
                            for c in &cand {
                                self.measure(p, c.1, &mut best, &mut least);
                            }
                            n = 0;
                        }
                    }
                    cand[n] = (d[i], pack.tri[i]);
                    n += 1;
                }
                continue;
            }
            let node = &self.nodes[id as usize];
            let mut d2 = zero;
            for a in 0..3 {
                let g = max(max(sub(node.lo[a], q[a]), sub(q[a], node.hi[a])), zero);
                d2 = add(d2, mul(g, g));
            }
            let mut mask = i32x4_bitmask(f32x4_le(d2, splat(limit)));
            if mask == 0 {
                continue;
            }
            let d = lanes(d2);
            // Insertion sort, farthest first, so the nearest child is popped next.
            let base = top;
            while mask != 0 {
                let i = mask.trailing_zeros() as usize;
                mask &= mask - 1;
                if node.child[i] == NONE {
                    continue;
                }
                let mut at = top;
                while at > base && stack[at - 1].0 < d[i] {
                    stack[at] = stack[at - 1];
                    at -= 1;
                }
                stack[at] = (d[i], node.child[i]);
                top += 1;
            }
        }
        for c in &cand[..n] {
            if c.0 <= limit {
                self.measure(p, c.1, &mut best, &mut least);
            }
        }
        (best, least)
    }

    fn measure(&self, p: [f64; 3], tri: u32, best: &mut Hit, least: &mut f64) {
        let hit = closest_on_triangle(p, self.corner(tri as usize, 0), self.corner(tri as usize, 1), self.corner(tri as usize, 2), tri);
        let nearest = hit.d2.min(*least);
        if hit.d2 * TIE < *least || (hit.d2 <= *least * TIE && tri < best.tri) {
            *best = hit;
        }
        *least = nearest;
    }

    /// Distance to one triangle: an upper bound that makes a search short.
    #[inline(always)]
    fn reach(&self, p: [f64; 3], tri: u32) -> f32 {
        let t = tri as usize;
        let h = closest_on_triangle(p, self.corner(t, 0), self.corner(t, 1), self.corner(t, 2), tri);
        h.d2.sqrt() as f32 * 1.000_001
    }

    /// Distance to the surface, signed (negative inside) if asked. `near` is a
    /// triangle of this mesh close to `p`, used only to shorten the search, and
    /// is updated for the next call.
    pub fn measure_exact(&self, p: [f64; 3], near: &mut u32, signed: bool) -> f64 {
        if *near as usize * 9 >= self.tris.len() {
            *near = 0;
        }
        let h = self.nearest(p, self.reach(p, *near));
        *near = h.tri;
        let d = h.d2.sqrt();
        if signed && self.behind(p, &h) { -d } else { d }
    }

    #[inline(always)]
    pub fn measure_at(&self, p: [f64; 3], near: &mut u32, signed: bool) -> f32 {
        self.measure_exact(p, near, signed) as f32
    }

    fn behind(&self, p: [f64; 3], h: &Hit) -> bool {
        let n = self.feature_normal(h);
        dot(sub3(p, h.q), n) < 0.0
    }

    fn vn(&self, slot: usize) -> [f64; 3] {
        let o = self.tri_vertex[slot] as usize * 3;
        [self.vertex_normals[o] as f64, self.vertex_normals[o + 1] as f64, self.vertex_normals[o + 2] as f64]
    }
    fn en(&self, slot: usize) -> [f64; 3] {
        let o = self.tri_edge[slot] as usize * 3;
        [self.edge_normals[o] as f64, self.edge_normals[o + 1] as f64, self.edge_normals[o + 2] as f64]
    }

    fn feature_normal(&self, h: &Hit) -> [f64; 3] {
        let t = h.tri as usize;
        let (a, b, c) = (self.corner(t, 0), self.corner(t, 1), self.corner(t, 2));
        let (ab, ac, bc) = (sub3(b, a), sub3(c, a), sub3(c, b));
        let n = cross(ab, ac);
        let area2 = len(n);
        let (lab, lac, lbc) = (len(ab), len(ac), len(bc));
        let longest = lab.max(lac).max(lbc);
        let tol = SNAP_REL * longest;
        if area2 > tol * longest {
            let on_bc = (1.0 - h.v - h.w) * area2 <= tol * lbc;
            let on_ca = h.v * area2 <= tol * lac;
            let on_ab = h.w * area2 <= tol * lab;
            match (on_ab, on_bc, on_ca) {
                (true, false, true) => return self.vn(t * 3),
                (true, true, false) => return self.vn(t * 3 + 1),
                (false, true, true) => return self.vn(t * 3 + 2),
                (false, false, false) => return n,
                (true, false, false) => return self.en(t * 3),
                (false, true, false) => return self.en(t * 3 + 1),
                (false, false, true) => return self.en(t * 3 + 2),
                _ => {}
            }
        }
        // Zero-area sliver: the nearest point is on its longest edge.
        let (_, start, end, middle) = longest_edge(lab * lab, lbc * lbc, lac * lac);
        let v = [a, b, c];
        let d = sub3(v[end], v[start]);
        let l2 = dot(d, d);
        if !(l2 > 0.0) {
            return self.vn(t * 3);
        }
        let s = dot(sub3(h.q, v[start]), d) / l2;
        let sm = dot(sub3(v[middle], v[start]), d) / l2;
        if s <= SNAP_REL {
            self.vn(t * 3 + start)
        } else if s >= 1.0 - SNAP_REL {
            self.vn(t * 3 + end)
        } else if (s - sm).abs() <= SNAP_REL {
            self.vn(t * 3 + middle)
        } else {
            self.en(t * 3 + if s < sm { edge_between(start, middle) } else { edge_between(middle, end) })
        }
    }
}

/// Squared distances within this factor are equal but for rounding, and the
/// lowest triangle index decides; the same as `TIE` in `src/geometry/bvh.ts`.
/// The slack of a search is far wider, so no tied triangle is pruned.
const TIE: f64 = 1.0 + 1e-9;

pub struct Hit {
    pub d2: f64,
    tri: u32,
    q: [f64; 3],
    v: f64,
    w: f64,
}

impl Pack {
    /// Squared distance to each triangle (f32, approximate).
    #[inline(always)]
    fn dist2(&self, p: &[V; 3]) -> V {
        let d3 = |x: &[V; 3], y: &[V; 3]| add(add(mul(x[0], y[0]), mul(x[1], y[1])), mul(x[2], y[2]));
        let ap = [sub(p[0], self.a[0]), sub(p[1], self.a[1]), sub(p[2], self.a[2])];
        let bp = [sub(ap[0], self.ab[0]), sub(ap[1], self.ab[1]), sub(ap[2], self.ab[2])];
        let bc = [sub(self.ac[0], self.ab[0]), sub(self.ac[1], self.ab[1]), sub(self.ac[2], self.ab[2])];
        let (zero, one) = (splat(0.0), splat(1.0));
        let seg = |r: &[V; 3], e: &[V; 3], inv: V| {
            let t = min(max(mul(d3(r, e), inv), zero), one);
            let g = [sub(r[0], mul(t, e[0])), sub(r[1], mul(t, e[1])), sub(r[2], mul(t, e[2]))];
            d3(&g, &g)
        };
        let edge = min(min(seg(&ap, &self.ab, self.inv[1]), seg(&ap, &self.ac, self.inv[2])), seg(&bp, &bc, self.inv[3]));
        // Inside the prism over the triangle: the plane distance applies.
        let side = |e: &[V; 3], r: &[V; 3]| {
            let c = [
                sub(mul(e[1], r[2]), mul(e[2], r[1])),
                sub(mul(e[2], r[0]), mul(e[0], r[2])),
                sub(mul(e[0], r[1]), mul(e[1], r[0])),
            ];
            d3(&c, &self.n)
        };
        let s = min(min(side(&self.ab, &ap), neg(side(&self.ac, &ap))), side(&bc, &bp));
        let h = d3(&ap, &self.n);
        let plane = mul(mul(h, h), self.inv[0]);
        select(f32x4_gt(s, zero), min(plane, edge), edge)
    }
}

fn sub3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn len(a: [f64; 3]) -> f64 {
    dot(a, a).sqrt()
}

/// Ericson, Real-Time Collision Detection 5.1.5, with barycentrics of B and C.
fn closest_on_triangle(p: [f64; 3], a: [f64; 3], b: [f64; 3], c: [f64; 3], tri: u32) -> Hit {
    let (ab, ac) = (sub3(b, a), sub3(c, a));
    let done = |q: [f64; 3], v: f64, w: f64| {
        let d = sub3(p, q);
        Hit { d2: dot(d, d), tri, q, v, w }
    };
    let along = |o: [f64; 3], e: [f64; 3], t: f64| [o[0] + t * e[0], o[1] + t * e[1], o[2] + t * e[2]];
    let ap = sub3(p, a);
    let (d1, d2) = (dot(ab, ap), dot(ac, ap));
    if d1 <= 0.0 && d2 <= 0.0 {
        return done(a, 0.0, 0.0);
    }
    let bp = sub3(p, b);
    let (d3, d4) = (dot(ab, bp), dot(ac, bp));
    if d3 >= 0.0 && d4 <= d3 {
        return done(b, 1.0, 0.0);
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return done(along(a, ab, v), v, 0.0);
    }
    let cp = sub3(p, c);
    let (d5, d6) = (dot(ab, cp), dot(ac, cp));
    if d6 >= 0.0 && d5 <= d6 {
        return done(c, 0.0, 1.0);
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return done(along(a, ac, w), 0.0, w);
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
        let w = (d4 - d3) / (d4 - d3 + d5 - d6);
        return done(along(b, sub3(c, b), w), 1.0 - w, w);
    }
    let inv = 1.0 / (va + vb + vc);
    let (v, w) = (vb * inv, vc * inv);
    done(along(along(a, ab, v), ac, w), v, w)
}

/// Longest edge (0 = AB, 1 = BC, 2 = CA), its start and end corners, and the other corner.
fn longest_edge(ab2: f64, bc2: f64, ca2: f64) -> (usize, usize, usize, usize) {
    if ab2 >= bc2 && ab2 >= ca2 {
        (0, 0, 1, 2)
    } else if bc2 >= ca2 {
        (1, 1, 2, 0)
    } else {
        (2, 2, 0, 1)
    }
}
fn edge_between(a: usize, b: usize) -> usize {
    match a + b {
        1 => 0,
        3 => 1,
        _ => 2,
    }
}

// ─── Build ───────────────────────────────────────────────────────────────

/// Open-addressed map from up to three words to dense ids.
struct Ids {
    slots: Vec<u32>,
    keys: Vec<[u32; 3]>,
}
impl Ids {
    fn new(expected: usize) -> Ids {
        Ids { slots: vec![NONE; (expected * 2).next_power_of_two().max(16)], keys: Vec::with_capacity(expected) }
    }
    fn hash(k: [u32; 3]) -> u32 {
        let mut h = 0u32;
        for w in k {
            h = (h ^ w.wrapping_mul(0xcc9e_2d51).rotate_left(15).wrapping_mul(0x1b87_3593)).rotate_left(13).wrapping_mul(5).wrapping_add(0xe654_6b64);
        }
        h = (h ^ (h >> 16)).wrapping_mul(0x85eb_ca6b);
        h = (h ^ (h >> 13)).wrapping_mul(0xc2b2_ae35);
        h ^ (h >> 16)
    }
    fn get(&mut self, k: [u32; 3]) -> u32 {
        let mut mask = self.slots.len() - 1;
        let mut s = Self::hash(k) as usize & mask;
        loop {
            let id = self.slots[s];
            if id == NONE {
                break;
            }
            if self.keys[id as usize] == k {
                return id;
            }
            s = (s + 1) & mask;
        }
        let id = self.keys.len() as u32;
        self.keys.push(k);
        self.slots[s] = id;
        if self.keys.len() * 2 > self.slots.len() {
            self.slots = vec![NONE; self.slots.len() * 2];
            mask = self.slots.len() - 1;
            for (i, k) in self.keys.iter().enumerate() {
                let mut s = Self::hash(*k) as usize & mask;
                while self.slots[s] != NONE {
                    s = (s + 1) & mask;
                }
                self.slots[s] = i as u32;
            }
        }
        id
    }
}

struct Topology {
    vertex: Vec<u32>,
    edge: Vec<u32>,
    vertices: usize,
    edges: usize,
    /// Closed and consistently oriented, ignoring collapsed triangles.
    boundary: Vec<u32>,
    broken: bool,
}

fn edges_of(vertex: Vec<u32>, vertices: usize) -> Topology {
    let n = vertex.len() / 3;
    let mut ids = Ids::new(n * 3 / 2 + 1);
    let mut edge = vec![0u32; n * 3];
    for t in 0..n {
        for k in 0..3 {
            let (a, b) = (vertex[t * 3 + k], vertex[t * 3 + (k + 1) % 3]);
            edge[t * 3 + k] = ids.get([a.min(b), a.max(b), 0]);
        }
    }
    let edges = ids.keys.len();
    let mut uses = vec![0u8; edges];
    let mut dir = vec![0i8; edges];
    let mut broken = false;
    let collapsed = |t: usize| {
        let (a, b, c) = (vertex[t * 3], vertex[t * 3 + 1], vertex[t * 3 + 2]);
        a == b || b == c || a == c
    };
    for t in 0..n {
        if collapsed(t) {
            continue;
        }
        for k in 0..3 {
            let e = edge[t * 3 + k] as usize;
            if uses[e] >= 2 {
                broken = true;
                continue;
            }
            uses[e] += 1;
            dir[e] += if vertex[t * 3 + k] < vertex[t * 3 + (k + 1) % 3] { 1 } else { -1 };
        }
    }
    let mut boundary = Vec::new();
    for s in 0..n * 3 {
        if collapsed(s / 3) {
            continue;
        }
        let e = edge[s] as usize;
        if uses[e] == 1 {
            boundary.push(s as u32);
        } else if dir[e] != 0 {
            broken = true;
        }
    }
    Topology { vertex, edge, vertices, edges, boundary, broken }
}

fn topology(pos: &[f32], diagonal: f64) -> Topology {
    let n = pos.len() / 9;
    let mut ids = Ids::new(n / 2 + 8);
    let mut vertex = vec![0u32; n * 3];
    for (i, v) in vertex.iter_mut().enumerate() {
        // Adding zero folds -0 into +0.
        *v = ids.get([(pos[i * 3] + 0.0).to_bits(), (pos[i * 3 + 1] + 0.0).to_bits(), (pos[i * 3 + 2] + 0.0).to_bits()]);
    }
    let vertices = ids.keys.len();
    let top = edges_of(vertex, vertices);
    if top.boundary.is_empty() || top.broken {
        return top;
    }
    // Weld boundary vertices closer than the crack tolerance (float seams such
    // as y = 0 against y = -6e-16), and use the result if it closes the mesh.
    let tol = diagonal * CRACK_REL;
    if !(tol > 0.0) {
        return top;
    }
    let at = |v: u32| ids.keys[v as usize].map(|b| f32::from_bits(b) as f64);
    let mut map: Vec<u32> = (0..vertices as u32).collect();
    let mut cells: HashMap<[i64; 3], Vec<u32>> = HashMap::new();
    let mut seen = vec![false; vertices];
    let mut moved = false;
    for &s in &top.boundary {
        let s = s as usize;
        for v in [top.vertex[s], top.vertex[if s % 3 == 2 { s - 2 } else { s + 1 }]] {
            if core::mem::replace(&mut seen[v as usize], true) {
                continue;
            }
            let p = at(v);
            let c = p.map(|x| (x / tol).floor() as i64);
            let mut found = NONE;
            for k in 0..27i64 {
                let key = [c[0] + k % 3 - 1, c[1] + k / 3 % 3 - 1, c[2] + k / 9 - 1];
                for &u in cells.get(&key).map_or(&[][..], |b| &b[..]) {
                    if len(sub3(at(u), p)) <= tol && u < found {
                        found = u;
                    }
                }
            }
            if found != NONE {
                map[v as usize] = found;
                moved = true;
            } else {
                cells.entry(c).or_default().push(v);
            }
        }
    }
    if !moved {
        return top;
    }
    let bridged = edges_of(top.vertex.iter().map(|&v| map[v as usize]).collect(), vertices);
    if bridged.boundary.is_empty() && !bridged.broken {
        bridged
    } else {
        top
    }
}

/// Separate shells must not overlap, or the sign can flip away from the surface.
fn shells_disjoint(top: &Topology, pos: &[f32]) -> bool {
    let mut parent: Vec<u32> = (0..top.vertices as u32).collect();
    fn find(p: &mut [u32], mut v: u32) -> u32 {
        while p[v as usize] != v {
            p[v as usize] = p[p[v as usize] as usize];
            v = p[v as usize];
        }
        v
    }
    for t in top.vertex.chunks_exact(3) {
        let a = find(&mut parent, t[0]);
        for &v in &t[1..] {
            let b = find(&mut parent, v);
            parent[b as usize] = a;
        }
    }
    let mut index: HashMap<u32, usize> = HashMap::new();
    let mut boxes: Vec<[f32; 6]> = Vec::new();
    for (t, v) in top.vertex.chunks_exact(3).enumerate() {
        let r = find(&mut parent, v[0]);
        let i = *index.entry(r).or_insert_with(|| {
            boxes.push([f32::INFINITY, f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY]);
            boxes.len() - 1
        });
        for k in 0..9 {
            let x = pos[t * 9 + k];
            boxes[i][k % 3] = boxes[i][k % 3].min(x);
            boxes[i][3 + k % 3] = boxes[i][3 + k % 3].max(x);
        }
    }
    if boxes.len() > 2000 {
        return false;
    }
    for i in 0..boxes.len() {
        for j in i + 1..boxes.len() {
            let (a, b) = (&boxes[i], &boxes[j]);
            if (0..3).all(|k| a[k] <= b[k + 3] && b[k] <= a[k + 3]) {
                return false;
            }
        }
    }
    true
}

fn pseudonormals(pos: &[f32], top: &Topology) -> (Vec<f32>, Vec<f32>) {
    let mut vn = vec![0f64; top.vertices * 3];
    let mut en = vec![0f64; top.edges * 3];
    let mut slivers = Vec::new();
    let corner = |t: usize, k: usize| [pos[t * 9 + k * 3] as f64, pos[t * 9 + k * 3 + 1] as f64, pos[t * 9 + k * 3 + 2] as f64];
    for t in 0..pos.len() / 9 {
        let (a, b, c) = (corner(t, 0), corner(t, 1), corner(t, 2));
        let (ab, ac, bc) = (sub3(b, a), sub3(c, a), sub3(c, b));
        let n = cross(ab, ac);
        let area2 = len(n);
        let longest = dot(ab, ab).max(dot(ac, ac)).max(dot(bc, bc));
        if !(area2 > SNAP_REL * longest) {
            if longest > 0.0 {
                slivers.push(t);
            }
            continue;
        }
        let angle = [
            f64::atan2(area2, dot(ab, ac)),
            f64::atan2(area2, -dot(ab, bc)),
            f64::atan2(area2, dot(ac, bc)),
        ];
        for k in 0..3 {
            let vo = top.vertex[t * 3 + k] as usize * 3;
            let eo = top.edge[t * 3 + k] as usize * 3;
            for x in 0..3 {
                vn[vo + x] += angle[k] * n[x] / area2;
                en[eo + x] += n[x] / area2;
            }
        }
    }
    // Faces that meet across a zero-area sliver do not share a welded edge:
    // give each side the other's normals (one level, as in bvh.ts).
    let snapshot = if slivers.is_empty() { Vec::new() } else { en.clone() };
    for t in slivers {
        let (a, b, c) = (corner(t, 0), corner(t, 1), corner(t, 2));
        let l2 = |x: [f64; 3], y: [f64; 3]| dot(sub3(x, y), sub3(x, y));
        let (long, start, end, middle) = longest_edge(l2(a, b), l2(b, c), l2(c, a));
        let lo = top.edge[t * 3 + long] as usize * 3;
        let s1 = top.edge[t * 3 + edge_between(start, middle)] as usize * 3;
        let s2 = top.edge[t * 3 + edge_between(middle, end)] as usize * 3;
        let mo = top.vertex[t * 3 + middle] as usize * 3;
        for x in 0..3 {
            en[lo + x] += 0.5 * (snapshot[s1 + x] + snapshot[s2 + x]);
            en[s1 + x] += snapshot[lo + x];
            en[s2 + x] += snapshot[lo + x];
            vn[mo + x] += core::f64::consts::PI * snapshot[lo + x];
        }
    }
    (vn.iter().map(|&x| x as f32).collect(), en.iter().map(|&x| x as f32).collect())
}

struct Prim {
    lo: V,
    hi: V,
    id: u32,
}

struct Builder {
    prims: Vec<Prim>,
    nodes: Vec<Node>,
    packs: Vec<Pack>,
}

fn area(lo: V, hi: V) -> f32 {
    let d = lanes(sub(hi, lo));
    d[0] * d[1] + d[1] * d[2] + d[2] * d[0]
}

impl Builder {
    fn bounds(&self, r: &(usize, usize)) -> (V, V) {
        let (mut lo, mut hi) = (splat(f32::INFINITY), splat(f32::NEG_INFINITY));
        for p in &self.prims[r.0..r.1] {
            lo = min(lo, p.lo);
            hi = max(hi, p.hi);
        }
        (lo, hi)
    }

    /// Binned surface-area split; falls back to the middle of the range.
    fn split(&mut self, r: (usize, usize)) -> usize {
        const BINS: usize = 12;
        let (mut clo, mut chi) = (splat(f32::INFINITY), splat(f32::NEG_INFINITY));
        for p in &self.prims[r.0..r.1] {
            let c = add(p.lo, p.hi);
            clo = min(clo, c);
            chi = max(chi, c);
        }
        let ext = lanes(sub(chi, clo));
        let axis = if ext[1] > ext[0] && ext[1] >= ext[2] { 1 } else if ext[2] > ext[0] { 2 } else { 0 };
        let mid = (r.0 + r.1) / 2;
        if !(ext[axis] > 0.0) {
            return mid;
        }
        let (origin, scale) = (lanes(clo)[axis], BINS as f32 / ext[axis]);
        let bin = |p: &Prim| ((((lanes(p.lo)[axis] + lanes(p.hi)[axis]) - origin) * scale) as usize).min(BINS - 1);
        let mut count = [0usize; BINS];
        let mut lo = [splat(f32::INFINITY); BINS];
        let mut hi = [splat(f32::NEG_INFINITY); BINS];
        for p in &self.prims[r.0..r.1] {
            let b = bin(p);
            count[b] += 1;
            lo[b] = min(lo[b], p.lo);
            hi[b] = max(hi[b], p.hi);
        }
        let mut right = [0f32; BINS];
        let (mut l, mut h, mut n) = (splat(f32::INFINITY), splat(f32::NEG_INFINITY), 0);
        for b in (1..BINS).rev() {
            l = min(l, lo[b]);
            h = max(h, hi[b]);
            n += count[b];
            right[b] = if n > 0 { area(l, h) * n as f32 } else { 0.0 };
        }
        let total = r.1 - r.0;
        let (mut best, mut at) = (f32::INFINITY, 0);
        (l, h, n) = (splat(f32::INFINITY), splat(f32::NEG_INFINITY), 0);
        for b in 1..BINS {
            l = min(l, lo[b - 1]);
            h = max(h, hi[b - 1]);
            n += count[b - 1];
            if n == 0 || n == total {
                continue;
            }
            let cost = area(l, h) * n as f32 + right[b];
            if cost < best {
                best = cost;
                at = b;
            }
        }
        if at == 0 {
            return mid;
        }
        let (mut i, mut j) = (r.0, r.1);
        while i < j {
            if bin(&self.prims[i]) < at {
                i += 1;
            } else {
                j -= 1;
                self.prims.swap(i, j);
            }
        }
        i
    }

    fn pack(&mut self, r: (usize, usize), pos: &[f32]) -> u32 {
        let mut f = [[0f32; 4]; 16];
        let mut tri = [NONE; 4];
        for i in 0..4 {
            // Unused lanes repeat the first triangle so they never matter.
            let id = self.prims[if r.0 + i < r.1 { r.0 + i } else { r.0 }].id;
            if r.0 + i < r.1 {
                tri[i] = id;
            }
            let p = &pos[id as usize * 9..id as usize * 9 + 9];
            let e = |k: usize| [p[k] as f64 - p[0] as f64, p[k + 1] as f64 - p[1] as f64, p[k + 2] as f64 - p[2] as f64];
            let (ab, ac) = (e(3), e(6));
            let n = cross(ab, ac);
            let inv = |x: [f64; 3]| {
                let v = (1.0 / dot(x, x)) as f32;
                if v.is_finite() { v } else { 0.0 }
            };
            for a in 0..3 {
                f[a][i] = p[a];
                f[3 + a][i] = ab[a] as f32;
                f[6 + a][i] = ac[a] as f32;
                f[9 + a][i] = n[a] as f32;
            }
            f[12][i] = inv(n);
            f[13][i] = inv(ab);
            f[14][i] = inv(ac);
            f[15][i] = inv(sub3(ac, ab));
        }
        let g = |k: usize| from(f[k]);
        self.packs.push(Pack {
            a: [g(0), g(1), g(2)],
            ab: [g(3), g(4), g(5)],
            ac: [g(6), g(7), g(8)],
            n: [g(9), g(10), g(11)],
            inv: [g(12), g(13), g(14), g(15)],
            tri,
        });
        (self.packs.len() - 1) as u32 | LEAF
    }

    fn node(&mut self, r: (usize, usize), pos: &[f32]) -> u32 {
        let mut kids = [(0usize, 0usize); 4];
        kids[0] = r;
        let mut n = 1;
        while n < 4 {
            let (big, size) = (0..n).map(|i| (i, kids[i].1 - kids[i].0)).max_by_key(|x| (x.1, 4 - x.0)).unwrap();
            if size <= 4 {
                break;
            }
            let at = self.split(kids[big]);
            kids[n] = (at, kids[big].1);
            kids[big].1 = at;
            n += 1;
        }
        let id = self.nodes.len();
        let empty = splat(f32::INFINITY);
        self.nodes.push(Node { lo: [empty; 3], hi: [neg(empty); 3], child: [NONE; 4] });
        let mut lo = [[f32::INFINITY; 4]; 3];
        let mut hi = [[f32::NEG_INFINITY; 4]; 3];
        let mut child = [NONE; 4];
        for i in 0..n {
            let (l, h) = self.bounds(&kids[i]);
            let (l, h) = (lanes(l), lanes(h));
            for a in 0..3 {
                lo[a][i] = l[a];
                hi[a][i] = h[a];
            }
            child[i] = if kids[i].1 - kids[i].0 <= 4 { self.pack(kids[i], pos) } else { self.node(kids[i], pos) };
        }
        self.nodes[id] = Node { lo: lo.map(from), hi: hi.map(from), child };
        id as u32
    }
}

/// Build the packed mesh for a triangle soup (nine floats per triangle).
pub fn build(pos: &[f32]) -> Vec<u128> {
    let n = pos.len() / 9;
    let mut b = Builder { prims: Vec::with_capacity(n), nodes: Vec::with_capacity(n / 6 + 1), packs: Vec::with_capacity(n / 2 + 1) };
    for t in 0..n {
        let p = &pos[t * 9..t * 9 + 9];
        let c = |k: usize| f32x4(p[k], p[k + 1], p[k + 2], 0.0);
        b.prims.push(Prim { lo: min(min(c(0), c(3)), c(6)), hi: max(max(c(0), c(3)), c(6)), id: t as u32 });
    }
    let (lo, hi) = b.bounds(&(0, n));
    b.node((0, n), pos);
    let d = lanes(sub(hi, lo));
    let diagonal = ((d[0] as f64).powi(2) + (d[1] as f64).powi(2) + (d[2] as f64).powi(2)).sqrt();
    let top = topology(pos, diagonal);
    let (vn, en) = pseudonormals(pos, &top);
    let reliable = top.boundary.is_empty() && !top.broken && shells_disjoint(&top, pos);

    fn bytes<T>(s: &[T]) -> &[u8] {
        // SAFETY: plain data, read as bytes.
        unsafe { core::slice::from_raw_parts(s.as_ptr() as *const u8, size_of_val(s)) }
    }
    let sections = [bytes(&b.nodes), bytes(&b.packs), bytes(pos), bytes(&top.vertex), bytes(&top.edge), bytes(&vn), bytes(&en)];
    let total = units(size_of::<Header>()) + sections.iter().map(|s| units(s.len())).sum::<usize>();
    let header = Header {
        words: [n as u32, b.nodes.len() as u32, b.packs.len() as u32, top.vertices as u32, top.edges as u32, reliable as u32, total as u32, MAGIC],
        lo: lanes(lo),
        hi: lanes(hi),
    };
    let mut blob = vec![0u128; total];
    let out = blob.as_mut_ptr() as *mut u8;
    let mut at = 0;
    for s in core::iter::once(bytes(core::slice::from_ref(&header))).chain(sections) {
        // SAFETY: `total` was summed from the same section lengths.
        unsafe { core::ptr::copy_nonoverlapping(s.as_ptr(), out.add(at * UNIT), s.len()) };
        at += units(s.len());
    }
    blob
}
