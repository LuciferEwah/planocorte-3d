//! Motor nativo Rust/WebAssembly para PlanoCorte 3D.
//! - Empaquetador 2D MaxRects profundo (5 heurísticas × 6 órdenes + búsqueda local determinista)
//!   con división segura por sierra (kerf) y extracción de retazos sin traslapes.
//! - Casco convexo 2D (Andrew's Monotone Chain) para huellas de escaneos LiDAR.
//! - Área de polígono (Shoelace) y verificación en lote punto-en-polígono.

use std::alloc::{alloc, dealloc, Layout};

#[derive(Clone, Copy)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

#[derive(Clone, Copy)]
struct Item {
    idx: i32,
    len: i32,
    wid: i32,
    grain_locked: bool,
}

#[derive(Clone, Copy)]
struct Placement {
    sheet_idx: i32,
    item_idx: i32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    rotated: i32,
}

#[derive(Clone, Copy)]
struct Offcut {
    sheet_idx: i32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

struct XorShift64(u64);

impl XorShift64 {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn next_usize(&mut self, max: usize) -> usize {
        if max == 0 {
            return 0;
        }
        (self.next_u64() as usize) % max
    }
}

#[no_mangle]
pub extern "C" fn alloc_i32(len: usize) -> *mut i32 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::array::<i32>(len).unwrap();
    unsafe { alloc(layout) as *mut i32 }
}

#[no_mangle]
pub extern "C" fn free_i32(ptr: *mut i32, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let layout = Layout::array::<i32>(len).unwrap();
    unsafe { dealloc(ptr as *mut u8, layout) };
}

#[no_mangle]
pub extern "C" fn alloc_f32(len: usize) -> *mut f32 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::array::<f32>(len).unwrap();
    unsafe { alloc(layout) as *mut f32 }
}

#[no_mangle]
pub extern "C" fn free_f32(ptr: *mut f32, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let layout = Layout::array::<f32>(len).unwrap();
    unsafe { dealloc(ptr as *mut u8, layout) };
}

#[no_mangle]
pub extern "C" fn alloc_u32(len: usize) -> *mut u32 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = match Layout::array::<u32>(len) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { alloc(layout) as *mut u32 }
}

#[no_mangle]
pub extern "C" fn free_u32(ptr: *mut u32, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let layout = Layout::array::<u32>(len).unwrap();
    unsafe { dealloc(ptr as *mut u8, layout) };
}

#[inline]
fn rects_overlap_strict(ax: i32, ay: i32, aw: i32, ah: i32, bx: i32, by: i32, bw: i32, bh: i32) -> bool {
    ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by
}

#[inline]
fn rect_contains(outer: Rect, inner: Rect) -> bool {
    inner.x >= outer.x
        && inner.y >= outer.y
        && inner.x + inner.w <= outer.x + outer.w
        && inner.y + inner.h <= outer.y + outer.h
}

fn contact_length(placed: &[Placement], sheet_idx: i32, x: i32, y: i32, w: i32, h: i32, trim: i32, max_x: i32, max_y: i32, kerf: i32) -> i32 {
    let mut score = 0;
    if x == trim || x + w == max_x {
        score += h;
    }
    if y == trim || y + h == max_y {
        score += w;
    }
    for p in placed {
        if p.sheet_idx != sheet_idx {
            continue;
        }
        let touch_x = p.x + p.w + kerf == x || x + w + kerf == p.x;
        let touch_y = p.y + p.h + kerf == y || y + h + kerf == p.y;
        if touch_x {
            let overlap = (y + h).min(p.y + p.h) - y.max(p.y);
            if overlap > 0 {
                score += overlap;
            }
        }
        if touch_y {
            let overlap = (x + w).min(p.x + p.w) - x.max(p.x);
            if overlap > 0 {
                score += overlap;
            }
        }
    }
    score
}

fn score_candidate(
    heuristic: u8,
    rect: Rect,
    w: i32,
    h: i32,
    placed: &[Placement],
    sheet_idx: i32,
    trim: i32,
    max_x: i32,
    max_y: i32,
    kerf: i32,
) -> (i64, i64) {
    let leftover_h = (rect.w - w) as i64;
    let leftover_v = (rect.h - h) as i64;
    let short_side = leftover_h.min(leftover_v);
    let long_side = leftover_h.max(leftover_v);
    let area_fit = (rect.w as i64) * (rect.h as i64) - (w as i64) * (h as i64);

    match heuristic {
        0 => (short_side, long_side), // BSSF
        1 => (area_fit, short_side),  // BAF
        2 => (long_side, short_side), // BLSF
        3 => (rect.y as i64, rect.x as i64), // Bottom-Left
        _ => {
            let c = contact_length(placed, sheet_idx, rect.x, rect.y, w, h, trim, max_x, max_y, kerf) as i64;
            (-c, short_side) // Contact Point
        }
    }
}

fn split_free_rects(free_rects: &mut Vec<Rect>, px: i32, py: i32, pw: i32, ph: i32, kerf: i32, trim: i32, max_x: i32, max_y: i32) {
    // Obstáculo expandido por la holgura de sierra (kerf), acotado al área útil
    let ox1 = (px - kerf).max(trim);
    let oy1 = (py - kerf).max(trim);
    let ox2 = (px + pw + kerf).min(max_x);
    let oy2 = (py + ph + kerf).min(max_y);
    let ow = ox2 - ox1;
    let oh = oy2 - oy1;

    let mut next: Vec<Rect> = Vec::with_capacity(free_rects.len() + 8);
    for r in free_rects.iter().copied() {
        if !rects_overlap_strict(r.x, r.y, r.w, r.h, ox1, oy1, ow, oh) {
            next.push(r);
            continue;
        }
        // Izquierda
        if ox1 > r.x {
            next.push(Rect {
                x: r.x,
                y: r.y,
                w: ox1 - r.x,
                h: r.h,
            });
        }
        // Derecha
        if ox2 < r.x + r.w {
            next.push(Rect {
                x: ox2,
                y: r.y,
                w: (r.x + r.w) - ox2,
                h: r.h,
            });
        }
        // Superior
        if oy1 > r.y {
            next.push(Rect {
                x: r.x,
                y: r.y,
                w: r.w,
                h: oy1 - r.y,
            });
        }
        // Inferior
        if oy2 < r.y + r.h {
            next.push(Rect {
                x: r.x,
                y: oy2,
                w: r.w,
                h: (r.y + r.h) - oy2,
            });
        }
    }

    // Podar rectángulos completamente contenidos dentro de otro
    let mut keep = vec![true; next.len()];
    for i in 0..next.len() {
        if !keep[i] {
            continue;
        }
        for j in (i + 1)..next.len() {
            if !keep[j] {
                continue;
            }
            if rect_contains(next[j], next[i]) {
                keep[i] = false;
                break;
            }
            if rect_contains(next[i], next[j]) {
                keep[j] = false;
            }
        }
    }

    free_rects.clear();
    for (i, r) in next.into_iter().enumerate() {
        if keep[i] && r.w > 0 && r.h > 0 {
            free_rects.push(r);
        }
    }
}

struct PackCandidate {
    total_sheets: usize,
    used_area: i64,
    last_sheet_fill: i64,
    placements: Vec<Placement>,
    sheet_free_rects: Vec<Vec<Rect>>,
}

fn run_single_pack(
    order: &[Item],
    sheet_w: i32,
    sheet_h: i32,
    kerf: i32,
    trim: i32,
    allow_rotation: bool,
    respect_grain: bool,
    heuristic: u8,
) -> PackCandidate {
    let usable_w = sheet_w - trim * 2;
    let usable_h = sheet_h - trim * 2;
    let max_x = trim + usable_w;
    let max_y = trim + usable_h;

    let mut sheet_free_rects: Vec<Vec<Rect>> = Vec::new();
    let mut sheet_used: Vec<i64> = Vec::new();
    let mut placements: Vec<Placement> = Vec::with_capacity(order.len());
    let mut used_area: i64 = 0;

    for item in order {
        let can_rotate = allow_rotation && !(respect_grain && item.grain_locked) && item.len != item.wid;
        let mut best_sheet: Option<usize> = None;
        let mut best_rect = Rect { x: trim, y: trim, w: 0, h: 0 };
        let mut best_w = 0;
        let mut best_h = 0;
        let mut best_rot = 0;
        let mut best_score = (i64::MAX, i64::MAX);

        for s_idx in 0..sheet_free_rects.len() {
            for r in sheet_free_rects[s_idx].iter().copied() {
                if item.len <= r.w && item.wid <= r.h {
                    let sc = score_candidate(heuristic, r, item.len, item.wid, &placements, s_idx as i32, trim, max_x, max_y, kerf);
                    if sc < best_score {
                        best_score = sc;
                        best_sheet = Some(s_idx);
                        best_rect = r;
                        best_w = item.len;
                        best_h = item.wid;
                        best_rot = 0;
                    }
                }
                if can_rotate && item.wid <= r.w && item.len <= r.h {
                    let sc = score_candidate(heuristic, r, item.wid, item.len, &placements, s_idx as i32, trim, max_x, max_y, kerf);
                    if sc < best_score {
                        best_score = sc;
                        best_sheet = Some(s_idx);
                        best_rect = r;
                        best_w = item.wid;
                        best_h = item.len;
                        best_rot = 1;
                    }
                }
            }
        }

        let target_sheet = match best_sheet {
            Some(s) => s,
            None => {
                // Abrir nueva plancha
                let fit_normal = item.len <= usable_w && item.wid <= usable_h;
                let fit_rot = can_rotate && item.wid <= usable_w && item.len <= usable_h;
                if !fit_normal && !fit_rot {
                    continue;
                }
                let s_idx = sheet_free_rects.len();
                sheet_free_rects.push(vec![Rect {
                    x: trim,
                    y: trim,
                    w: usable_w,
                    h: usable_h,
                }]);
                sheet_used.push(0);
                best_rect = Rect {
                    x: trim,
                    y: trim,
                    w: usable_w,
                    h: usable_h,
                };
                if fit_normal {
                    best_w = item.len;
                    best_h = item.wid;
                    best_rot = 0;
                } else {
                    best_w = item.wid;
                    best_h = item.len;
                    best_rot = 1;
                }
                s_idx
            }
        };

        placements.push(Placement {
            sheet_idx: target_sheet as i32,
            item_idx: item.idx,
            x: best_rect.x,
            y: best_rect.y,
            w: best_w,
            h: best_h,
            rotated: best_rot,
        });

        let area = (best_w as i64) * (best_h as i64);
        used_area += area;
        sheet_used[target_sheet] += area;

        split_free_rects(
            &mut sheet_free_rects[target_sheet],
            best_rect.x,
            best_rect.y,
            best_w,
            best_h,
            kerf,
            trim,
            max_x,
            max_y,
        );
    }

    // Preferir soluciones donde la última plancha quede más compacta (deja retazos más grandes)
    let min_sheet_fill = sheet_used.iter().copied().min().unwrap_or(0);
    PackCandidate {
        total_sheets: sheet_free_rects.len(),
        used_area,
        last_sheet_fill: min_sheet_fill,
        placements,
        sheet_free_rects,
    }
}

fn is_better_candidate(a: &PackCandidate, b: &PackCandidate) -> bool {
    if a.placements.len() != b.placements.len() {
        return a.placements.len() > b.placements.len();
    }
    if a.total_sheets != b.total_sheets {
        return a.total_sheets < b.total_sheets;
    }
    if a.used_area != b.used_area {
        return a.used_area > b.used_area;
    }
    a.last_sheet_fill < b.last_sheet_fill
}

fn extract_offcuts(sheet_free_rects: &[Vec<Rect>]) -> Vec<Offcut> {
    let mut out = Vec::new();
    for (s_idx, rects) in sheet_free_rects.iter().enumerate() {
        let mut usable: Vec<Rect> = rects
            .iter()
            .copied()
            .filter(|r| r.w >= 300 && r.h >= 300)
            .collect();
        usable.sort_by(|a, b| {
            let aa = (a.w as i64) * (a.h as i64);
            let bb = (b.w as i64) * (b.h as i64);
            bb.cmp(&aa)
        });

        let mut chosen: Vec<Rect> = Vec::new();
        for cand in usable {
            let overlaps = chosen
                .iter()
                .any(|c| rects_overlap_strict(c.x, c.y, c.w, c.h, cand.x, cand.y, cand.w, cand.h));
            if !overlaps {
                chosen.push(cand);
                out.push(Offcut {
                    sheet_idx: s_idx as i32,
                    x: cand.x,
                    y: cand.y,
                    w: cand.w,
                    h: cand.h,
                });
            }
        }
    }
    out
}

/// Empaquetador 2D MaxRects nativo.
/// `items_ptr`: array plano de `item_count * 3` enteros: `[len_mm, wid_mm, grain_locked (0|1)]`.
/// `out_ptr`: buffer con capacidad suficiente (`3 + item_count * 7 + max_offcuts * 5` i32).
/// Retorna el número total de enteros escritos en `out_ptr` (o 0 si la capacidad es insuficiente).
#[no_mangle]
pub extern "C" fn pack_maxrects_deep(
    items_ptr: *const i32,
    item_count: usize,
    sheet_w: i32,
    sheet_h: i32,
    kerf: i32,
    trim: i32,
    allow_rotation: i32,
    respect_grain: i32,
    iterations: i32,
    out_ptr: *mut i32,
    out_cap: usize,
) -> usize {
    if items_ptr.is_null() || out_ptr.is_null() || out_cap < 3 {
        return 0;
    }

    let safe_trim = trim.max(0);
    let safe_kerf = kerf.max(0);
    let usable_w = (sheet_w as i64) - (safe_trim as i64) * 2;
    let usable_h = (sheet_h as i64) - (safe_trim as i64) * 2;
    if item_count == 0 || usable_w < 100 || usable_h < 100 {
        unsafe {
            *out_ptr.add(0) = 0;
            *out_ptr.add(1) = 0;
            *out_ptr.add(2) = 0;
        }
        return 3;
    }

    let Some(raw_len) = item_count.checked_mul(3) else {
        return 0;
    };
    let raw = unsafe { std::slice::from_raw_parts(items_ptr, raw_len) };
    let mut base_items: Vec<Item> = Vec::with_capacity(item_count);
    for i in 0..item_count {
        base_items.push(Item {
            idx: i as i32,
            len: raw[i * 3].max(1),
            wid: raw[i * 3 + 1].max(1),
            grain_locked: raw[i * 3 + 2] != 0,
        });
    }

    let allow_rot = allow_rotation != 0;
    let resp_grain = respect_grain != 0;

    let mut best: Option<PackCandidate> = None;
    let mut best_order = base_items.clone();

    // 6 órdenes × 5 heurísticas = 30 pasadas deterministas
    for sort_mode in 0..6u8 {
        let mut order = base_items.clone();
        order.sort_by(|a, b| match sort_mode {
            0 => ((b.len as i64) * (b.wid as i64))
                .cmp(&((a.len as i64) * (a.wid as i64)))
                .then_with(|| b.len.cmp(&a.len)),
            1 => b.len.max(b.wid).cmp(&a.len.max(a.wid)).then_with(|| {
                ((b.len as i64) * (b.wid as i64)).cmp(&((a.len as i64) * (a.wid as i64)))
            }),
            2 => b.len.min(b.wid).cmp(&a.len.min(a.wid)),
            3 => (b.len + b.wid).cmp(&(a.len + a.wid)),
            4 => b.len.cmp(&a.len).then_with(|| b.wid.cmp(&a.wid)),
            _ => b.wid.cmp(&a.wid).then_with(|| b.len.cmp(&a.len)),
        });

        for h in 0..5u8 {
            let cand = run_single_pack(&order, sheet_w, sheet_h, safe_kerf, safe_trim, allow_rot, resp_grain, h);
            if best.as_ref().map_or(true, |b| is_better_candidate(&cand, b)) {
                best_order = order.clone();
                best = Some(cand);
            }
        }
    }

    // Búsqueda local determinista (perturbaciones swap)
    let mut rng = XorShift64(0x9E37_79B9_7F4A_7C15 ^ (item_count as u64));
    let extra_iters = iterations.max(0).min(2000) as usize;
    if item_count >= 2 && extra_iters > 0 {
        for it in 0..extra_iters {
            let mut trial = best_order.clone();
            let swaps = 1 + (it % 3);
            for _ in 0..swaps {
                let a = rng.next_usize(item_count);
                let b = rng.next_usize(item_count);
                trial.swap(a, b);
            }
            let h = (it % 5) as u8;
            let cand = run_single_pack(&trial, sheet_w, sheet_h, safe_kerf, safe_trim, allow_rot, resp_grain, h);
            if best.as_ref().map_or(true, |b| is_better_candidate(&cand, b)) {
                best_order = trial;
                best = Some(cand);
            }
        }
    }

    let winner = match best {
        Some(w) => w,
        None => {
            unsafe {
                *out_ptr.add(0) = 0;
                *out_ptr.add(1) = 0;
                *out_ptr.add(2) = 0;
            }
            return 3;
        }
    };

    let Some(placements_i32) = winner.placements.len().checked_mul(7) else {
        return 0;
    };
    let Some(header_and_placements) = placements_i32.checked_add(3) else {
        return 0;
    };
    if out_cap < header_and_placements {
        return 0;
    }

    let offcuts = extract_offcuts(&winner.sheet_free_rects);
    let max_offcuts = (out_cap - header_and_placements) / 5;
    let offcut_count = offcuts.len().min(max_offcuts);

    unsafe {
        *out_ptr.add(0) = winner.total_sheets as i32;
        *out_ptr.add(1) = winner.placements.len() as i32;
        *out_ptr.add(2) = offcut_count as i32;

        let mut cursor = 3;
        for p in &winner.placements {
            *out_ptr.add(cursor) = p.sheet_idx;
            *out_ptr.add(cursor + 1) = p.item_idx;
            *out_ptr.add(cursor + 2) = p.x;
            *out_ptr.add(cursor + 3) = p.y;
            *out_ptr.add(cursor + 4) = p.w;
            *out_ptr.add(cursor + 5) = p.h;
            *out_ptr.add(cursor + 6) = p.rotated;
            cursor += 7;
        }

        for o in offcuts.iter().take(offcut_count) {
            *out_ptr.add(cursor) = o.sheet_idx;
            *out_ptr.add(cursor + 1) = o.x;
            *out_ptr.add(cursor + 2) = o.y;
            *out_ptr.add(cursor + 3) = o.w;
            *out_ptr.add(cursor + 4) = o.h;
            cursor += 5;
        }
        return cursor;
    }
}

#[inline]
fn cross(o: (i32, i32), a: (i32, i32), b: (i32, i32)) -> i64 {
    ((a.0 - o.0) as i64) * ((b.1 - o.1) as i64) - ((a.1 - o.1) as i64) * ((b.0 - o.0) as i64)
}

/// Casco convexo 2D (Andrew's Monotone Chain).
/// Entrada: pares `(x_m, z_m)` en `f32` (metros).
/// Salida: pares `(x_mm, z_mm)` en `i32`. Retorna cantidad de vértices escritos.
#[no_mangle]
pub extern "C" fn convex_hull_2d(
    pts_ptr: *const f32,
    point_count: usize,
    out_ptr: *mut i32,
    out_point_cap: usize,
) -> usize {
    if pts_ptr.is_null() || out_ptr.is_null() || point_count == 0 || out_point_cap == 0 {
        return 0;
    }

    let raw = unsafe { std::slice::from_raw_parts(pts_ptr, point_count * 2) };
    let mut pts: Vec<(i32, i32)> = Vec::with_capacity(point_count);
    for i in 0..point_count {
        let x = raw[i * 2];
        let z = raw[i * 2 + 1];
        if x.is_finite() && z.is_finite() {
            pts.push(((x * 1000.0).round() as i32, (z * 1000.0).round() as i32));
        }
    }
    pts.sort_unstable();
    pts.dedup();

    if pts.len() <= 2 {
        let n = pts.len().min(out_point_cap);
        unsafe {
            for (i, p) in pts.iter().take(n).enumerate() {
                *out_ptr.add(i * 2) = p.0;
                *out_ptr.add(i * 2 + 1) = p.1;
            }
        }
        return n;
    }

    let mut lower: Vec<(i32, i32)> = Vec::with_capacity(pts.len());
    for &p in &pts {
        while lower.len() >= 2 && cross(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0 {
            lower.pop();
        }
        lower.push(p);
    }

    let mut upper: Vec<(i32, i32)> = Vec::with_capacity(pts.len());
    for &p in pts.iter().rev() {
        while upper.len() >= 2 && cross(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0 {
            upper.pop();
        }
        upper.push(p);
    }

    lower.pop();
    upper.pop();
    lower.extend_from_slice(&upper);

    let n = lower.len().min(out_point_cap);
    unsafe {
        for (i, p) in lower.iter().take(n).enumerate() {
            *out_ptr.add(i * 2) = p.0;
            *out_ptr.add(i * 2 + 1) = p.1;
        }
    }
    n
}

/// Área interior en cm² (shoelace) de un polígono en mm.
#[no_mangle]
pub extern "C" fn polygon_area_mm2_hi_lo(
    poly_ptr: *const i32,
    vertex_count: usize,
) -> f64 {
    if poly_ptr.is_null() || vertex_count < 3 {
        return 0.0;
    }
    let raw = unsafe { std::slice::from_raw_parts(poly_ptr, vertex_count * 2) };
    let mut sum = 0.0f64;
    for i in 0..vertex_count {
        let j = (i + 1) % vertex_count;
        let ax = raw[i * 2] as f64;
        let ay = raw[i * 2 + 1] as f64;
        let bx = raw[j * 2] as f64;
        let by = raw[j * 2 + 1] as f64;
        sum += ax * by - bx * ay;
    }
    sum.abs() / 2.0 / 1_000_000.0
}

/// Verificación en lote punto-en-polígono (ray-casting) en mm.
/// `test_pts_ptr`: `test_count * 2` enteros `[x, y]`.
/// `out_ptr`: `test_count` enteros (1 = dentro, 0 = fuera).
#[no_mangle]
pub extern "C" fn polygon_contains_batch(
    poly_ptr: *const i32,
    vertex_count: usize,
    test_pts_ptr: *const i32,
    test_count: usize,
    out_ptr: *mut i32,
) -> usize {
    if poly_ptr.is_null() || test_pts_ptr.is_null() || out_ptr.is_null() || vertex_count < 3 {
        return 0;
    }
    let Some(poly_len) = vertex_count.checked_mul(2) else {
        return 0;
    };
    let Some(test_len) = test_count.checked_mul(2) else {
        return 0;
    };
    let poly = unsafe { std::slice::from_raw_parts(poly_ptr, poly_len) };
    let pts = unsafe { std::slice::from_raw_parts(test_pts_ptr, test_len) };
    for t in 0..test_count {
        let px = pts[t * 2] as f64;
        let py = pts[t * 2 + 1] as f64;
        let mut inside = false;
        let mut j = vertex_count - 1;
        for i in 0..vertex_count {
            let xi = poly[i * 2] as f64;
            let yi = poly[i * 2 + 1] as f64;
            let xj = poly[j * 2] as f64;
            let yj = poly[j * 2 + 1] as f64;
            let intersect = ((yi > py) != (yj > py))
                && (px < (xj - xi) * (py - yi) / ((yj - yi) + 1e-12) + xi);
            if intersect {
                inside = !inside;
            }
            j = i;
        }
        unsafe { *out_ptr.add(t) = if inside { 1 } else { 0 } };
    }
    test_count
}

#[derive(Clone, Copy)]
struct GuillotineCutLine {
    sheet_idx: i32,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
}

struct GuillotineCandidate {
    total_sheets: usize,
    used_area: i64,
    last_sheet_fill: i64,
    placements: Vec<Placement>,
    sheet_free_rects: Vec<Vec<Rect>>,
    cut_lines: Vec<GuillotineCutLine>,
}

fn split_guillotine_rect(
    rect: Rect,
    used_w: i32,
    used_h: i32,
    kerf: i32,
    split_rule: u8,
    sheet_idx: i32,
    cut_lines: &mut Vec<GuillotineCutLine>,
) -> Vec<Rect> {
    let mut out = Vec::with_capacity(2);
    let right_w = rect.w - used_w - kerf;
    let bottom_h = rect.h - used_h - kerf;
    let area_right_split = (right_w.max(0) as i64) * (rect.h as i64);
    let area_bottom_split = (rect.w as i64) * (bottom_h.max(0) as i64);

    // Decidir si el primer corte es vertical (split_vertical=true) u horizontal
    let split_vertical = match split_rule {
        0 => right_w >= bottom_h,                     // Longer leftover axis (SAS/LAS)
        1 => right_w < bottom_h,                      // Shorter leftover axis
        2 => area_right_split >= area_bottom_split,   // Max area remnant
        _ => rect.w <= rect.h,                        // Min width/height orientation
    };

    if split_vertical {
        if right_w > 0 {
            let cut_x = rect.x + used_w;
            cut_lines.push(GuillotineCutLine {
                sheet_idx,
                x1: cut_x,
                y1: rect.y,
                x2: cut_x,
                y2: rect.y + rect.h,
            });
            out.push(Rect {
                x: rect.x + used_w + kerf,
                y: rect.y,
                w: right_w,
                h: rect.h,
            });
        }
        if bottom_h > 0 {
            let cut_y = rect.y + used_h;
            cut_lines.push(GuillotineCutLine {
                sheet_idx,
                x1: rect.x,
                y1: cut_y,
                x2: rect.x + used_w,
                y2: cut_y,
            });
            out.push(Rect {
                x: rect.x,
                y: rect.y + used_h + kerf,
                w: used_w,
                h: bottom_h,
            });
        }
    } else {
        if bottom_h > 0 {
            let cut_y = rect.y + used_h;
            cut_lines.push(GuillotineCutLine {
                sheet_idx,
                x1: rect.x,
                y1: cut_y,
                x2: rect.x + rect.w,
                y2: cut_y,
            });
            out.push(Rect {
                x: rect.x,
                y: rect.y + used_h + kerf,
                w: rect.w,
                h: bottom_h,
            });
        }
        if right_w > 0 {
            let cut_x = rect.x + used_w;
            cut_lines.push(GuillotineCutLine {
                sheet_idx,
                x1: cut_x,
                y1: rect.y,
                x2: cut_x,
                y2: rect.y + used_h,
            });
            out.push(Rect {
                x: rect.x + used_w + kerf,
                y: rect.y,
                w: right_w,
                h: used_h,
            });
        }
    }

    out
}

fn run_single_guillotine(
    order: &[Item],
    sheet_w: i32,
    sheet_h: i32,
    kerf: i32,
    trim: i32,
    allow_rotation: bool,
    respect_grain: bool,
    split_rule: u8,
) -> GuillotineCandidate {
    let usable_w = sheet_w - trim * 2;
    let usable_h = sheet_h - trim * 2;

    let mut sheet_free_rects: Vec<Vec<Rect>> = Vec::new();
    let mut sheet_used: Vec<i64> = Vec::new();
    let mut placements: Vec<Placement> = Vec::with_capacity(order.len());
    let mut cut_lines: Vec<GuillotineCutLine> = Vec::with_capacity(order.len() * 2);
    let mut used_area: i64 = 0;

    for item in order {
        let can_rotate = allow_rotation && !(respect_grain && item.grain_locked) && item.len != item.wid;
        let mut best_sheet: Option<usize> = None;
        let mut best_rect_idx: usize = 0;
        let mut best_w = 0;
        let mut best_h = 0;
        let mut best_rot = 0;
        let mut best_score = (i64::MAX, i64::MAX);

        for s_idx in 0..sheet_free_rects.len() {
            for (r_idx, r) in sheet_free_rects[s_idx].iter().copied().enumerate() {
                if item.len <= r.w && item.wid <= r.h {
                    let waste = (r.w as i64) * (r.h as i64) - (item.len as i64) * (item.wid as i64);
                    let short_side = ((r.w - item.len).min(r.h - item.wid)) as i64;
                    let sc = (waste, short_side);
                    if sc < best_score {
                        best_score = sc;
                        best_sheet = Some(s_idx);
                        best_rect_idx = r_idx;
                        best_w = item.len;
                        best_h = item.wid;
                        best_rot = 0;
                    }
                }
                if can_rotate && item.wid <= r.w && item.len <= r.h {
                    let waste = (r.w as i64) * (r.h as i64) - (item.len as i64) * (item.wid as i64);
                    let short_side = ((r.w - item.wid).min(r.h - item.len)) as i64;
                    let sc = (waste, short_side);
                    if sc < best_score {
                        best_score = sc;
                        best_sheet = Some(s_idx);
                        best_rect_idx = r_idx;
                        best_w = item.wid;
                        best_h = item.len;
                        best_rot = 1;
                    }
                }
            }
        }

        let target_sheet = match best_sheet {
            Some(s) => s,
            None => {
                let fit_normal = item.len <= usable_w && item.wid <= usable_h;
                let fit_rot = can_rotate && item.wid <= usable_w && item.len <= usable_h;
                if !fit_normal && !fit_rot {
                    continue;
                }
                let s_idx = sheet_free_rects.len();
                sheet_free_rects.push(vec![Rect {
                    x: trim,
                    y: trim,
                    w: usable_w,
                    h: usable_h,
                }]);
                sheet_used.push(0);
                best_rect_idx = 0;
                if fit_normal {
                    best_w = item.len;
                    best_h = item.wid;
                    best_rot = 0;
                } else {
                    best_w = item.wid;
                    best_h = item.len;
                    best_rot = 1;
                }
                s_idx
            }
        };

        let target_rect = sheet_free_rects[target_sheet].swap_remove(best_rect_idx);
        placements.push(Placement {
            sheet_idx: target_sheet as i32,
            item_idx: item.idx,
            x: target_rect.x,
            y: target_rect.y,
            w: best_w,
            h: best_h,
            rotated: best_rot,
        });

        let area = (best_w as i64) * (best_h as i64);
        used_area += area;
        sheet_used[target_sheet] += area;

        let splits = split_guillotine_rect(
            target_rect,
            best_w,
            best_h,
            kerf,
            split_rule,
            target_sheet as i32,
            &mut cut_lines,
        );
        sheet_free_rects[target_sheet].extend(splits);
    }

    let min_sheet_fill = sheet_used.iter().copied().min().unwrap_or(0);
    GuillotineCandidate {
        total_sheets: sheet_free_rects.len(),
        used_area,
        last_sheet_fill: min_sheet_fill,
        placements,
        sheet_free_rects,
        cut_lines,
    }
}

fn is_better_guillotine(a: &GuillotineCandidate, b: &GuillotineCandidate) -> bool {
    if a.placements.len() != b.placements.len() {
        return a.placements.len() > b.placements.len();
    }
    if a.total_sheets != b.total_sheets {
        return a.total_sheets < b.total_sheets;
    }
    if a.used_area != b.used_area {
        return a.used_area > b.used_area;
    }
    a.last_sheet_fill < b.last_sheet_fill
}

/// Empaquetador 2D Guillotine nativo (para sierra escuadradora/seccionadora).
/// `out_ptr`: `[total_sheets, placement_count, offcut_count, cutline_count, ...placements(7), ...offcuts(5), ...cutlines(5)]`.
#[no_mangle]
pub extern "C" fn pack_guillotine_deep(
    items_ptr: *const i32,
    item_count: usize,
    sheet_w: i32,
    sheet_h: i32,
    kerf: i32,
    trim: i32,
    allow_rotation: i32,
    respect_grain: i32,
    iterations: i32,
    out_ptr: *mut i32,
    out_cap: usize,
) -> usize {
    if items_ptr.is_null() || out_ptr.is_null() || out_cap < 4 {
        return 0;
    }

    let safe_trim = trim.max(0);
    let safe_kerf = kerf.max(0);
    let usable_w = (sheet_w as i64) - (safe_trim as i64) * 2;
    let usable_h = (sheet_h as i64) - (safe_trim as i64) * 2;
    if item_count == 0 || usable_w < 100 || usable_h < 100 {
        unsafe {
            *out_ptr.add(0) = 0;
            *out_ptr.add(1) = 0;
            *out_ptr.add(2) = 0;
            *out_ptr.add(3) = 0;
        }
        return 4;
    }

    let Some(raw_len) = item_count.checked_mul(3) else {
        return 0;
    };
    let raw = unsafe { std::slice::from_raw_parts(items_ptr, raw_len) };
    let mut base_items: Vec<Item> = Vec::with_capacity(item_count);
    for i in 0..item_count {
        base_items.push(Item {
            idx: i as i32,
            len: raw[i * 3].max(1),
            wid: raw[i * 3 + 1].max(1),
            grain_locked: raw[i * 3 + 2] != 0,
        });
    }

    let allow_rot = allow_rotation != 0;
    let resp_grain = respect_grain != 0;

    let mut best: Option<GuillotineCandidate> = None;
    let mut best_order = base_items.clone();

    // 6 órdenes × 4 reglas de corte = 24 pasadas deterministas
    for sort_mode in 0..6u8 {
        let mut order = base_items.clone();
        order.sort_by(|a, b| match sort_mode {
            0 => ((b.len as i64) * (b.wid as i64))
                .cmp(&((a.len as i64) * (a.wid as i64)))
                .then_with(|| b.len.cmp(&a.len)),
            1 => b.len.max(b.wid).cmp(&a.len.max(a.wid)).then_with(|| {
                ((b.len as i64) * (b.wid as i64)).cmp(&((a.len as i64) * (a.wid as i64)))
            }),
            2 => b.len.min(b.wid).cmp(&a.len.min(a.wid)),
            3 => (b.len + b.wid).cmp(&(a.len + a.wid)),
            4 => b.len.cmp(&a.len).then_with(|| b.wid.cmp(&a.wid)),
            _ => b.wid.cmp(&a.wid).then_with(|| b.len.cmp(&a.len)),
        });

        for rule in 0..4u8 {
            let cand = run_single_guillotine(
                &order,
                sheet_w,
                sheet_h,
                safe_kerf,
                safe_trim,
                allow_rot,
                resp_grain,
                rule,
            );
            if best.as_ref().map_or(true, |b| is_better_guillotine(&cand, b)) {
                best_order = order.clone();
                best = Some(cand);
            }
        }
    }

    let mut rng = XorShift64(0xD1B5_4A32_D192_ED03 ^ (item_count as u64));
    let extra_iters = iterations.max(0).min(2000) as usize;
    if item_count >= 2 && extra_iters > 0 {
        for it in 0..extra_iters {
            let mut trial = best_order.clone();
            let swaps = 1 + (it % 3);
            for _ in 0..swaps {
                let a = rng.next_usize(item_count);
                let b = rng.next_usize(item_count);
                trial.swap(a, b);
            }
            let rule = (it % 4) as u8;
            let cand = run_single_guillotine(
                &trial,
                sheet_w,
                sheet_h,
                safe_kerf,
                safe_trim,
                allow_rot,
                resp_grain,
                rule,
            );
            if best.as_ref().map_or(true, |b| is_better_guillotine(&cand, b)) {
                best_order = trial;
                best = Some(cand);
            }
        }
    }

    let winner = match best {
        Some(w) => w,
        None => {
            unsafe {
                *out_ptr.add(0) = 0;
                *out_ptr.add(1) = 0;
                *out_ptr.add(2) = 0;
                *out_ptr.add(3) = 0;
            }
            return 4;
        }
    };

    let Some(placements_i32) = winner.placements.len().checked_mul(7) else {
        return 0;
    };
    let Some(header_and_placements) = placements_i32.checked_add(4) else {
        return 0;
    };
    if out_cap < header_and_placements {
        return 0;
    }

    let offcuts = extract_offcuts(&winner.sheet_free_rects);
    let remaining = out_cap - header_and_placements;
    let max_offcuts = remaining / 5;
    let offcut_count = offcuts.len().min(max_offcuts);
    let remaining_after_offcuts = remaining - offcut_count * 5;
    let cutline_count = winner.cut_lines.len().min(remaining_after_offcuts / 5);

    unsafe {
        *out_ptr.add(0) = winner.total_sheets as i32;
        *out_ptr.add(1) = winner.placements.len() as i32;
        *out_ptr.add(2) = offcut_count as i32;
        *out_ptr.add(3) = cutline_count as i32;

        let mut cursor = 4;
        for p in &winner.placements {
            *out_ptr.add(cursor) = p.sheet_idx;
            *out_ptr.add(cursor + 1) = p.item_idx;
            *out_ptr.add(cursor + 2) = p.x;
            *out_ptr.add(cursor + 3) = p.y;
            *out_ptr.add(cursor + 4) = p.w;
            *out_ptr.add(cursor + 5) = p.h;
            *out_ptr.add(cursor + 6) = p.rotated;
            cursor += 7;
        }
        for o in offcuts.iter().take(offcut_count) {
            *out_ptr.add(cursor) = o.sheet_idx;
            *out_ptr.add(cursor + 1) = o.x;
            *out_ptr.add(cursor + 2) = o.y;
            *out_ptr.add(cursor + 3) = o.w;
            *out_ptr.add(cursor + 4) = o.h;
            cursor += 5;
        }
        for cl in winner.cut_lines.iter().take(cutline_count) {
            *out_ptr.add(cursor) = cl.sheet_idx;
            *out_ptr.add(cursor + 1) = cl.x1;
            *out_ptr.add(cursor + 2) = cl.y1;
            *out_ptr.add(cursor + 3) = cl.x2;
            *out_ptr.add(cursor + 4) = cl.y2;
            cursor += 5;
        }
        cursor
    }
}

fn perp_dist_sq(p: (i32, i32), a: (i32, i32), b: (i32, i32)) -> f64 {
    let dx = (b.0 - a.0) as f64;
    let dy = (b.1 - a.1) as f64;
    let len_sq = dx * dx + dy * dy;
    let px = p.0 as f64;
    let py = p.1 as f64;
    let ax = a.0 as f64;
    let ay = a.1 as f64;
    if len_sq < 1e-6 {
        let ex = px - ax;
        let ey = py - ay;
        return ex * ex + ey * ey;
    }
    let t = (((px - ax) * dx + (py - ay) * dy) / len_sq).clamp(0.0, 1.0);
    let proj_x = ax + t * dx;
    let proj_y = ay + t * dy;
    let ex = px - proj_x;
    let ey = py - proj_y;
    ex * ex + ey * ey
}

fn dp_mark(pts: &[(i32, i32)], start: usize, end: usize, tol_sq: f64, keep: &mut [bool]) {
    if end <= start + 1 {
        return;
    }
    let mut max_dist_sq = -1.0f64;
    let mut max_idx = start;
    for i in (start + 1)..end {
        let d_sq = perp_dist_sq(pts[i], pts[start], pts[end]);
        if d_sq > max_dist_sq {
            max_dist_sq = d_sq;
            max_idx = i;
        }
    }
    if max_dist_sq > tol_sq && max_idx != start {
        keep[max_idx] = true;
        dp_mark(pts, start, max_idx, tol_sq, keep);
        dp_mark(pts, max_idx, end, tol_sq, keep);
    }
}

/// Simplificación Douglas-Peucker de un polígono cerrado 2D en mm.
/// Conserva al menos 3 vértices. Retorna la cantidad de vértices escritos en `out_ptr`.
#[no_mangle]
pub extern "C" fn simplify_polygon_2d(
    pts_ptr: *const i32,
    point_count: usize,
    tolerance_mm: i32,
    out_ptr: *mut i32,
    out_point_cap: usize,
) -> usize {
    if pts_ptr.is_null() || out_ptr.is_null() || point_count == 0 || out_point_cap == 0 {
        return 0;
    }
    let Some(raw_len) = point_count.checked_mul(2) else {
        return 0;
    };
    let raw = unsafe { std::slice::from_raw_parts(pts_ptr, raw_len) };
    let mut pts: Vec<(i32, i32)> = Vec::with_capacity(point_count + 1);
    for i in 0..point_count {
        pts.push((raw[i * 2], raw[i * 2 + 1]));
    }
    if point_count <= 3 || tolerance_mm <= 0 {
        let n = point_count.min(out_point_cap);
        unsafe {
            for (i, p) in pts.iter().take(n).enumerate() {
                *out_ptr.add(i * 2) = p.0;
                *out_ptr.add(i * 2 + 1) = p.1;
            }
        }
        return n;
    }

    // Cerrar polígono para ejecutar Douglas-Peucker respetando la arista final
    let first = pts[0];
    pts.push(first);
    let last_idx = pts.len() - 1;
    let mut keep = vec![false; pts.len()];
    keep[0] = true;
    keep[last_idx] = true;

    // Elegir el punto más lejano al vértice 0 para partir el ciclo en dos cadenas
    let mut far_idx = 0usize;
    let mut far_dist = -1i64;
    for i in 1..point_count {
        let dx = (pts[i].0 - first.0) as i64;
        let dy = (pts[i].1 - first.1) as i64;
        let d = dx * dx + dy * dy;
        if d > far_dist {
            far_dist = d;
            far_idx = i;
        }
    }

    let tol_sq = (tolerance_mm as f64) * (tolerance_mm as f64);
    if far_idx > 0 && far_idx < last_idx {
        keep[far_idx] = true;
        dp_mark(&pts, 0, far_idx, tol_sq, &mut keep);
        dp_mark(&pts, far_idx, last_idx, tol_sq, &mut keep);
    } else {
        dp_mark(&pts, 0, last_idx, tol_sq, &mut keep);
    }

    let mut result: Vec<(i32, i32)> = Vec::new();
    for i in 0..point_count {
        if keep[i] {
            result.push(pts[i]);
        }
    }
    if result.len() < 3 {
        result = pts[..point_count.min(3)].to_vec();
    }

    let n = result.len().min(out_point_cap);
    unsafe {
        for (i, p) in result.iter().take(n).enumerate() {
            *out_ptr.add(i * 2) = p.0;
            *out_ptr.add(i * 2 + 1) = p.1;
        }
    }
    n
}

/// Compila un lote de cajas 3D orientadas (Y-up, rotación Y) en buffers planos listos para WebGL2:
/// Entrada: 13 f32 por caja -> [cx, cy, cz, sx, sy, sz, rot_y_rad, r, g, b, ex, ey, ez]
/// Salida:
/// - pos_out:  box_count * 72 f32 (24 vértices × 3)
/// - norm_out: box_count * 72 f32
/// - col_out:  box_count * 72 f32 (con sombreado direccional sutil por cara)
/// - idx_out:  box_count * 36 u32 (12 triángulos × 3)
/// - edge_out: box_count * 72 f32 (12 aristas × 2 extremos × 3)
#[no_mangle]
pub extern "C" fn build_boxes_batch_f32(
    boxes_ptr: *const f32,
    box_count: usize,
    explode_factor: f32,
    pos_out: *mut f32,
    norm_out: *mut f32,
    col_out: *mut f32,
    idx_out: *mut u32,
    edge_out: *mut f32,
) -> usize {
    if box_count == 0
        || boxes_ptr.is_null()
        || pos_out.is_null()
        || norm_out.is_null()
        || col_out.is_null()
        || idx_out.is_null()
        || edge_out.is_null()
    {
        return 0;
    }

    let in_len = match box_count.checked_mul(13) {
        Some(v) => v,
        None => return 0,
    };
    let v3_len = match box_count.checked_mul(72) {
        Some(v) => v,
        None => return 0,
    };
    let idx_len = match box_count.checked_mul(36) {
        Some(v) => v,
        None => return 0,
    };

    let boxes = unsafe { std::slice::from_raw_parts(boxes_ptr, in_len) };
    let pos = unsafe { std::slice::from_raw_parts_mut(pos_out, v3_len) };
    let norm = unsafe { std::slice::from_raw_parts_mut(norm_out, v3_len) };
    let col = unsafe { std::slice::from_raw_parts_mut(col_out, v3_len) };
    let idx = unsafe { std::slice::from_raw_parts_mut(idx_out, idx_len) };
    let edge = unsafe { std::slice::from_raw_parts_mut(edge_out, v3_len) };

    // 6 caras CCW salientes: (4 esquinas en signos [x,y,z], normal local [nx,ny,nz], factor luz)
    const FACES: [([[f32; 3]; 4], [f32; 3], f32); 6] = [
        // +Z (frente)
        ([[-1.0, -1.0, 1.0], [1.0, -1.0, 1.0], [1.0, 1.0, 1.0], [-1.0, 1.0, 1.0]], [0.0, 0.0, 1.0], 1.00),
        // -Z (atrás)
        ([[1.0, -1.0, -1.0], [-1.0, -1.0, -1.0], [-1.0, 1.0, -1.0], [1.0, 1.0, -1.0]], [0.0, 0.0, -1.0], 1.00),
        // +X (derecha)
        ([[1.0, -1.0, 1.0], [1.0, -1.0, -1.0], [1.0, 1.0, -1.0], [1.0, 1.0, 1.0]], [1.0, 0.0, 0.0], 0.91),
        // -X (izquierda)
        ([[-1.0, -1.0, -1.0], [-1.0, -1.0, 1.0], [-1.0, 1.0, 1.0], [-1.0, 1.0, -1.0]], [-1.0, 0.0, 0.0], 0.91),
        // +Y (superior)
        ([[-1.0, 1.0, 1.0], [1.0, 1.0, 1.0], [1.0, 1.0, -1.0], [-1.0, 1.0, -1.0]], [0.0, 1.0, 0.0], 1.07),
        // -Y (inferior)
        ([[-1.0, -1.0, -1.0], [1.0, -1.0, -1.0], [1.0, -1.0, 1.0], [-1.0, -1.0, 1.0]], [0.0, -1.0, 0.0], 0.80),
    ];

    // 12 aristas como pares de índices en los 8 vértices locales
    const EDGES: [(usize, usize); 12] = [
        (0, 1), (1, 2), (2, 3), (3, 0), // base
        (4, 5), (5, 6), (6, 7), (7, 4), // tapa
        (0, 4), (1, 5), (2, 6), (3, 7), // verticales
    ];
    const CORNERS: [[f32; 3]; 8] = [
        [-1.0, -1.0, -1.0],
        [ 1.0, -1.0, -1.0],
        [ 1.0, -1.0,  1.0],
        [-1.0, -1.0,  1.0],
        [-1.0,  1.0, -1.0],
        [ 1.0,  1.0, -1.0],
        [ 1.0,  1.0,  1.0],
        [-1.0,  1.0,  1.0],
    ];

    for b_idx in 0..box_count {
        let base = b_idx * 13;
        let ex = boxes[base + 10];
        let ey = boxes[base + 11];
        let ez = boxes[base + 12];
        let cx = boxes[base] + ex * explode_factor;
        let cy = boxes[base + 1] + ey * explode_factor;
        let cz = boxes[base + 2] + ez * explode_factor;
        let hx = boxes[base + 3] * 0.5;
        let hy = boxes[base + 4] * 0.5;
        let hz = boxes[base + 5] * 0.5;
        let rot_y = boxes[base + 6];
        let cr = boxes[base + 7];
        let cg = boxes[base + 8];
        let cb = boxes[base + 9];

        let cos_y = rot_y.cos();
        let sin_y = rot_y.sin();

        let mut v_cursor = b_idx * 72;
        let mut i_cursor = b_idx * 36;
        let base_vert = (b_idx * 24) as u32;

        for (f_idx, (quad, n, shade)) in FACES.iter().enumerate() {
            let rnx = n[0] * cos_y + n[2] * sin_y;
            let rny = n[1];
            let rnz = -n[0] * sin_y + n[2] * cos_y;

            let sr = (cr * shade).clamp(0.0, 1.0);
            let sg = (cg * shade).clamp(0.0, 1.0);
            let sb = (cb * shade).clamp(0.0, 1.0);

            for corner in quad {
                let lx = corner[0] * hx;
                let ly = corner[1] * hy;
                let lz = corner[2] * hz;
                pos[v_cursor] = cx + lx * cos_y + lz * sin_y;
                pos[v_cursor + 1] = cy + ly;
                pos[v_cursor + 2] = cz - lx * sin_y + lz * cos_y;

                norm[v_cursor] = rnx;
                norm[v_cursor + 1] = rny;
                norm[v_cursor + 2] = rnz;

                col[v_cursor] = sr;
                col[v_cursor + 1] = sg;
                col[v_cursor + 2] = sb;

                v_cursor += 3;
            }

            let fv = base_vert + (f_idx as u32) * 4;
            idx[i_cursor] = fv;
            idx[i_cursor + 1] = fv + 1;
            idx[i_cursor + 2] = fv + 2;
            idx[i_cursor + 3] = fv;
            idx[i_cursor + 4] = fv + 2;
            idx[i_cursor + 5] = fv + 3;
            i_cursor += 6;
        }

        let mut world_corners = [[0.0f32; 3]; 8];
        for (c_idx, c) in CORNERS.iter().enumerate() {
            let lx = c[0] * hx;
            let ly = c[1] * hy;
            let lz = c[2] * hz;
            world_corners[c_idx] = [
                cx + lx * cos_y + lz * sin_y,
                cy + ly,
                cz - lx * sin_y + lz * cos_y,
            ];
        }

        let mut e_cursor = b_idx * 72;
        for (a, b) in EDGES {
            let pa = world_corners[a];
            let pb = world_corners[b];
            edge[e_cursor] = pa[0];
            edge[e_cursor + 1] = pa[1];
            edge[e_cursor + 2] = pa[2];
            edge[e_cursor + 3] = pb[0];
            edge[e_cursor + 4] = pb[1];
            edge[e_cursor + 5] = pb[2];
            e_cursor += 6;
        }
    }

    box_count
}
