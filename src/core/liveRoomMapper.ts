import {
  buildRoomVerticesFromCaptures,
  projectCornerPointMm,
  type CapturedCorner,
} from './roomRecorder';
import type { DetectedSemanticObject, SemanticCategory } from './semanticDetector';
import { createModelPreset, type CustomModel, type ModelPresetType, type Point2D } from './types';
import { simplifyPolygon2DWasm } from './wasmBridge';
import { computeFloorAreaM2 } from './webxr';

export type ColumnSampleKind = 'wall' | 'furniture' | 'unknown';

export interface WallColumnSample {
  nx: number;
  boundaryNy: number;
  kind: ColumnSampleKind;
  distanceMm: number;
  worldXMm: number;
  worldYMm: number;
  confidence: number;
  furnitureLabel?: string;
}

export interface MappedFurnitureItem {
  id: string;
  labelEs: string;
  category: SemanticCategory;
  suggestedPreset: ModelPresetType | null;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  depthMm: number;
  observations: number;
  lastSeenMs: number;
}

export interface LiveMapSnapshot {
  coveragePct: number;
  coveredSectors: boolean[];
  mappedBins: number;
  totalBins: number;
  wallPointsWorld: Point2D[];
  autoPolygonWorld: Point2D[];
  autoPolygonNormalized: Point2D[];
  worldOffsetX: number;
  worldOffsetY: number;
  areaM2: number;
  furniture: MappedFurnitureItem[];
  statusHint: string;
  isReadyToBuild: boolean;
}

export interface PoseAngles {
  yawDeg: number;
  pitchDownDeg: number;
  fovHDeg?: number;
  fovVDeg?: number;
}

const DEFAULT_FOV_H = 62;
const DEFAULT_FOV_V = 46;
const BIN_COUNT = 72; // 5° por bin
const SECTOR_COUNT = 12; // 30° por sector
const MAX_BIN_SAMPLES = 9;
const CLUSTER_RADIUS_MM = 750;

function normalizeDeg360(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function pointCoveredByFurniture(
  nx: number,
  furnitureBoxes: DetectedSemanticObject[]
): DetectedSemanticObject | null {
  for (let i = 0; i < furnitureBoxes.length; i++) {
    const b = furnitureBoxes[i];
    if (b.ny + b.nh >= 0.48 && nx >= b.nx && nx <= b.nx + b.nw) {
      return b;
    }
  }
  return null;
}

/**
 * Analiza columnas verticales de un frame RGBA pequeño (ej. 160x120) para detectar la
 * frontera piso-pared (zocalo) excluyendo columnas ocupadas por muebles detectados por IA.
 */
export function analyzeFloorWallProfile(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  furnitureBoxes: DetectedSemanticObject[],
  cameraHeightMm: number,
  pose: PoseAngles,
  columnCount = 24
): WallColumnSample[] {
  if (width < 16 || height < 16 || rgba.length < width * height * 4 || columnCount <= 0) {
    return [];
  }

  const fovH = pose.fovHDeg ?? DEFAULT_FOV_H;
  const fovV = pose.fovVDeg ?? DEFAULT_FOV_V;
  const safeHeight = clamp(cameraHeightMm, 400, 2600);

  // Estadística adaptativa del piso en el 16% inferior fuera de cajas de muebles
  const floorStartY = Math.floor(height * 0.84);
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let lSum = 0;
  let lSqSum = 0;
  let floorCount = 0;

  for (let y = floorStartY; y < height - 1; y += 2) {
    const row = y * width * 4;
    for (let x = 2; x < width - 2; x += 4) {
      const nx = x / width;
      if (pointCoveredByFurniture(nx, furnitureBoxes)) continue;
      const o = row + x * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      rSum += r;
      gSum += g;
      bSum += b;
      lSum += lum;
      lSqSum += lum * lum;
      floorCount++;
    }
  }

  if (floorCount < 10) {
    // Fallback si toda la franja inferior estaba tapada por muebles
    for (let y = floorStartY; y < height - 1; y += 2) {
      const row = y * width * 4;
      for (let x = 2; x < width - 2; x += 4) {
        const o = row + x * 4;
        const r = rgba[o];
        const g = rgba[o + 1];
        const b = rgba[o + 2];
        const lum = (r * 77 + g * 150 + b * 29) >> 8;
        rSum += r;
        gSum += g;
        bSum += b;
        lSum += lum;
        lSqSum += lum * lum;
        floorCount++;
      }
    }
  }

  const meanR = floorCount > 0 ? rSum / floorCount : 120;
  const meanG = floorCount > 0 ? gSum / floorCount : 120;
  const meanB = floorCount > 0 ? bSum / floorCount : 120;
  const meanL = floorCount > 0 ? lSum / floorCount : 120;
  const floorStd = floorCount > 0 ? Math.sqrt(Math.max(0, lSqSum / floorCount - meanL * meanL)) : 12;
  const colorThreshold = clamp(28 + floorStd * 1.4, 30, 88);
  const gradThreshold = clamp(16 + floorStd * 0.6, 18, 52);

  const minY = Math.floor(height * 0.22);
  const maxY = height - 4;
  const samples: WallColumnSample[] = [];

  for (let i = 0; i < columnCount; i++) {
    const nx = (i + 0.5) / columnCount;
    const hitFurniture = pointCoveredByFurniture(nx, furnitureBoxes);
    if (hitFurniture) {
      samples.push({
        nx,
        boundaryNy: clamp(hitFurniture.ny + hitFurniture.nh, 0.25, 0.96),
        kind: 'furniture',
        distanceMm: 0,
        worldXMm: 0,
        worldYMm: 0,
        confidence: hitFurniture.score,
        furnitureLabel: hitFurniture.labelEs,
      });
      continue;
    }

    const px = clamp(Math.floor(nx * width), 2, width - 3);
    let foundY = -1;
    let bestScore = 0;

    for (let y = maxY; y >= minY; y -= 2) {
      const o = (y * width + px) * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];

      // Distancia cromática respecto al color medio del piso
      const dr = r - meanR;
      const dg = g - meanG;
      const db = b - meanB;
      const colorDist = Math.sqrt(dr * dr + dg * dg + db * db);

      // Gradiente vertical en ventana de 3 px (borde nítido de zócalo/muro)
      const oUp = (Math.max(0, y - 3) * width + px) * 4;
      const oDn = (Math.min(height - 1, y + 3) * width + px) * 4;
      const grad =
        (Math.abs(rgba[oUp] - rgba[oDn]) +
          Math.abs(rgba[oUp + 1] - rgba[oDn + 1]) +
          Math.abs(rgba[oUp + 2] - rgba[oDn + 2])) /
        3;

      if (colorDist > colorThreshold || grad > gradThreshold) {
        // Exigir consistencia arriba para no disparar con una sombra o raya del piso
        const oAbove = (Math.max(0, y - 6) * width + px) * 4;
        const distAbove = Math.hypot(
          rgba[oAbove] - meanR,
          rgba[oAbove + 1] - meanG,
          rgba[oAbove + 2] - meanB
        );
        if (distAbove > colorThreshold * 0.72 || grad > gradThreshold * 1.15) {
          foundY = y;
          bestScore = clamp(Math.max(colorDist / 120, grad / 70), 0.25, 1);
          break;
        }
      }
    }

    if (foundY < 0) {
      samples.push({
        nx,
        boundaryNy: 0.56,
        kind: 'unknown',
        distanceMm: 0,
        worldXMm: 0,
        worldYMm: 0,
        confidence: 0,
      });
      continue;
    }

    const boundaryNy = foundY / height;
    const rayYawDeg = pose.yawDeg + (nx - 0.5) * fovH;
    const rayPitchDeg = pose.pitchDownDeg + (boundaryNy - 0.5) * fovV;

    if (rayPitchDeg <= 4) {
      samples.push({
        nx,
        boundaryNy,
        kind: 'unknown',
        distanceMm: 0,
        worldXMm: 0,
        worldYMm: 0,
        confidence: 0,
      });
      continue;
    }

    const rad = (clamp(rayPitchDeg, 4, 82) * Math.PI) / 180;
    const distanceMm = Math.round(clamp(safeHeight / Math.tan(rad), 700, 9000));
    const worldPt = projectCornerPointMm(distanceMm, rayYawDeg);

    samples.push({
      nx,
      boundaryNy,
      kind: 'wall',
      distanceMm,
      worldXMm: worldPt.x,
      worldYMm: worldPt.y,
      confidence: bestScore,
    });
  }

  return samples;
}

/**
 * Proyecta la base central de una caja de mueble detectada sobre el plano del piso.
 */
export function projectFurnitureBoxToWorld(
  box: DetectedSemanticObject,
  cameraHeightMm: number,
  pose: PoseAngles
): { xMm: number; yMm: number; distanceMm: number } {
  const fovH = pose.fovHDeg ?? DEFAULT_FOV_H;
  const fovV = pose.fovVDeg ?? DEFAULT_FOV_V;
  const cx = box.nx + box.nw * 0.5;
  const bottomY = clamp(box.ny + box.nh, 0.3, 0.99);

  const rayYawDeg = pose.yawDeg + (cx - 0.5) * fovH;
  const rayPitchDeg = clamp(pose.pitchDownDeg + (bottomY - 0.5) * fovV, 6, 80);
  const rad = (rayPitchDeg * Math.PI) / 180;
  const distanceMm = Math.round(clamp(cameraHeightMm / Math.tan(rad), 600, 7500));
  const pt = projectCornerPointMm(distanceMm, rayYawDeg);

  return { xMm: pt.x, yMm: pt.y, distanceMm };
}

/**
 * Escala todo el polígono para que el muro `wallIndex` mida exactamente `targetLengthMm`.
 */
export function scaleVerticesByReferenceWall(
  vertices: Point2D[],
  wallIndex: number,
  targetLengthMm: number
): { vertices: Point2D[]; scaleFactor: number } {
  if (vertices.length < 3 || !Number.isFinite(targetLengthMm) || targetLengthMm <= 200) {
    return { vertices: vertices.map((v) => ({ ...v })), scaleFactor: 1 };
  }

  const idx = ((wallIndex % vertices.length) + vertices.length) % vertices.length;
  const a = vertices[idx];
  const b = vertices[(idx + 1) % vertices.length];
  const currentLen = Math.hypot(b.x - a.x, b.y - a.y);
  if (currentLen < 100) {
    return { vertices: vertices.map((v) => ({ ...v })), scaleFactor: 1 };
  }

  const scaleFactor = clamp(targetLengthMm / currentLen, 0.2, 5);
  const scaled = vertices.map((v) => ({ x: v.x * scaleFactor, y: v.y * scaleFactor }));
  const minX = Math.min(...scaled.map((v) => v.x));
  const minY = Math.min(...scaled.map((v) => v.y));

  return {
    vertices: scaled.map((v) => ({
      x: Math.round((v.x - minX) / 50) * 50,
      y: Math.round((v.y - minY) / 50) * 50,
    })),
    scaleFactor,
  };
}

function perpDistPointToSeg(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

function simplifyClosedPolygonFallback(pts: Point2D[], toleranceMm: number): Point2D[] {
  if (pts.length <= 4) return pts;
  const keep = new Array<boolean>(pts.length).fill(false);
  keep[0] = true;

  let farIdx = 0;
  let farDist = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[0].x, pts[i].y - pts[0].y);
    if (d > farDist) {
      farDist = d;
      farIdx = i;
    }
  }
  keep[farIdx] = true;

  const mark = (start: number, end: number) => {
    if (end <= start + 1) return;
    let maxD = -1;
    let idx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = perpDistPointToSeg(pts[i], pts[start], pts[end % pts.length]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx > 0 && maxD > toleranceMm) {
      keep[idx] = true;
      mark(start, idx);
      mark(idx, end);
    }
  };

  mark(0, farIdx);
  mark(farIdx, pts.length);

  const out: Point2D[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out.length >= 3 ? out : pts.slice(0, 3);
}

/**
 * Acumulador en vivo que separa paredes y muebles desde el flujo de cámara,
 * construye el polígono automáticamente al girar 360° y agrupa muebles repetidos.
 */
export class LiveRoomMapper {
  private bins: number[][];
  private sectors: boolean[];
  private furniture: MappedFurnitureItem[];
  private manualCorners: CapturedCorner[];
  private lastYawDeg = 0;

  constructor() {
    this.bins = Array.from({ length: BIN_COUNT }, () => []);
    this.sectors = new Array<boolean>(SECTOR_COUNT).fill(false);
    this.furniture = [];
    this.manualCorners = [];
  }

  reset(): void {
    for (let i = 0; i < BIN_COUNT; i++) this.bins[i] = [];
    this.sectors.fill(false);
    this.furniture = [];
    this.manualCorners = [];
    this.lastYawDeg = 0;
  }

  addManualCorner(corner: CapturedCorner): void {
    this.manualCorners.push(corner);
  }

  undoManualCorner(): void {
    this.manualCorners.pop();
  }

  getManualCorners(): CapturedCorner[] {
    return this.manualCorners;
  }

  ingestFrame(
    columns: WallColumnSample[],
    furnitureBoxes: DetectedSemanticObject[],
    cameraHeightMm: number,
    pose: PoseAngles,
    nowMs: number
  ): void {
    const yawNorm = normalizeDeg360(pose.yawDeg);
    this.lastYawDeg = yawNorm;
    const secIdx = Math.floor(yawNorm / (360 / SECTOR_COUNT)) % SECTOR_COUNT;
    this.sectors[secIdx] = true;

    const fovH = pose.fovHDeg ?? DEFAULT_FOV_H;

    // 1) Acumular solo muestras clasificadas como 'wall' (muebles excluidos)
    for (let i = 0; i < columns.length; i++) {
      const c = columns[i];
      if (c.kind !== 'wall' || c.distanceMm <= 0) continue;
      const rayYaw = normalizeDeg360(pose.yawDeg + (c.nx - 0.5) * fovH);
      const binIdx = Math.floor(rayYaw / (360 / BIN_COUNT)) % BIN_COUNT;
      const bucket = this.bins[binIdx];
      bucket.push(c.distanceMm);
      if (bucket.length > MAX_BIN_SAMPLES) {
        bucket.shift();
      }
      const raySec = Math.floor(rayYaw / (360 / SECTOR_COUNT)) % SECTOR_COUNT;
      this.sectors[raySec] = true;
    }

    // 2) Agrupar muebles detectados por IA en el plano 2D
    for (let i = 0; i < furnitureBoxes.length; i++) {
      const box = furnitureBoxes[i];
      const proj = projectFurnitureBoxToWorld(box, cameraHeightMm, pose);
      let matched: MappedFurnitureItem | null = null;
      let bestDist = CLUSTER_RADIUS_MM;

      for (let j = 0; j < this.furniture.length; j++) {
        const f = this.furniture[j];
        if (f.labelEs !== box.labelEs) continue;
        const d = Math.hypot(f.xMm - proj.xMm, f.yMm - proj.yMm);
        if (d < bestDist) {
          bestDist = d;
          matched = f;
        }
      }

      if (matched) {
        const n = matched.observations;
        matched.xMm = Math.round((matched.xMm * n + proj.xMm) / (n + 1));
        matched.yMm = Math.round((matched.yMm * n + proj.yMm) / (n + 1));
        matched.observations = n + 1;
        matched.lastSeenMs = nowMs;
      } else {
        this.furniture.push({
          id: `det-${Date.now()}-${this.furniture.length + 1}`,
          labelEs: box.labelEs,
          category: box.category,
          suggestedPreset: box.suggestedPreset,
          xMm: proj.xMm,
          yMm: proj.yMm,
          widthMm: box.approxSizeMm.w,
          heightMm: box.approxSizeMm.h,
          depthMm: box.approxSizeMm.d,
          observations: 1,
          lastSeenMs: nowMs,
        });
      }
    }
  }

  buildSnapshot(snapMm = 50): LiveMapSnapshot {
    const wallPointsWorld: Point2D[] = [];
    const activeBinAngles: number[] = [];

    for (let i = 0; i < BIN_COUNT; i++) {
      const bucket = this.bins[i];
      if (bucket.length === 0) continue;
      const dist = median(bucket);
      const angleDeg = (i + 0.5) * (360 / BIN_COUNT);
      wallPointsWorld.push(projectCornerPointMm(dist, angleDeg));
      activeBinAngles.push(angleDeg);
    }

    const mappedBins = wallPointsWorld.length;
    const coveredCount = this.sectors.reduce((acc, v) => acc + (v ? 1 : 0), 0);
    const coveragePct = Math.round((coveredCount / SECTOR_COUNT) * 100);

    // Determinar amplitud angular cubierta
    let angleSpanDeg = 0;
    if (activeBinAngles.length >= 2) {
      let maxGap = 0;
      for (let i = 0; i < activeBinAngles.length; i++) {
        const a = activeBinAngles[i];
        const b = activeBinAngles[(i + 1) % activeBinAngles.length];
        const gap = i === activeBinAngles.length - 1 ? 360 - a + b : b - a;
        if (gap > maxGap) maxGap = gap;
      }
      angleSpanDeg = 360 - maxGap;
    }

    let autoPolygonWorld: Point2D[] = [];
    let autoPolygonNormalized: Point2D[] = [];
    let worldOffsetX = 0;
    let worldOffsetY = 0;

    if (this.manualCorners.length >= 3) {
      autoPolygonWorld = this.manualCorners.map((c) => ({ x: c.pointMm.x, y: c.pointMm.y }));
      worldOffsetX = Math.min(...autoPolygonWorld.map((p) => p.x));
      worldOffsetY = Math.min(...autoPolygonWorld.map((p) => p.y));
      autoPolygonNormalized = buildRoomVerticesFromCaptures(this.manualCorners, snapMm);
    } else if (mappedBins >= 6 && angleSpanDeg >= 90) {
      // Suavizado ligero circular de 3 vecinos para limpiar ruido de borde
      const smoothed: Point2D[] = wallPointsWorld.map((pt, idx) => {
        const prev = wallPointsWorld[(idx - 1 + mappedBins) % mappedBins];
        const next = wallPointsWorld[(idx + 1) % mappedBins];
        return {
          x: Math.round(prev.x * 0.25 + pt.x * 0.5 + next.x * 0.25),
          y: Math.round(prev.y * 0.25 + pt.y * 0.5 + next.y * 0.25),
        };
      });

      let simplified = simplifyPolygon2DWasm(smoothed, 180) ?? simplifyClosedPolygonFallback(smoothed, 180);
      if (simplified.length > 10) {
        simplified = simplifyPolygon2DWasm(smoothed, 300) ?? simplifyClosedPolygonFallback(smoothed, 300);
      }
      if (simplified.length > 10) {
        simplified = simplified.slice(0, 10);
      }

      if (simplified.length >= 3) {
        autoPolygonWorld = simplified;
        worldOffsetX = Math.min(...simplified.map((p) => p.x));
        worldOffsetY = Math.min(...simplified.map((p) => p.y));
        autoPolygonNormalized = simplified.map((p) => ({
          x: Math.round((p.x - worldOffsetX) / snapMm) * snapMm,
          y: Math.round((p.y - worldOffsetY) / snapMm) * snapMm,
        }));
      }
    }

    const areaM2 = autoPolygonNormalized.length >= 3 ? computeFloorAreaM2(autoPolygonNormalized) : 0;
    const confirmedFurniture = this.furniture.filter((f) => f.observations >= 2);
    const isReadyToBuild = autoPolygonNormalized.length >= 3;

    let statusHint: string;
    if (!isReadyToBuild) {
      statusHint = 'Gira despacio mostrando la unión piso-pared';
    } else if (coveredCount < SECTOR_COUNT) {
      let bestStart = 0;
      let bestLen = 0;
      let curStart = 0;
      let curLen = 0;
      for (let i = 0; i < SECTOR_COUNT * 2; i++) {
        const idx = i % SECTOR_COUNT;
        if (!this.sectors[idx]) {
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
      const midYaw = ((bestStart + bestLen / 2) % SECTOR_COUNT) * (360 / SECTOR_COUNT);
      const rel = normalizeDeg360(midYaw - this.lastYawDeg);
      let dir = 'al frente';
      if (rel >= 35 && rel < 145) dir = 'a la derecha';
      else if (rel >= 145 && rel < 215) dir = 'atrás';
      else if (rel >= 215 && rel < 325) dir = 'a la izquierda';
      const gapDeg = bestLen * (360 / SECTOR_COUNT);
      statusHint = `Falta escanear ~${gapDeg}° ${dir}`;
    } else {
      statusHint = `Mapeo 360° listo · ${autoPolygonNormalized.length} muros · ${confirmedFurniture.length} mueble(s)`;
    }

    return {
      coveragePct,
      coveredSectors: this.sectors.slice(),
      mappedBins,
      totalBins: BIN_COUNT,
      wallPointsWorld,
      autoPolygonWorld,
      autoPolygonNormalized,
      worldOffsetX,
      worldOffsetY,
      areaM2,
      furniture: confirmedFurniture,
      statusHint,
      isReadyToBuild,
    };
  }
}

/**
 * Convierte los muebles detectados (observados >= 2 veces y con preset paramétrico)
 * en modelos 3D editables posicionados dentro del plano normalizado.
 */
export function mappedFurnitureToCustomModels(
  furniture: MappedFurnitureItem[],
  roomVertices: Point2D[],
  worldOffsetX: number,
  worldOffsetY: number,
  scaleFactor = 1
): CustomModel[] {
  if (roomVertices.length < 3) return [];
  const minX = Math.min(...roomVertices.map((v) => v.x));
  const maxX = Math.max(...roomVertices.map((v) => v.x));
  const minY = Math.min(...roomVertices.map((v) => v.y));
  const maxY = Math.max(...roomVertices.map((v) => v.y));

  const models: CustomModel[] = [];
  for (let i = 0; i < furniture.length; i++) {
    const f = furniture[i];
    if (f.observations < 2 || !f.suggestedPreset) continue;
    const preset = createModelPreset(f.suggestedPreset, `ai-${i + 1}`);
    preset.name = `${f.labelEs} (IA)`;
    const rawX = (f.xMm - worldOffsetX) * scaleFactor;
    const rawY = (f.yMm - worldOffsetY) * scaleFactor;
    preset.posXMm = Math.round(clamp(rawX, minX + 250, Math.max(minX + 250, maxX - 250)));
    preset.posZMm = Math.round(clamp(rawY, minY + 250, Math.max(minY + 250, maxY - 250)));
    models.push(preset);
  }
  return models;
}
