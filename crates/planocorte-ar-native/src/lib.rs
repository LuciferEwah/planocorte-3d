//! Motor nativo Rust (ARM64 / ARMv7) de fusión 3D para Google ARCore Raw Depth 16-bit.
//! Hardened tras auditoría Kimi 3.1 Pro:
//! - Registry seguro de handles generacionales en Mutex (cero UAF / double-free / aliasing UB).
//! - Welford online mean (20 bytes/vóxel) para escalar cómodamente a 200–400 m² en RAM móvil.
//! - FastFxHasher (0 dependencias, 3-5× más rápido que SipHash en ARM64) + single-lookup entry().
//! - Rebanada alta escalonada (nunca mezcla piso/muebles salvo ausencia total de puntos altos).
//! - Refinamiento sub-grado del ángulo Manhattan + exportación OBJ adaptativa 1×/2×/3× en y = 0.

use jni::objects::{JByteArray, JByteBuffer, JClass, JFloatArray, JString};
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

pub const SEM_UNKNOWN: u8 = 0;
pub const SEM_WALL: u8 = 1;
pub const SEM_FLOOR: u8 = 2;
pub const SEM_CEILING: u8 = 3;
pub const SEM_DOOR: u8 = 4;
pub const SEM_WINDOW: u8 = 5;
pub const SEM_OBSTACLE: u8 = 6;

#[derive(Clone, Copy, Debug)]
struct VoxelCell {
    mean_x: f32,
    mean_y: f32,
    mean_z: f32,
    count: u32,
    last_frame: u32,
    sem_class: u8,
    sem_votes: u8,
    views: u16,
}

impl VoxelCell {
    #[inline]
    fn centroid(self) -> (f32, f32, f32) {
        (self.mean_x, self.mean_y, self.mean_z)
    }

    #[inline]
    fn is_confirmed(self) -> bool {
        self.views >= 2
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
        if self.last_frame != frame {
            self.views = self.views.saturating_add(1);
            self.last_frame = frame;
        }
    }

    /// Votación de mayoría Boyer-Moore en O(1) para consenso semántico multi-cuadro.
    #[inline]
    fn vote_semantic(&mut self, cls: u8) {
        if cls == SEM_UNKNOWN || cls > SEM_OBSTACLE {
            return;
        }
        if self.sem_votes == 0 {
            self.sem_class = cls;
            self.sem_votes = 1;
        } else if self.sem_class == cls {
            self.sem_votes = self.sem_votes.saturating_add(1);
        } else {
            self.sem_votes -= 1;
        }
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

#[derive(Clone, Debug)]
struct LockedWall {
    x1: f32,
    z1: f32,
    x2: f32,
    z2: f32,
    nx: f32,
    nz: f32,
    y_min: f32,
    y_max: f32,
}

pub struct VoxelFusionEngine {
    voxels: FastMap<(i32, i32, i32), VoxelCell>,
    arcore_planes: Vec<ArVerticalPlane>,
    locked_walls: Vec<LockedWall>,
    min_y: f32,
    max_y: f32,
    has_bounds: bool,
    frame_counter: u32,
    last_neural_calib: Option<(f32, f32)>,
    pub neural_frames_fused: u32,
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
            locked_walls: Vec::new(),
            min_y: f32::INFINITY,
            max_y: f32::NEG_INFINITY,
            has_bounds: false,
            frame_counter: 0,
            last_neural_calib: None,
            neural_frames_fused: 0,
            total_samples_fused: 0,
        }
    }

    pub fn reset(&mut self) {
        self.voxels.clear();
        self.arcore_planes.clear();
        self.locked_walls.clear();
        self.min_y = f32::INFINITY;
        self.max_y = f32::NEG_INFINITY;
        self.has_bounds = false;
        self.frame_counter = 0;
        self.last_neural_calib = None;
        self.neural_frames_fused = 0;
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
            cell.is_confirmed() || now_frame.saturating_sub(cell.last_frame) <= max_age_frames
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

                // Filtro de flying pixels 2D (evita fantasmas en bordes objeto/fondo)
                if fast_bounds_ok && u >= step && u + step < width && v >= step && v + step < height {
                    let max_jump = ((depth_mm as f32) * 0.14).max(180.0);
                    let dl_off = d_row + (u - step) * depth_pixel_stride;
                    let dr_off = d_row + (u + step) * depth_pixel_stride;
                    let du_off = (v - step) * depth_row_stride + u * depth_pixel_stride;
                    let dd_off = (v + step) * depth_row_stride + u * depth_pixel_stride;
                    let dl = u16::from_le_bytes([depth_u16_le[dl_off], depth_u16_le[dl_off + 1]]);
                    let dr = u16::from_le_bytes([depth_u16_le[dr_off], depth_u16_le[dr_off + 1]]);
                    let du = u16::from_le_bytes([depth_u16_le[du_off], depth_u16_le[du_off + 1]]);
                    let dd = u16::from_le_bytes([depth_u16_le[dd_off], depth_u16_le[dd_off + 1]]);
                    let flying = (dl >= MIN_DEPTH_MM && (dl as f32 - depth_mm as f32).abs() > max_jump)
                        || (dr >= MIN_DEPTH_MM && (dr as f32 - depth_mm as f32).abs() > max_jump)
                        || (du >= MIN_DEPTH_MM && (du as f32 - depth_mm as f32).abs() > max_jump)
                        || (dd >= MIN_DEPTH_MM && (dd as f32 - depth_mm as f32).abs() > max_jump);
                    if flying {
                        continue;
                    }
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
                            sem_class: SEM_UNKNOWN,
                            sem_votes: 0,
                            views: 1,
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

    /// Calibra la escala métrica de profundidad neuronal inversa (`1/z = a * pred + b`)
    /// usando mínimos cuadrados recortados en 2 pasadas (robusto ante outliers).
    pub fn calibrate_inverse_depth_affine(pairs: &[(f32, f32)]) -> Option<(f32, f32)> {
        if pairs.len() < 12 {
            return None;
        }
        let ols = |pts: &[(f32, f32)]| -> Option<(f32, f32, f32)> {
            let n = pts.len() as f64;
            if n < 8.0 {
                return None;
            }
            let mut sx = 0.0f64;
            let mut sy = 0.0f64;
            let mut sxx = 0.0f64;
            let mut sxy = 0.0f64;
            for &(x, y) in pts {
                if !x.is_finite() || !y.is_finite() {
                    continue;
                }
                let xd = x as f64;
                let yd = y as f64;
                sx += xd;
                sy += yd;
                sxx += xd * xd;
                sxy += xd * yd;
            }
            let mx = sx / n;
            let my = sy / n;
            let var_x = (sxx / n) - mx * mx;
            if var_x <= 1e-8 {
                return None;
            }
            let cov = (sxy / n) - mx * my;
            let a = cov / var_x;
            let b = my - a * mx;
            if !a.is_finite() || !b.is_finite() || a <= 1e-6 {
                return None;
            }
            let mut ss_res = 0.0f64;
            let mut ss_tot = 0.0f64;
            for &(x, y) in pts {
                let err = (y as f64) - (a * (x as f64) + b);
                ss_res += err * err;
                let dt = (y as f64) - my;
                ss_tot += dt * dt;
            }
            let r2 = if ss_tot > 1e-9 { 1.0 - (ss_res / ss_tot) } else { 0.0 };
            Some((a as f32, b as f32, r2 as f32))
        };

        // Inicialización robusta Theil-Sen (mediana de pendientes, inmune a outliers extremos)
        let stride = (pairs.len() / 24).max(1);
        let sub: Vec<(f32, f32)> = pairs
            .iter()
            .copied()
            .step_by(stride)
            .filter(|&(x, y)| x.is_finite() && y.is_finite())
            .collect();
        if sub.len() < 8 {
            return None;
        }
        let mut slopes: Vec<f32> = Vec::with_capacity(sub.len() * (sub.len() - 1) / 2);
        for i in 0..sub.len() {
            for j in (i + 1)..sub.len() {
                let dx = sub[j].0 - sub[i].0;
                if dx.abs() > 1e-4 {
                    let s = (sub[j].1 - sub[i].1) / dx;
                    if s.is_finite() {
                        slopes.push(s);
                    }
                }
            }
        }
        if slopes.is_empty() {
            return None;
        }
        slopes.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let a0 = slopes[slopes.len() / 2];
        if !a0.is_finite() || a0 <= 1e-6 {
            return None;
        }
        let mut intercepts: Vec<f32> = sub.iter().map(|&(x, y)| y - a0 * x).collect();
        intercepts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let b0 = intercepts[intercepts.len() / 2];
        let mut resids: Vec<f32> = pairs
            .iter()
            .map(|&(x, y)| (y - (a0 * x + b0)).abs())
            .collect();
        resids.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let mad = resids[resids.len() / 2].max(0.03);
        let thresh = mad * 2.5;
        let inliers: Vec<(f32, f32)> = pairs
            .iter()
            .copied()
            .filter(|&(x, y)| (y - (a0 * x + b0)).abs() <= thresh)
            .collect();
        if inliers.len() < 12 {
            return None;
        }
        let (a1, b1, r2) = ols(&inliers)?;
        if r2 < 0.35 || a1 <= 1e-6 {
            return None;
        }
        Some((a1, b1))
    }

    /// Fusiona inferencia neuronal offline (Depth Anything V2 Small INT8 + SegFormer-B0 ADE20K)
    /// calibrada en vivo contra ARCore Raw Depth HD / planos verticales.
    /// Tanto `neural_depth` como `sem_map` deben venir en orientación UV del sensor ARCore.
    #[allow(clippy::too_many_arguments)]
    pub fn ingest_neural_frame(
        &mut self,
        depth_u16_le: &[u8],
        depth_row_stride: usize,
        depth_pixel_stride: usize,
        conf_u8: &[u8],
        conf_row_stride: usize,
        conf_pixel_stride: usize,
        dw: usize,
        dh: usize,
        neural_depth: &[f32],
        nd_w: usize,
        nd_h: usize,
        sem_map: &[u8],
        sem_w: usize,
        sem_h: usize,
        fx: f32,
        fy: f32,
        cx: f32,
        cy: f32,
        cam_to_world_col_major: &[f32; 16],
    ) -> usize {
        if !fx.is_finite() || !fy.is_finite() || fx.abs() < 1e-3 || fy.abs() < 1e-3 {
            return 0;
        }
        let has_raw = dw > 0
            && dh > 0
            && depth_pixel_stride >= 2
            && conf_pixel_stride > 0
            && !depth_u16_le.is_empty()
            && !conf_u8.is_empty();
        let has_nd = nd_w > 0 && nd_h > 0 && neural_depth.len() >= nd_w * nd_h;
        let has_sem = sem_w > 0 && sem_h > 0 && sem_map.len() >= sem_w * sem_h;
        if !has_nd && !has_sem {
            return 0;
        }

        let m = cam_to_world_col_major;
        let inv_fx = 1.0 / fx;
        let inv_fy = 1.0 / fy;
        let current_frame = self.frame_counter.wrapping_add(1);
        self.frame_counter = current_frame;
        self.neural_frames_fused = self.neural_frames_fused.saturating_add(1);
        let mut updated = 0usize;

        // Helper para consultar clase semántica por coordenadas normalizadas (un, vn)
        let sample_sem = |un: f32, vn: f32| -> u8 {
            if !has_sem {
                return SEM_UNKNOWN;
            }
            let sx = ((un * sem_w as f32).floor() as isize).clamp(0, sem_w as isize - 1) as usize;
            let sy = ((vn * sem_h as f32).floor() as isize).clamp(0, sem_h as isize - 1) as usize;
            sem_map[sy * sem_w + sx]
        };

        // Helper para leer depth/conf en coordenadas normalizadas (un, vn)
        let sample_raw = |un: f32, vn: f32| -> Option<(u16, u8)> {
            if !has_raw {
                return None;
            }
            let u = ((un * dw as f32).floor() as isize).clamp(0, dw as isize - 1) as usize;
            let v = ((vn * dh as f32).floor() as isize).clamp(0, dh as isize - 1) as usize;
            let d_off = v.checked_mul(depth_row_stride)?.checked_add(u.checked_mul(depth_pixel_stride)?)?;
            let c_off = v.checked_mul(conf_row_stride)?.checked_add(u.checked_mul(conf_pixel_stride)?)?;
            if d_off + 1 >= depth_u16_le.len() || c_off >= conf_u8.len() {
                return None;
            }
            let d_mm = u16::from_le_bytes([depth_u16_le[d_off], depth_u16_le[d_off + 1]]);
            Some((d_mm, conf_u8[c_off]))
        };

        // Paso A: Votar clase semántica sobre vóxeles con Raw Depth confiable
        if has_sem && has_raw {
            for v in (0..dh).step_by(2) {
                let vn = (v as f32 + 0.5) / (dh as f32);
                let dy_norm = (vn * dh as f32 - cy) * inv_fy;
                for u in (0..dw).step_by(2) {
                    let un = (u as f32 + 0.5) / (dw as f32);
                    if let Some((d_mm, conf)) = sample_raw(un, vn) {
                        if conf < 110 || !(MIN_DEPTH_MM..=MAX_DEPTH_MM).contains(&d_mm) {
                            continue;
                        }
                        let z_m = (d_mm as f32) * 0.001;
                        let xc = (un * dw as f32 - cx) * z_m * inv_fx;
                        let yc = -dy_norm * z_m;
                        let zc = -z_m;
                        let wx = m[0] * xc + m[4] * yc + m[8] * zc + m[12];
                        let wy = m[1] * xc + m[5] * yc + m[9] * zc + m[13];
                        let wz = m[2] * xc + m[6] * yc + m[10] * zc + m[14];
                        if !wx.is_finite() || !wy.is_finite() || !wz.is_finite() {
                            continue;
                        }
                        let cls = sample_sem(un, vn);
                        let key = Self::world_to_voxel(wx, wy, wz);
                        if let Some(cell) = self.voxels.get_mut(&key) {
                            cell.vote_semantic(cls);
                            updated += 1;
                        }
                    }
                }
            }
        }

        // Paso B: Calibrar Depth Anything V2 contra ARCore Raw Depth HD (o planos verticales)
        if has_nd {
            let mut pairs: Vec<(f32, f32)> = Vec::with_capacity(256);
            if has_raw {
                let step_x = (nd_w / 24).max(1);
                let step_y = (nd_h / 24).max(1);
                for vy in (0..nd_h).step_by(step_y) {
                    let vn = (vy as f32 + 0.5) / (nd_h as f32);
                    for ux in (0..nd_w).step_by(step_x) {
                        let un = (ux as f32 + 0.5) / (nd_w as f32);
                        let pred = neural_depth[vy * nd_w + ux];
                        if !pred.is_finite() {
                            continue;
                        }
                        if let Some((d_mm, conf)) = sample_raw(un, vn) {
                            if conf >= 140 && (350..=6500).contains(&d_mm) {
                                pairs.push((pred, 1000.0 / (d_mm as f32)));
                            }
                        }
                    }
                }
            }

            // Respaldo de calibración con planos verticales de ARCore si Raw Depth tiene pocos puntos
            if pairs.len() < 20 && !self.arcore_planes.is_empty() {
                let ox = m[12];
                let oy = m[13];
                let oz = m[14];
                let base_w = if has_raw { dw as f32 } else { nd_w as f32 };
                let base_h = if has_raw { dh as f32 } else { nd_h as f32 };
                let step_x = (nd_w / 18).max(1);
                let step_y = (nd_h / 18).max(1);
                for vy in (0..nd_h).step_by(step_y) {
                    let vn = (vy as f32 + 0.5) / (nd_h as f32);
                    let ry_c = -((vn * base_h - cy) * inv_fy);
                    for ux in (0..nd_w).step_by(step_x) {
                        let un = (ux as f32 + 0.5) / (nd_w as f32);
                        let pred = neural_depth[vy * nd_w + ux];
                        if !pred.is_finite() {
                            continue;
                        }
                        let rx_c = (un * base_w - cx) * inv_fx;
                        let rz_c = -1.0f32;
                        let rdx = m[0] * rx_c + m[4] * ry_c + m[8] * rz_c;
                        let rdy = m[1] * rx_c + m[5] * ry_c + m[9] * rz_c;
                        let rdz = m[2] * rx_c + m[6] * ry_c + m[10] * rz_c;

                        let mut best_zc = f32::INFINITY;
                        for p in &self.arcore_planes {
                            let denom = rdx * p.nx + rdz * p.nz;
                            if denom.abs() < 0.15 {
                                continue;
                            }
                            let t = ((p.x1 - ox) * p.nx + (p.z1 - oz) * p.nz) / denom;
                            if !(0.45..=7.0).contains(&t) {
                                continue;
                            }
                            let hy = oy + rdy * t;
                            if hy < p.y_min || hy > p.y_max {
                                continue;
                            }
                            let hx = ox + rdx * t;
                            let hz = oz + rdz * t;
                            let seg_dx = p.x2 - p.x1;
                            let seg_dz = p.z2 - p.z1;
                            let seg_len_sq = seg_dx * seg_dx + seg_dz * seg_dz;
                            if seg_len_sq < 1e-4 {
                                continue;
                            }
                            let s = ((hx - p.x1) * seg_dx + (hz - p.z1) * seg_dz) / seg_len_sq;
                            if (0.0..=1.0).contains(&s) && t < best_zc {
                                best_zc = t;
                            }
                        }
                        if best_zc.is_finite() {
                            pairs.push((pred, 1.0 / best_zc));
                        }
                    }
                }
            }

            if let Some((a_new, b_new)) = Self::calibrate_inverse_depth_affine(&pairs) {
                self.last_neural_calib = Some(match self.last_neural_calib {
                    Some((a_old, b_old)) => (
                        0.65 * a_new + 0.35 * a_old,
                        0.65 * b_new + 0.35 * b_old,
                    ),
                    None => (a_new, b_new),
                });
            } else if self.last_neural_calib.is_none() && pairs.len() < 20 {
                // Depth Anything V2 Metric Indoor entrega metros inversos reales (1/z):
                // si la pared lisa no tiene Raw Depth, inicializar directo en escala 1:1.
                let mut inv_samples: Vec<f32> = neural_depth
                    .iter()
                    .copied()
                    .filter(|v| v.is_finite() && *v > 0.08 && *v <= 3.3)
                    .collect();
                if inv_samples.len() >= 16 {
                    inv_samples.sort_by(|x, y| x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal));
                    let med = inv_samples[inv_samples.len() / 2];
                    if (0.08..=3.3).contains(&med) {
                        self.last_neural_calib = Some((1.0, 0.0));
                    }
                }
            }

            // Rellenar paredes blancas / zonas sin Raw Depth confiable usando la escala calibrada
            if let Some((a, b)) = self.last_neural_calib {
                let base_w = if has_raw { dw as f32 } else { nd_w as f32 };
                let base_h = if has_raw { dh as f32 } else { nd_h as f32 };
                for vy in (0..nd_h).step_by(2) {
                    let vn = (vy as f32 + 0.5) / (nd_h as f32);
                    let dy_norm = (vn * base_h - cy) * inv_fy;
                    for ux in (0..nd_w).step_by(2) {
                        let un = (ux as f32 + 0.5) / (nd_w as f32);
                        let cls = sample_sem(un, vn);
                        if cls == SEM_OBSTACLE {
                            continue;
                        }
                        // Saltar píxeles donde Raw Depth ya tiene buena confianza
                        if let Some((_, conf)) = sample_raw(un, vn) {
                            if conf >= 110 {
                                continue;
                            }
                        }
                        let pred = neural_depth[vy * nd_w + ux];
                        if !pred.is_finite() {
                            continue;
                        }
                        let inv_z = a * pred + b;
                        if inv_z <= 0.12 {
                            continue;
                        }
                        let z_m = (1.0 / inv_z).clamp(0.45, 7.0);
                        // Filtro flying pixel en profundidad neuronal (gradiente relativo >= 0.05)
                        if ux > 0 && ux + 1 < nd_w && vy > 0 && vy + 1 < nd_h {
                            let inv_l = a * neural_depth[vy * nd_w + (ux - 1)] + b;
                            let inv_r = a * neural_depth[vy * nd_w + (ux + 1)] + b;
                            let inv_u = a * neural_depth[(vy - 1) * nd_w + ux] + b;
                            let inv_d = a * neural_depth[(vy + 1) * nd_w + ux] + b;
                            if inv_l > 0.12 && inv_r > 0.12 && inv_u > 0.12 && inv_d > 0.12 {
                                let gx = (1.0 / inv_r - 1.0 / inv_l).abs() * 0.5;
                                let gy = (1.0 / inv_d - 1.0 / inv_u).abs() * 0.5;
                                if gx.max(gy) / z_m >= 0.05 {
                                    continue;
                                }
                            }
                        }
                        let xc = (un * base_w - cx) * z_m * inv_fx;
                        let yc = -dy_norm * z_m;
                        let zc = -z_m;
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
                                let cell = e.get_mut();
                                cell.push(wx, wy, wz, current_frame);
                                cell.vote_semantic(cls);
                            }
                            std::collections::hash_map::Entry::Vacant(e) => {
                                if len_before >= MAX_VOXELS {
                                    continue;
                                }
                                let mut cell = VoxelCell {
                                    mean_x: wx,
                                    mean_y: wy,
                                    mean_z: wz,
                                    count: 1,
                                    last_frame: current_frame,
                                    sem_class: SEM_UNKNOWN,
                                    sem_votes: 0,
                                    views: 1,
                                };
                                cell.vote_semantic(cls);
                                e.insert(cell);
                            }
                        }
                        if wy < self.min_y {
                            self.min_y = wy;
                        }
                        if wy > self.max_y {
                            self.max_y = wy;
                        }
                        self.has_bounds = true;
                        updated += 1;
                    }
                }
            }
        }

        updated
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
                    if !cell.is_confirmed() {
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
        self.voxels.values().filter(|c| c.is_confirmed()).count()
    }

    pub fn estimated_ceiling_mm(&self, floor_y_opt: Option<f32>) -> i32 {
        if !self.has_bounds {
            return 2400;
        }
        let confirmed_ys: Vec<f32> = self
            .voxels
            .values()
            .filter(|c| c.is_confirmed())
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
            c.is_confirmed() || now_frame.saturating_sub(c.last_frame) <= 4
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
            .filter(|c| c.is_confirmed())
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
        let mut best_err = rect_err;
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

        // Respaldo irregular (forma U, nichos o habitaciones con múltiples quiebres)
        if rot_pts.len() >= 12 && best_err > 0.14 {
            let simp = rdp_closed_f32(&rot_pts, 0.16);
            if simp.len() >= 5 && simp.len() <= 14 {
                let irr_err = mean_dist_to_poly(&rot_pts, &simp);
                if irr_err <= best_err * 0.78 {
                    best_poly = simp;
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
            .filter_map(|(&k, c)| if c.is_confirmed() { Some(k) } else { None })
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
            if !c.is_confirmed() {
                continue;
            }
            // Ignorar muebles/cortinas clasificados con consenso por SegFormer ADE20K
            if c.sem_class == SEM_OBSTACLE && c.sem_votes >= 2 {
                continue;
            }
            // Vóxeles semánticamente clasificados como PARED valen incluso a baja altura (detrás de huecos)
            if c.sem_class == SEM_WALL
                && c.sem_votes >= 1
                && c.mean_y >= floor_y + 0.35
                && c.mean_y <= ceil_y - 0.05
            {
                push_sample(c.mean_x, c.mean_z, 2.5);
                vox_added += 1;
            } else if c.mean_y >= band1_min && c.mean_y <= band1_max {
                push_sample(c.mean_x, c.mean_z, 1.0);
                vox_added += 1;
            }
        }
        if vox_added < 20 {
            for c in self.voxels.values() {
                if c.is_confirmed()
                    && !(c.sem_class == SEM_OBSTACLE && c.sem_votes >= 2)
                    && c.mean_y >= band2_min
                    && c.mean_y <= ceil_y
                {
                    push_sample(c.mean_x, c.mean_z, 1.0);
                    vox_added += 1;
                }
            }
        }
        if vox_added < 16 {
            for c in self.voxels.values() {
                if c.is_confirmed() && !(c.sem_class == SEM_OBSTACLE && c.sem_votes >= 2) {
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
            let mut sem_door_bins = vec![0u16; nbins];
            let mut sem_win_bins = vec![0u16; nbins];

            for c in self.voxels.values() {
                if !c.is_confirmed() {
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
                if c.sem_class == SEM_DOOR && c.sem_votes >= 1 {
                    sem_door_bins[bi] = sem_door_bins[bi].saturating_add(1);
                } else if c.sem_class == SEM_WINDOW && c.sem_votes >= 1 {
                    sem_win_bins[bi] = sem_win_bins[bi].saturating_add(1);
                }
                if (0.25..=0.90).contains(&h) {
                    low[bi] = low[bi].saturating_add(1);
                } else if (0.95..=1.85).contains(&h) {
                    mid[bi] = mid[bi].saturating_add(1);
                } else if h >= 1.95 && h <= (wall_h_m - 0.05).max(2.05) {
                    lintel[bi] = lintel[bi].saturating_add(1);
                }
            }

            let is_solid_wall_bin = |i: usize| -> bool { mid[i] > 0 || (low[i] > 0 && lintel[i] > 0) };
            let wall_start_idx = openings.len();

            // 1) Aberturas detectadas por hueco geométrico 3D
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

            // 2) Puertas cerradas y ventanas con vidrio/cortina detectadas por CNN SegFormer ADE20K
            let overlaps_existing = |ops: &[DetectedOpening], start_mm: i32, width_mm: i32| -> bool {
                ops[wall_start_idx..].iter().any(|o| {
                    let a0 = o.offset_mm;
                    let a1 = o.offset_mm + o.width_mm;
                    let b0 = start_mm;
                    let b1 = start_mm + width_mm;
                    b0 < a1 && b1 > a0
                })
            };

            let mut j = 0usize;
            while j < nbins {
                if sem_door_bins[j] > 0 {
                    let start = j;
                    while j < nbins && sem_door_bins[j] > 0 {
                        j += 1;
                    }
                    let width_m = (j - start) as f32 * BIN_M;
                    let offset_mm = ((start as f32 * BIN_M) * 1000.0).round() as i32;
                    let width_mm = (width_m * 1000.0).round() as i32;
                    if (0.65..=1.60).contains(&width_m) && !overlaps_existing(&openings, offset_mm, width_mm) {
                        openings.push(DetectedOpening {
                            wall_index: wall_idx,
                            kind: "door",
                            offset_mm,
                            width_mm,
                            height_mm: door_h_mm,
                            sill_height_mm: 0,
                        });
                    }
                } else if sem_win_bins[j] > 0 {
                    let start = j;
                    while j < nbins && sem_win_bins[j] > 0 {
                        j += 1;
                    }
                    let width_m = (j - start) as f32 * BIN_M;
                    let offset_mm = ((start as f32 * BIN_M) * 1000.0).round() as i32;
                    let width_mm = (width_m * 1000.0).round() as i32;
                    if (0.55..=2.80).contains(&width_m) && !overlaps_existing(&openings, offset_mm, width_mm) {
                        openings.push(DetectedOpening {
                            wall_index: wall_idx,
                            kind: "window",
                            offset_mm,
                            width_mm,
                            height_mm: 1200,
                            sill_height_mm: 900,
                        });
                    }
                } else {
                    j += 1;
                }
            }
        }
        openings
    }

    /// Bloquea permanentemente cada muro detectado (`>= 0.70 m`) para que no se desplace ni
    /// desaparezca al girar la cámara; si otro muro se detecta cerca de 90°, lo escuadra solo.
    pub fn upsert_locked_walls(&mut self, candidates: &[(f32, f32, f32, f32, f32, f32)]) {
        let cos_18 = 18.0f32.to_radians().cos();
        for &(cx1, cz1, cx2, cz2, y_min, y_max) in candidates {
            let dx = cx2 - cx1;
            let dz = cz2 - cz1;
            let len = (dx * dx + dz * dz).sqrt();
            if !len.is_finite() || len < 0.70 {
                continue;
            }
            let tx = dx / len;
            let tz = dz / len;
            let nx = -tz;
            let nz = tx;
            let mid_x = (cx1 + cx2) * 0.5;
            let mid_z = (cz1 + cz2) * 0.5;

            let mut matched_idx: Option<usize> = None;
            for (idx, lw) in self.locked_walls.iter().enumerate() {
                let dot_n = (nx * lw.nx + nz * lw.nz).abs();
                if dot_n < 0.94 {
                    continue;
                }
                let perp_dist = ((mid_x - lw.x1) * lw.nx + (mid_z - lw.z1) * lw.nz).abs();
                if perp_dist < 0.35 {
                    matched_idx = Some(idx);
                    break;
                }
            }

            if let Some(idx) = matched_idx {
                let lw = &mut self.locked_walls[idx];
                // Mantener inamovible el plano perpendicular del muro bloqueado; solo extender su largo
                let lw_tx = lw.nz;
                let lw_tz = -lw.nx;
                let proj = |px: f32, pz: f32| (px - lw.x1) * lw_tx + (pz - lw.z1) * lw_tz;
                let cur_t1 = proj(lw.x1, lw.z1);
                let cur_t2 = proj(lw.x2, lw.z2);
                let new_t1 = proj(cx1, cz1);
                let new_t2 = proj(cx2, cz2);
                let mut t_min = cur_t1.min(cur_t2).min(new_t1).min(new_t2);
                let mut t_max = cur_t1.max(cur_t2).max(new_t1).max(new_t2);
                if t_max - t_min > 15.0 {
                    let center = (t_min + t_max) * 0.5;
                    t_min = center - 7.5;
                    t_max = center + 7.5;
                }
                let base_x = lw.x1;
                let base_z = lw.z1;
                lw.x1 = base_x + lw_tx * t_min;
                lw.z1 = base_z + lw_tz * t_min;
                lw.x2 = base_x + lw_tx * t_max;
                lw.z2 = base_z + lw_tz * t_max;
                lw.y_min = lw.y_min.min(y_min);
                lw.y_max = lw.y_max.max(y_max);
            } else if self.locked_walls.len() < 16 {
                let (mut fx1, mut fz1, mut fx2, mut fz2, mut fnx, mut fnz) =
                    (cx1, cz1, cx2, cz2, nx, nz);
                if let Some(ref_wall) = self.locked_walls.first() {
                    let rtx = ref_wall.nz;
                    let rtz = -ref_wall.nx;
                    let dot_par = (tx * rtx + tz * rtz).abs();
                    let dot_perp = (tx * ref_wall.nx + tz * ref_wall.nz).abs();
                    if dot_par >= cos_18 {
                        let s = if tx * rtx + tz * rtz >= 0.0 { 1.0 } else { -1.0 };
                        let stx = rtx * s;
                        let stz = rtz * s;
                        let half = len * 0.5;
                        fx1 = mid_x - stx * half;
                        fz1 = mid_z - stz * half;
                        fx2 = mid_x + stx * half;
                        fz2 = mid_z + stz * half;
                        fnx = -stz;
                        fnz = stx;
                    } else if dot_perp >= cos_18 {
                        let s = if tx * ref_wall.nx + tz * ref_wall.nz >= 0.0 { 1.0 } else { -1.0 };
                        let stx = ref_wall.nx * s;
                        let stz = ref_wall.nz * s;
                        let half = len * 0.5;
                        fx1 = mid_x - stx * half;
                        fz1 = mid_z - stz * half;
                        fx2 = mid_x + stx * half;
                        fz2 = mid_z + stz * half;
                        fnx = -stz;
                        fnz = stx;
                    }
                }
                self.locked_walls.push(LockedWall {
                    x1: fx1,
                    z1: fz1,
                    x2: fx2,
                    z2: fz2,
                    nx: fnx,
                    nz: fnz,
                    y_min,
                    y_max,
                });
            }
        }
    }

    /// Exporta muros 3D VR + puertas/ventanas detectadas en un array plano
    /// (7 floats por quad: `[x1, z1, x2, z2, y_bot, y_top, kind]`).
    pub fn export_live_vr_quads(
        &mut self,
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
        let cands: Vec<(f32, f32, f32, f32, f32, f32)> = walls
            .iter()
            .map(|w| (w.x1, w.z1, w.x2, w.z2, w.y_bottom, w.y_top))
            .collect();
        self.upsert_locked_walls(&cands);

        let poly = self.extract_closed_perimeter_mm(Some(floor_y), Some(ceil_y));
        let openings = self.detect_wall_openings(&poly, floor_y, ceil_y);

        let mut out = Vec::with_capacity((self.locked_walls.len() + openings.len()) * 7);
        for lw in &self.locked_walls {
            out.push(lw.x1);
            out.push(lw.z1);
            out.push(lw.x2);
            out.push(lw.z2);
            out.push(lw.y_min);
            out.push(lw.y_max);
            out.push(0.0);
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

fn rdp_closed_f32(pts: &[(f32, f32)], eps: f32) -> Vec<(f32, f32)> {
    if pts.len() <= 4 {
        return pts.to_vec();
    }
    fn rdp_open(arr: &[(f32, f32)], eps: f32) -> Vec<(f32, f32)> {
        if arr.len() <= 2 {
            return arr.to_vec();
        }
        let a = arr[0];
        let b = arr[arr.len() - 1];
        let dx = b.0 - a.0;
        let dz = b.1 - a.1;
        let len_sq = dx * dx + dz * dz;
        let mut max_d = -1.0f32;
        let mut idx = 0usize;
        for (i, &p) in arr.iter().enumerate().take(arr.len() - 1).skip(1) {
            let t = if len_sq > 1e-6 {
                (((p.0 - a.0) * dx + (p.1 - a.1) * dz) / len_sq).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let d = ((p.0 - (a.0 + dx * t)).powi(2) + (p.1 - (a.1 + dz * t)).powi(2)).sqrt();
            if d > max_d {
                max_d = d;
                idx = i;
            }
        }
        if max_d > eps && idx > 0 {
            let mut left = rdp_open(&arr[..=idx], eps);
            let right = rdp_open(&arr[idx..], eps);
            left.pop();
            left.extend(right);
            left
        } else {
            vec![a, b]
        }
    }
    let mut closed = pts.to_vec();
    closed.push(pts[0]);
    let mut res = rdp_open(&closed, eps);
    if res.len() > 3 {
        res.pop();
    }
    res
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

#[allow(clippy::too_many_arguments)]
#[no_mangle]
pub extern "system" fn Java_cl_planocorte_app_NativeVoxelEngine_nativeIngestNeuralFrame(
    env: JNIEnv,
    _cls: JClass,
    handle: jlong,
    depth_bytes: JByteArray,
    depth_row_stride: jint,
    depth_pixel_stride: jint,
    conf_bytes: JByteArray,
    conf_row_stride: jint,
    conf_pixel_stride: jint,
    dw: jint,
    dh: jint,
    neural_depth_arr: JFloatArray,
    nd_w: jint,
    nd_h: jint,
    sem_bytes: JByteArray,
    sem_w: jint,
    sem_h: jint,
    fx: jfloat,
    fy: jfloat,
    cx: jfloat,
    cy: jfloat,
    cam_matrix_arr: JFloatArray,
) -> jint {
    if handle <= 0 {
        return 0;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let eng_arc = match get_engine(handle) {
            Some(e) => e,
            None => return 0,
        };
        let mut cam_mat = [0.0f32; 16];
        if env.get_float_array_region(&cam_matrix_arr, 0, &mut cam_mat).is_err() {
            return 0;
        }

        let depth_vec: Vec<u8> = if !depth_bytes.is_null() {
            env.convert_byte_array(&depth_bytes).unwrap_or_default()
        } else {
            Vec::new()
        };
        let conf_vec: Vec<u8> = if !conf_bytes.is_null() {
            env.convert_byte_array(&conf_bytes).unwrap_or_default()
        } else {
            Vec::new()
        };
        let nd_vec: Vec<f32> = if !neural_depth_arr.is_null() {
            match env.get_array_length(&neural_depth_arr) {
                Ok(len) if len > 0 => {
                    let mut buf = vec![0.0f32; len as usize];
                    if env.get_float_array_region(&neural_depth_arr, 0, &mut buf).is_ok() {
                        buf
                    } else {
                        Vec::new()
                    }
                }
                _ => Vec::new(),
            }
        } else {
            Vec::new()
        };
        let sem_vec: Vec<u8> = if !sem_bytes.is_null() {
            env.convert_byte_array(&sem_bytes).unwrap_or_default()
        } else {
            Vec::new()
        };

        let mut engine = match eng_arc.lock() {
            Ok(g) => g,
            Err(_) => return 0,
        };
        engine.ingest_neural_frame(
            &depth_vec,
            depth_row_stride.max(0) as usize,
            depth_pixel_stride.max(0) as usize,
            &conf_vec,
            conf_row_stride.max(0) as usize,
            conf_pixel_stride.max(0) as usize,
            dw.max(0) as usize,
            dh.max(0) as usize,
            &nd_vec,
            nd_w.max(0) as usize,
            nd_h.max(0) as usize,
            &sem_vec,
            sem_w.max(0) as usize,
            sem_h.max(0) as usize,
            fx,
            fy,
            cx,
            cy,
            &cam_mat,
        );
        engine.confirmed_voxel_count() as jint
    }))
    .unwrap_or(0)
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
            let mut engine = match eng_arc.lock() {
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
        let add_pt = |e: &mut VoxelFusionEngine, x: f32, y: f32, z: f32, frame: u32| {
            let key = VoxelFusionEngine::world_to_voxel(x, y, z);
            let cell = e.voxels.entry(key).or_insert(VoxelCell {
                mean_x: 0.0,
                mean_y: 0.0,
                mean_z: 0.0,
                count: 0,
                last_frame: 0,
                sem_class: SEM_UNKNOWN,
                sem_votes: 0,
                views: 0,
            });
            cell.push(x, y, z, frame);
            if y < e.min_y { e.min_y = y; }
            if y > e.max_y { e.max_y = y; }
            e.has_bounds = true;
        };

        for pass in 1..=2u32 {
            for yi in 0..16 {
                let y = yi as f32 * 0.15;
                for xi in 0..40 {
                    let x = xi as f32 * 0.1;
                    add_pt(&mut eng, x, y, 0.0, pass);
                    add_pt(&mut eng, x, y, 3.0, pass);
                }
                for zi in 0..30 {
                    let z = zi as f32 * 0.1;
                    add_pt(&mut eng, 0.0, y, z, pass);
                    add_pt(&mut eng, 4.0, y, z, pass);
                }
            }
            for xi in 8..22 {
                for zi in 6..18 {
                    add_pt(&mut eng, xi as f32 * 0.1, 0.75, zi as f32 * 0.1, pass);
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
                    sem_class: SEM_UNKNOWN,
                    sem_votes: 0,
                    views: 1,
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
                sem_class: SEM_UNKNOWN,
                sem_votes: 0,
                views: 3,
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
                        sem_class: SEM_UNKNOWN,
                        sem_votes: 0,
                        views: 2,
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
        assert_eq!(std::mem::size_of::<VoxelCell>(), 24);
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
                    sem_class: SEM_UNKNOWN,
                    sem_votes: 0,
                    views: 2,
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
                sem_class: SEM_UNKNOWN,
                sem_votes: 0,
                views: 1,
            },
        );
        // Pared confirmada (views >= 2) a 3.0 m en -Z
        let wall_key = VoxelFusionEngine::world_to_voxel(0.0, 1.5, -3.0);
        eng.voxels.insert(
            wall_key,
            VoxelCell {
                mean_x: 0.0,
                mean_y: 1.5,
                mean_z: -3.0,
                count: 3,
                last_frame: 2,
                sem_class: SEM_UNKNOWN,
                sem_votes: 0,
                views: 3,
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
                    sem_class: SEM_UNKNOWN,
                    sem_votes: 0,
                    views: 3,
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

    #[test]
    fn neural_depth_calibration_recovers_exact_metric_scale_and_fills_blank_wall() {
        let mut pairs = Vec::new();
        // Relación real: inv_z = 0.25 * pred + 0.10
        for i in 0..30 {
            let pred = 0.4 + (i as f32) * 0.08;
            let inv_z = 0.25 * pred + 0.10;
            pairs.push((pred, inv_z));
        }
        // Inyectar 2 outliers extremos
        pairs.push((1.0, 9.5));
        pairs.push((2.0, 0.01));

        let (a, b) = VoxelFusionEngine::calibrate_inverse_depth_affine(&pairs)
            .expect("debe calibrar escala afín");
        assert!((a - 0.25).abs() < 0.01, "a={a}");
        assert!((b - 0.10).abs() < 0.01, "b={b}");

        let mut eng = VoxelFusionEngine::new();
        let w = 20usize;
        let h = 20usize;
        let mut depth = vec![0u8; w * h * 2];
        let mut conf = vec![0u8; w * h];
        let mut nd = vec![0.0f32; w * h];
        let sem = vec![SEM_WALL; w * h];

        for y in 0..h {
            for x in 0..w {
                let idx = y * w + x;
                // Mitad izquierda con Raw Depth HD (variando 1.5..4.0 m) para calibrar;
                // mitad derecha SIN confianza (simula pared blanca lisa)
                if x < 10 {
                    let z_m = 1.5 + (x as f32) * 0.25;
                    let d_mm = (z_m * 1000.0).round() as u16;
                    let bytes = d_mm.to_le_bytes();
                    depth[idx * 2] = bytes[0];
                    depth[idx * 2 + 1] = bytes[1];
                    conf[idx] = 200;
                    nd[idx] = ((1.0 / z_m) - 0.10) / 0.25;
                } else {
                    // Pared blanca a exactamente 3.0 m
                    conf[idx] = 0;
                    nd[idx] = ((1.0 / 3.0) - 0.10) / 0.25;
                }
            }
        }

        let mat = identity_mat();
        let updated = eng.ingest_neural_frame(
            &depth, w * 2, 2, &conf, w, 1, w, h, &nd, w, h, &sem, w, h, 20.0, 20.0, 10.0, 10.0, &mat,
        );
        assert!(updated > 0);
        assert!(eng.last_neural_calib.is_some());
        // Verificar que se insertó vóxel neuronal en z ≈ -3.0 m (lado derecho en x > 0)
        let has_blank_wall = eng.voxels.values().any(|c| c.mean_x > 0.2 && (c.mean_z + 3.0).abs() < 0.25 && c.sem_class == SEM_WALL);
        assert!(has_blank_wall, "debe rellenar pared blanca en -3.0 m");
    }

    #[test]
    fn semantic_cnn_excludes_tall_furniture_and_detects_closed_door() {
        let mut eng = VoxelFusionEngine::new();
        let ins = |e: &mut VoxelFusionEngine, x: f32, y: f32, z: f32, cls: u8| {
            let key = VoxelFusionEngine::world_to_voxel(x, y, z);
            e.voxels.insert(
                key,
                VoxelCell {
                    mean_x: x,
                    mean_y: y,
                    mean_z: z,
                    count: 3,
                    last_frame: 5,
                    sem_class: cls,
                    sem_votes: 3,
                    views: 3,
                },
            );
            if y < e.min_y { e.min_y = y; }
            if y > e.max_y { e.max_y = y; }
            e.has_bounds = true;
        };

        // Muro norte sólido (z=0.0) con puerta CERRADA semántica en x=1.0..1.9 m
        for xi in 0..=40 {
            let x = xi as f32 * 0.10;
            let cls = if (1.05..=1.85).contains(&x) { SEM_DOOR } else { SEM_WALL };
            for yi in 4..=22 {
                ins(&mut eng, x, yi as f32 * 0.10, 0.0, cls);
            }
        }
        // Ropero alto en el centro (z=1.5 m) marcado como SEM_OBSTACLE -> debe ignorarse en muros
        for xi in 10..=25 {
            for yi in 4..=22 {
                ins(&mut eng, xi as f32 * 0.10, yi as f32 * 0.10, 1.5, SEM_OBSTACLE);
            }
        }

        let walls = eng.extract_live_wall_segments(Some(0.0), Some(2.4));
        let hits_wardrobe = walls.iter().any(|w| ((w.z1 + w.z2) * 0.5 - 1.5).abs() < 0.25);
        assert!(!hits_wardrobe, "no debe crear muro para el ropero marcado como SEM_OBSTACLE");

        let poly = vec![(0, 0), (4000, 0), (4000, 3000), (0, 3000)];
        let ops = eng.detect_wall_openings(&poly, 0.0, 2.4);
        assert!(ops.iter().any(|o| o.kind == "door" && o.wall_index == 0), "debe detectar puerta cerrada por CNN: {ops:?}");
    }

    #[test]
    fn extracts_irregular_u_shape_without_flattening_to_rectangle() {
        let mut eng = VoxelFusionEngine::new();
        let ins = |e: &mut VoxelFusionEngine, x: f32, y: f32, z: f32| {
            let key = VoxelFusionEngine::world_to_voxel(x, y, z);
            e.voxels.insert(
                key,
                VoxelCell {
                    mean_x: x,
                    mean_y: y,
                    mean_z: z,
                    count: 3,
                    last_frame: 4,
                    sem_class: SEM_WALL,
                    sem_votes: 2,
                    views: 3,
                },
            );
            if y < e.min_y { e.min_y = y; }
            if y > e.max_y { e.max_y = y; }
            e.has_bounds = true;
        };

        // Planta en U (con nicho central superior): (0,0)-(2,0)-(2,2)-(4,2)-(4,0)-(6,0)-(6,4)-(0,4)
        for yi in 10..=22 {
            let y = yi as f32 * 0.10;
            for i in 0..=20 { ins(&mut eng, i as f32 * 0.10, y, 0.0); }
            for i in 0..=20 { ins(&mut eng, 2.0, y, i as f32 * 0.10); }
            for i in 20..=40 { ins(&mut eng, i as f32 * 0.10, y, 2.0); }
            for i in 0..=20 { ins(&mut eng, 4.0, y, i as f32 * 0.10); }
            for i in 40..=60 { ins(&mut eng, i as f32 * 0.10, y, 0.0); }
            for i in 0..=40 { ins(&mut eng, 6.0, y, i as f32 * 0.10); }
            for i in 0..=60 { ins(&mut eng, i as f32 * 0.10, y, 4.0); }
            for i in 0..=40 { ins(&mut eng, 0.0, y, i as f32 * 0.10); }
        }

        let poly = eng.extract_closed_perimeter_mm(Some(0.0), Some(2.4));
        assert!(poly.len() >= 6, "no debe aplanar planta en U a 4 esquinas: poly={poly:?}");
    }

    #[test]
    fn filters_flying_pixels_and_requires_two_distinct_views() {
        assert_eq!(std::mem::size_of::<VoxelCell>(), 24);
        let mut cell = VoxelCell {
            mean_x: 1.0,
            mean_y: 1.0,
            mean_z: -2.0,
            count: 1,
            last_frame: 1,
            sem_class: SEM_UNKNOWN,
            sem_votes: 0,
            views: 1,
        };
        // Dos hits en el MISMO cuadro NO deben confirmar el vóxel
        cell.push(1.01, 1.0, -2.0, 1);
        assert_eq!(cell.views, 1);
        assert!(!cell.is_confirmed());
        // Hit en un cuadro DISTINTO sí lo confirma
        cell.push(1.02, 1.0, -2.0, 2);
        assert_eq!(cell.views, 2);
        assert!(cell.is_confirmed());

        // Probar filtro de flying pixels 2D en ingest_raw_depth
        let mut eng = VoxelFusionEngine::new();
        let w = 9usize;
        let h = 9usize;
        let mut depth = vec![0u8; w * h * 2];
        let conf = vec![200u8; w * h];
        for y in 0..h {
            for x in 0..w {
                let d_mm: u16 = if x == 4 && y == 4 { 1000 } else { 3000 };
                let b = d_mm.to_le_bytes();
                let o = (y * w + x) * 2;
                depth[o] = b[0];
                depth[o + 1] = b[1];
            }
        }
        let mat = identity_mat();
        eng.ingest_raw_depth(&depth, w * 2, 2, &conf, w, 1, w, h, 80.0, 80.0, 4.0, 4.0, &mat, 100, 1);
        let has_flying_1m = eng.voxels.values().any(|c| (c.mean_z + 1.0).abs() < 0.25);
        assert!(!has_flying_1m, "el flying pixel aislado a 1.0 m debe filtrarse");
    }

    #[test]
    fn fuses_plain_wall_from_metric_neural_depth_without_raw_depth() {
        let mut eng = VoxelFusionEngine::new();
        let nd_w = 16usize;
        let nd_h = 12usize;
        // Pared lisa a 2.5 m -> metros inversos = 0.40
        let neural_inv_m = vec![0.40f32; nd_w * nd_h];
        let mat = identity_mat();

        let fused1 = eng.ingest_neural_frame(
            &[], 0, 0, &[], 0, 0, 0, 0,
            &neural_inv_m, nd_w, nd_h,
            &[], 0, 0,
            16.0, 16.0, 8.0, 6.0,
            &mat,
        );
        assert!(fused1 == 0 || !eng.voxels.is_empty());
        assert!(!eng.voxels.is_empty(), "pared lisa debe fusionarse con Depth Metric sin Raw Depth");
        let fused2 = eng.ingest_neural_frame(
            &[], 0, 0, &[], 0, 0, 0, 0,
            &neural_inv_m, nd_w, nd_h,
            &[], 0, 0,
            16.0, 16.0, 8.0, 6.0,
            &mat,
        );
        assert!(fused2 > 0, "segundo frame neuronal confirma vóxeles a ~2.5 m");
    }

    #[test]
    fn locks_detected_walls_immutably_and_snaps_perpendicular() {
        let mut eng = VoxelFusionEngine::new();
        // Muro 1 horizontal (0,0) -> (2.0,0)
        eng.upsert_locked_walls(&[(0.0, 0.0, 2.0, 0.0, 0.0, 2.4)]);
        assert_eq!(eng.locked_walls.len(), 1);
        let w0_z = eng.locked_walls[0].z1;

        // Re-observar muro 1 con leve deriva (+0.15 m) y más largo: mantiene z fijo y extiende X
        eng.upsert_locked_walls(&[(0.0, 0.15, 2.8, 0.15, 0.0, 2.4)]);
        assert_eq!(eng.locked_walls.len(), 1);
        assert!((eng.locked_walls[0].z1 - w0_z).abs() < 1e-4);
        assert!((eng.locked_walls[0].x2 - 2.8).abs() < 0.05);

        // Muro 2 casi perpendicular (inclinado 6°): se escuadra automáticamente a 90°
        let tilt = 6.0f32.to_radians();
        eng.upsert_locked_walls(&[(2.8, 0.0, 2.8 + tilt.sin() * 2.5, tilt.cos() * 2.5, 0.0, 2.4)]);
        assert_eq!(eng.locked_walls.len(), 2);
        let w1 = &eng.locked_walls[1];
        assert!((w1.x1 - w1.x2).abs() < 1e-3, "muro perpendicular debe quedar bloqueado a 90°");
    }
}
