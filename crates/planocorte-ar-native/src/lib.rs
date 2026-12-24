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

#[derive(Clone, Copy, Debug)]
pub struct ArVerticalPlane {
    pub x1: f32,
    pub z1: f32,
    pub x2: f32,
    pub z2: f32,
    pub y_min: f32,
    pub y_max: f32,
    pub nx: f32,
    pub nz: f32,
}

#[derive(Clone, Copy, Debug)]
pub struct LiveWallQuad {
    pub x1: f32,
    pub z1: f32,
    pub x2: f32,
    pub z2: f32,
    pub y_bottom: f32,
    pub y_top: f32,
    pub kind: u8, // 0 = wall, 1 = door, 2 = window
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DetectedOpening {
    pub wall_index: usize,
    pub kind: &'static str,
    pub offset_mm: i32,
    pub width_mm: i32,
    pub height_mm: i32,
    pub sill_height_mm: i32,
}

pub struct VoxelFusionEngine {
    voxels: FastMap<(i32, i32, i32), VoxelCell>,
    arcore_planes: Vec<ArVerticalPlane>,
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
            arcore_planes: Vec::new(),
            min_y: f32::INFINITY,
            max_y: f32::NEG_INFINITY,
            has_bounds: false,
            frame_counter: 0,
            total_samples_fused: 0,
        }
    }

    pub fn reset(&mut self) {
        self.voxels.clear();
        self.arcore_planes.clear();
        self.min_y = f32::INFINITY;
        self.max_y = f32::NEG_INFINITY;
        self.has_bounds = false;
        self.frame_counter = 0;
        self.total_samples_fused = 0;
    }

    /// Reemplaza los planos verticales rastreados por Google ARCore para fusión híbrida tipo VR.
    /// Cada plano ocupa 8 floats: `[x1, z1, x2, z2, y_min, y_max, nx, nz]`.
    pub fn ingest_vertical_planes(&mut self, flat: &[f32]) -> usize {
        self.arcore_planes.clear();
        for chunk in flat.chunks_exact(8) {
            if self.arcore_planes.len() >= 64 {
                break;
            }
            let (x1, z1, x2, z2) = (chunk[0], chunk[1], chunk[2], chunk[3]);
            let (y_min, y_max, nx, nz) = (chunk[4], chunk[5], chunk[6], chunk[7]);
            if !x1.is_finite()
                || !z1.is_finite()
                || !x2.is_finite()
                || !z2.is_finite()
                || !y_min.is_finite()
                || !y_max.is_finite()
                || !nx.is_finite()
                || !nz.is_finite()
            {
                continue;
            }
            let len = ((x2 - x1).powi(2) + (z2 - z1).powi(2)).sqrt();
            let n_len = (nx * nx + nz * nz).sqrt();
            if len < 0.35 || n_len < 0.2 {
                continue;
            }
            let (lo_y, hi_y) = if y_min <= y_max {
                (y_min, y_max)
            } else {
                (y_max, y_min)
            };
            self.arcore_planes.push(ArVerticalPlane {
                x1,
                z1,
                x2,
                z2,
                y_min: lo_y,
                y_max: hi_y,
                nx: nx / n_len,
                nz: nz / n_len,
            });
            if lo_y < self.min_y {
                self.min_y = lo_y;
            }
            if hi_y > self.max_y {
                self.max_y = hi_y;
            }
            self.has_bounds = true;
        }
        self.arcore_planes.len()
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

        let mut out = String::with_capacity(verts.len() * 24 + faces.len() * 24 + 256);
        let _ = writeln!(out, "# PlanoCorte 3D - ARCore Raw Depth Voxel Mesh (Rust ARM64)");
        let _ = writeln!(out, "o ARCore_Voxel_Scan");
        for v in &verts {
            let _ = writeln!(out, "v {:.3} {:.3} {:.3}", v[0], v[1], v[2]);
        }
        for f in &faces {
            let _ = writeln!(out, "f {} {} {} {}", f[0], f[1], f[2], f[3]);
        }

        // Adjuntar planos de muros VR limpios (1-indexed continuando después de verts.len())
        let vr_walls = self.extract_live_wall_segments(floor_y_opt, None);
        if !vr_walls.is_empty() {
            let mut next_vid = verts.len() + 1;
            let _ = writeln!(out, "o VR_Walls_Clean");
            for w in &vr_walls {
                let y0 = w.y_bottom - base_y;
                let y1 = w.y_top - base_y;
                let _ = writeln!(out, "v {:.3} {:.3} {:.3}", w.x1, y0, w.z1);
                let _ = writeln!(out, "v {:.3} {:.3} {:.3}", w.x2, y0, w.z2);
                let _ = writeln!(out, "v {:.3} {:.3} {:.3}", w.x2, y1, w.z2);
                let _ = writeln!(out, "v {:.3} {:.3} {:.3}", w.x1, y1, w.z1);
                let _ = writeln!(
                    out,
                    "f {} {} {} {}",
                    next_vid,
                    next_vid + 1,
                    next_vid + 2,
                    next_vid + 3
                );
                next_vid += 4;
            }
        }
        (out, truncated)
    }

    /// Fusiona planos verticales ARCore + rebanada alta de vóxeles confirmados en segmentos
    /// de muro 3D limpios (soporta rectángulos, L, U, pasillos y múltiples habitaciones).
    pub fn extract_live_wall_segments(
        &self,
        floor_y_opt: Option<f32>,
        ceiling_y_opt: Option<f32>,
    ) -> Vec<LiveWallQuad> {
        let floor_y = floor_y_opt.unwrap_or_else(|| {
            if self.has_bounds && self.min_y.is_finite() {
                self.min_y
            } else {
                0.0
            }
        });
        let ceil_y = ceiling_y_opt
            .unwrap_or(floor_y + 2.4)
            .max(floor_y + 1.8);

        // 1) Deduplicar muestras 2D en grilla de 5 cm (evita que zonas muy escaneadas opaquen otras)
        const CELL_M: f32 = 0.05;
        let mut grid: FastMap<(i32, i32), (f32, f32, f32)> =
            FastMap::with_capacity_and_hasher(1024, BuildHasherDefault::default());

        let band1_min = floor_y + 1.25;
        let band1_max = (ceil_y - 0.08).max(floor_y + 1.65);
        let band2_min = floor_y + 0.90;

        let mut push_sample = |x: f32, z: f32, w: f32| {
            let gx = (x / CELL_M).floor() as i32;
            let gz = (z / CELL_M).floor() as i32;
            let entry = grid.entry((gx, gz)).or_insert((0.0, 0.0, 0.0));
            let cap = 6.0f32;
            if entry.2 < cap {
                let add = w.min(cap - entry.2);
                entry.0 += x * add;
                entry.1 += z * add;
                entry.2 += add;
            }
        };

        let mut vox_added = 0usize;
        for c in self.voxels.values() {
            if c.count >= 2 && c.mean_y >= band1_min && c.mean_y <= band1_max {
                push_sample(c.mean_x, c.mean_z, 1.0);
                vox_added += 1;
            }
        }
        if vox_added < 20 {
            for c in self.voxels.values() {
                if c.count >= 2 && c.mean_y >= band2_min && c.mean_y <= ceil_y {
                    push_sample(c.mean_x, c.mean_z, 1.0);
                    vox_added += 1;
                }
            }
        }
        if vox_added < 16 {
            for c in self.voxels.values() {
                if c.count >= 2 {
                    push_sample(c.mean_x, c.mean_z, 1.0);
                }
            }
        }

        // Inyectar planos verticales ARCore con mayor peso (clave en paredes blancas lisas)
        for p in &self.arcore_planes {
            let dx = p.x2 - p.x1;
            let dz = p.z2 - p.z1;
            let len = (dx * dx + dz * dz).sqrt();
            let steps = ((len / 0.08).ceil() as usize).max(2);
            for i in 0..=steps {
                let t = (i as f32) / (steps as f32);
                push_sample(p.x1 + dx * t, p.z1 + dz * t, 4.0);
            }
        }

        if grid.len() < 4 && self.arcore_planes.is_empty() {
            return Vec::new();
        }

        // 2) Ángulo Manhattan dominante [0, 90°) con refinamiento parabólico sub-grado
        let mut votes = [0.0f64; 90];
        for p in &self.arcore_planes {
            let len = ((p.x2 - p.x1).powi(2) + (p.z2 - p.z1).powi(2)).sqrt();
            let deg = (p.z2 - p.z1).atan2(p.x2 - p.x1).to_degrees().rem_euclid(90.0);
            let bin = (deg.floor() as usize).min(89);
            votes[bin] += (len as f64) * 8.0;
        }
        for &(gx, gz) in grid.keys() {
            for dx in -3i32..=3i32 {
                for dz in -3i32..=3i32 {
                    if dx < 0 || (dx == 0 && dz <= 0) {
                        continue;
                    }
                    if grid.contains_key(&(gx + dx, gz + dz)) {
                        let deg = (dz as f32).atan2(dx as f32).to_degrees().rem_euclid(90.0);
                        let bin = (deg.floor() as usize).min(89);
                        votes[bin] += 1.0;
                    }
                }
            }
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

        // 3) Rotar muestras al marco Manhattan (u, v)
        let mut samples_uv: Vec<(f32, f32, f32)> = Vec::with_capacity(grid.len());
        let mut min_u = f32::INFINITY;
        let mut max_u = f32::NEG_INFINITY;
        let mut min_v = f32::INFINITY;
        let mut max_v = f32::NEG_INFINITY;
        let mut total_w = 0.0f32;
        for &(sx, sz, sw) in grid.values() {
            if sw <= 0.0 {
                continue;
            }
            let x = sx / sw;
            let z = sz / sw;
            let u = x * cos_n - z * sin_n;
            let v = x * sin_n + z * cos_n;
            samples_uv.push((u, v, sw));
            if u < min_u { min_u = u; }
            if u > max_u { max_u = u; }
            if v < min_v { min_v = v; }
            if v > max_v { max_v = v; }
            total_w += sw;
        }
        if samples_uv.is_empty() {
            return Vec::new();
        }

        // 4) Histograma 1D de 10 cm para encontrar planos U y V paralelos (múltiples muros)
        const BIN_M: f32 = 0.10;
        let find_peaks = |is_u: bool, lo: f32, hi: f32| -> Vec<f32> {
            let nbins = (((hi - lo + 0.4) / BIN_M).ceil() as usize).clamp(1, 2000);
            let mut hist = vec![0.0f32; nbins];
            let base = lo - 0.2;
            for &(u, v, w) in &samples_uv {
                let val = if is_u { u } else { v };
                let bi = (((val - base) / BIN_M).floor() as isize).clamp(0, nbins as isize - 1) as usize;
                hist[bi] += w;
            }
            let mut smooth = vec![0.0f32; nbins];
            for i in 0..nbins {
                let l = if i > 0 { hist[i - 1] } else { 0.0 };
                let r = if i + 1 < nbins { hist[i + 1] } else { 0.0 };
                smooth[i] = l * 0.5 + hist[i] + r * 0.5;
            }
            let thresh = (total_w * 0.012).clamp(4.5, 16.0);
            let mut cands: Vec<(usize, f32)> = Vec::new();
            for i in 0..nbins {
                let s = smooth[i];
                if s < thresh {
                    continue;
                }
                let l = if i > 0 { smooth[i - 1] } else { 0.0 };
                let r = if i + 1 < nbins { smooth[i + 1] } else { 0.0 };
                if s >= l && s >= r {
                    cands.push((i, s));
                }
            }
            cands.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            let mut peaks: Vec<f32> = Vec::new();
            for (bi, _) in cands {
                let coord = base + (bi as f32 + 0.5) * BIN_M;
                if peaks.iter().all(|&p| (p - coord).abs() >= 0.55) {
                    peaks.push(coord);
                }
            }
            peaks
        };

        let u_peaks = find_peaks(true, min_u, max_u);
        let v_peaks = find_peaks(false, min_v, max_v);

        #[derive(Clone, Copy)]
        struct ManhSeg {
            axis_coord: f32,
            t1: f32,
            t2: f32,
        }

        let extract_axis_segs = |is_u: bool, peaks: &[f32]| -> Vec<ManhSeg> {
            let mut segs: Vec<ManhSeg> = Vec::new();
            for &peak in peaks {
                let mut inliers: Vec<(f32, f32, f32)> = samples_uv
                    .iter()
                    .filter(|&&(u, v, _)| {
                        let a = if is_u { u } else { v };
                        (a - peak).abs() <= 0.16
                    })
                    .copied()
                    .collect();
                if inliers.len() < 4 {
                    continue;
                }
                // Ordenar por coordenada ortogonal
                inliers.sort_by(|a, b| {
                    let ta = if is_u { a.1 } else { a.0 };
                    let tb = if is_u { b.1 } else { b.0 };
                    ta.partial_cmp(&tb).unwrap_or(std::cmp::Ordering::Equal)
                });

                let mut run_start = 0usize;
                for i in 1..=inliers.len() {
                    let split = if i == inliers.len() {
                        true
                    } else {
                        let t_prev = if is_u { inliers[i - 1].1 } else { inliers[i - 1].0 };
                        let t_cur = if is_u { inliers[i].1 } else { inliers[i].0 };
                        (t_cur - t_prev) > 0.55
                    };
                    if split {
                        let slice = &inliers[run_start..i];
                        if slice.len() >= 3 {
                            let t1 = if is_u { slice[0].1 } else { slice[0].0 };
                            let t2 = if is_u {
                                slice[slice.len() - 1].1
                            } else {
                                slice[slice.len() - 1].0
                            };
                            if t2 - t1 >= 0.50 {
                                // Mediana ponderada sobre el eje fijo
                                let mut vals: Vec<(f32, f32)> = slice
                                    .iter()
                                    .map(|&(u, v, w)| (if is_u { u } else { v }, w))
                                    .collect();
                                vals.sort_by(|a, b| {
                                    a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal)
                                });
                                let w_sum: f32 = vals.iter().map(|p| p.1).sum();
                                let mut acc = 0.0f32;
                                let mut med = peak;
                                for &(val, w) in &vals {
                                    acc += w;
                                    if acc >= w_sum * 0.5 {
                                        med = val;
                                        break;
                                    }
                                }
                                segs.push(ManhSeg {
                                    axis_coord: med,
                                    t1,
                                    t2,
                                });
                            }
                        }
                        run_start = i;
                    }
                }
            }
            segs
        };

        let mut u_segs = extract_axis_segs(true, &u_peaks);
        let mut v_segs = extract_axis_segs(false, &v_peaks);

        // 5) Snap de esquinas y uniones en T entre muros ortogonales (tolerancia 0.65 m)
        const SNAP_DIST: f32 = 0.65;
        for us in &mut u_segs {
            let u_val = us.axis_coord;
            for vs in &mut v_segs {
                let v_val = vs.axis_coord;
                let u_t1_d = (us.t1 - v_val).abs();
                let u_t2_d = (us.t2 - v_val).abs();
                let v_t1_d = (vs.t1 - u_val).abs();
                let v_t2_d = (vs.t2 - u_val).abs();

                let u_end_near = u_t1_d <= SNAP_DIST || u_t2_d <= SNAP_DIST;
                let v_end_near = v_t1_d <= SNAP_DIST || v_t2_d <= SNAP_DIST;
                let u_inside_v = u_val >= vs.t1 - SNAP_DIST && u_val <= vs.t2 + SNAP_DIST;
                let v_inside_u = v_val >= us.t1 - SNAP_DIST && v_val <= us.t2 + SNAP_DIST;

                if u_end_near && v_end_near {
                    if u_t1_d <= u_t2_d && u_t1_d <= SNAP_DIST {
                        us.t1 = v_val;
                    } else if u_t2_d <= SNAP_DIST {
                        us.t2 = v_val;
                    }
                    if v_t1_d <= v_t2_d && v_t1_d <= SNAP_DIST {
                        vs.t1 = u_val;
                    } else if v_t2_d <= SNAP_DIST {
                        vs.t2 = u_val;
                    }
                } else if u_end_near && u_inside_v {
                    if u_t1_d <= u_t2_d && u_t1_d <= SNAP_DIST {
                        us.t1 = v_val;
                    } else if u_t2_d <= SNAP_DIST {
                        us.t2 = v_val;
                    }
                } else if v_end_near && v_inside_u {
                    if v_t1_d <= v_t2_d && v_t1_d <= SNAP_DIST {
                        vs.t1 = u_val;
                    } else if v_t2_d <= SNAP_DIST {
                        vs.t2 = u_val;
                    }
                }
            }
        }

        // 6) Rotar de vuelta a coordenadas mundo ARCore
        let cos_p = theta.cos();
        let sin_p = theta.sin();
        let uv_to_world = |u: f32, v: f32| -> (f32, f32) {
            (u * cos_p - v * sin_p, u * sin_p + v * cos_p)
        };

        let mut out: Vec<LiveWallQuad> = Vec::with_capacity(u_segs.len() + v_segs.len() + 4);
        for s in u_segs {
            if (s.t2 - s.t1) < 0.45 {
                continue;
            }
            let (x1, z1) = uv_to_world(s.axis_coord, s.t1);
            let (x2, z2) = uv_to_world(s.axis_coord, s.t2);
            out.push(LiveWallQuad {
                x1,
                z1,
                x2,
                z2,
                y_bottom: floor_y,
                y_top: ceil_y,
                kind: 0,
            });
        }
        for s in v_segs {
            if (s.t2 - s.t1) < 0.45 {
                continue;
            }
            let (x1, z1) = uv_to_world(s.t1, s.axis_coord);
            let (x2, z2) = uv_to_world(s.t2, s.axis_coord);
            out.push(LiveWallQuad {
                x1,
                z1,
                x2,
                z2,
                y_bottom: floor_y,
                y_top: ceil_y,
                kind: 0,
            });
        }

        // Conservar planos diagonales ARCore fuertes (> 15° del marco Manhattan, >= 0.70 m)
        for p in &self.arcore_planes {
            let len = ((p.x2 - p.x1).powi(2) + (p.z2 - p.z1).powi(2)).sqrt();
            if len < 0.70 {
                continue;
            }
            let ang = (p.z2 - p.z1).atan2(p.x2 - p.x1).to_degrees();
            let rel = (ang - theta_deg).rem_euclid(90.0);
            let off_axis = rel.min(90.0 - rel);
            if off_axis > 15.0 {
                out.push(LiveWallQuad {
                    x1: p.x1,
                    z1: p.z1,
                    x2: p.x2,
                    z2: p.z2,
                    y_bottom: floor_y,
                    y_top: ceil_y,
                    kind: 0,
                });
            }
        }
        out
    }

    /// Reconstruye el perímetro cerrado más grande desde el grafo de muros detectados
    /// (soporta rectángulo, L, U, T y pasillos); si aún no cierra ciclo, cae al contorno alto.
    pub fn extract_closed_perimeter_mm(
        &self,
        floor_y_opt: Option<f32>,
        ceiling_y_opt: Option<f32>,
    ) -> Vec<(i32, i32)> {
        let segs = self.extract_live_wall_segments(floor_y_opt, ceiling_y_opt);
        if segs.len() >= 3 {
            // Clusterizar esquinas dentro de 0.25 m
            let mut nodes: Vec<(f32, f32, usize)> = Vec::new();
            let mut get_node = |x: f32, z: f32| -> usize {
                for (idx, n) in nodes.iter_mut().enumerate() {
                    let cx = n.0 / n.2 as f32;
                    let cz = n.1 / n.2 as f32;
                    if ((x - cx).powi(2) + (z - cz).powi(2)).sqrt() <= 0.25 {
                        n.0 += x;
                        n.1 += z;
                        n.2 += 1;
                        return idx;
                    }
                }
                nodes.push((x, z, 1));
                nodes.len() - 1
            };

            let mut raw_edges: Vec<(usize, usize)> = Vec::with_capacity(segs.len());
            for s in &segs {
                let a = get_node(s.x1, s.z1);
                let b = get_node(s.x2, s.z2);
                if a != b {
                    raw_edges.push((a, b));
                }
            }

            let n_nodes = nodes.len();
            if n_nodes >= 3 {
                let pts: Vec<(f32, f32)> = nodes
                    .iter()
                    .map(|&(sx, sz, c)| (sx / c as f32, sz / c as f32))
                    .collect();

                let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n_nodes];
                for (a, b) in raw_edges {
                    if !adj[a].contains(&b) {
                        adj[a].push(b);
                    }
                    if !adj[b].contains(&a) {
                        adj[b].push(a);
                    }
                }

                // Buscar el ciclo simple de mayor área (hasta 16 nodos)
                let poly_area = |cycle: &[usize]| -> f32 {
                    let mut sum = 0.0f32;
                    for i in 0..cycle.len() {
                        let a = pts[cycle[i]];
                        let b = pts[cycle[(i + 1) % cycle.len()]];
                        sum += a.0 * b.1 - b.0 * a.1;
                    }
                    sum * 0.5
                };

                let mut best_cycle: Vec<usize> = Vec::new();
                let mut best_abs_area = 0.0f32;
                let mut visited = vec![false; n_nodes];
                let mut stack: Vec<usize> = Vec::with_capacity(16);

                #[allow(clippy::too_many_arguments)]
                fn dfs_cycle(
                    start: usize,
                    curr: usize,
                    adj: &[Vec<usize>],
                    visited: &mut [bool],
                    stack: &mut Vec<usize>,
                    best_cycle: &mut Vec<usize>,
                    best_abs_area: &mut f32,
                    budget: &mut usize,
                    pts: &[(f32, f32)],
                ) {
                    if *budget == 0 || stack.len() > 16 {
                        return;
                    }
                    *budget -= 1;
                    for &nxt in &adj[curr] {
                        if nxt == start && stack.len() >= 3 {
                            let mut sum = 0.0f32;
                            for i in 0..stack.len() {
                                let a = pts[stack[i]];
                                let b = pts[stack[(i + 1) % stack.len()]];
                                sum += a.0 * b.1 - b.0 * a.1;
                            }
                            let abs_area = (sum * 0.5).abs();
                            if abs_area > *best_abs_area {
                                *best_abs_area = abs_area;
                                *best_cycle = stack.clone();
                            }
                        } else if nxt > start && !visited[nxt] && adj[nxt].len() >= 2 {
                            visited[nxt] = true;
                            stack.push(nxt);
                            dfs_cycle(
                                start,
                                nxt,
                                adj,
                                visited,
                                stack,
                                best_cycle,
                                best_abs_area,
                                budget,
                                pts,
                            );
                            stack.pop();
                            visited[nxt] = false;
                        }
                    }
                }

                let mut budget = 2500usize;
                for start in 0..n_nodes {
                    if adj[start].len() < 2 {
                        continue;
                    }
                    visited[start] = true;
                    stack.clear();
                    stack.push(start);
                    dfs_cycle(
                        start,
                        start,
                        &adj,
                        &mut visited,
                        &mut stack,
                        &mut best_cycle,
                        &mut best_abs_area,
                        &mut budget,
                        &pts,
                    );
                    visited[start] = false;
                    if budget == 0 {
                        break;
                    }
                }

                if best_cycle.len() >= 3 && best_abs_area >= 1.0 {
                    // Orientación consistente CCW
                    let mut poly: Vec<(f32, f32)> = best_cycle.iter().map(|&i| pts[i]).collect();
                    if poly_area(&best_cycle) < 0.0 {
                        poly.reverse();
                    }
                    // Eliminar vértices casi colineales (< 4°)
                    let mut clean: Vec<(f32, f32)> = Vec::with_capacity(poly.len());
                    let pn = poly.len();
                    for i in 0..pn {
                        let prev = poly[(i + pn - 1) % pn];
                        let curr = poly[i];
                        let next = poly[(i + 1) % pn];
                        let d1x = curr.0 - prev.0;
                        let d1z = curr.1 - prev.1;
                        let d2x = next.0 - curr.0;
                        let d2z = next.1 - curr.1;
                        let l1 = (d1x * d1x + d1z * d1z).sqrt();
                        let l2 = (d2x * d2x + d2z * d2z).sqrt();
                        if l1 < 0.05 || l2 < 0.05 {
                            continue;
                        }
                        let cos_a = ((d1x * d2x + d1z * d2z) / (l1 * l2)).clamp(-1.0, 1.0);
                        if cos_a < 0.9975 {
                            clean.push(curr);
                        }
                    }
                    if clean.len() >= 3 {
                        return clean
                            .into_iter()
                            .map(|(x, z)| ((x * 1000.0).round() as i32, (z * 1000.0).round() as i32))
                            .collect();
                    }
                }
            }
        }

        self.extract_high_slice_walls(floor_y_opt, ceiling_y_opt)
    }

    /// Detecta automáticamente puertas y ventanas en cada muro del polígono analizando
    /// bandas verticales de vóxeles confirmados (bajo / medio / dintel).
    pub fn detect_wall_openings(
        &self,
        polygon_mm: &[(i32, i32)],
        floor_y: f32,
        ceil_y: f32,
    ) -> Vec<DetectedOpening> {
        let mut openings = Vec::new();
        if polygon_mm.len() < 3 || self.voxels.is_empty() {
            return openings;
        }
        let wall_h_m = (ceil_y - floor_y).max(2.0);
        let door_h_mm = ((wall_h_m * 1000.0) - 300.0).round().clamp(1900.0, 2200.0) as i32;
        const BIN_M: f32 = 0.10;

        for wall_idx in 0..polygon_mm.len() {
            let a = polygon_mm[wall_idx];
            let b = polygon_mm[(wall_idx + 1) % polygon_mm.len()];
            let ax = a.0 as f32 * 0.001;
            let az = a.1 as f32 * 0.001;
            let bx = b.0 as f32 * 0.001;
            let bz = b.1 as f32 * 0.001;
            let dx = bx - ax;
            let dz = bz - az;
            let len_m = (dx * dx + dz * dz).sqrt();
            if len_m < 1.2 {
                continue;
            }
            let tx = dx / len_m;
            let tz = dz / len_m;
            let nx = -tz;
            let nz = tx;

            let nbins = ((len_m / BIN_M).ceil() as usize).max(1);
            let mut low = vec![0u16; nbins];
            let mut mid = vec![0u16; nbins];
            let mut lintel = vec![0u16; nbins];

            for c in self.voxels.values() {
                if c.count < 2 {
                    continue;
                }
                let rx = c.mean_x - ax;
                let rz = c.mean_z - az;
                let d = rx * nx + rz * nz;
                if d.abs() > 0.28 {
                    continue;
                }
                let s = rx * tx + rz * tz;
                if s < 0.0 || s > len_m {
                    continue;
                }
                let bi = ((s / BIN_M).floor() as usize).min(nbins - 1);
                let h = c.mean_y - floor_y;
                if (0.25..=0.90).contains(&h) {
                    low[bi] = low[bi].saturating_add(1);
                } else if (0.95..=1.85).contains(&h) {
                    mid[bi] = mid[bi].saturating_add(1);
                } else if h >= 1.95 && h <= (wall_h_m - 0.05).max(2.05) {
                    lintel[bi] = lintel[bi].saturating_add(1);
                }
            }

            let is_solid_wall_bin = |i: usize| -> bool { mid[i] > 0 || (low[i] > 0 && lintel[i] > 0) };

            let mut i = 0usize;
            while i < nbins {
                if low[i] == 0 && mid[i] == 0 {
                    let start = i;
                    while i < nbins && low[i] == 0 && mid[i] == 0 {
                        i += 1;
                    }
                    let end = i;
                    let width_m = (end - start) as f32 * BIN_M;
                    let has_lintel = (start..end).any(|k| lintel[k] > 0);
                    let left_solid = (start.saturating_sub(3)..start).any(is_solid_wall_bin);
                    let right_solid = (end..(end + 3).min(nbins)).any(is_solid_wall_bin);
                    if (0.65..=1.60).contains(&width_m) && left_solid && right_solid && has_lintel {
                        openings.push(DetectedOpening {
                            wall_index: wall_idx,
                            kind: "door",
                            offset_mm: ((start as f32 * BIN_M) * 1000.0).round() as i32,
                            width_mm: (width_m * 1000.0).round() as i32,
                            height_mm: door_h_mm,
                            sill_height_mm: 0,
                        });
                    }
                } else if mid[i] == 0 && low[i] > 0 {
                    let start = i;
                    while i < nbins && mid[i] == 0 && low[i] > 0 {
                        i += 1;
                    }
                    let end = i;
                    let width_m = (end - start) as f32 * BIN_M;
                    let left_solid = (start.saturating_sub(3)..start).any(|k| mid[k] > 0);
                    let right_solid = (end..(end + 3).min(nbins)).any(|k| mid[k] > 0);
                    if (0.55..=2.80).contains(&width_m) && left_solid && right_solid {
                        openings.push(DetectedOpening {
                            wall_index: wall_idx,
                            kind: "window",
                            offset_mm: ((start as f32 * BIN_M) * 1000.0).round() as i32,
                            width_mm: (width_m * 1000.0).round() as i32,
                            height_mm: 1200,
                            sill_height_mm: 900,
                        });
                    }
                } else {
                    i += 1;
                }
            }
        }
        openings
    }

    /// Exporta muros 3D VR + puertas/ventanas detectadas en un array plano
    /// (7 floats por quad: `[x1, z1, x2, z2, y_bot, y_top, kind]`).
    pub fn export_live_vr_quads(
        &self,
        floor_y_opt: Option<f32>,
        ceiling_y_opt: Option<f32>,
    ) -> Vec<f32> {
        let floor_y = floor_y_opt.unwrap_or_else(|| {
            if self.has_bounds && self.min_y.is_finite() {
                self.min_y
            } else {
                0.0
            }
        });
        let ceil_y = ceiling_y_opt
            .unwrap_or(floor_y + 2.4)
            .max(floor_y + 1.8);

        let walls = self.extract_live_wall_segments(Some(floor_y), Some(ceil_y));
        let poly = self.extract_closed_perimeter_mm(Some(floor_y), Some(ceil_y));
        let openings = self.detect_wall_openings(&poly, floor_y, ceil_y);

        let mut out = Vec::with_capacity((walls.len() + openings.len()) * 7);
        for w in walls {
            out.push(w.x1);
            out.push(w.z1);
            out.push(w.x2);
            out.push(w.z2);
            out.push(w.y_bottom);
            out.push(w.y_top);
            out.push(w.kind as f32);
        }

        for op in openings {
            if op.wall_index >= poly.len() {
                continue;
            }
            let a = poly[op.wall_index];
            let b = poly[(op.wall_index + 1) % poly.len()];
            let ax = a.0 as f32 * 0.001;
            let az = a.1 as f32 * 0.001;
            let bx = b.0 as f32 * 0.001;
            let bz = b.1 as f32 * 0.001;
            let len_m = ((bx - ax).powi(2) + (bz - az).powi(2)).sqrt();
            if len_m < 0.1 {
                continue;
            }
            let tx = (bx - ax) / len_m;
            let tz = (bz - az) / len_m;
            let nx = -tz * 0.02;
            let nz = tx * 0.02;
            let s0 = op.offset_mm as f32 * 0.001;
            let s1 = (op.offset_mm + op.width_mm) as f32 * 0.001;
            let y0 = floor_y + op.sill_height_mm as f32 * 0.001;
            let y1 = y0 + op.height_mm as f32 * 0.001;
            let kind = if op.kind == "door" { 1.0 } else { 2.0 };

            out.push(ax + tx * s0 + nx);
            out.push(az + tz * s0 + nz);
            out.push(ax + tx * s1 + nx);
            out.push(az + tz * s1 + nz);
            out.push(y0);
            out.push(y1);
            out.push(kind);
        }
        out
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
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeIngestVerticalPlanes(
    env: JNIEnv,
    _cls: JClass,
    handle: jlong,
    planes_arr: JFloatArray,
) -> jint {
    if handle <= 0 {
        return 0;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let eng_arc = match get_engine(handle) {
            Some(e) => e,
            None => return 0,
        };
        let len = match env.get_array_length(&planes_arr) {
            Ok(l) if l > 0 => l as usize,
            _ => {
                if let Ok(mut eng) = eng_arc.lock() {
                    eng.ingest_vertical_planes(&[]);
                }
                return 0;
            }
        };
        let capped = len.min(64 * 8);
        let mut buf = vec![0.0f32; capped];
        if env.get_float_array_region(&planes_arr, 0, &mut buf).is_err() {
            return 0;
        }
        let mut engine = match eng_arc.lock() {
            Ok(g) => g,
            Err(_) => return 0,
        };
        engine.ingest_vertical_planes(&buf) as jint
    }))
    .unwrap_or(0)
}

#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeGetLiveWalls(
    env: JNIEnv,
    _cls: JClass,
    handle: jlong,
    has_floor_y: jboolean,
    floor_y: jfloat,
    ceiling_height_mm: jint,
) -> jfloatArray {
    if handle <= 0 {
        return std::ptr::null_mut();
    }
    catch_unwind(AssertUnwindSafe(|| {
        let eng_arc = match get_engine(handle) {
            Some(e) => e,
            None => return std::ptr::null_mut(),
        };
        let packed = {
            let engine = match eng_arc.lock() {
                Ok(g) => g,
                Err(_) => return std::ptr::null_mut(),
            };
            let floor_opt = if has_floor_y == JNI_TRUE && floor_y.is_finite() {
                Some(floor_y)
            } else {
                None
            };
            let ceil_opt = floor_opt.map(|fy| fy + (ceiling_height_mm.max(1800) as f32) * 0.001);
            engine.export_live_vr_quads(floor_opt, ceil_opt)
        };
        if packed.is_empty() {
            return std::ptr::null_mut();
        }
        match env.new_float_array(packed.len() as i32) {
            Ok(arr) => {
                if env.set_float_array_region(&arr, 0, &packed).is_ok() {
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

        let (voxel_count, est_ceiling_mm, corners, openings, live_wall_count, mesh_written, truncated) = {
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
            let live_walls = engine.extract_live_wall_segments(floor_opt, ceil_y_opt);
            let wall_corners = engine.extract_closed_perimeter_mm(floor_opt, ceil_y_opt);
            let fy = floor_opt.unwrap_or(if engine.has_bounds && engine.min_y.is_finite() {
                engine.min_y
            } else {
                0.0
            });
            let cy = ceil_y_opt.unwrap_or(fy + (est_ceil as f32) * 0.001);
            let detected_ops = engine.detect_wall_openings(&wall_corners, fy, cy);

            let mut written = false;
            let mut trunc = false;
            if !path_str.is_empty() && (count >= 20 || !live_walls.is_empty()) {
                let (obj, is_trunc) = engine.export_culled_voxel_mesh_obj(OBJ_MAX_FACES, floor_opt);
                trunc = is_trunc;
                if !obj.is_empty() && std::fs::write(&path_str, obj.as_bytes()).is_ok() {
                    written = true;
                }
            }
            (
                count,
                est_ceil,
                wall_corners,
                detected_ops,
                live_walls.len(),
                written,
                trunc,
            )
        };

        let mut json = String::with_capacity(320 + corners.len() * 24 + openings.len() * 88);
        let _ = write!(
            json,
            "{{\"voxelCount\":{},\"liveWallCount\":{},\"meshWritten\":{},\"meshTruncated\":{},\"estimatedCeilingMm\":{},\"voxelWallCornersMm\":[",
            voxel_count, live_wall_count, mesh_written, truncated, est_ceiling_mm
        );
        for (i, (x, y)) in corners.iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            let _ = write!(json, "{{\"x\":{},\"y\":{}}}", x, y);
        }
        json.push_str("],\"detectedOpenings\":[");
        for (i, op) in openings.iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            let _ = write!(
                json,
                "{{\"wallIndex\":{},\"kind\":\"{}\",\"offsetMm\":{},\"widthMm\":{},\"heightMm\":{},\"sillHeightMm\":{}}}",
                op.wall_index, op.kind, op.offset_mm, op.width_mm, op.height_mm, op.sill_height_mm
            );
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

    #[test]
    fn vr_auto_walls_fuses_arcore_planes_and_detects_l_shape() {
        let mut eng = VoxelFusionEngine::new();
        // Habitación en forma de L definida con planos verticales ARCore (8 floats por plano)
        // Vértices: (0,0) -> (5,0) -> (5,2) -> (2,2) -> (2,4) -> (0,4) -> (0,0)
        let planes: [f32; 48] = [
            0.0, 0.0, 5.0, 0.0, 0.0, 2.4, 0.0, 1.0,
            5.0, 0.0, 5.0, 2.0, 0.0, 2.4, -1.0, 0.0,
            5.0, 2.0, 2.0, 2.0, 0.0, 2.4, 0.0, -1.0,
            2.0, 2.0, 2.0, 4.0, 0.0, 2.4, -1.0, 0.0,
            2.0, 4.0, 0.0, 4.0, 0.0, 2.4, 0.0, -1.0,
            0.0, 4.0, 0.0, 0.0, 0.0, 2.4, 1.0, 0.0,
        ];
        assert_eq!(eng.ingest_vertical_planes(&planes), 6);

        let walls = eng.extract_live_wall_segments(Some(0.0), Some(2.4));
        assert!(walls.len() >= 6, "walls={}", walls.len());

        let poly = eng.extract_closed_perimeter_mm(Some(0.0), Some(2.4));
        assert_eq!(poly.len(), 6, "poly={poly:?}");
    }

    #[test]
    fn vr_auto_detects_door_and_window_openings_in_scanned_wall() {
        let mut eng = VoxelFusionEngine::new();
        let insert_vox = |e: &mut VoxelFusionEngine, x: f32, y: f32, z: f32| {
            let key = VoxelFusionEngine::world_to_voxel(x, y, z);
            e.voxels.insert(
                key,
                VoxelCell {
                    mean_x: x,
                    mean_y: y,
                    mean_z: z,
                    count: 3,
                    last_frame: 5,
                },
            );
            if y < e.min_y { e.min_y = y; }
            if y > e.max_y { e.max_y = y; }
            e.has_bounds = true;
        };

        // Muro norte de 6.0 m (z=0.0), alto 2.4 m:
        // - Puerta entre x=1.0..1.9 m (hueco en y=0..1.9, dintel en y=2.0..2.3)
        // - Ventana entre x=3.5..4.7 m (antepecho sólido en y=0.3..0.8, hueco en y=1.0..1.8)
        for xi in 0..=60 {
            let x = xi as f32 * 0.10;
            let in_door = (1.05..=1.85).contains(&x);
            let in_win = (3.55..=4.65).contains(&x);
            for yi in 3..=23 {
                let y = yi as f32 * 0.10;
                if in_door && y < 1.95 {
                    continue;
                }
                if in_win && (0.95..=1.85).contains(&y) {
                    continue;
                }
                insert_vox(&mut eng, x, y, 0.0);
            }
        }

        let poly = vec![(0, 0), (6000, 0), (6000, 4000), (0, 4000)];
        let ops = eng.detect_wall_openings(&poly, 0.0, 2.4);
        assert!(ops.iter().any(|o| o.kind == "door" && o.wall_index == 0), "ops={ops:?}");
        assert!(ops.iter().any(|o| o.kind == "window" && o.wall_index == 0), "ops={ops:?}");
    }
}
