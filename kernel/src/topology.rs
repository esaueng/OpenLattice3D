//! Edge and component census of a triangle soup, with the same rules as
//! `src/geometry/mesh-topology.ts`: vertices are equal when their bits are,
//! and a triangle with two equal corners joins nothing.
const NONE: u32 = u32::MAX;

pub struct Census {
    pub boundary: u32,
    pub non_manifold: u32,
    /// Signed volume of each edge-connected component, by first triangle.
    pub volumes: Vec<f64>,
    /// Whether each component has a boundary edge.
    pub open: Vec<bool>,
}

fn hash(k: [u32; 3]) -> usize {
    let h = (k[0] as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ (k[1] as u64).wrapping_mul(0xc2b2_ae3d_27d4_eb4f) ^ (k[2] as u64).wrapping_mul(0x1656_67b1_9e37_79f9);
    ((h ^ (h >> 29)).wrapping_mul(0xbf58_476d_1ce4_e5b9) >> 32) as usize
}

fn weld(pos: &[f32]) -> (Vec<u32>, usize) {
    let refs = pos.len() / 3;
    // A closed surface has about one vertex per six references.
    let mut mask = (refs / 2).next_power_of_two().max(16) - 1;
    let mut slots = vec![NONE; mask + 1];
    let mut keys: Vec<[u32; 3]> = Vec::with_capacity(refs / 5);
    let mut ids = Vec::with_capacity(refs);
    for p in pos.chunks_exact(3) {
        // Adding zero folds -0 into +0.
        let k = [(p[0] + 0.0).to_bits(), (p[1] + 0.0).to_bits(), (p[2] + 0.0).to_bits()];
        let mut s = hash(k) & mask;
        let id = loop {
            match slots[s] {
                NONE => {
                    let id = keys.len() as u32;
                    slots[s] = id;
                    keys.push(k);
                    break id;
                }
                id if keys[id as usize] == k => break id,
                _ => s = (s + 1) & mask,
            }
        };
        ids.push(id);
        if keys.len() * 2 > mask {
            mask = mask * 2 + 1;
            slots = vec![NONE; mask + 1];
            for (i, k) in keys.iter().enumerate() {
                let mut s = hash(*k) & mask;
                while slots[s] != NONE {
                    s = (s + 1) & mask;
                }
                slots[s] = i as u32;
            }
        }
    }
    (ids, keys.len())
}

fn root(parent: &mut [u32], mut v: u32) -> u32 {
    while parent[v as usize] != v {
        let up = parent[parent[v as usize] as usize];
        parent[v as usize] = up;
        v = up;
    }
    v
}

pub fn census(pos: &[f32]) -> Census {
    let tris = pos.len() / 9;
    let (ids, vertices) = weld(pos);
    let collapsed = |t: usize| {
        let (a, b, c) = (ids[t * 3], ids[t * 3 + 1], ids[t * 3 + 2]);
        a == b || b == c || a == c
    };
    // Edges grouped by their lower vertex id (counting sort).
    let mut start = vec![0u32; vertices + 1];
    let each = |t: usize, f: &mut dyn FnMut(u32, u32)| {
        for k in 0..3 {
            let (a, b) = (ids[t * 3 + k], ids[t * 3 + (k + 1) % 3]);
            f(a.min(b), a.max(b));
        }
    };
    for t in 0..tris {
        if !collapsed(t) {
            each(t, &mut |lo, _| start[lo as usize + 1] += 1);
        }
    }
    for v in 0..vertices {
        start[v + 1] += start[v];
    }
    let mut at = start.clone();
    let mut edges = vec![(0u32, 0u32); start[vertices] as usize];
    for t in 0..tris {
        if !collapsed(t) {
            each(t, &mut |lo, hi| {
                let slot = &mut at[lo as usize];
                edges[*slot as usize] = (hi, t as u32);
                *slot += 1;
            });
        }
    }
    let mut parent: Vec<u32> = (0..tris as u32).collect();
    let (mut boundary, mut non_manifold) = (0, 0);
    let mut edge_triangles = Vec::new();
    for v in 0..vertices {
        let group = &mut edges[start[v] as usize..start[v + 1] as usize];
        group.sort_unstable();
        let mut i = 0;
        while i < group.len() {
            let mut j = i + 1;
            while j < group.len() && group[j].0 == group[i].0 {
                let (a, b) = (root(&mut parent, group[i].1), root(&mut parent, group[j].1));
                // The lowest triangle names the component.
                parent[a.max(b) as usize] = a.min(b);
                j += 1;
            }
            match j - i {
                1 => {
                    boundary += 1;
                    edge_triangles.push(group[i].1);
                }
                2 => {}
                _ => non_manifold += 1,
            }
            i = j;
        }
    }
    let mut slot = vec![NONE; tris];
    let mut volumes: Vec<f64> = Vec::new();
    // Measured from each component's first corner, so that rounding does not
    // grow with the distance from the origin.
    let mut corners: Vec<[f64; 3]> = Vec::new();
    for t in 0..tris {
        let r = root(&mut parent, t as u32) as usize;
        if slot[r] == NONE {
            slot[r] = volumes.len() as u32;
            volumes.push(0.0);
            corners.push(core::array::from_fn(|a| pos[t * 9 + a] as f64));
        }
        let from = corners[slot[r] as usize];
        let p = |k: usize| pos[t * 9 + k] as f64 - from[k % 3];
        volumes[slot[r] as usize] += p(0) * (p(4) * p(8) - p(5) * p(7)) - p(1) * (p(3) * p(8) - p(5) * p(6)) + p(2) * (p(3) * p(7) - p(4) * p(6));
    }
    volumes.iter_mut().for_each(|v| *v /= 6.0);
    let mut open = vec![false; volumes.len()];
    for t in edge_triangles {
        open[slot[root(&mut parent, t) as usize] as usize] = true;
    }
    Census { boundary, non_manifold, volumes, open }
}
