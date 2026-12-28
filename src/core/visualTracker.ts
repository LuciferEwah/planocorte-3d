import type { CapturedCorner } from './roomRecorder';
import type { Point2D } from './types';

export interface VisualFeature {
  /** Coordenada X normalizada (0..1) en el frame de video */
  nx: number;
  /** Coordenada Y normalizada (0..1) en el frame de video */
  ny: number;
  /** Intensidad de esquina/textura normalizada (>0) */
  strength: number;
}

export interface OpticalFlowDelta {
  dxNorm: number;
  dyNorm: number;
  deltaYawDeg: number;
  deltaPitchDeg: number;
  confidence: number;
}

export interface Point3DMm {
  x: number;
  y: number;
  z: number;
}

export interface CameraPose {
  camXMm: number;
  camYMm: number;
  camZMm: number;
  /** Rumbo horizontal en grados (0° = +X, 90° = +Y) */
  yawDeg: number;
  /** Inclinación hacia abajo en grados (positivo = mirando al piso) */
  pitchDownDeg: number;
  fovHDeg?: number;
  fovVDeg?: number;
}

export interface ProjectedPoint {
  x: number;
  y: number;
  visible: boolean;
  depthMm: number;
}

export interface ScanProgress {
  coveragePct: number;
  coveredSectors: boolean[];
  missingHint: string;
  canCloseLoop: boolean;
  isReadyToBuild: boolean;
}

const DEFAULT_FOV_H_DEG = 62;
const DEFAULT_FOV_V_DEG = 46;
const SECTOR_COUNT = 12;
const LOOP_CLOSE_RADIUS_MM = 650;

/**
 * Detector rápido de puntos de interés (esquinas y bordes de alto contraste tipo Harris simplificado)
 * sobre un buffer en escala de grises. Muestrea cada 6 px y aplica supresión no-máxima.
 */
export function detectVisualFeatures(
  gray: Uint8Array,
  width: number,
  height: number,
  maxFeatures = 60
): VisualFeature[] {
  if (width < 16 || height < 16 || gray.length < width * height || maxFeatures <= 0) {
    return [];
  }

  const step = 6;
  const margin = 6;
  const candidates: Array<{ x: number; y: number; score: number }> = [];

  for (let y = margin; y < height - margin; y += step) {
    const rowOffset = y * width;
    for (let x = margin; x < width - margin; x += step) {
      const idx = rowOffset + x;
      // Gradientes centrales en una ventana pequeña para responder fuerte en esquinas reales
      const gx1 = gray[idx + 2] - gray[idx - 2];
      const gy1 = gray[idx + width * 2] - gray[idx - width * 2];
      const gx2 = gray[idx + width + 1] - gray[idx + width - 1];
      const gy2 = gray[idx + 1 + width] - gray[idx + 1 - width];
      const gx3 = gray[idx - width + 1] - gray[idx - width - 1];
      const gy3 = gray[idx - 1 + width] - gray[idx - 1 - width];

      const sxx = gx1 * gx1 + gx2 * gx2 + gx3 * gx3;
      const syy = gy1 * gy1 + gy2 * gy2 + gy3 * gy3;
      const sxy = gx1 * gy1 + gx2 * gy2 + gx3 * gy3;

      const det = sxx * syy - sxy * sxy;
      const trace = sxx + syy;
      const harris = det - 0.04 * trace * trace;

      // Umbral adaptativo: exige textura real en ambos ejes (esquina o unión muro-piso)
      if (harris > 250000 && trace > 1400) {
        candidates.push({ x, y, score: harris });
      }
    }
  }

  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.score - a.score);

  const selected: VisualFeature[] = [];
  const minDistSq = 10 * 10;
  const maxScore = candidates[0].score || 1;

  for (let i = 0; i < candidates.length && selected.length < maxFeatures; i++) {
    const c = candidates[i];
    let tooClose = false;
    for (let j = 0; j < selected.length; j++) {
      const dx = c.x - selected[j].nx * width;
      const dy = c.y - selected[j].ny * height;
      if (dx * dx + dy * dy < minDistSq) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;
    selected.push({
      nx: c.x / width,
      ny: c.y / height,
      strength: Math.min(1, Math.max(0.15, Math.sqrt(c.score / maxScore))),
    });
  }

  return selected;
}

/**
 * Estima el desplazamiento global entre dos cuadros en escala de grises
 * usando block-matching grueso-a-fino (SAD) sobre la región central.
 */
export function estimateOpticalFlowDelta(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  height: number,
  fovHDeg = DEFAULT_FOV_H_DEG,
  fovVDeg = DEFAULT_FOV_V_DEG
): OpticalFlowDelta {
  if (width < 24 || height < 24 || prev.length < width * height || curr.length < width * height) {
    return { dxNorm: 0, dyNorm: 0, deltaYawDeg: 0, deltaPitchDeg: 0, confidence: 0 };
  }

  const minX = Math.floor(width * 0.2);
  const maxX = Math.floor(width * 0.8);
  const minY = Math.floor(height * 0.2);
  const maxY = Math.floor(height * 0.8);
  const sampleStep = 6;
  const maxShift = 10;

  // Verificar contraste del cuadro para evitar deriva en pantallas lisas/oscuras
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = minY; y < maxY; y += sampleStep) {
    const row = y * width;
    for (let x = minX; x < maxX; x += sampleStep) {
      const v = prev[row + x];
      sum += v;
      sumSq += v * v;
      count++;
    }
  }
  const mean = count > 0 ? sum / count : 0;
  const variance = count > 0 ? sumSq / count - mean * mean : 0;
  if (variance < 35) {
    return { dxNorm: 0, dyNorm: 0, deltaYawDeg: 0, deltaPitchDeg: 0, confidence: 0 };
  }

  const evalSad = (dx: number, dy: number): number => {
    let sad = 0;
    let samples = 0;
    for (let y = minY; y < maxY; y += sampleStep) {
      const ny = y + dy;
      if (ny < 0 || ny >= height) continue;
      const pRow = y * width;
      const cRow = ny * width;
      for (let x = minX; x < maxX; x += sampleStep) {
        const nx = x + dx;
        if (nx < 0 || nx >= width) continue;
        sad += Math.abs(prev[pRow + x] - curr[cRow + nx]);
        samples++;
      }
    }
    return samples > 0 ? sad / samples : Number.POSITIVE_INFINITY;
  };

  let bestDx = 0;
  let bestDy = 0;
  let bestSad = evalSad(0, 0);
  const zeroSad = bestSad;

  // Pasada gruesa (paso 2 px)
  for (let dy = -maxShift; dy <= maxShift; dy += 2) {
    for (let dx = -maxShift; dx <= maxShift; dx += 2) {
      if (dx === 0 && dy === 0) continue;
      const sad = evalSad(dx, dy);
      if (sad < bestSad - 0.15) {
        bestSad = sad;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // Refinamiento ±1 px
  const baseDx = bestDx;
  const baseDy = bestDy;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const cx = baseDx + dx;
      const cy = baseDy + dy;
      if (Math.abs(cx) > maxShift || Math.abs(cy) > maxShift) continue;
      const sad = evalSad(cx, cy);
      if (sad < bestSad - 0.05) {
        bestSad = sad;
        bestDx = cx;
        bestDy = cy;
      }
    }
  }

  const dxNorm = bestDx / width;
  const dyNorm = bestDy / height;
  const improvement = zeroSad > 0 ? Math.max(0, (zeroSad - bestSad) / zeroSad) : 0;
  const confidence =
    bestDx === 0 && bestDy === 0 ? 0.5 : Math.min(1, Math.max(0, improvement * 2.5));

  // Al girar a la derecha (yaw+), los rasgos en imagen se mueven a la izquierda (dxNorm-)
  const deltaYawDeg = -dxNorm * fovHDeg;
  // Al inclinar hacia abajo (pitchDown+), los rasgos en imagen suben (dyNorm-)
  const deltaPitchDeg = -dyNorm * fovVDeg;

  return { dxNorm, dyNorm, deltaYawDeg, deltaPitchDeg, confidence };
}

/**
 * Tracker visual ligero sobre un canvas oculto de 160x120 px.
 * Produce puntos característicos en vivo y deltas de paneo para fusión con giroscopio.
 */
export class VisualRoomTracker {
  readonly width = 160;
  readonly height = 120;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private prevGray: Uint8Array;
  private currGray: Uint8Array;
  private lastRgba: Uint8ClampedArray | null = null;
  private hasPrev = false;

  constructor() {
    this.prevGray = new Uint8Array(this.width * this.height);
    this.currGray = new Uint8Array(this.width * this.height);
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = this.width;
      canvas.height = this.height;
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
  }

  reset(): void {
    this.hasPrev = false;
    this.lastRgba = null;
  }

  getLastRgba(): Uint8ClampedArray | null {
    return this.lastRgba;
  }

  processFrame(
    video: HTMLVideoElement,
    maxFeatures = 60
  ): { features: VisualFeature[]; flow: OpticalFlowDelta } {
    if (!this.ctx || !this.canvas || video.videoWidth === 0 || video.videoHeight === 0) {
      return {
        features: [],
        flow: { dxNorm: 0, dyNorm: 0, deltaYawDeg: 0, deltaPitchDeg: 0, confidence: 0 },
      };
    }

    this.ctx.drawImage(video, 0, 0, this.width, this.height);
    const img = this.ctx.getImageData(0, 0, this.width, this.height).data;
    return this.processRgba(img, this.width, this.height, maxFeatures);
  }

  /** Procesa directamente un buffer RGBA (útil para Video-to-3D offline y pruebas unitarias). */
  processRgba(
    img: Uint8ClampedArray,
    width: number,
    height: number,
    maxFeatures = 60
  ): { features: VisualFeature[]; flow: OpticalFlowDelta } {
    if (width <= 0 || height <= 0 || img.length < width * height * 4) {
      return {
        features: [],
        flow: { dxNorm: 0, dyNorm: 0, deltaYawDeg: 0, deltaPitchDeg: 0, confidence: 0 },
      };
    }
    if (width !== this.width || height !== this.height) {
      const targetW = this.width;
      const targetH = this.height;
      for (let y = 0; y < targetH; y++) {
        const sy = Math.min(height - 1, Math.floor((y * height) / targetH));
        for (let x = 0; x < targetW; x++) {
          const sx = Math.min(width - 1, Math.floor((x * width) / targetW));
          const o = (sy * width + sx) * 4;
          this.currGray[y * targetW + x] =
            (img[o] * 77 + img[o + 1] * 150 + img[o + 2] * 29) >> 8;
        }
      }
    } else {
      const total = this.width * this.height;
      for (let i = 0; i < total; i++) {
        const o = i * 4;
        this.currGray[i] = (img[o] * 77 + img[o + 1] * 150 + img[o + 2] * 29) >> 8;
      }
    }

    this.lastRgba = img;
    const features = detectVisualFeatures(this.currGray, this.width, this.height, maxFeatures);
    const flow = this.hasPrev
      ? estimateOpticalFlowDelta(this.prevGray, this.currGray, this.width, this.height)
      : { dxNorm: 0, dyNorm: 0, deltaYawDeg: 0, deltaPitchDeg: 0, confidence: 0 };

    const tmp = this.prevGray;
    this.prevGray = this.currGray;
    this.currGray = tmp;
    this.hasPrev = true;

    return { features, flow };
  }
}

/**
 * Proyección pinhole 3D -> pantalla 2D para dibujar el wireframe de la pieza sobre el video en vivo.
 * Convención: X/Y en el piso (mm), Z hacia arriba (mm). yaw=0° mira hacia +X, yaw=90° hacia +Y.
 */
export function projectWorldPointToScreen(
  pointMm: Point3DMm,
  pose: CameraPose,
  screenW: number,
  screenH: number
): ProjectedPoint {
  const yaw = (pose.yawDeg * Math.PI) / 180;
  const pitch = (pose.pitchDownDeg * Math.PI) / 180;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);

  const dx = pointMm.x - pose.camXMm;
  const dy = pointMm.y - pose.camYMm;
  const dz = pointMm.z - pose.camZMm;

  // Base ortonormal de cámara alineada con heading (clockwise desde arriba)
  const fx = cosY * cosP;
  const fy = sinY * cosP;
  const fz = -sinP;

  const rx = -sinY;
  const ry = cosY;

  const ux = cosY * sinP;
  const uy = sinY * sinP;
  const uz = cosP;

  const depthMm = dx * fx + dy * fy + dz * fz;
  if (depthMm <= 120) {
    return { x: -9999, y: -9999, visible: false, depthMm };
  }

  const camX = dx * rx + dy * ry;
  const camY = dx * ux + dy * uy + dz * uz;

  const fovH = ((pose.fovHDeg ?? DEFAULT_FOV_H_DEG) * Math.PI) / 180;
  const fovV = ((pose.fovVDeg ?? DEFAULT_FOV_V_DEG) * Math.PI) / 180;
  const focalX = screenW / (2 * Math.tan(fovH / 2));
  const focalY = screenH / (2 * Math.tan(fovV / 2));

  const x = screenW / 2 + (camX / depthMm) * focalX;
  const y = screenH / 2 - (camY / depthMm) * focalY;
  const visible = x >= -screenW * 0.5 && x <= screenW * 1.5 && y >= -screenH * 0.5 && y <= screenH * 1.5;

  return { x, y, visible, depthMm };
}

function normalizeDeg360(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

/**
 * Analiza la cobertura angular 360° (12 sectores de 30°), cierre de polígono en P1
 * y genera indicaciones claras en español sobre qué falta por recorrer.
 */
export function analyzeScanProgress(
  visitedYawDegs: number[],
  corners: CapturedCorner[],
  aimPointMm: Point2D | null,
  ceilingCalibrated: boolean
): ScanProgress {
  const coveredSectors = new Array<boolean>(SECTOR_COUNT).fill(false);
  for (const yaw of visitedYawDegs) {
    if (!Number.isFinite(yaw)) continue;
    const norm = normalizeDeg360(yaw);
    const idx = Math.floor(norm / (360 / SECTOR_COUNT)) % SECTOR_COUNT;
    coveredSectors[idx] = true;
  }

  const coveredCount = coveredSectors.reduce((acc, v) => acc + (v ? 1 : 0), 0);
  const coveragePct = Math.round((coveredCount / SECTOR_COUNT) * 100);

  const canCloseLoop =
    corners.length >= 3 &&
    aimPointMm !== null &&
    Math.hypot(aimPointMm.x - corners[0].pointMm.x, aimPointMm.y - corners[0].pointMm.y) <=
      LOOP_CLOSE_RADIUS_MM;

  const isReadyToBuild = corners.length >= 3;

  let missingHint: string;
  if (canCloseLoop) {
    missingHint = '¡Cerca de P1! Toca Cerrar para terminar el plano';
  } else if (corners.length === 0) {
    missingHint = 'Apunta al piso en una esquina y toca +';
  } else if (corners.length < 3) {
    const rem = 3 - corners.length;
    missingHint = `Gira lento y marca ${rem} esquina${rem === 1 ? '' : 's'} más`;
  } else if (coveredCount < SECTOR_COUNT) {
    // Encontrar la brecha angular más grande sin recorrer
    let bestStart = 0;
    let bestLen = 0;
    let curStart = 0;
    let curLen = 0;
    for (let i = 0; i < SECTOR_COUNT * 2; i++) {
      const idx = i % SECTOR_COUNT;
      if (!coveredSectors[idx]) {
        if (curLen === 0) curStart = i;
        curLen++;
        if (curLen > bestLen) {
          bestLen = Math.min(SECTOR_COUNT, curLen);
          bestStart = curStart;
        }
      } else {
        curLen = 0;
      }
    }
    const midSector = (bestStart + bestLen / 2) % SECTOR_COUNT;
    const midYaw = midSector * (360 / SECTOR_COUNT);
    const refYaw =
      visitedYawDegs.length > 0 ? normalizeDeg360(visitedYawDegs[visitedYawDegs.length - 1]) : 0;
    const rel = normalizeDeg360(midYaw - refYaw);
    let dir = 'al frente';
    if (rel >= 35 && rel < 145) dir = 'a la derecha';
    else if (rel >= 145 && rel < 215) dir = 'atrás';
    else if (rel >= 215 && rel < 325) dir = 'a la izquierda';
    const gapDeg = bestLen * (360 / SECTOR_COUNT);
    missingHint = `Falta recorrer ~${gapDeg}° ${dir}`;
  } else if (!ceilingCalibrated) {
    missingHint = '360° cubierto · opcional: calibra el cielo';
  } else {
    missingHint = 'Recorrido completo · listo para crear plano';
  }

  return {
    coveragePct,
    coveredSectors,
    missingHint,
    canCloseLoop,
    isReadyToBuild,
  };
}
