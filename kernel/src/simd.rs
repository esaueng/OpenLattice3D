//! Thin names over the fixed-width WebAssembly SIMD instructions. Relaxed SIMD
//! is never used: every operation here is specified bit for bit, so output
//! does not depend on the machine or the browser.
use core::arch::wasm32::*;

pub type V = v128;

#[inline(always)]
pub fn splat(x: f32) -> V {
    f32x4_splat(x)
}
#[inline(always)]
pub fn add(a: V, b: V) -> V {
    f32x4_add(a, b)
}
#[inline(always)]
pub fn sub(a: V, b: V) -> V {
    f32x4_sub(a, b)
}
#[inline(always)]
pub fn mul(a: V, b: V) -> V {
    f32x4_mul(a, b)
}
#[inline(always)]
pub fn div(a: V, b: V) -> V {
    f32x4_div(a, b)
}
#[inline(always)]
pub fn min(a: V, b: V) -> V {
    f32x4_pmin(a, b)
}
#[inline(always)]
pub fn max(a: V, b: V) -> V {
    f32x4_pmax(a, b)
}
#[inline(always)]
pub fn sqrt(a: V) -> V {
    f32x4_sqrt(a)
}
#[inline(always)]
pub fn abs(a: V) -> V {
    f32x4_abs(a)
}
#[inline(always)]
pub fn neg(a: V) -> V {
    f32x4_neg(a)
}
/// Bits of `a` where `mask` is set, else bits of `b`.
#[inline(always)]
pub fn select(mask: V, a: V, b: V) -> V {
    v128_bitselect(a, b, mask)
}
#[inline(always)]
pub fn load(s: &[f32], i: usize) -> V {
    debug_assert!(i + 4 <= s.len());
    // SAFETY: callers index four elements inside the slice.
    unsafe { v128_load(s.as_ptr().add(i) as *const v128) }
}
#[inline(always)]
pub fn store(s: &mut [f32], i: usize, v: V) {
    debug_assert!(i + 4 <= s.len());
    // SAFETY: callers index four elements inside the slice.
    unsafe { v128_store(s.as_mut_ptr().add(i) as *mut v128, v) }
}
#[inline(always)]
pub fn lanes(v: V) -> [f32; 4] {
    [
        f32x4_extract_lane::<0>(v),
        f32x4_extract_lane::<1>(v),
        f32x4_extract_lane::<2>(v),
        f32x4_extract_lane::<3>(v),
    ]
}
#[inline(always)]
pub fn from(a: [f32; 4]) -> V {
    f32x4(a[0], a[1], a[2], a[3])
}
