import {
  analyzeFloorWallProfile,
  fitArchitecturalRoomPolygon,
  LiveRoomMapper,
  scaleVerticesByReferenceWall,
  type RoomShapeKind,
  type WallColumnSample,
} from './liveRoomMapper';
import {
  computeExposureGains,
  extractDominantRoomColors,
  runMonteCarloRoomUncertainty,
  type RoomColorSwatch,
} from './roomColorPalette';
import {
  extractWallColumnsFromDepthMap,
  type NeuralDepthMap,
} from './neuralDepthWeb';
import { VisualRoomTracker } from './visualTracker';
import type { Point2D } from './types';
import { computeFloorAreaM2 } from './webxr';

export interface VideoFrameInput {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  timeSec: number;
  sharpness: number;
  neuralColumns?: WallColumnSample[];
  usedNeuralDepth?: boolean;
}

export interface VideoTo3DOptions {
  cameraHeightMm: number;
  ceilingHeightMm: number;
  durationSec: number;
}

export type DetectedShapeLabel = 'rect' | 'l_shape' | 'u_shape' | 'irregular';

export interface VideoTo3DReport {
  vertices: Point2D[];
  shapeKind: RoomShapeKind;
  detectedShape?: DetectedShapeLabel;
  areaM2: number;
  ceilingHeightMm: number;
  widthM: number;
  depthM: number;
  widthRangeM: [number, number | null];
  depthRangeM: [number, number | null];
  areaRangeM2: [number, number | null];
  lowerBoundOnly: boolean;
  confidenceScore: number; // 0..100
  confidenceLabel: 'alta' | 'media' | 'baja';
  coveragePct: number;
  keyframesUsed: number;
  fusedPointsCount: number;
  palette: RoomColorSwatch[];
  warnings: string[];
  meshObjText: string;
  plyText: string;
  wallPointsMm: Point2D[];
  avgSharpness: number;
  usedNeuralDepth?: boolean;
}

/**
 * Varianza del Laplaciano 3x3 sobre luminancia (inspirado en Srijjit-V/video-to-3d)
 * para descartar cuadros borrosos por movimiento rápido.
 */
export function computeLaplacianSharpness(gray: Uint8Array, w: number, h: number): number {
  if (w < 3 || h < 3 || gray.length < w * h) return 0;
  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const lap =
        gray[i - w] + gray[i + w] + gray[i - 1] + gray[i + 1] - 4 * gray[i];
      sum += lap;
      sumSq += lap * lap;
      count += 1;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return Math.max(0, sumSq / count - mean * mean);
}

/**
 * Divide la línea de tiempo en `targetCount` segmentos y elige el fotograma más nítido de cada uno.
 */
export function selectSharpKeyframes<T extends { timeSec: number; sharpness: number }>(
  frames: T[],
  targetCount: number
): T[] {
  if (frames.length <= targetCount || targetCount <= 0) {
    return frames.slice().sort((a, b) => a.timeSec - b.timeSec);
  }
  const sorted = frames.slice().sort((a, b) => a.timeSec - b.timeSec);
  const tMin = sorted[0].timeSec;
  const tMax = sorted[sorted.length - 1].timeSec;
  const span = Math.max(0.001, tMax - tMin);
  const bins: T[][] = Array.from({ length: targetCount }, () => []);

  for (const f of sorted) {
    const bi = Math.min(targetCount - 1, Math.floor(((f.timeSec - tMin) / span) * targetCount));
    bins[bi].push(f);
  }

  const picked: T[] = [];
  for (const bin of bins) {
    if (bin.length === 0) continue;
    let best = bin[0];
    for (let i = 1; i < bin.length; i++) {
      if (bin[i].sharpness > best.sharpness) best = bin[i];
    }
    picked.push(best);
  }
  return picked.sort((a, b) => a.timeSec - b.timeSec);
}

/**
 * Filtro de "flying pixels": elimina muestras de profundidad saltadas entre un objeto cercano
 * y la pared lejana (como en el pipeline robusto de video-to-3d).
 */
export function filterFlyingPixels(
  samples: WallColumnSample[],
  maxJumpMm = 650
): WallColumnSample[] {
  if (samples.length < 3) return samples.slice();
  const out: WallColumnSample[] = [];
  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i];
    if (cur.distanceMm <= 0) {
      out.push(cur);
      continue;
    }
    const prev = i > 0 ? samples[i - 1] : null;
    const next = i < samples.length - 1 ? samples[i + 1] : null;
    const prevJump = prev && prev.distanceMm > 0 ? Math.abs(cur.distanceMm - prev.distanceMm) : 0;
    const nextJump = next && next.distanceMm > 0 ? Math.abs(cur.distanceMm - next.distanceMm) : 0;

    if (prev && next && prev.distanceMm > 0 && next.distanceMm > 0 && prevJump > maxJumpMm && nextJump > maxJumpMm) {
      continue;
    }
    out.push(cur);
  }
  return out;
}

interface ColorVoxel {
  x: number;
  y: number;
  z: number;
  hits: number;
  views: number;
  lastFrame: number;
  sumR: number;
  sumG: number;
  sumB: number;
}

function buildObjAndColoredPly(
  voxelMap: Map<string, ColorVoxel>,
  vertices: Point2D[],
  ceilingHeightMm: number
): { objText: string; plyText: string; fusedCount: number; rgbBytes: Uint8Array } {
  const objLines: string[] = [
    '# PlanoCorte 3D - Video-to-3D (consenso multi-vista real)',
    'o Video3D_Walls',
  ];
  let vid = 1;
  const hM = ceilingHeightMm * 0.001;

  // Muros piso-a-cielo limpios
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    objLines.push(`v ${(a.x * 0.001).toFixed(3)} 0.000 ${(a.y * 0.001).toFixed(3)}`);
    objLines.push(`v ${(b.x * 0.001).toFixed(3)} 0.000 ${(b.y * 0.001).toFixed(3)}`);
    objLines.push(`v ${(b.x * 0.001).toFixed(3)} ${hM.toFixed(3)} ${(b.y * 0.001).toFixed(3)}`);
    objLines.push(`v ${(a.x * 0.001).toFixed(3)} ${hM.toFixed(3)} ${(a.y * 0.001).toFixed(3)}`);
    objLines.push(`f ${vid} ${vid + 1} ${vid + 2} ${vid + 3}`);
    vid += 4;
  }

  // Solo sobreviven vóxeles confirmados en >= 2 cuadros DISTINTOS
  const minX = vertices.length > 0 ? Math.min(...vertices.map((p) => p.x)) * 0.001 : 0;
  const minZ = vertices.length > 0 ? Math.min(...vertices.map((p) => p.y)) * 0.001 : 0;
  const pad = 0.055;
  const plyVerts: string[] = [];
  const rgbSamples: number[] = [];
  let fusedCount = 0;

  objLines.push('o Video3D_PointCloud_Quads');
  for (const v of voxelMap.values()) {
    if (v.views < 2) continue;
    fusedCount += 1;
    const r = Math.min(255, Math.max(0, Math.round(v.sumR / v.hits)));
    const g = Math.min(255, Math.max(0, Math.round(v.sumG / v.hits)));
    const b = Math.min(255, Math.max(0, Math.round(v.sumB / v.hits)));
    rgbSamples.push(r, g, b);

    const x = v.x - minX;
    const z = v.z - minZ;
    const y = Math.max(0.05, Math.min(hM, v.y));
    plyVerts.push(`${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(3)} ${r} ${g} ${b}`);

    if (fusedCount <= 1800) {
      objLines.push(`v ${(x - pad).toFixed(3)} ${(y - pad).toFixed(3)} ${z.toFixed(3)}`);
      objLines.push(`v ${(x + pad).toFixed(3)} ${(y - pad).toFixed(3)} ${z.toFixed(3)}`);
      objLines.push(`v ${(x + pad).toFixed(3)} ${(y + pad).toFixed(3)} ${z.toFixed(3)}`);
      objLines.push(`v ${(x - pad).toFixed(3)} ${(y + pad).toFixed(3)} ${z.toFixed(3)}`);
      objLines.push(`f ${vid} ${vid + 1} ${vid + 2} ${vid + 3}`);
      vid += 4;
    }
  }

  const plyHeader = [
    'ply',
    'format ascii 1.0',
    'comment PlanoCorte 3D - Video-to-3D colored point cloud',
    `element vertex ${plyVerts.length}`,
    'property float x',
    'property float y',
    'property float z',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'end_header',
  ];

  return {
    objText: objLines.join('\n'),
    plyText: plyHeader.concat(plyVerts).join('\n'),
    fusedCount,
    rgbBytes: Uint8Array.from(rgbSamples),
  };
}

function medianFrameLuma(rgba: Uint8ClampedArray, w: number, h: number): number {
  const n = Math.min(w * h, Math.floor(rgba.length / 4));
  if (n <= 0) return 120;
  const stride = Math.max(1, Math.floor(n / 600));
  const samples: number[] = [];
  for (let i = 0; i < n; i += stride) {
    const o = i * 4;
    samples.push((rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29) >> 8);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 120;
}

/**
 * Limpia un polígono detectado por video priorizando la **forma arquitectónica a 90°**
 * (cuadra ejes H/V, elimina escalones de ruido < `minWallMm` y clasifica Rect / L / U / irregular).
 */
export function cleanOrthogonalRoomShape(
  vertices: Point2D[],
  minWallMm = 350,
  snapMm = 10
): { vertices: Point2D[]; shapeLabel: DetectedShapeLabel } {
  if (vertices.length < 3) {
    return {
      vertices: [
        { x: 0, y: 0 },
        { x: 3500, y: 0 },
        { x: 3500, y: 3000 },
        { x: 0, y: 3000 },
      ],
      shapeLabel: 'rect',
    };
  }

  let pts = vertices.map((v) => ({ x: v.x, y: v.y }));

  // 1) Ajustar cada arista a H o V exacta propagando la coordenada media
  for (let pass = 0; pass < 2; pass++) {
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const dx = Math.abs(pts[j].x - pts[i].x);
      const dy = Math.abs(pts[j].y - pts[i].y);
      if (dx >= dy) {
        const my = (pts[i].y + pts[j].y) * 0.5;
        pts[i].y = my;
        pts[j].y = my;
      } else {
        const mx = (pts[i].x + pts[j].x) * 0.5;
        pts[i].x = mx;
        pts[j].x = mx;
      }
    }
  }

  // 2) Eliminar vértices colineales y micro-escalones de ruido (< minWallMm)
  let changed = true;
  let guard = 0;
  while (changed && guard < 24 && pts.length > 4) {
    changed = false;
    guard += 1;
    // Colineales / duplicados
    for (let i = 0; i < pts.length; i++) {
      if (pts.length <= 4) break;
      const prev = pts[(i - 1 + pts.length) % pts.length];
      const curr = pts[i];
      const next = pts[(i + 1) % pts.length];
      const v1x = curr.x - prev.x;
      const v1y = curr.y - prev.y;
      const v2x = next.x - curr.x;
      const v2y = next.y - curr.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < 50 || l2 < 50 || (v1x * v2x + v1y * v2y) / (l1 * l2) > 0.992) {
        pts.splice(i, 1);
        changed = true;
        break;
      }
    }
    if (changed) continue;
    // Micro-tramos < minWallMm
    for (let i = 0; i < pts.length; i++) {
      if (pts.length <= 4) break;
      const j = (i + 1) % pts.length;
      const len = Math.hypot(pts[j].x - pts[i].x, pts[j].y - pts[i].y);
      if (len < minWallMm) {
        const midX = (pts[i].x + pts[j].x) * 0.5;
        const midY = (pts[i].y + pts[j].y) * 0.5;
        pts[i] = { x: midX, y: midY };
        pts.splice(j, 1);
        changed = true;
        break;
      }
    }
  }

  // Re-cuadrar después de colapsar
  const nFinal = pts.length;
  for (let i = 0; i < nFinal; i++) {
    const j = (i + 1) % nFinal;
    if (Math.abs(pts[j].x - pts[i].x) >= Math.abs(pts[j].y - pts[i].y)) {
      const my = (pts[i].y + pts[j].y) * 0.5;
      pts[i].y = my;
      pts[j].y = my;
    } else {
      const mx = (pts[i].x + pts[j].x) * 0.5;
      pts[i].x = mx;
      pts[j].x = mx;
    }
  }

  // 3) Limpiar colineales finales y normalizar a (0,0)
  const clean: Point2D[] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[(i - 1 + pts.length) % pts.length];
    const curr = pts[i];
    const next = pts[(i + 1) % pts.length];
    const l1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const l2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    if (l1 < 50 || l2 < 50) continue;
    const dot = ((curr.x - prev.x) * (next.x - curr.x) + (curr.y - prev.y) * (next.y - curr.y)) / (l1 * l2);
    if (dot < 0.992) clean.push(curr);
  }
  const finalPts = clean.length >= 3 ? clean : pts;
  const minX = Math.min(...finalPts.map((p) => p.x));
  const minY = Math.min(...finalPts.map((p) => p.y));
  const step = Math.max(1, snapMm);
  const normalized = finalPts.map((p) => ({
    x: Math.round((p.x - minX) / step) * step,
    y: Math.round((p.y - minY) / step) * step,
  }));

  const shapeLabel: DetectedShapeLabel =
    normalized.length === 4
      ? 'rect'
      : normalized.length === 6
        ? 'l_shape'
        : normalized.length === 8
          ? 'u_shape'
          : 'irregular';

  return { vertices: normalized, shapeLabel };
}

/**
 * Construye una plantilla limpia (Rectángulo / Forma L / Forma U) a partir del
 * ancho y fondo estimados en el video para que el usuario solo ajuste medidas reales.
 */
export function buildShapeFromDetectedBounds(
  kind: 'rect' | 'l_shape' | 'u_shape',
  widthMm: number,
  depthMm: number
): Point2D[] {
  const w = Math.max(1200, Math.round(widthMm / 10) * 10);
  const d = Math.max(1200, Math.round(depthMm / 10) * 10);
  if (kind === 'rect') {
    return [
      { x: 0, y: 0 },
      { x: w, y: 0 },
      { x: w, y: d },
      { x: 0, y: d },
    ];
  }
  if (kind === 'l_shape') {
    const cutX = Math.round((w * 0.38) / 10) * 10;
    const cutY = Math.round((d * 0.72) / 10) * 10;
    return [
      { x: 0, y: 0 },
      { x: w, y: 0 },
      { x: w, y: d },
      { x: cutX, y: d },
      { x: cutX, y: cutY },
      { x: 0, y: cutY },
    ];
  }
  // u_shape (nicho central)
  const x1 = Math.round((w * 0.28) / 10) * 10;
  const x2 = Math.round((w * 0.72) / 10) * 10;
  const notchY = Math.round((d * 0.36) / 10) * 10;
  return [
    { x: 0, y: 0 },
    { x: x1, y: 0 },
    { x: x1, y: notchY },
    { x: x2, y: notchY },
    { x: x2, y: 0 },
    { x: w, y: 0 },
    { x: w, y: d },
    { x: 0, y: d },
  ];
}

/**
 * Reconstruye plano irregular + nube 3D coloreada `.PLY` + paleta CIELAB + rangos Monte Carlo 90%
 * a partir de una secuencia de fotogramas nítidos decodificados localmente.
 */
export function reconstructFromVideoFrames(
  frames: VideoFrameInput[],
  opts: VideoTo3DOptions
): VideoTo3DReport {
  const warnings: string[] = [];
  const ceilingHeightMm = Math.max(1800, Math.min(5000, Math.round(opts.ceilingHeightMm || 2400)));
  const cameraHeightMm = Math.max(600, Math.min(2200, Math.round(opts.cameraHeightMm || 1500)));

  if (opts.durationSec < 3) {
    warnings.push('El video dura menos de 3 s: la profundidad puede ser inestable.');
  }

  // Normalización suave de exposición entre fotogramas (como Srijjit-V/video-to-3d)
  const lumas = frames.map((f) => medianFrameLuma(f.rgba, f.width, f.height));
  const gains = computeExposureGains(lumas);

  const tracker = new VisualRoomTracker();
  const mapper = new LiveRoomMapper();
  let yawDeg = 0;
  let pitchDownDeg = 8;

  const VOX = 0.14;
  const voxelMap = new Map<string, ColorVoxel>();
  let avgSharpness = 0;
  let neuralFramesCount = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const gain = gains[i] ?? 1.0;
    avgSharpness += f.sharpness;
    const poseStep = tracker.processRgba(f.rgba, f.width, f.height, 40);
    if (i > 0) {
      if (poseStep.flow.confidence > 0.08) {
        yawDeg = (yawDeg + poseStep.flow.deltaYawDeg + 360) % 360;
        pitchDownDeg = Math.max(-20, Math.min(60, pitchDownDeg + poseStep.flow.deltaPitchDeg));
      } else {
        yawDeg = (yawDeg + 360 / Math.max(12, frames.length)) % 360;
      }
    }

    const poseArg = { yawDeg, pitchDownDeg, ceilingHeightMm };
    let cols: WallColumnSample[];
    if (f.neuralColumns && f.neuralColumns.length >= 4) {
      cols = filterFlyingPixels(f.neuralColumns, 650);
      neuralFramesCount += 1;
    } else {
      const rawCols = analyzeFloorWallProfile(f.rgba, f.width, f.height, [], cameraHeightMm, poseArg, 24);
      cols = filterFlyingPixels(rawCols, 650);
    }
    mapper.ingestFrame(cols, [], cameraHeightMm, poseArg, i * 250);

    for (const c of cols) {
      if (c.distanceMm < 400 || c.distanceMm > 8500) continue;
      const sx = Math.min(f.width - 1, Math.max(0, Math.floor(c.nx * f.width)));
      const sy = Math.min(f.height - 1, Math.max(0, Math.floor(c.boundaryNy * f.height)));
      const pOff = (sy * f.width + sx) * 4;
      const pr = Math.min(255, Math.max(0, Math.round(f.rgba[pOff] * gain)));
      const pg = Math.min(255, Math.max(0, Math.round(f.rgba[pOff + 1] * gain)));
      const pb = Math.min(255, Math.max(0, Math.round(f.rgba[pOff + 2] * gain)));

      const wx = c.worldXMm * 0.001;
      const wz = c.worldYMm * 0.001;
      const ys = c.source === 'both' ? [0.4, 1.2, 2.0] : c.source === 'ceiling' ? [1.8, 2.1] : [0.5, 1.2];
      for (const wy of ys) {
        const key = `${Math.floor(wx / VOX)}:${Math.floor(wy / VOX)}:${Math.floor(wz / VOX)}`;
        const prev = voxelMap.get(key);
        if (prev) {
          prev.hits += 1;
          prev.x = (prev.x * (prev.hits - 1) + wx) / prev.hits;
          prev.y = (prev.y * (prev.hits - 1) + wy) / prev.hits;
          prev.z = (prev.z * (prev.hits - 1) + wz) / prev.hits;
          prev.sumR += pr;
          prev.sumG += pg;
          prev.sumB += pb;
          if (prev.lastFrame !== i) {
            prev.views += 1;
            prev.lastFrame = i;
          }
        } else {
          voxelMap.set(key, {
            x: wx,
            y: wy,
            z: wz,
            hits: 1,
            views: 1,
            lastFrame: i,
            sumR: pr,
            sumG: pg,
            sumB: pb,
          });
        }
      }
    }
  }
  avgSharpness = frames.length > 0 ? avgSharpness / frames.length : 0;

  const snap = mapper.buildSnapshot(50);
  const fit =
    snap.wallPointsWorld.length >= 4
      ? fitArchitecturalRoomPolygon(snap.wallPointsWorld, 50)
      : {
          worldPolygon: snap.autoPolygonWorld,
          normalizedPolygon: snap.autoPolygonNormalized,
          shapeKind: snap.shapeKind,
          dominantAngleRad: 0,
        };

  const rawVertices =
    fit.normalizedPolygon.length >= 3
      ? fit.normalizedPolygon
      : [
          { x: 0, y: 0 },
          { x: 3500, y: 0 },
          { x: 3500, y: 3000 },
          { x: 0, y: 3000 },
        ];
  const cleanedShape = cleanOrthogonalRoomShape(rawVertices, 350, 10);
  const vertices = cleanedShape.vertices;
  const detectedShape = cleanedShape.shapeLabel;

  const areaM2 = computeFloorAreaM2(vertices);
  const xs = vertices.map((p) => p.x);
  const ys = vertices.map((p) => p.y);
  const widthM = Math.round(Math.max(0.5, (Math.max(...xs) - Math.min(...xs)) * 0.001) * 100) / 100;
  const depthM = Math.round(Math.max(0.5, (Math.max(...ys) - Math.min(...ys)) * 0.001) * 100) / 100;

  const { objText, plyText, fusedCount, rgbBytes } = buildObjAndColoredPly(
    voxelMap,
    vertices,
    ceilingHeightMm
  );

  // Paleta dominante CIELAB de las paredes/nube 3D real
  const palette = extractDominantRoomColors(rgbBytes, 4);

  // Rangos honestos 90% por Monte Carlo (con modo "al menos X m" si falta muro)
  const unc = runMonteCarloRoomUncertainty(snap.wallPointsWorld, widthM, depthM, areaM2, {
    scaleSource: 'camera',
    coveragePct: snap.coveragePct,
    keyframesUsed: frames.length,
    fusedPointsCount: fusedCount,
    avgSharpness,
  });

  if (unc.lowerBoundOnly) {
    warnings.push(`Cobertura parcial (${snap.coveragePct}%): parece que faltó filmar algún muro.`);
  }
  if (avgSharpness < 45) {
    warnings.push('Varios cuadros salieron borrosos: camina más lento al grabar.');
  }
  const usedNeuralDepth = neuralFramesCount > 0;
  if (usedNeuralDepth) {
    warnings.push('Forma priorizada a 90° con Depth Anything V2: toca cualquier muro para escribir la medida real exacta.');
  } else {
    warnings.push('Forma priorizada a 90°: las distancias son referencia, toca cada muro para ajustarlas a mano.');
  }

  return {
    vertices,
    shapeKind: fit.shapeKind,
    detectedShape,
    areaM2,
    ceilingHeightMm,
    widthM,
    depthM,
    widthRangeM: unc.widthRangeM,
    depthRangeM: unc.depthRangeM,
    areaRangeM2: unc.areaRangeM2,
    lowerBoundOnly: unc.lowerBoundOnly,
    confidenceScore: unc.confidenceScore,
    confidenceLabel: unc.confidenceLabel,
    coveragePct: snap.coveragePct,
    keyframesUsed: frames.length,
    fusedPointsCount: fusedCount,
    palette,
    warnings,
    meshObjText: objText,
    plyText,
    wallPointsMm: snap.wallPointsWorld,
    avgSharpness,
    usedNeuralDepth,
  };
}

/**
 * Calibra el reporte Video-a-3D usando la medida real de 1 muro (re-ejecuta Monte Carlo).
 */
export function calibrateVideoReportByWall(
  report: VideoTo3DReport,
  wallIndex: number,
  realMeters: number
): VideoTo3DReport {
  if (!Number.isFinite(realMeters) || realMeters < 0.4) return report;
  const scaled = scaleVerticesByReferenceWall(report.vertices, wallIndex, realMeters * 1000).vertices;
  const areaM2 = computeFloorAreaM2(scaled);
  const xs = scaled.map((p) => p.x);
  const ys = scaled.map((p) => p.y);
  const widthM = Math.round(Math.max(0.5, (Math.max(...xs) - Math.min(...xs)) * 0.001) * 100) / 100;
  const depthM = Math.round(Math.max(0.5, (Math.max(...ys) - Math.min(...ys)) * 0.001) * 100) / 100;

  const unc = runMonteCarloRoomUncertainty(report.wallPointsMm, widthM, depthM, areaM2, {
    scaleSource: 'calibrated',
    coveragePct: report.coveragePct,
    keyframesUsed: report.keyframesUsed,
    fusedPointsCount: report.fusedPointsCount,
    avgSharpness: report.avgSharpness,
  });

  return {
    ...report,
    vertices: scaled,
    areaM2,
    widthM,
    depthM,
    widthRangeM: unc.widthRangeM,
    depthRangeM: unc.depthRangeM,
    areaRangeM2: unc.areaRangeM2,
    lowerBoundOnly: unc.lowerBoundOnly,
    confidenceScore: unc.confidenceScore,
    confidenceLabel: unc.confidenceLabel,
    warnings: report.warnings.filter((w) => !w.includes('calibra 1 muro')),
  };
}

/**
 * Decodifica un archivo de video localmente en el navegador (nunca sale del dispositivo),
 * selecciona hasta 36 fotogramas más nítidos y ejecuta la reconstrucción 3D multi-vista.
 */
export async function processVideoFileTo3D(
  file: File,
  opts: {
    cameraHeightMm: number;
    ceilingHeightMm: number;
    signal?: AbortSignal;
    estimateDepth?: (rgba: Uint8ClampedArray, w: number, h: number) => Promise<NeuralDepthMap | null>;
  },
  onProgress?: (stage: string, pct: number) => void
): Promise<VideoTo3DReport> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Tiempo agotado leyendo el video.')), 15_000);
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('Formato de video no soportado por el navegador.'));
      };
    });

    const durationSec = Math.min(300, Math.max(0.5, video.duration || 0));
    const maxCandidates = Math.min(72, Math.max(12, Math.floor(durationSec * 2.5)));
    const w = 160;
    const h = 120;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('No se pudo crear contexto Canvas 2D.');

    const candidates: VideoFrameInput[] = [];
    const gray = new Uint8Array(w * h);

    for (let i = 0; i < maxCandidates; i++) {
      if (opts.signal?.aborted) {
        throw new Error('Proceso cancelado.');
      }
      const t = (i / Math.max(1, maxCandidates - 1)) * Math.max(0.1, durationSec - 0.1);
      onProgress?.('Extrayendo frames nítidos...', Math.round((i / maxCandidates) * 55));

      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 1500);
        const onSeeked = () => {
          window.clearTimeout(timer);
          video.removeEventListener('seeked', onSeeked);
          resolve();
        };
        video.addEventListener('seeked', onSeeked);
        video.currentTime = t;
      });

      ctx.drawImage(video, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      for (let p = 0; p < w * h; p++) {
        gray[p] = (img.data[p * 4] * 77 + img.data[p * 4 + 1] * 150 + img.data[p * 4 + 2] * 29) >> 8;
      }
      candidates.push({
        rgba: new Uint8ClampedArray(img.data),
        width: w,
        height: h,
        timeSec: t,
        sharpness: computeLaplacianSharpness(gray, w, h),
      });
    }

    onProgress?.('Seleccionando frames más nítidos...', 58);
    await new Promise<void>((r) => window.setTimeout(r, 0));
    if (opts.signal?.aborted) {
      throw new Error('Proceso cancelado.');
    }
    const maxKeyframes = opts.estimateDepth ? 10 : 36;
    const sharp = selectSharpKeyframes(candidates, maxKeyframes);

    if (opts.estimateDepth && sharp.length > 0) {
      const preTracker = new VisualRoomTracker();
      let preYaw = 0;
      let prePitch = 8;
      const neuralStartMs = Date.now();
      let neuralAborted = false;
      for (let i = 0; i < sharp.length; i++) {
        if (opts.signal?.aborted) {
          throw new Error('Proceso cancelado.');
        }
        if (neuralAborted || Date.now() - neuralStartMs > 22_000) {
          onProgress?.('Usando estimación geométrica rápida (IA omitida)...', 90);
          break;
        }
        const kf = sharp[i];
        onProgress?.(
          `Calculando profundidad neuronal (${i + 1}/${sharp.length})...`,
          Math.min(92, 60 + Math.round(((i + 1) / sharp.length) * 32))
        );
        const step = preTracker.processRgba(kf.rgba, kf.width, kf.height, 40);
        if (i > 0) {
          if (step.flow.confidence > 0.08) {
            preYaw = (preYaw + step.flow.deltaYawDeg + 360) % 360;
            prePitch = Math.max(-20, Math.min(60, prePitch + step.flow.deltaPitchDeg));
          } else {
            preYaw = (preYaw + 360 / Math.max(12, sharp.length)) % 360;
          }
        }
        const depthMap = await opts.estimateDepth(kf.rgba, kf.width, kf.height);
        if (opts.signal?.aborted) {
          throw new Error('Proceso cancelado.');
        }
        if (!depthMap) {
          neuralAborted = true;
          onProgress?.('IA lenta o no disponible, continuando en modo rápido...', 88);
          continue;
        }
        kf.neuralColumns = extractWallColumnsFromDepthMap(
          depthMap,
          [],
          opts.cameraHeightMm,
          { yawDeg: preYaw, pitchDownDeg: prePitch, ceilingHeightMm: opts.ceilingHeightMm },
          24
        );
        kf.usedNeuralDepth = true;
      }
    } else {
      onProgress?.('Fusionando vistas 3D y paleta CIELAB...', 78);
    }

    await new Promise<void>((r) => window.setTimeout(r, 0));
    const report = reconstructFromVideoFrames(sharp, {
      cameraHeightMm: opts.cameraHeightMm,
      ceilingHeightMm: opts.ceilingHeightMm,
      durationSec,
    });
    onProgress?.('Listo: plano, paleta y nube .PLY generados', 100);
    return report;
  } finally {
    video.src = '';
    URL.revokeObjectURL(url);
  }
}
