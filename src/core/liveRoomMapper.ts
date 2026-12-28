import {
  buildRoomVerticesFromCaptures,
  projectCornerPointMm,
  type CapturedCorner,
} from './roomRecorder';
import type { DetectedSemanticObject, SemanticCategory } from './semanticDetector';
import { createModelPreset, type CustomModel, type ModelPresetType, type Point2D } from './types';
import { computeFloorAreaM2 } from './webxr';

export type ColumnSampleKind = 'wall' | 'wall_behind_furniture' | 'furniture_occluded' | 'unknown';
export type RoomShapeKind = 'rect' | 'l_shape' | 'irregular' | 'manual' | 'none';

export interface WallColumnSample {
  nx: number;
  boundaryNy: number;
  ceilingNy?: number;
  source?: 'ceiling' | 'floor' | 'both';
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
  shapeKind: RoomShapeKind;
  behindFurnitureCount: number;
  statusHint: string;
  isReadyToBuild: boolean;
}

export interface PoseAngles {
  yawDeg: number;
  pitchDownDeg: number;
  fovHDeg?: number;
  fovVDeg?: number;
  ceilingHeightMm?: number;
}

const DEFAULT_FOV_H = 62;
const DEFAULT_FOV_V = 46;
const DEFAULT_CEILING_MM = 2400;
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

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = clamp(p * (sorted.length - 1), 0, sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function pointCoveredByFurniture(
  nx: number,
  furnitureBoxes: DetectedSemanticObject[]
): DetectedSemanticObject | null {
  for (let i = 0; i < furnitureBoxes.length; i++) {
    const b = furnitureBoxes[i];
    if (b.ny + b.nh >= 0.45 && nx >= b.nx && nx <= b.nx + b.nw) {
      return b;
    }
  }
  return null;
}

/**
 * Detector dual de muros en vivo:
 * 1) Escaneo CIELO -> PARED (arriba hacia abajo): ve la pared DETRÁS de sillas, mesas y estantes.
 * 2) Escaneo PISO -> PARED (abajo hacia arriba): solo en columnas despejadas sin muebles.
 * Los muebles detectados por IA nunca generan muros ni cajas en el plano: solo enmascaran la zona baja.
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
  const safeCeiling = clamp(pose.ceilingHeightMm ?? DEFAULT_CEILING_MM, safeHeight + 350, 5000);
  const headroomMm = safeCeiling - safeHeight;

  // Estadística adaptativa del CIELO (12% superior)
  const ceilEndY = Math.max(4, Math.floor(height * 0.12));
  let crSum = 0, cgSum = 0, cbSum = 0, clSum = 0, clSqSum = 0, cCount = 0;
  for (let y = 2; y < ceilEndY; y += 2) {
    const row = y * width * 4;
    for (let x = 2; x < width - 2; x += 4) {
      const o = row + x * 4;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      crSum += r; cgSum += g; cbSum += b;
      clSum += lum; clSqSum += lum * lum;
      cCount++;
    }
  }
  const cMeanR = cCount > 0 ? crSum / cCount : 210;
  const cMeanG = cCount > 0 ? cgSum / cCount : 210;
  const cMeanB = cCount > 0 ? cbSum / cCount : 210;
  const cMeanL = cCount > 0 ? clSum / cCount : 210;
  const ceilStd = cCount > 0 ? Math.sqrt(Math.max(0, clSqSum / cCount - cMeanL * cMeanL)) : 10;
  const ceilColorThresh = clamp(20 + ceilStd * 1.3, 22, 72);
  const ceilGradThresh = clamp(12 + ceilStd * 0.55, 14, 44);

  // Estadística adaptativa del PISO (16% inferior fuera de cajas de muebles)
  const floorStartY = Math.floor(height * 0.84);
  let rSum = 0, gSum = 0, bSum = 0, lSum = 0, lSqSum = 0, floorCount = 0;
  for (let y = floorStartY; y < height - 1; y += 2) {
    const row = y * width * 4;
    for (let x = 2; x < width - 2; x += 4) {
      if (pointCoveredByFurniture(x / width, furnitureBoxes)) continue;
      const o = row + x * 4;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      rSum += r; gSum += g; bSum += b;
      lSum += lum; lSqSum += lum * lum;
      floorCount++;
    }
  }
  if (floorCount < 10) {
    for (let y = floorStartY; y < height - 1; y += 2) {
      const row = y * width * 4;
      for (let x = 2; x < width - 2; x += 4) {
        const o = row + x * 4;
        const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
        const lum = (r * 77 + g * 150 + b * 29) >> 8;
        rSum += r; gSum += g; bSum += b;
        lSum += lum; lSqSum += lum * lum;
        floorCount++;
      }
    }
  }
  const fMeanR = floorCount > 0 ? rSum / floorCount : 120;
  const fMeanG = floorCount > 0 ? gSum / floorCount : 120;
  const fMeanB = floorCount > 0 ? bSum / floorCount : 120;
  const fMeanL = floorCount > 0 ? lSum / floorCount : 120;
  const floorStd = floorCount > 0 ? Math.sqrt(Math.max(0, lSqSum / floorCount - fMeanL * fMeanL)) : 12;
  const floorColorThresh = clamp(28 + floorStd * 1.4, 30, 88);
  const floorGradThresh = clamp(16 + floorStd * 0.6, 18, 52);

  const minFloorScanY = Math.floor(height * 0.35);
  const maxFloorScanY = height - 4;
  const samples: WallColumnSample[] = [];

  for (let i = 0; i < columnCount; i++) {
    const nx = (i + 0.5) / columnCount;
    const px = clamp(Math.floor(nx * width), 2, width - 3);
    const rayYawDeg = pose.yawDeg + (nx - 0.5) * fovH;
    const hitFurniture = pointCoveredByFurniture(nx, furnitureBoxes);

    // 1) Escaneo CIELO -> PARED (siempre se intenta, incluso sobre muebles)
    const furnTopPx = hitFurniture ? Math.floor(hitFurniture.ny * height) - 2 : height;
    const maxCeilScanY = clamp(Math.min(Math.floor(height * 0.58), furnTopPx), 8, Math.floor(height * 0.58));
    let ceilY = -1;
    let ceilConf = 0;
    let ceilDistMm = 0;

    if (headroomMm >= 300) {
      for (let y = 4; y <= maxCeilScanY; y += 2) {
        const o = (y * width + px) * 4;
        const cDist = Math.hypot(
          rgba[o] - cMeanR,
          rgba[o + 1] - cMeanG,
          rgba[o + 2] - cMeanB
        );
        const oUp = (Math.max(0, y - 3) * width + px) * 4;
        const oDn = (Math.min(height - 1, y + 3) * width + px) * 4;
        const grad =
          (Math.abs(rgba[oUp] - rgba[oDn]) +
            Math.abs(rgba[oUp + 1] - rgba[oDn + 1]) +
            Math.abs(rgba[oUp + 2] - rgba[oDn + 2])) /
          3;

        if (cDist > ceilColorThresh || grad > ceilGradThresh) {
          const oBelow = (Math.min(height - 1, y + 5) * width + px) * 4;
          const distBelow = Math.hypot(
            rgba[oBelow] - cMeanR,
            rgba[oBelow + 1] - cMeanG,
            rgba[oBelow + 2] - cMeanB
          );
          if (distBelow > ceilColorThresh * 0.68 || grad > ceilGradThresh * 1.15) {
            const cNy = y / height;
            const rayUpDeg = -pose.pitchDownDeg + (0.5 - cNy) * fovV;
            if (rayUpDeg > 3.5) {
              const rad = (clamp(rayUpDeg, 3.5, 80) * Math.PI) / 180;
              ceilDistMm = Math.round(clamp(headroomMm / Math.tan(rad), 700, 9000));
              ceilY = y;
              ceilConf = clamp(Math.max(cDist / 100, grad / 60), 0.3, 1);
            }
            break;
          }
        }
      }
    }

    // 2) Escaneo PISO -> PARED (solo si NO está tapado por muebles)
    let floorY = -1;
    let floorConf = 0;
    let floorDistMm = 0;

    if (!hitFurniture) {
      for (let y = maxFloorScanY; y >= minFloorScanY; y -= 2) {
        const o = (y * width + px) * 4;
        const fDist = Math.hypot(
          rgba[o] - fMeanR,
          rgba[o + 1] - fMeanG,
          rgba[o + 2] - fMeanB
        );
        const oUp = (Math.max(0, y - 3) * width + px) * 4;
        const oDn = (Math.min(height - 1, y + 3) * width + px) * 4;
        const grad =
          (Math.abs(rgba[oUp] - rgba[oDn]) +
            Math.abs(rgba[oUp + 1] - rgba[oDn + 1]) +
            Math.abs(rgba[oUp + 2] - rgba[oDn + 2])) /
          3;

        if (fDist > floorColorThresh || grad > floorGradThresh) {
          const oAbove = (Math.max(0, y - 6) * width + px) * 4;
          const distAbove = Math.hypot(
            rgba[oAbove] - fMeanR,
            rgba[oAbove + 1] - fMeanG,
            rgba[oAbove + 2] - fMeanB
          );
          if (distAbove > floorColorThresh * 0.72 || grad > floorGradThresh * 1.15) {
            const fNy = y / height;
            const rayPitchDeg = pose.pitchDownDeg + (fNy - 0.5) * fovV;
            if (rayPitchDeg > 4) {
              const rad = (clamp(rayPitchDeg, 4, 82) * Math.PI) / 180;
              floorDistMm = Math.round(clamp(safeHeight / Math.tan(rad), 700, 9000));
              floorY = y;
              floorConf = clamp(Math.max(fDist / 120, grad / 70), 0.25, 1);
            }
            break;
          }
        }
      }
    }

    // 3) Fusión inteligente: cielo + piso (o pared detrás del mueble via cielo)
    if (hitFurniture && ceilY >= 0) {
      const worldPt = projectCornerPointMm(ceilDistMm, rayYawDeg);
      samples.push({
        nx,
        boundaryNy: ceilY / height,
        ceilingNy: ceilY / height,
        source: 'ceiling',
        kind: 'wall_behind_furniture',
        distanceMm: ceilDistMm,
        worldXMm: worldPt.x,
        worldYMm: worldPt.y,
        confidence: ceilConf,
        furnitureLabel: hitFurniture.labelEs,
      });
    } else if (ceilY >= 0 && floorY >= 0) {
      const relDiff = Math.abs(ceilDistMm - floorDistMm) / Math.max(ceilDistMm, floorDistMm);
      const fusedDist =
        relDiff < 0.45
          ? Math.round(ceilDistMm * 0.55 + floorDistMm * 0.45)
          : ceilConf >= floorConf
            ? ceilDistMm
            : floorDistMm;
      const worldPt = projectCornerPointMm(fusedDist, rayYawDeg);
      samples.push({
        nx,
        boundaryNy: floorY / height,
        ceilingNy: ceilY / height,
        source: 'both',
        kind: 'wall',
        distanceMm: fusedDist,
        worldXMm: worldPt.x,
        worldYMm: worldPt.y,
        confidence: Math.max(ceilConf, floorConf),
      });
    } else if (ceilY >= 0) {
      const worldPt = projectCornerPointMm(ceilDistMm, rayYawDeg);
      samples.push({
        nx,
        boundaryNy: ceilY / height,
        ceilingNy: ceilY / height,
        source: 'ceiling',
        kind: 'wall',
        distanceMm: ceilDistMm,
        worldXMm: worldPt.x,
        worldYMm: worldPt.y,
        confidence: ceilConf,
      });
    } else if (floorY >= 0) {
      const worldPt = projectCornerPointMm(floorDistMm, rayYawDeg);
      samples.push({
        nx,
        boundaryNy: floorY / height,
        source: 'floor',
        kind: 'wall',
        distanceMm: floorDistMm,
        worldXMm: worldPt.x,
        worldYMm: worldPt.y,
        confidence: floorConf,
      });
    } else if (hitFurniture) {
      samples.push({
        nx,
        boundaryNy: clamp(hitFurniture.ny + hitFurniture.nh, 0.25, 0.96),
        kind: 'furniture_occluded',
        distanceMm: 0,
        worldXMm: 0,
        worldYMm: 0,
        confidence: hitFurniture.score,
        furnitureLabel: hitFurniture.labelEs,
      });
    } else {
      samples.push({
        nx,
        boundaryNy: 0.56,
        kind: 'unknown',
        distanceMm: 0,
        worldXMm: 0,
        worldYMm: 0,
        confidence: 0,
      });
    }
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

/**
 * Escala un plano rectangular (4 vértices) a exactamente `targetWidthMm × targetDepthMm`.
 */
export function scaleRectRoomDimensions(
  vertices: Point2D[],
  targetWidthMm: number,
  targetDepthMm: number
): Point2D[] {
  if (vertices.length !== 4) return vertices.map((v) => ({ ...v }));
  const w = Math.max(500, Math.round(targetWidthMm / 50) * 50);
  const d = Math.max(500, Math.round(targetDepthMm / 50) * 50);
  return [
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: d },
    { x: 0, y: d },
  ];
}

function meanDistToPolygonEdges(pts: Point2D[], poly: Point2D[]): number {
  let total = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    let best = Infinity;
    for (let j = 0; j < poly.length; j++) {
      const a = poly[j];
      const b = poly[(j + 1) % poly.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq > 1e-6 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1) : 0;
      const d = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
      if (d < best) best = d;
    }
    total += best;
  }
  return pts.length > 0 ? total / pts.length : 0;
}

function rdpClosedContour(pts: Point2D[], eps: number): Point2D[] {
  if (pts.length <= 4) return pts.slice();
  const closed = pts.concat([{ ...pts[0] }]);
  const run = (arr: Point2D[]): Point2D[] => {
    if (arr.length <= 2) return arr;
    const a = arr[0];
    const b = arr[arr.length - 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let maxD = -1;
    let idx = 0;
    for (let i = 1; i < arr.length - 1; i++) {
      const p = arr[i];
      const t = lenSq > 1e-6 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1) : 0;
      const d = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > eps && idx > 0) {
      return run(arr.slice(0, idx + 1)).slice(0, -1).concat(run(arr.slice(idx)));
    }
    return [a, b];
  };
  const simp = run(closed);
  return simp.length > 3 ? simp.slice(0, -1) : pts.slice();
}

function buildOrthogonalIrregularPolygon(rotPts: Point2D[], snapMm: number): Point2D[] | null {
  const simplified = rdpClosedContour(rotPts, 180);
  if (simplified.length < 4 || simplified.length > 16) return null;

  // Enderezar aristas cercanas a horizontal/vertical (<= 18°) y colapsar colineales
  const snapped: Point2D[] = simplified.map((p) => ({
    x: Math.round(p.x / snapMm) * snapMm,
    y: Math.round(p.y / snapMm) * snapMm,
  }));

  for (let i = 0; i < snapped.length; i++) {
    const a = snapped[i];
    const b = snapped[(i + 1) % snapped.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 100) continue;
    const ang = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
    if (ang <= 18 || ang >= 162) {
      const midY = Math.round(((a.y + b.y) * 0.5) / snapMm) * snapMm;
      a.y = midY;
      b.y = midY;
    } else if (Math.abs(ang - 90) <= 18) {
      const midX = Math.round(((a.x + b.x) * 0.5) / snapMm) * snapMm;
      a.x = midX;
      b.x = midX;
    }
  }

  // Filtrar vértices casi idénticos o colineales
  const clean: Point2D[] = [];
  for (let i = 0; i < snapped.length; i++) {
    const prev = clean[clean.length - 1];
    const cur = snapped[i];
    if (!prev || Math.hypot(cur.x - prev.x, cur.y - prev.y) >= 180) {
      clean.push(cur);
    }
  }
  if (clean.length < 4 || clean.length > 16) return null;
  if (computeFloorAreaM2(clean) < 1.0) return null;
  return clean;
}

/**
 * Ajusta un conjunto de puntos de pared ruidosos (con picos u oclusiones) a un plano
 * arquitectónico limpio: rectángulo, forma en L o polígono irregular (U, nichos, quiebres).
 */
export function fitArchitecturalRoomPolygon(
  wallPointsWorld: Point2D[],
  snapMm = 50
): {
  worldPolygon: Point2D[];
  normalizedPolygon: Point2D[];
  shapeKind: 'rect' | 'l_shape' | 'irregular';
  dominantAngleRad: number;
} {
  if (wallPointsWorld.length < 3) {
    const fallbackRect: Point2D[] = [
      { x: 0, y: 0 },
      { x: 3000, y: 0 },
      { x: 3000, y: 2400 },
      { x: 0, y: 2400 },
    ];
    return {
      worldPolygon: fallbackRect.map((p) => ({ x: p.x - 1500, y: p.y - 1200 })),
      normalizedPolygon: fallbackRect,
      shapeKind: 'rect',
      dominantAngleRad: 0,
    };
  }

  // 1) Filtro circular de mediana radial (ventana de 5) para eliminar picos aislados
  const n = wallPointsWorld.length;
  const radii = wallPointsWorld.map((p) => Math.hypot(p.x, p.y));
  const angles = wallPointsWorld.map((p) => Math.atan2(p.y, p.x));
  const filtered: Point2D[] = [];
  const halfWin = n >= 5 ? 2 : 1;

  for (let i = 0; i < n; i++) {
    const win: number[] = [];
    for (let k = -halfWin; k <= halfWin; k++) {
      win.push(radii[(i + k + n) % n]);
    }
    const rMed = median(win);
    filtered.push({
      x: Math.cos(angles[i]) * rMed,
      y: Math.sin(angles[i]) * rMed,
    });
  }

  // 2) Estimar orientación Manhattan dominante theta0 ∈ [0, π/2) por voto ponderado de tangentes
  const votes = new Float64Array(90);
  for (let i = 0; i < n; i++) {
    const a = filtered[i];
    const b = filtered[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 40) continue;
    let deg = ((Math.atan2(dy, dx) * 180) / Math.PI) % 90;
    if (deg < 0) deg += 90;
    const bin = Math.floor(deg) % 90;
    votes[bin] += len;
  }

  let bestBin = 0;
  let bestScore = -1;
  for (let b = 0; b < 90; b++) {
    const s = votes[(b + 89) % 90] * 0.5 + votes[b] + votes[(b + 1) % 90] * 0.5;
    if (s > bestScore) {
      bestScore = s;
      bestBin = b;
    }
  }
  const dominantAngleRad = (bestBin * Math.PI) / 180;
  const cosA = Math.cos(-dominantAngleRad);
  const sinA = Math.sin(-dominantAngleRad);

  // 3) Rotar al marco Manhattan (u, v) y obtener límites robustos (percentil 12% - 88%)
  const rotPts: Point2D[] = filtered.map((p) => ({
    x: p.x * cosA - p.y * sinA,
    y: p.x * sinA + p.y * cosA,
  }));
  const us = rotPts.map((p) => p.x).sort((a, b) => a - b);
  const vs = rotPts.map((p) => p.y).sort((a, b) => a - b);

  let minU = percentile(us, 0.12);
  let maxU = percentile(us, 0.88);
  let minV = percentile(vs, 0.12);
  let maxV = percentile(vs, 0.88);

  if (maxU - minU < 1200) {
    const mid = (minU + maxU) / 2;
    minU = mid - 600;
    maxU = mid + 600;
  }
  if (maxV - minV < 1200) {
    const mid = (minV + maxV) / 2;
    minV = mid - 600;
    maxV = mid + 600;
  }

  const width = maxU - minU;
  const depth = maxV - minV;

  // Rectángulo limpio (CCW en coordenadas de piso -> área con signo positiva)
  let bestPoly: Point2D[] = [
    { x: minU, y: minV },
    { x: maxU, y: minV },
    { x: maxU, y: maxV },
    { x: minU, y: maxV },
  ];
  let bestShape: 'rect' | 'l_shape' | 'irregular' = 'rect';
  const rectErr = meanDistToPolygonEdges(rotPts, bestPoly);
  let bestErr = rectErr;

  // 4) Probar 4 posibles recortes en L; solo aceptar si la esquina está realmente vacía y mejora >= 35%
  if (n >= 16 && rectErr > 120) {
    const midU = (minU + maxU) / 2;
    const midV = (minV + maxV) / 2;
    const corners: Array<'TR' | 'BR' | 'BL' | 'TL'> = ['TR', 'BR', 'BL', 'TL'];

    for (const corner of corners) {
      let notchCount = 0;
      for (const p of rotPts) {
        const inRight = p.x > midU;
        const inBottom = p.y > midV;
        const inNotch =
          (corner === 'TR' && inRight && !inBottom) ||
          (corner === 'BR' && inRight && inBottom) ||
          (corner === 'BL' && !inRight && inBottom) ||
          (corner === 'TL' && !inRight && !inBottom);
        if (inNotch) notchCount++;
      }
      if (notchCount / n >= 0.03) continue;

      const uLegs = rotPts.filter((p) => (corner === 'TR' || corner === 'BR' ? p.x > minU + width * 0.25 : p.x < maxU - width * 0.25));
      const vLegs = rotPts.filter((p) => (corner === 'BR' || corner === 'BL' ? p.y > minV + depth * 0.25 : p.y < maxV - depth * 0.25));
      if (uLegs.length < 4 || vLegs.length < 4) continue;

      const cutU = clamp(
        corner === 'TR' || corner === 'BR' ? midU : midU,
        minU + width * 0.25,
        minU + width * 0.72
      );
      const cutV = clamp(
        corner === 'BR' || corner === 'BL' ? midV : midV,
        minV + depth * 0.25,
        minV + depth * 0.72
      );

      let candidate: Point2D[];
      if (corner === 'TR') {
        candidate = [
          { x: minU, y: minV },
          { x: cutU, y: minV },
          { x: cutU, y: cutV },
          { x: maxU, y: cutV },
          { x: maxU, y: maxV },
          { x: minU, y: maxV },
        ];
      } else if (corner === 'BR') {
        candidate = [
          { x: minU, y: minV },
          { x: maxU, y: minV },
          { x: maxU, y: cutV },
          { x: cutU, y: cutV },
          { x: cutU, y: maxV },
          { x: minU, y: maxV },
        ];
      } else if (corner === 'BL') {
        candidate = [
          { x: minU, y: minV },
          { x: maxU, y: minV },
          { x: maxU, y: maxV },
          { x: cutU, y: maxV },
          { x: cutU, y: cutV },
          { x: minU, y: cutV },
        ];
      } else {
        candidate = [
          { x: cutU, y: minV },
          { x: maxU, y: minV },
          { x: maxU, y: maxV },
          { x: minU, y: maxV },
          { x: minU, y: cutV },
          { x: cutU, y: cutV },
        ];
      }

      const lErr = meanDistToPolygonEdges(rotPts, candidate);
      if (lErr <= rectErr * 0.65 && lErr < bestErr) {
        bestErr = lErr;
        bestPoly = candidate;
        bestShape = 'l_shape';
      }
    }
  }

  // 5) Habitaciones irregulares (forma U, nichos, pilares salientes o closets empotrados)
  if (rotPts.length >= 12 && bestErr > 160) {
    const irregular = buildOrthogonalIrregularPolygon(rotPts, snapMm);
    if (irregular) {
      const irrErr = meanDistToPolygonEdges(rotPts, irregular);
      if (irrErr <= bestErr * 0.78) {
        bestErr = irrErr;
        bestPoly = irregular;
        bestShape = 'irregular';
      }
    }
  }

  // Normalizar eje-alineado (minX=0, minY=0) y con snap
  const nMinX = Math.min(...bestPoly.map((p) => p.x));
  const nMinY = Math.min(...bestPoly.map((p) => p.y));
  const normalizedPolygon = bestPoly.map((p) => ({
    x: Math.round((p.x - nMinX) / snapMm) * snapMm,
    y: Math.round((p.y - nMinY) / snapMm) * snapMm,
  }));

  // Rotar de vuelta al espacio de cámara para overlay 3D exacto
  const cosB = Math.cos(dominantAngleRad);
  const sinB = Math.sin(dominantAngleRad);
  const worldPolygon = bestPoly.map((p) => ({
    x: Math.round(p.x * cosB - p.y * sinB),
    y: Math.round(p.x * sinB + p.y * cosB),
  }));

  return {
    worldPolygon,
    normalizedPolygon,
    shapeKind: bestShape,
    dominantAngleRad,
  };
}

/**
 * Acumulador en vivo enfocado 100% en paredes (incluso detrás de muebles vía línea de cielo).
 * Ajusta los rayos filtrados a un plano arquitectónico recto (rectángulo o L).
 */
export class LiveRoomMapper {
  private bins: number[][];
  private sectors: boolean[];
  private furniture: MappedFurnitureItem[];
  private manualCorners: CapturedCorner[];
  private lastYawDeg = 0;
  private behindFurnitureHits = 0;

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
    this.behindFurnitureHits = 0;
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

    // 1) Acumular paredes despejadas Y paredes detectadas detrás de muebles (via cielo)
    for (let i = 0; i < columns.length; i++) {
      const c = columns[i];
      if ((c.kind !== 'wall' && c.kind !== 'wall_behind_furniture') || c.distanceMm <= 0) continue;
      if (c.kind === 'wall_behind_furniture') {
        this.behindFurnitureHits += 1;
      }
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

    // 2) Seguimiento interno ligero de muebles enmascarados (NO se agregan al plano 3D)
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
    let shapeKind: RoomShapeKind = 'none';

    if (this.manualCorners.length >= 3) {
      autoPolygonWorld = this.manualCorners.map((c) => ({ x: c.pointMm.x, y: c.pointMm.y }));
      worldOffsetX = Math.min(...autoPolygonWorld.map((p) => p.x));
      worldOffsetY = Math.min(...autoPolygonWorld.map((p) => p.y));
      autoPolygonNormalized = buildRoomVerticesFromCaptures(this.manualCorners, snapMm);
      shapeKind = 'manual';
    } else if (mappedBins >= 6 && angleSpanDeg >= 90) {
      const fit = fitArchitecturalRoomPolygon(wallPointsWorld, snapMm);
      autoPolygonWorld = fit.worldPolygon;
      autoPolygonNormalized = fit.normalizedPolygon;
      worldOffsetX = Math.min(...autoPolygonWorld.map((p) => p.x));
      worldOffsetY = Math.min(...autoPolygonWorld.map((p) => p.y));
      shapeKind = fit.shapeKind;
    }

    const areaM2 = autoPolygonNormalized.length >= 3 ? computeFloorAreaM2(autoPolygonNormalized) : 0;
    const confirmedFurniture = this.furniture.filter((f) => f.observations >= 2);
    const isReadyToBuild = autoPolygonNormalized.length >= 3;

    let statusHint: string;
    if (!isReadyToBuild) {
      statusHint = 'Gira despacio mostrando el borde cielo-pared o piso-pared';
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
      const shapeLabel = shapeKind === 'l_shape' ? 'En L' : shapeKind === 'rect' ? 'Rectangular' : 'Manual';
      statusHint = `Plano ${shapeLabel} listo · ${autoPolygonNormalized.length} muros (${areaM2} m²)`;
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
      shapeKind,
      behindFurnitureCount: this.behindFurnitureHits,
      statusHint,
      isReadyToBuild,
    };
  }
}

/**
 * Utilidad conservada para compatibilidad/tests.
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
