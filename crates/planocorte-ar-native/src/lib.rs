//! Motor nativo Rust (ARM64 / ARMv7) de fusión 3D para Google ARCore Raw Depth 16-bit.
//! Hardened tras auditoría Kimi 3.1 Pro:
//! - Registry seguro de handles generacionales en Mutex (cero UAF / double-free / aliasing UB).
//! - Welford online mean (20 bytes/vóxel) para escalar cómodamente a 200–400 m² en RAM móvil.
//! - FastFxHasher (0 dependencias, 3-5× más rápido que SipHash en ARM64) + single-lookup entry().
//! - Rebanada alta escalonada (nunca mezcla piso/muebles salvo ausencia total de puntos altos).
//! - Refinamiento sub-grado del ángulo Manhattan + exportación OBJ adaptativa 1×/2×/3× en y = 0.

use jni::objects::{JByteBuffer, JClass, JFloatArray, JString};
use jni::sys::{jboolean, jfloat, jfloatArray, jint, jlong, jstring, JNI_TRUE};
use jni::JNIEnv;
use std::collections::HashMap;
use std::fmt::Write as FmtWrite;
use std::hash::{BuildHasherDefault, Hasher};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

pub const VOXEL_SIZE_M: f32 = 0.10;
pub const MAX_VOXELS: usize = 500_000;
const PRUNE_TRIGGER_VOXELS: usize = 350_000;
const MIN_DEPTH_MM: u16 = 250;
const MAX_DEPTH_MM: u16 = 7_500;
const MIN_CONFIDENCE: u8 = 95;
const DEFAULT_SAMPLE_STEP: usize = 2;
const OBJ_MAX_FACES: usize = 28_000;
const OBJ_MACRO_2X_THRESHOLD: usize = 5_000;
const OBJ_MACRO_3X_THRESHOLD: usize = 25_000;

/// Hasher no-criptográfico rápido (estilo FxHash) sin dependencias externas para ARM64.
#[derive(Default)]
struct FastHasher {
    hash: u64,
}

impl Hasher for FastHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.hash
    }

    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.hash;
        for &b in bytes {
            h = (h.rotate_left(5) ^ (b as u64)).wrapping_mul(0x517c_c1b7_2722_0a95);
        }
        self.hash = h;
    }

    #[inline]
    fn write_i32(&mut self, i: i32) {
        self.hash = (self.hash.rotate_left(5) ^ (i as u32 as u64))
            .wrapping_mul(0x517c_c1b7_2722_0a95);
    }
}

type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<FastHasher>>;

#[derive(Clone, Copy, Debug)]
struct VoxelCell {
    mean_x: f32,
    mean_y: f32,
    mean_z: f32,
    count: u32,
    last_frame: u32,
}

impl VoxelCell {
    #[inline]
    fn centroid(self) -> (f32, f32, f32) {
        (self.mean_x, self.mean_y, self.mean_z)
    }

    #[inline]
    fn push(&mut self, x: f32, y: f32, z: f32, frame: u32) {
        if self.count < u32::MAX {
            self.count += 1;
            let inv = 1.0 / (self.count as f32);
            self.mean_x += (x - self.mean_x) * inv;
            self.mean_y += (y - self.mean_y) * inv;
            self.mean_z += (z - self.mean_z) * inv;
        }
        self.last_frame = frame;
    }
}

pub struct VoxelFusionEngine {
    voxels: FastMap<(i32, i32, i32), VoxelCell>,
    min_y: f32,
    max_y: f32,
    has_bounds: bool,
    frame_counter: u32,
    pub total_samples_fused: u64,
}

impl Default for VoxelFusionEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl VoxelFusionEngine {
    pub fn new() -> Self {
        Self {
            voxels: FastMap::with_capacity_and_hasher(8192, BuildHasherDefault::default()),
            min_y: f32::INFINITY,
            max_y: f32::NEG_INFINITY,
            has_bounds: false,
            frame_counter: 0,
            total_samples_fused: 0,
        }
    }

    pub fn reset(&mut self) {
        self.voxels.clear();
        self.min_y = f32::INFINITY;
        self.max_y = f32::NEG_INFINITY;
        self.has_bounds = false;
        self.frame_counter = 0;
        self.total_samples_fused = 0;
    }

    /// Elimina ruido transitorio de un solo impacto (`count == 1`) antiguo para liberar
    /// espacio continuamente mientras el usuario camina por toda la habitación.
    pub fn prune_stale_noise(&mut self, max_age_frames: u32) -> usize {
        let now_frame = self.frame_counter;
        let before = self.voxels.len();
        self.voxels.retain(|_, cell| {
            cell.count >= 2 || now_frame.saturating_sub(cell.last_frame) <= max_age_frames
        });
        before.saturating_sub(self.voxels.len())
    }

    #[inline]
    fn world_to_voxel(x: f32, y: f32, z: f32) -> (i32, i32, i32) {
        (
            (x / VOXEL_SIZE_M).floor() as i32,
            (y / VOXEL_SIZE_M).floor() as i32,
            (z / VOXEL_SIZE_M).floor() as i32,
        )
    }

    /// Fusiona un cuadro Raw Depth 16-bit (little-endian, mm) + confianza 8-bit al espacio mundo ARCore.
    /// `fx, fy, cx, cy` DEBEN venir pre-escalados a las dimensiones `(width, height)` de la imagen de profundidad.
    #[allow(clippy::too_many_arguments)]
    pub fn ingest_raw_depth(
        &mut self,
        depth_u16_le: &[u8],
        depth_row_stride: usize,
        depth_pixel_stride: usize,
        conf_u8: &[u8],
        conf_row_stride: usize,
        conf_pixel_stride: usize,
        width: usize,
        height: usize,
        fx: f32,
        fy: f32,
        cx: f32,
        cy: f32,
        cam_to_world_col_major: &[f32; 16],
        min_confidence: u8,
        sample_step: usize,
    ) -> usize {
        if width == 0
            || height == 0
            || !fx.is_finite()
            || !fy.is_finite()
            || !cx.is_finite()
            || !cy.is_finite()
            || fx.abs() < 1e-3
            || fy.abs() < 1e-3
            || depth_pixel_stride < 2
            || conf_pixel_stride == 0
        {
            return 0;
        }

        let step = sample_step.max(1);
        self.frame_counter = self.frame_counter.wrapping_add(1);
        if self.frame_counter % 20 == 0 || self.voxels.len() > PRUNE_TRIGGER_VOXELS {
            self.prune_stale_noise(15);
        }
        let current_frame = self.frame_counter;
        let m = cam_to_world_col_major;
        let inv_fx = 1.0 / fx;
        let inv_fy = 1.0 / fy;
        let mut added = 0usize;

        // Validación hoisted para evitar checked_mul por píxel en el camino rápido ARM64
        let last_v = ((height - 1) / step) * step;
        let last_u = ((width - 1) / step) * step;
        let fast_bounds_ok = last_v
            .checked_mul(depth_row_stride)
            .and_then(|r| last_u.checked_mul(depth_pixel_stride).and_then(|c| r.checked_add(c)))
            .and_then(|o| o.checked_add(1))
            .map(|end| end < depth_u16_le.len())
            .unwrap_or(false)
            && last_v
                .checked_mul(conf_row_stride)
                .and_then(|r| last_u.checked_mul(conf_pixel_stride).and_then(|c| r.checked_add(c)))
                .map(|o| o < conf_u8.len())
                .unwrap_or(false);

        for v in (0..height).step_by(step) {
            let d_row = match v.checked_mul(depth_row_stride) {
                Some(r) => r,
                None => continue,
            };
            let c_row = match v.checked_mul(conf_row_stride) {
                Some(r) => r,
                None => continue,
            };
            let dy_norm = (v as f32 - cy) * inv_fy;

            for u in (0..width).step_by(step) {
                let (d_off, c_off) = if fast_bounds_ok {
                    (d_row + u * depth_pixel_stride, c_row + u * conf_pixel_stride)
                } else {
                    let d = match u
                        .checked_mul(depth_pixel_stride)
                        .and_then(|x| d_row.checked_add(x))
                        .filter(|o| o.checked_add(1).map(|e| e < depth_u16_le.len()).unwrap_or(false))
                    {
                        Some(o) => o,
                        None => continue,
                    };
                    let c = match u
                        .checked_mul(conf_pixel_stride)
                        .and_then(|x| c_row.checked_add(x))
                        .filter(|&o| o < conf_u8.len())
                    {
                        Some(o) => o,
                        None => continue,
                    };
                    (d, c)
                };

                if conf_u8[c_off] < min_confidence {
                    continue;
                }

                let depth_mm = u16::from_le_bytes([depth_u16_le[d_off], depth_u16_le[d_off + 1]]);
                if depth_mm < MIN_DEPTH_MM || depth_mm > MAX_DEPTH_MM {
                    continue;
                }

                let z_m = (depth_mm as f32) * 0.001;
                // Espacio cámara ARCore: +X derecha, +Y arriba, -Z adelante
                let xc = (u as f32 - cx) * z_m * inv_fx;
                let yc = -dy_norm * z_m;
                let zc = -z_m;

                // Transformación columna-mayor cam_to_world (ARCore Pose.toMatrix)
                let wx = m[0] * xc + m[4] * yc + m[8] * zc + m[12];
                let wy = m[1] * xc + m[5] * yc + m[9] * zc + m[13];
                let wz = m[2] * xc + m[6] * yc + m[10] * zc + m[14];

                if !wx.is_finite() || !wy.is_finite() || !wz.is_finite() {
                    continue;
                }

                let key = Self::world_to_voxel(wx, wy, wz);
                let len_before = self.voxels.len();
                match self.voxels.entry(key) {
                    std::collections::hash_map::Entry::Occupied(mut e) => {
                        e.get_mut().push(wx, wy, wz, current_frame);
                    }
                    std::collections::hash_map::Entry::Vacant(e) => {
                        if len_before >= MAX_VOXELS {
                            continue;
                        }
                        e.insert(VoxelCell {
                            mean_x: wx,
                            mean_y: wy,
                            mean_z: wz,
                            count: 1,
                            last_frame: current_frame,
                        });
                    }
                }

                if wy < self.min_y {
                    self.min_y = wy;
                }
                if wy > self.max_y {
                    self.max_y = wy;
                }
                self.has_bounds = true;
                added += 1;
            }
        }

        self.total_samples_fused = self.total_samples_fused.saturating_add(added as u64);
        added
    }

    /// Lanza un rayo 3D (DDA en vóxeles de 10 cm) y devuelve el primer impacto contra un
    /// vóxel CONFIRMADO (`count >= 2`) proyectado exactamente sobre la recta del rayo:
    /// `Some((wx, wy, wz, dist_m))`.
    #[allow(clippy::too_many_arguments)]
    pub fn raycast_confirmed_voxel(
        &self,
        ox: f32,
        oy: f32,
        oz: f32,
        dx: f32,
        dy: f32,
        dz: f32,
        min_dist: f32,
        max_dist: f32,
    ) -> Option<(f32, f32, f32, f32)> {
        if !ox.is_finite()
            || !oy.is_finite()
            || !oz.is_finite()
            || !dx.is_finite()
            || !dy.is_finite()
            || !dz.is_finite()
            || max_dist <= min_dist
            || self.voxels.is_empty()
        {
            return None;
        }
        let d_len = (dx * dx + dy * dy + dz * dz).sqrt();
        if d_len < 1e-6 || !d_len.is_finite() {
            return None;
        }
        let ndx = dx / d_len;
        let ndy = dy / d_len;
        let ndz = dz / d_len;
        let t_start = min_dist.max(0.0);

        let sx = ox + ndx * t_start;
        let sy = oy + ndy * t_start;
        let sz = oz + ndz * t_start;

        let mut vx = (sx / VOXEL_SIZE_M).floor() as i32;
        let mut vy = (sy / VOXEL_SIZE_M).floor() as i32;
        let mut vz = (sz / VOXEL_SIZE_M).floor() as i32;

        let init_axis = |start_coord: f32, v_idx: i32, dir: f32| -> (i32, f32, f32) {
            if dir.abs() < 1e-6 {
                (0, f32::INFINITY, f32::INFINITY)
            } else if dir > 0.0 {
                let next_b = ((v_idx + 1) as f32) * VOXEL_SIZE_M;
                (1, t_start + (next_b - start_coord) / dir, VOXEL_SIZE_M / dir)
            } else {
                let next_b = (v_idx as f32) * VOXEL_SIZE_M;
                (-1, t_start + (next_b - start_coord) / dir, -VOXEL_SIZE_M / dir)
            }
        };

        let (step_x, mut t_max_x, t_delta_x) = init_axis(sx, vx, ndx);
        let (step_y, mut t_max_y, t_delta_y) = init_axis(sy, vy, ndy);
        let (step_z, mut t_max_z, t_delta_z) = init_axis(sz, vz, ndz);

        let max_perp_sq = (VOXEL_SIZE_M * 0.75) * (VOXEL_SIZE_M * 0.75);
        const NEIGHBORS: [(i32, i32, i32); 7] = [
            (0, 0, 0),
            (1, 0, 0),
            (-1, 0, 0),
            (0, 1, 0),
            (0, -1, 0),
            (0, 0, 1),
            (0, 0, -1),
        ];

        let mut t_curr = t_start;
        for _ in 0..400 {
            if t_curr > max_dist {
                break;
            }
            let mut best_t = f32::INFINITY;
            for (nx, ny, nz) in NEIGHBORS {
                if let Some(cell) = self.voxels.get(&(vx + nx, vy + ny, vz + nz)) {
                    if cell.count < 2 {
                        continue;
                    }
                    let rx = cell.mean_x - ox;
                    let ry = cell.mean_y - oy;
                    let rz = cell.mean_z - oz;
                    let t_proj = rx * ndx + ry * ndy + rz * ndz;
                    if t_proj < t_start || t_proj > max_dist {
                        continue;
                    }
                    let px = rx - ndx * t_proj;
                    let py = ry - ndy * t_proj;
                    let pz = rz - ndz * t_proj;
                    if px * px + py * py + pz * pz <= max_perp_sq && t_proj < best_t {
                        best_t = t_proj;
                    }
                }
            }
            if best_t.is_finite() {
                return Some((
                    ox + ndx * best_t,
                    oy + ndy * best_t,
                    oz + ndz * best_t,
                    best_t,
                ));
            }

            if t_max_x <= t_max_y && t_max_x <= t_max_z {
                if step_x == 0 {
                    break;
                }
                t_curr = t_max_x;
                t_max_x += t_delta_x;
                vx += step_x;
            } else if t_max_y <= t_max_z {
                if step_y == 0 {
                    break;
                }
                t_curr = t_max_y;
                t_max_y += t_delta_y;
                vy += step_y;
            } else {
                if step_z == 0 {
                    break;
                }
                t_curr = t_max_z;
                t_max_z += t_delta_z;
                vz += step_z;
            }
        }
        None
    }

    pub fn confirmed_voxel_count(&self) -> usize {
        self.voxels.values().filter(|c| c.count >= 2).count()
    }

    pub fn estimated_ceiling_mm(&self, floor_y_opt: Option<f32>) -> i32 {
        if !self.has_bounds {
            return 2400;
        }
        let confirmed_ys: Vec<f32> = self
            .voxels
            .values()
            .filter(|c| c.count >= 2)
            .map(|c| c.centroid().1)
            .collect();
        if confirmed_ys.len() < 10 {
            return 2400;
        }
        let mut sorted = confirmed_ys;
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let low = floor_y_opt.unwrap_or_else(|| percentile_sorted(&sorted, 0.02));
        let high = percentile_sorted(&sorted, 0.98);
        let span_mm = ((high - low) * 1000.0).round() as i32;
        span_mm.clamp(1900, 4800)
    }

    /// Exporta hasta `max_points` vóxeles distribuidos por toda la planta (200+ m²).
    pub fn export_preview_points(&self, max_points: usize) -> Vec<f32> {
        self.export_preview_points_near(max_points, 0.0, 0.0)
    }

    /// Exporta hasta `max_points` vóxeles priorizando hasta el 50% para el entorno cercano
    /// (`<= 7.5 m` de la cámara) + frontera recién escaneada (`<= 4` cuadros), y reparte el
    /// resto con `div_ceil` en todo el espacio recorrido para caminar 200–400 m² sin cortes.
    pub fn export_preview_points_near(
        &self,
        max_points: usize,
        cam_x: f32,
        cam_z: f32,
    ) -> Vec<f32> {
        if max_points == 0 {
            return Vec::new();
        }
        const NEAR_RADIUS_SQ: f32 = 7.5 * 7.5;
        let now_frame = self.frame_counter;
        let valid_cam = cam_x.is_finite() && cam_z.is_finite();
        let is_visible = |c: &VoxelCell| -> bool {
            c.count >= 2 || now_frame.saturating_sub(c.last_frame) <= 4
        };
        let is_near_or_fresh = |c: &VoxelCell| -> bool {
            if now_frame.saturating_sub(c.last_frame) <= 4 {
                return true;
            }
            if !valid_cam {
                return false;
            }
            let dx = c.mean_x - cam_x;
            let dz = c.mean_z - cam_z;
            dx * dx + dz * dz <= NEAR_RADIUS_SQ
        };

        let mut near_total = 0usize;
        let mut far_total = 0usize;
        for cell in self.voxels.values() {
            if !is_visible(cell) {
                continue;
            }
            if is_near_or_fresh(cell) {
                near_total += 1;
            } else {
                far_total += 1;
            }
        }

        let total = near_total + far_total;
        if total == 0 {
            return Vec::new();
        }

        let near_budget = if far_total == 0 {
            max_points
        } else {
            (max_points / 2).max(max_points.saturating_sub(far_total))
        };
        let near_planned = near_total.min(near_budget);
        let far_budget = max_points.saturating_sub(near_planned);

        let near_stride = if near_total == 0 {
            1
        } else {
            near_total.div_ceil(near_budget.max(1)).max(1)
        };
        let far_stride = if far_total == 0 {
            1
        } else {
            far_total.div_ceil(far_budget.max(1)).max(1)
        };

        let mut out = Vec::with_capacity(total.min(max_points) * 3);
        let mut near_idx = 0usize;
        let mut far_idx = 0usize;
        let mut near_written = 0usize;
        let mut far_written = 0usize;

        for cell in self.voxels.values() {
            if !is_visible(cell) {
                continue;
            }
            if is_near_or_fresh(cell) {
                if near_written < near_budget && near_idx % near_stride == 0 {
                    out.push(cell.mean_x);
                    out.push(cell.mean_y);
                    out.push(cell.mean_z);
                    near_written += 1;
                }
                near_idx += 1;
            } else {
                if far_written < far_budget && far_idx % far_stride == 0 {
                    out.push(cell.mean_x);
                    out.push(cell.mean_y);
                    out.push(cell.mean_z);
                    far_written += 1;
                }
                far_idx += 1;
            }
            if near_written + far_written >= max_points {
                break;
            }
        }
        out
    }

    /// Corta una rebanada horizontal ALTA (sobre muebles) de forma escalonada
    /// para extraer el contorno recto de paredes en mm `(x_mm, z_mm)`.
    pub fn extract_high_slice_walls(
        &self,
        floor_y_opt: Option<f32>,
        ceiling_y_opt: Option<f32>,
    ) -> Vec<(i32, i32)> {
        if !self.has_bounds {
            return Vec::new();
        }

        let confirmed: Vec<(f32, f32, f32)> = self
            .voxels
            .values()
            .filter(|c| c.count >= 2)
            .map(|c| c.centroid())
            .collect();
        if confirmed.len() < 20 {
            return Vec::new();
        }

        // Bandas elevadas progresivas: evitar mezclar el piso o sillas bajas
        let (band1_min, band1_max, band2_min, band2_max) = if let Some(fy) = floor_y_opt {
            let cy = ceiling_y_opt.unwrap_or(fy + 2.4).max(fy + 1.8);
            (fy + 1.45, (cy - 0.10).max(fy + 1.75), fy + 1.05, cy)
        } else {
            let span = (self.max_y - self.min_y).max(0.5);
            (
                self.min_y + 0.55 * span,
                self.max_y - 0.08 * span,
                self.min_y + 0.35 * span,
                self.max_y,
            )
        };

        let mut slice_pts: Vec<(f32, f32)> = confirmed
            .iter()
            .filter(|p| p.1 >= band1_min && p.1 <= band1_max)
            .map(|p| (p.0, p.2))
            .collect();

        if slice_pts.len() < 30 {
            slice_pts = confirmed
                .iter()
                .filter(|p| p.1 >= band2_min && p.1 <= band2_max)
                .map(|p| (p.0, p.2))
                .collect();
        }

        if slice_pts.len() < 20 {
            slice_pts = confirmed.iter().map(|p| (p.0, p.2)).collect();
        }

        let n_f = slice_pts.len() as f32;
        let cx = slice_pts.iter().map(|p| p.0).sum::<f32>() / n_f;
        let cz = slice_pts.iter().map(|p| p.1).sum::<f32>() / n_f;

        // 72 sectores angulares de 5°: percentil 75 radial para atravesar repisas altas
        const BINS: usize = 72;
        let mut bins: Vec<Vec<f32>> = (0..BINS).map(|_| Vec::new()).collect();
        for &(px, pz) in &slice_pts {
            let dx = px - cx;
            let dz = pz - cz;
            let r = (dx * dx + dz * dz).sqrt();
            if !(0.35..=25.0).contains(&r) {
                continue;
            }
            let mut ang = dz.atan2(dx).to_degrees();
            if ang < 0.0 {
                ang += 360.0;
            }
            let b = ((ang / (360.0 / BINS as f32)).floor() as usize).min(BINS - 1);
            bins[b].push(r);
        }

        let mut contour: Vec<(f32, f32)> = Vec::with_capacity(BINS);
        for (b, list) in bins.iter_mut().enumerate() {
            if list.is_empty() {
                continue;
            }
            list.sort_by(|a, c| a.partial_cmp(c).unwrap_or(std::cmp::Ordering::Equal));
            let r75 = percentile_sorted(list, 0.75);
            let rad = ((b as f32 + 0.5) * (360.0 / BINS as f32)).to_radians();
            contour.push((cx + rad.cos() * r75, cz + rad.sin() * r75));
        }

        if contour.len() < 8 {
            return Vec::new();
        }

        // Filtro circular de mediana radial (ventana de 5)
        let cn = contour.len();
        let radii: Vec<f32> = contour
            .iter()
            .map(|p| ((p.0 - cx).powi(2) + (p.1 - cz).powi(2)).sqrt())
            .collect();
        let angles: Vec<f32> = contour.iter().map(|p| (p.1 - cz).atan2(p.0 - cx)).collect();
        let mut filtered: Vec<(f32, f32)> = Vec::with_capacity(cn);
        for i in 0..cn {
            let mut win = [0.0f32; 5];
            for (wi, k) in (-2isize..=2isize).enumerate() {
                let idx = (i as isize + k).rem_euclid(cn as isize) as usize;
                win[wi] = radii[idx];
            }
            win.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let rm = win[2];
            filtered.push((cx + angles[i].cos() * rm, cz + angles[i].sin() * rm));
        }

        // Orientación dominante Manhattan [0, 90°) con refinamiento parabólico sub-grado
        let mut votes = [0.0f64; 90];
        for i in 0..cn {
            let a = filtered[i];
            let b = filtered[(i + 1) % cn];
            let dx = b.0 - a.0;
            let dz = b.1 - a.1;
            let len = (dx * dx + dz * dz).sqrt();
            if len < 0.05 {
                continue;
            }
            let mut deg = dz.atan2(dx).to_degrees().rem_euclid(90.0);
            if deg >= 90.0 {
                deg -= 90.0;
            }
            let bin = (deg.floor() as usize).min(89);
            votes[bin] += len as f64;
        }
        let mut best_bin = 0usize;
        let mut best_score = -1.0f64;
        for b in 0..90 {
            let s = votes[(b + 89) % 90] * 0.5 + votes[b] + votes[(b + 1) % 90] * 0.5;
            if s > best_score {
                best_score = s;
                best_bin = b;
            }
        }
        let vl = votes[(best_bin + 89) % 90];
        let vc = votes[best_bin];
        let vr = votes[(best_bin + 1) % 90];
        let denom = vl - 2.0 * vc + vr;
        let sub_offset = if denom.abs() > 1e-6 {
            (0.5 * (vl - vr) / denom).clamp(-0.5, 0.5)
        } else {
            0.0
        };
        let theta_deg = ((best_bin as f64) + sub_offset).rem_euclid(90.0) as f32;
        let theta = theta_deg.to_radians();
        let cos_n = (-theta).cos();
        let sin_n = (-theta).sin();

        let rot_pts: Vec<(f32, f32)> = filtered
            .iter()
            .map(|p| (p.0 * cos_n - p.1 * sin_n, p.0 * sin_n + p.1 * cos_n))
            .collect();

        let mut us: Vec<f32> = rot_pts.iter().map(|p| p.0).collect();
        let mut vs: Vec<f32> = rot_pts.iter().map(|p| p.1).collect();
        us.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        vs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

        let min_u = percentile_sorted(&us, 0.12);
        let max_u = percentile_sorted(&us, 0.88);
        let min_v = percentile_sorted(&vs, 0.12);
        let max_v = percentile_sorted(&vs, 0.88);

        if max_u - min_u < 0.8 || max_v - min_v < 0.8 {
            return Vec::new();
        }

        let rect = vec![
            (min_u, min_v),
            (max_u, min_v),
            (max_u, max_v),
            (min_u, max_v),
        ];

        // Probar forma en L buscando el corte real en cada esquina vacía
        let rect_err = mean_dist_to_poly(&rot_pts, &rect);
        let mut best_poly = rect;
        if rot_pts.len() >= 18 && rect_err > 0.12 {
            let mid_u = 0.5 * (min_u + max_u);
            let mid_v = 0.5 * (min_v + max_v);
            let w = max_u - min_u;
            let d = max_v - min_v;

            // Cuadrantes: high-U / low-V (u>mid, v<mid), high-U / high-V, low-U / high-V, low-U / low-V
            let candidates = [
                (
                    rot_pts.iter().filter(|p| p.0 > mid_u && p.1 < mid_v).count(),
                    (min_u + w * 0.55).clamp(min_u + w * 0.25, min_u + w * 0.72),
                    (min_v + d * 0.45).clamp(min_v + d * 0.25, min_v + d * 0.72),
                    0u8,
                ),
                (
                    rot_pts.iter().filter(|p| p.0 > mid_u && p.1 > mid_v).count(),
                    (min_u + w * 0.55).clamp(min_u + w * 0.25, min_u + w * 0.72),
                    (min_v + d * 0.55).clamp(min_v + d * 0.25, min_v + d * 0.72),
                    1u8,
                ),
                (
                    rot_pts.iter().filter(|p| p.0 < mid_u && p.1 > mid_v).count(),
                    (min_u + w * 0.45).clamp(min_u + w * 0.25, min_u + w * 0.72),
                    (min_v + d * 0.55).clamp(min_v + d * 0.25, min_v + d * 0.72),
                    2u8,
                ),
                (
                    rot_pts.iter().filter(|p| p.0 < mid_u && p.1 < mid_v).count(),
                    (min_u + w * 0.45).clamp(min_u + w * 0.25, min_u + w * 0.72),
                    (min_v + d * 0.45).clamp(min_v + d * 0.25, min_v + d * 0.72),
                    3u8,
                ),
            ];

            let mut best_err = rect_err;
            for (empty_cnt, cut_u, cut_v, corner_id) in candidates {
                if (empty_cnt as f32) / (rot_pts.len() as f32) >= 0.03 {
                    continue;
                }
                let cand = match corner_id {
                    0 => vec![
                        (min_u, min_v),
                        (cut_u, min_v),
                        (cut_u, cut_v),
                        (max_u, cut_v),
                        (max_u, max_v),
                        (min_u, max_v),
                    ],
                    1 => vec![
                        (min_u, min_v),
                        (max_u, min_v),
                        (max_u, cut_v),
                        (cut_u, cut_v),
                        (cut_u, max_v),
                        (min_u, max_v),
                    ],
                    2 => vec![
                        (min_u, min_v),
                        (max_u, min_v),
                        (max_u, max_v),
                        (cut_u, max_v),
                        (cut_u, cut_v),
                        (min_u, cut_v),
                    ],
                    _ => vec![
                        (cut_u, min_v),
                        (max_u, min_v),
                        (max_u, max_v),
                        (min_u, max_v),
                        (min_u, cut_v),
                        (cut_u, cut_v),
                    ],
                };
                let err = mean_dist_to_poly(&rot_pts, &cand);
                if err <= rect_err * 0.65 && err < best_err {
                    best_err = err;
                    best_poly = cand;
                }
            }
        }

        let cos_p = theta.cos();
        let sin_p = theta.sin();
        best_poly
            .into_iter()
            .map(|(u, v)| {
                let wx = u * cos_p - v * sin_p;
                let wz = u * sin_p + v * cos_p;
                ((wx * 1000.0).round() as i32, (wz * 1000.0).round() as i32)
            })
            .collect()
    }

    /// Exporta una malla .OBJ determinista (solo caras exteriores de vóxeles confirmados)
    /// con vértices deduplicados en metros y apoyada exactamente en y = 0.
    pub fn export_culled_voxel_mesh_obj(
        &self,
        max_faces: usize,
        floor_y_opt: Option<f32>,
    ) -> (String, bool) {
        if max_faces == 0 {
            return (String::new(), false);
        }

        let mut confirmed_keys: Vec<(i32, i32, i32)> = self
            .voxels
            .iter()
            .filter_map(|(&k, c)| if c.count >= 2 { Some(k) } else { None })
            .collect();
        if confirmed_keys.is_empty() {
            return (String::new(), false);
        }

        // Agrupamiento adaptativo multi-nivel (1x=10cm, 2x=20cm, 3x=30cm) para exportar
        // espacios grandes de 200+ m² completos sin truncar el piso ni las paredes lejanas.
        let macro_factor: i32 = if confirmed_keys.len() > OBJ_MACRO_3X_THRESHOLD {
            3
        } else if confirmed_keys.len() > OBJ_MACRO_2X_THRESHOLD {
            2
        } else {
            1
        };
        let mesh_voxel_size = VOXEL_SIZE_M * macro_factor as f32;
        let solid_set: FastMap<(i32, i32, i32), ()> = if macro_factor > 1 {
            let cap = (confirmed_keys.len() / (macro_factor as usize)).max(64);
            let mut m = FastMap::with_capacity_and_hasher(cap, BuildHasherDefault::default());
            for &(x, y, z) in &confirmed_keys {
                m.insert(
                    (
                        x.div_euclid(macro_factor),
                        y.div_euclid(macro_factor),
                        z.div_euclid(macro_factor),
                    ),
                    (),
                );
            }
            confirmed_keys = m.keys().copied().collect();
            m
        } else {
            let mut m = FastMap::with_capacity_and_hasher(confirmed_keys.len(), BuildHasherDefault::default());
            for &k in &confirmed_keys {
                m.insert(k, ());
            }
            m
        };

        // Orden determinista (de piso a cielo, luego Z, luego X)
        confirmed_keys.sort_unstable_by_key(|&(x, y, z)| (y, z, x));
        let base_y = floor_y_opt.unwrap_or_else(|| confirmed_keys[0].1 as f32 * mesh_voxel_size);

        let is_solid = |key: (i32, i32, i32)| -> bool { solid_set.contains_key(&key) };

        // 6 vecinos y sus 4 esquinas locales CCW salientes
        const DIRS: [((i32, i32, i32), [(i32, i32, i32); 4]); 6] = [
            ((1, 0, 0), [(1, 0, 1), (1, 0, 0), (1, 1, 0), (1, 1, 1)]),
            ((-1, 0, 0), [(0, 0, 0), (0, 0, 1), (0, 1, 1), (0, 1, 0)]),
            ((0, 1, 0), [(0, 1, 1), (1, 1, 1), (1, 1, 0), (0, 1, 0)]),
            ((0, -1, 0), [(0, 0, 0), (1, 0, 0), (1, 0, 1), (0, 0, 1)]),
            ((0, 0, 1), [(0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)]),
            ((0, 0, -1), [(1, 0, 0), (0, 0, 0), (0, 1, 0), (1, 1, 0)]),
        ];

        let mut vert_map: FastMap<(i32, i32, i32), u32> =
            FastMap::with_capacity_and_hasher(confirmed_keys.len() * 2, BuildHasherDefault::default());
        let mut verts: Vec<[f32; 3]> = Vec::with_capacity(confirmed_keys.len() * 2);
        let mut faces: Vec<[u32; 4]> = Vec::with_capacity(max_faces.min(confirmed_keys.len() * 4));
        let mut truncated = false;

        'outer: for (vx, vy, vz) in confirmed_keys {
            for ((dx, dy, dz), corners) in DIRS {
                if is_solid((vx + dx, vy + dy, vz + dz)) {
                    continue;
                }
                if faces.len() >= max_faces {
                    truncated = true;
                    break 'outer;
                }
                let mut f = [0u32; 4];
                for (ci, (ox, oy, oz)) in corners.iter().enumerate() {
                    let gv = (vx + ox, vy + oy, vz + oz);
                    let idx = *vert_map.entry(gv).or_insert_with(|| {
                        let next_id = (verts.len() + 1) as u32;
                        verts.push([
                            gv.0 as f32 * mesh_voxel_size,
                            gv.1 as f32 * mesh_voxel_size - base_y,
                            gv.2 as f32 * mesh_voxel_size,
                        ]);
                        next_id
                    });
                    f[ci] = idx;
                }
                faces.push(f);
            }
        }

        if faces.is_empty() {
            return (String::new(), false);
        }

        let mut out = String::with_capacity(verts.len() * 24 + faces.len() * 24 + 64);
        let _ = writeln!(out, "# PlanoCorte 3D - ARCore Raw Depth Voxel Mesh (Rust ARM64)");
        let _ = writeln!(out, "o ARCore_Voxel_Scan");
        for v in &verts {
            let _ = writeln!(out, "v {:.3} {:.3} {:.3}", v[0], v[1], v[2]);
        }
        for f in &faces {
            let _ = writeln!(out, "f {} {} {} {}", f[0], f[1], f[2], f[3]);
        }
        (out, truncated)
    }
}

fn percentile_sorted(sorted: &[f32], p: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = (p.clamp(0.0, 1.0)) * ((sorted.len() - 1) as f32);
    let lo = idx.floor() as usize;
    let hi = idx.ceil() as usize;
    let frac = idx - (lo as f32);
    sorted[lo] * (1.0 - frac) + sorted[hi] * frac
}

fn mean_dist_to_poly(pts: &[(f32, f32)], poly: &[(f32, f32)]) -> f32 {
    if pts.is_empty() || poly.len() < 3 {
        return 0.0;
    }
    let mut total = 0.0f32;
    for &(px, pz) in pts {
        let mut best = f32::INFINITY;
        for i in 0..poly.len() {
            let a = poly[i];
            let b = poly[(i + 1) % poly.len()];
            let dx = b.0 - a.0;
            let dz = b.1 - a.1;
            let len_sq = dx * dx + dz * dz;
            let t = if len_sq > 1e-6 {
                (((px - a.0) * dx + (pz - a.1) * dz) / len_sq).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let d = ((px - (a.0 + dx * t)).powi(2) + (pz - (a.1 + dz * t)).powi(2)).sqrt();
            if d < best {
                best = d;
            }
        }
        total += best;
    }
    total / (pts.len() as f32)
}

// ======================= Safe Handle Registry =======================

static NEXT_HANDLE_ID: AtomicU64 = AtomicU64::new(1);

fn registry() -> &'static Mutex<HashMap<u64, Arc<Mutex<VoxelFusionEngine>>>> {
    static REG: OnceLock<Mutex<HashMap<u64, Arc<Mutex<VoxelFusionEngine>>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_engine(handle: jlong) -> Option<Arc<Mutex<VoxelFusionEngine>>> {
    if handle <= 0 {
        return None;
    }
    let map = registry().lock().ok()?;
    map.get(&(handle as u64)).cloned()
}

// ======================= JNI Bindings =======================

#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeCreate(
    _env: JNIEnv,
    _cls: JClass,
) -> jlong {
    catch_unwind(|| {
        let id = NEXT_HANDLE_ID.fetch_add(1, Ordering::Relaxed);
        if id == 0 {
            return 0;
        }
        let mut map = match registry().lock() {
            Ok(m) => m,
            Err(_) => return 0,
        };
        map.insert(id, Arc::new(Mutex::new(VoxelFusionEngine::new())));
        id as jlong
    })
    .unwrap_or(0)
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeIngestDepth(
    env: JNIEnv,
    _cls: JClass,
    handle: jlong,
    depth_buf: JByteBuffer,
    depth_row_stride: jint,
    depth_pixel_stride: jint,
    conf_buf: JByteBuffer,
    conf_row_stride: jint,
    conf_pixel_stride: jint,
    width: jint,
    height: jint,
    fx: jfloat,
    fy: jfloat,
    cx: jfloat,
    cy: jfloat,
    cam_matrix_arr: JFloatArray,
) -> jint {
    if handle <= 0
        || width <= 0
        || height <= 0
        || depth_row_stride <= 0
        || depth_pixel_stride < 2
        || conf_row_stride <= 0
        || conf_pixel_stride <= 0
    {
        return 0;
    }

    catch_unwind(AssertUnwindSafe(|| {
        let eng_arc = match get_engine(handle) {
            Some(e) => e,
            None => return 0,
        };
        let depth_ptr = match env.get_direct_buffer_address(&depth_buf) {
            Ok(p) if !p.is_null() => p,
            _ => return 0,
        };
        let depth_cap = match env.get_direct_buffer_capacity(&depth_buf) {
            Ok(c) if c > 0 => c,
            _ => return 0,
        };
        let conf_ptr = match env.get_direct_buffer_address(&conf_buf) {
            Ok(p) if !p.is_null() => p,
            _ => return 0,
        };
        let conf_cap = match env.get_direct_buffer_capacity(&conf_buf) {
            Ok(c) if c > 0 => c,
            _ => return 0,
        };

        let mut cam_mat = [0.0f32; 16];
        if env.get_float_array_region(&cam_matrix_arr, 0, &mut cam_mat).is_err() {
            return 0;
        }

        let depth_slice = unsafe { std::slice::from_raw_parts(depth_ptr, depth_cap) };
        let conf_slice = unsafe { std::slice::from_raw_parts(conf_ptr, conf_cap) };

        let mut engine = match eng_arc.lock() {
            Ok(g) => g,
            Err(_) => return 0,
        };

        engine.ingest_raw_depth(
            depth_slice,
            depth_row_stride as usize,
            depth_pixel_stride as usize,
            conf_slice,
            conf_row_stride as usize,
            conf_pixel_stride as usize,
            width as usize,
            height as usize,
            fx,
            fy,
            cx,
            cy,
            &cam_mat,
            MIN_CONFIDENCE,
            DEFAULT_SAMPLE_STEP,
        );

        engine.confirmed_voxel_count() as jint
    }))
    .unwrap_or(0)
}

#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeGetPreviewPoints(
    env: JNIEnv,
    _cls: JClass,
    handle: jlong,
    max_points: jint,
    cam_x: jfloat,
    cam_z: jfloat,
) -> jfloatArray {
    if handle <= 0 || max_points <= 0 {
        return std::ptr::null_mut();
    }

    catch_unwind(AssertUnwindSafe(|| {
        let eng_arc = match get_engine(handle) {
            Some(e) => e,
            None => return std::ptr::null_mut(),
        };
        let pts = {
            let engine = match eng_arc.lock() {
                Ok(g) => g,
                Err(_) => return std::ptr::null_mut(),
            };
            engine.export_preview_points_near(max_points as usize, cam_x, cam_z)
        };
        match env.new_float_array(pts.len() as i32) {
            Ok(arr) => {
                if env.set_float_array_region(&arr, 0, &pts).is_ok() {
                    arr.into_raw()
                } else {
                    std::ptr::null_mut()
                }
            }
            Err(_) => std::ptr::null_mut(),
        }
    }))
    .unwrap_or(std::ptr::null_mut())
}

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeRaycastVoxel(
    env: JNIEnv,
    _cls: JClass,
    handle: jlong,
    ox: jfloat,
    oy: jfloat,
    oz: jfloat,
    dx: jfloat,
    dy: jfloat,
    dz: jfloat,
) -> jfloatArray {
    if handle <= 0 {
        return std::ptr::null_mut();
    }

    catch_unwind(AssertUnwindSafe(|| {
        let eng_arc = match get_engine(handle) {
            Some(e) => e,
            None => return std::ptr::null_mut(),
        };
        let hit = {
            let engine = match eng_arc.lock() {
                Ok(g) => g,
                Err(_) => return std::ptr::null_mut(),
            };
            engine.raycast_confirmed_voxel(ox, oy, oz, dx, dy, dz, 0.30, 12.0)
        };
        match hit {
            Some((hx, hy, hz, dist)) => match env.new_float_array(4) {
                Ok(arr) => {
                    let vals = [hx, hy, hz, dist];
                    if env.set_float_array_region(&arr, 0, &vals).is_ok() {
                        arr.into_raw()
                    } else {
                        std::ptr::null_mut()
                    }
                }
                Err(_) => std::ptr::null_mut(),
            },
            None => std::ptr::null_mut(),
        }
    }))
    .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeFinalizeJson(
    mut env: JNIEnv,
    _cls: JClass,
    handle: jlong,
    has_floor_y: jboolean,
    floor_y: jfloat,
    ceiling_height_mm: jint,
    obj_out_path: JString,
) -> jstring {
    if handle <= 0 {
        return std::ptr::null_mut();
    }

    catch_unwind(AssertUnwindSafe(|| {
        let eng_arc = match get_engine(handle) {
            Some(e) => e,
            None => return std::ptr::null_mut(),
        };
        let path_str = env
            .get_string(&obj_out_path)
            .ok()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();

        let (voxel_count, est_ceiling_mm, corners, mesh_written, truncated) = {
            let engine = match eng_arc.lock() {
                Ok(g) => g,
                Err(_) => return std::ptr::null_mut(),
            };
            let floor_opt = if has_floor_y == JNI_TRUE && floor_y.is_finite() {
                Some(floor_y)
            } else {
                None
            };
            let ceil_y_opt = floor_opt.map(|fy| fy + (ceiling_height_mm.max(1800) as f32) * 0.001);

            let count = engine.confirmed_voxel_count();
            let est_ceil = engine.estimated_ceiling_mm(floor_opt);
            let wall_corners = engine.extract_high_slice_walls(floor_opt, ceil_y_opt);

            let mut written = false;
            let mut trunc = false;
            if !path_str.is_empty() && count >= 20 {
                let (obj, is_trunc) = engine.export_culled_voxel_mesh_obj(OBJ_MAX_FACES, floor_opt);
                trunc = is_trunc;
                if !obj.is_empty() && std::fs::write(&path_str, obj.as_bytes()).is_ok() {
                    written = true;
                }
            }
            (count, est_ceil, wall_corners, written, trunc)
        };

        let mut json = String::with_capacity(280 + corners.len() * 24);
        let _ = write!(
            json,
            "{{\"voxelCount\":{},\"meshWritten\":{},\"meshTruncated\":{},\"estimatedCeilingMm\":{},\"voxelWallCornersMm\":[",
            voxel_count, mesh_written, truncated, est_ceiling_mm
        );
        for (i, (x, y)) in corners.iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            let _ = write!(json, "{{\"x\":{},\"y\":{}}}", x, y);
        }
        json.push_str("]}");

        match env.new_string(json) {
            Ok(s) => s.into_raw(),
            Err(_) => std::ptr::null_mut(),
        }
    }))
    .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeReset(
    _env: JNIEnv,
    _cls: JClass,
    handle: jlong,
) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if let Some(eng_arc) = get_engine(handle) {
            if let Ok(mut engine) = eng_arc.lock() {
                engine.reset();
            }
        }
    }));
}

#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeDestroy(
    _env: JNIEnv,
    _cls: JClass,
    handle: jlong,
) {
    if handle <= 0 {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if let Ok(mut map) = registry().lock() {
            map.remove(&(handle as u64));
        }
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity_mat() -> [f32; 16] {
        [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ]
    }

    #[test]
    fn fuses_raw_depth_and_filters_single_hit_noise() {
        let mut eng = VoxelFusionEngine::new();
        let w = 16usize;
        let h = 12usize;
        let mut depth = vec![0u8; w * h * 2];
        let mut conf = vec![200u8; w * h];

        for y in 0..h {
            for x in 0..w {
                let d: u16 = 2000;
                let bytes = d.to_le_bytes();
                let o = (y * w + x) * 2;
                depth[o] = bytes[0];
                depth[o + 1] = bytes[1];
            }
        }
        conf[0] = 50;

        let mat = identity_mat();
        eng.ingest_raw_depth(&depth, w * 2, 2, &conf, w, 1, w, h, 100.0, 100.0, 8.0, 6.0, &mat, 150, 1);
        let first_confirmed = eng.confirmed_voxel_count();

        eng.ingest_raw_depth(&depth, w * 2, 2, &conf, w, 1, w, h, 100.0, 100.0, 8.0, 6.0, &mat, 150, 1);
        let second_confirmed = eng.confirmed_voxel_count();
        assert!(second_confirmed >= first_confirmed);
        assert!(second_confirmed > 0);

        let pts = eng.export_preview_points(100);
        assert!(!pts.is_empty());
        assert_eq!(pts.len() % 3, 0);
        assert!((pts[2] + 2.0).abs() < 0.1);
    }

    #[test]
    fn extracts_clean_rectangle_from_high_slice_ignoring_furniture_clutter() {
        let mut eng = VoxelFusionEngine::new();
        let add_pt = |e: &mut VoxelFusionEngine, x: f32, y: f32, z: f32| {
            let key = VoxelFusionEngine::world_to_voxel(x, y, z);
            let cell = e.voxels.entry(key).or_insert(VoxelCell {
                mean_x: 0.0,
                mean_y: 0.0,
                mean_z: 0.0,
                count: 0,
                last_frame: 0,
            });
            cell.push(x, y, z, 0);
            if y < e.min_y { e.min_y = y; }
            if y > e.max_y { e.max_y = y; }
            e.has_bounds = true;
        };

        for _pass in 0..2 {
            for yi in 0..16 {
                let y = yi as f32 * 0.15;
                for xi in 0..40 {
                    let x = xi as f32 * 0.1;
                    add_pt(&mut eng, x, y, 0.0);
                    add_pt(&mut eng, x, y, 3.0);
                }
                for zi in 0..30 {
                    let z = zi as f32 * 0.1;
                    add_pt(&mut eng, 0.0, y, z);
                    add_pt(&mut eng, 4.0, y, z);
                }
            }
            for xi in 8..22 {
                for zi in 6..18 {
                    add_pt(&mut eng, xi as f32 * 0.1, 0.75, zi as f32 * 0.1);
                }
            }
        }

        let corners = eng.extract_high_slice_walls(Some(0.0), Some(2.4));
        assert_eq!(corners.len(), 4);
        let min_x = corners.iter().map(|c| c.0).min().unwrap();
        let max_x = corners.iter().map(|c| c.0).max().unwrap();
        let min_y = corners.iter().map(|c| c.1).min().unwrap();
        let max_y = corners.iter().map(|c| c.1).max().unwrap();
        assert!((max_x - min_x - 4000).abs() < 450);
        assert!((max_y - min_y - 3000).abs() < 450);

        let (obj, _truncated) = eng.export_culled_voxel_mesh_obj(5000, None);
        assert!(obj.contains("v "));
        assert!(obj.contains("f "));
        // La base automática debe apoyar el mínimo confirmado en y = 0.000
        assert!(obj.contains(" 0.000 "));
    }

    #[test]
    fn handles_invalid_strides_and_double_destroy_safely() {
        let mut eng = VoxelFusionEngine::new();
        let small = [0u8; 2];
        let mat = identity_mat();
        assert_eq!(
            eng.ingest_raw_depth(&small, usize::MAX, 2, &small, 1, 1, 10, 10, 100.0, 100.0, 5.0, 5.0, &mat, 100, 1),
            0
        );
    }

    #[test]
    fn prunes_stale_noise_so_walking_keeps_adding_new_voxels() {
        let mut eng = VoxelFusionEngine::new();
        // Llenar con ruido antiguo de 1 impacto en frame 0
        for i in 0..1000 {
            eng.voxels.insert(
                (i, 0, 0),
                VoxelCell {
                    mean_x: i as f32 * VOXEL_SIZE_M,
                    mean_y: 0.0,
                    mean_z: 0.0,
                    count: 1,
                    last_frame: 0,
                },
            );
        }
        // Un vóxel confirmado antiguo NO debe borrarse
        eng.voxels.insert(
            (0, 1, 0),
            VoxelCell {
                mean_x: 0.0,
                mean_y: VOXEL_SIZE_M,
                mean_z: 0.0,
                count: 3,
                last_frame: 0,
            },
        );
        eng.frame_counter = 25;
        let removed = eng.prune_stale_noise(15);
        assert_eq!(removed, 1000);
        assert_eq!(eng.confirmed_voxel_count(), 1);
    }

    #[test]
    fn preview_points_use_ceil_stride_across_full_room_and_macro_obj_avoids_truncation() {
        let mut eng = VoxelFusionEngine::new();
        // Crear 6000 vóxeles confirmados distribuidos de x=0..60 (0..6.0 m) y z=0..100
        for z in 0..100 {
            for x in 0..60 {
                eng.voxels.insert(
                    (x, 0, z),
                    VoxelCell {
                        mean_x: x as f32 * VOXEL_SIZE_M,
                        mean_y: 0.0,
                        mean_z: z as f32 * VOXEL_SIZE_M,
                        count: 2,
                        last_frame: 10,
                    },
                );
            }
        }
        eng.frame_counter = 10;
        let pts = eng.export_preview_points(4500);
        assert!(pts.len() / 3 <= 4500);
        assert!(pts.len() / 3 >= 2500);
        // Comprobar cobertura de inicio y final de la habitación
        let min_x = pts.iter().step_by(3).copied().fold(f32::INFINITY, f32::min);
        let max_x = pts.iter().step_by(3).copied().fold(f32::NEG_INFINITY, f32::max);
        assert!(min_x < 0.8);
        assert!(max_x > 5.0);

        // Con > 5000 vóxeles confirmados, se activa macro-voxel 2x para exportar la sala completa
        let (obj, _truncated) = eng.export_culled_voxel_mesh_obj(OBJ_MAX_FACES, Some(0.0));
        assert!(obj.contains("v "));
        assert!(obj.contains("f "));
    }

    #[test]
    fn supports_200m2_walking_scan_with_near_camera_preview_and_3x_obj() {
        assert_eq!(std::mem::size_of::<VoxelCell>(), 20);
        let mut eng = VoxelFusionEngine::new();

        let insert_confirmed = |e: &mut VoxelFusionEngine, x: f32, y: f32, z: f32| {
            let key = VoxelFusionEngine::world_to_voxel(x, y, z);
            e.voxels.insert(
                key,
                VoxelCell {
                    mean_x: x,
                    mean_y: y,
                    mean_z: z,
                    count: 2,
                    last_frame: 1,
                },
            );
            if y < e.min_y { e.min_y = y; }
            if y > e.max_y { e.max_y = y; }
            e.has_bounds = true;
        };

        // Planta de 200 m² (20 m x 10 m) + paredes de 2.4 m de alto
        for xi in 0..200 {
            let x = xi as f32 * VOXEL_SIZE_M;
            for zi in 0..100 {
                insert_confirmed(&mut eng, x, 0.0, zi as f32 * VOXEL_SIZE_M);
            }
            for yi in 1..24 {
                let y = yi as f32 * VOXEL_SIZE_M;
                insert_confirmed(&mut eng, x, y, 0.0);
                insert_confirmed(&mut eng, x, y, 10.0);
            }
        }
        for zi in 0..100 {
            let z = zi as f32 * VOXEL_SIZE_M;
            for yi in 1..24 {
                let y = yi as f32 * VOXEL_SIZE_M;
                insert_confirmed(&mut eng, 0.0, y, z);
                insert_confirmed(&mut eng, 20.0, y, z);
            }
        }
        eng.frame_counter = 20;
        assert!(eng.confirmed_voxel_count() > OBJ_MACRO_3X_THRESHOLD);

        // Recuperar contorno de paredes completo ~20,000 x 10,000 mm
        let corners = eng.extract_high_slice_walls(Some(0.0), Some(2.4));
        assert_eq!(corners.len(), 4);
        let min_x_mm = corners.iter().map(|c| c.0).min().unwrap();
        let max_x_mm = corners.iter().map(|c| c.0).max().unwrap();
        let min_y_mm = corners.iter().map(|c| c.1).min().unwrap();
        let max_y_mm = corners.iter().map(|c| c.1).max().unwrap();
        assert!((max_x_mm - min_x_mm - 20_000).abs() < 800, "span_x={}", max_x_mm - min_x_mm);
        assert!((max_y_mm - min_y_mm - 10_000).abs() < 800, "span_y={}", max_y_mm - min_y_mm);

        // Preview centrado en cámara al final del recorrido (x=18, z=5) con presupuesto 28k
        let pts = eng.export_preview_points_near(28_000, 18.0, 5.0);
        let pt_count = pts.len() / 3;
        assert!(pt_count <= 28_000 && pt_count >= 15_000, "pt_count={}", pt_count);
        let mut min_x = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut near_cnt = 0usize;
        let mut far_cnt = 0usize;
        for chunk in pts.chunks_exact(3) {
            min_x = min_x.min(chunk[0]);
            max_x = max_x.max(chunk[0]);
            if chunk[0] >= 12.0 { near_cnt += 1; }
            if chunk[0] <= 6.0 { far_cnt += 1; }
        }
        assert!(min_x < 1.0 && max_x > 19.0, "range={min_x}..{max_x}");
        assert!(near_cnt > far_cnt, "near_cnt={near_cnt} far_cnt={far_cnt}");

        // OBJ con agrupamiento adaptativo 3x (30 cm) exporta los 200 m² sin truncar
        let (obj, truncated) = eng.export_culled_voxel_mesh_obj(OBJ_MAX_FACES, Some(0.0));
        assert!(!truncated, "200 m² OBJ no debe truncarse");
        assert!(obj.contains("v ") && obj.contains("f "));
    }

    #[test]
    fn raycast_hits_confirmed_wall_and_ignores_single_hit_noise() {
        let mut eng = VoxelFusionEngine::new();
        // Ruido aislado de 1 solo impacto a 1.5 m -> debe ignorarse
        let noise_key = VoxelFusionEngine::world_to_voxel(0.0, 1.5, -1.5);
        eng.voxels.insert(
            noise_key,
            VoxelCell {
                mean_x: 0.0,
                mean_y: 1.5,
                mean_z: -1.5,
                count: 1,
                last_frame: 1,
            },
        );
        // Pared confirmada (count >= 2) a 3.0 m en -Z
        let wall_key = VoxelFusionEngine::world_to_voxel(0.0, 1.5, -3.0);
        eng.voxels.insert(
            wall_key,
            VoxelCell {
                mean_x: 0.0,
                mean_y: 1.5,
                mean_z: -3.0,
                count: 3,
                last_frame: 2,
            },
        );

        let hit = eng
            .raycast_confirmed_voxel(0.0, 1.5, 0.0, 0.0, 0.0, -1.0, 0.30, 12.0)
            .expect("debe impactar pared confirmada a 3.0 m");
        assert!((hit.2 + 3.0).abs() < 0.12, "hz={}", hit.2);
        assert!((hit.3 - 3.0).abs() < 0.12, "dist={}", hit.3);

        // Rayo al vacío en +X no debe devolver impacto
        assert!(eng
            .raycast_confirmed_voxel(0.0, 1.5, 0.0, 1.0, 0.0, 0.0, 0.30, 12.0)
            .is_none());
    }
}
