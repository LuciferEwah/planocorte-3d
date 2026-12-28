import {
  analyzeFloorWallProfile,
  fitArchitecturalRoomPolygon,
  LiveRoomMapper,
  scaleVerticesByReferenceWall,
  type RoomShapeKind,
  type WallColumnSample,
} from './liveRoomMapper';
import { VisualRoomTracker } from './visualTracker';
import type { Point2D } from './types';
import { computeFloorAreaM2 } from './webxr';

export interface VideoFrameInput {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  timeSec: number;
  sharpness: number;
}

export interface VideoTo3DOptions {
  cameraHeightMm: number;
  ceilingHeightMm: number;
  durationSec: number;
}

export interface VideoTo3DReport {
  vertices: Point2D[];
  shapeKind: RoomShapeKind;
  areaM2: number;
  ceilingHeightMm: number;
  widthM: number;
  depthM: number;
  widthRangeM: [number, number];
  depthRangeM: [number, number];
  areaRangeM2: [number, number];
  confidenceScore: number; // 0..100
  confidenceLabel: 'alta' | 'media' | 'baja';
  coveragePct: number;
  keyframesUsed: number;
  fusedPointsCount: number;
  warnings: string[];
  meshObjText: string;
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
      continue; // Pico aislado entre dos paredes -> flying pixel
    }
    out.push(cur);
  }
  return out;
}

function buildObjFromVoxelsAndWalls(
  voxelMap: Map<string, { x: number; y: number; z: number; hits: number }>,
  vertices: Point2D[],
  ceilingHeightMm: number
): { objText: string; fusedCount: number } {
  const lines: string[] = [
    '# PlanoCorte 3D - Video-to-3D (consenso multi-vista local)',
    'o Video3D_Walls',
  ];
  let vid = 1;
  const hM = ceilingHeightMm * 0.001;

  // Muros piso-a-cielo limpios
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    lines.push(`v ${(a.x * 0.001).toFixed(3)} 0.000 ${(a.y * 0.001).toFixed(3)}`);
    lines.push(`v ${(b.x * 0.001).toFixed(3)} 0.000 ${(b.y * 0.001).toFixed(3)}`);
    lines.push(`v ${(b.x * 0.001).toFixed(3)} ${hM.toFixed(3)} ${(b.y * 0.001).toFixed(3)}`);
    lines.push(`v ${(a.x * 0.001).toFixed(3)} ${hM.toFixed(3)} ${(a.y * 0.001).toFixed(3)}`);
    lines.push(`f ${vid} ${vid + 1} ${vid + 2} ${vid + 3}`);
    vid += 4;
  }

  // Consenso 2+ vistas: solo sobreviven vóxeles confirmados en al menos 2 cuadros
  let fusedCount = 0;
  lines.push('o Video3D_PointCloud_Quads');
  const minX = vertices.length > 0 ? Math.min(...vertices.map((p) => p.x)) * 0.001 : 0;
  const minZ = vertices.length > 0 ? Math.min(...vertices.map((p) => p.y)) * 0.001 : 0;
  const pad = 0.055;

  for (const v of voxelMap.values()) {
    if (v.hits < 2) continue;
    fusedCount += 1;
    if (fusedCount > 1800) continue;
    const x = v.x - minX;
    const z = v.z - minZ;
    const y = Math.max(0.05, Math.min(hM, v.y));
    lines.push(`v ${(x - pad).toFixed(3)} ${(y - pad).toFixed(3)} ${z.toFixed(3)}`);
    lines.push(`v ${(x + pad).toFixed(3)} ${(y - pad).toFixed(3)} ${z.toFixed(3)}`);
    lines.push(`v ${(x + pad).toFixed(3)} ${(y + pad).toFixed(3)} ${z.toFixed(3)}`);
    lines.push(`v ${(x - pad).toFixed(3)} ${(y + pad).toFixed(3)} ${z.toFixed(3)}`);
    lines.push(`f ${vid} ${vid + 1} ${vid + 2} ${vid + 3}`);
    vid += 4;
  }

  return { objText: lines.join('\n'), fusedCount };
}

/**
 * Reconstruye plano irregular + nube 3D (consenso 2+ vistas) + rangos de error 90%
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

  const tracker = new VisualRoomTracker();
  const mapper = new LiveRoomMapper();
  let yawDeg = 0;
  let pitchDownDeg = 8;

  // Grilla de vóxeles de 0.14 m para consenso multi-vista (2+ cuadros)
  const VOX = 0.14;
  const voxelMap = new Map<string, { x: number; y: number; z: number; hits: number }>();

  let avgSharpness = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    avgSharpness += f.sharpness;
    const poseStep = tracker.processRgba(f.rgba, f.width, f.height, 40);
    if (i > 0) {
      if (poseStep.flow.confidence > 0.08) {
        yawDeg = (yawDeg + poseStep.flow.deltaYawDeg + 360) % 360;
        pitchDownDeg = Math.max(-20, Math.min(60, pitchDownDeg + poseStep.flow.deltaPitchDeg));
      } else {
        // Respaldo angular suave si el cuadro casi no tuvo textura
        yawDeg = (yawDeg + 360 / Math.max(12, frames.length)) % 360;
      }
    }

    const poseArg = { yawDeg, pitchDownDeg, ceilingHeightMm };
    const rawCols = analyzeFloorWallProfile(
      f.rgba,
      f.width,
      f.height,
      [],
      cameraHeightMm,
      poseArg,
      24
    );
    const cols = filterFlyingPixels(rawCols, 650);
    mapper.ingestFrame(cols, [], cameraHeightMm, poseArg, i * 250);

    // Registrar puntos 3D de pared en grilla multi-vista (2+ vistas para sobrevivir)
    for (const c of cols) {
      if (c.distanceMm < 400 || c.distanceMm > 8500) continue;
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
        } else {
          voxelMap.set(key, { x: wx, y: wy, z: wz, hits: 1 });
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

  const vertices =
    fit.normalizedPolygon.length >= 3
      ? fit.normalizedPolygon
      : [
          { x: 0, y: 0 },
          { x: 3500, y: 0 },
          { x: 3500, y: 3000 },
          { x: 0, y: 3000 },
        ];

  const areaM2 = computeFloorAreaM2(vertices);
  const xs = vertices.map((p) => p.x);
  const ys = vertices.map((p) => p.y);
  const widthM = Math.max(0.5, (Math.max(...xs) - Math.min(...xs)) * 0.001);
  const depthM = Math.max(0.5, (Math.max(...ys) - Math.min(...ys)) * 0.001);

  const { objText, fusedCount } = buildObjFromVoxelsAndWalls(voxelMap, vertices, ceilingHeightMm);

  // Puntuación honesta de confianza 0..100 y rango 90% (inspirado en Srijjit-V/video-to-3d)
  const covScore = Math.min(45, (snap.coveragePct / 100) * 45);
  const kfScore = Math.min(20, (frames.length / 24) * 20);
  const fusionScore = Math.min(25, (fusedCount / 180) * 25);
  const sharpScore = Math.min(10, avgSharpness > 120 ? 10 : avgSharpness > 40 ? 6 : 2);
  const confidenceScore = Math.round(Math.max(5, Math.min(95, covScore + kfScore + fusionScore + sharpScore)));
  const confidenceLabel: 'alta' | 'media' | 'baja' =
    confidenceScore >= 72 ? 'alta' : confidenceScore >= 45 ? 'media' : 'baja';

  if (snap.coveragePct < 70) {
    warnings.push(`Cobertura parcial (${snap.coveragePct}%): parece que faltó filmar algún muro.`);
  }
  if (avgSharpness < 45) {
    warnings.push('Varios cuadros salieron borrosos: camina más lento al grabar.');
  }
  warnings.push('Escala estimada por altura de cámara; calibra 1 muro real para mayor precisión.');

  const relErr = confidenceScore >= 72 ? 0.08 : confidenceScore >= 45 ? 0.16 : 0.28;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  return {
    vertices,
    shapeKind: fit.shapeKind,
    areaM2,
    ceilingHeightMm,
    widthM: round2(widthM),
    depthM: round2(depthM),
    widthRangeM: [round2(widthM * (1 - relErr)), round2(widthM * (1 + relErr))],
    depthRangeM: [round2(depthM * (1 - relErr)), round2(depthM * (1 + relErr))],
    areaRangeM2: [
      round2(areaM2 * (1 - relErr) * (1 - relErr)),
      round2(areaM2 * (1 + relErr) * (1 + relErr)),
    ],
    confidenceScore,
    confidenceLabel,
    coveragePct: snap.coveragePct,
    keyframesUsed: frames.length,
    fusedPointsCount: fusedCount,
    warnings,
    meshObjText: objText,
  };
}

/**
 * Calibra el reporte Video-a-3D usando la medida real de 1 muro (aprieta el rango de error 90%).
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
  const widthM = Math.max(0.5, (Math.max(...xs) - Math.min(...xs)) * 0.001);
  const depthM = Math.max(0.5, (Math.max(...ys) - Math.min(...ys)) * 0.001);
  const nextConf = Math.min(96, report.confidenceScore + 12);
  const relErr = nextConf >= 72 ? 0.05 : 0.11;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  return {
    ...report,
    vertices: scaled,
    areaM2,
    widthM: round2(widthM),
    depthM: round2(depthM),
    widthRangeM: [round2(widthM * (1 - relErr)), round2(widthM * (1 + relErr))],
    depthRangeM: [round2(depthM * (1 - relErr)), round2(depthM * (1 + relErr))],
    areaRangeM2: [
      round2(areaM2 * (1 - relErr) * (1 - relErr)),
      round2(areaM2 * (1 + relErr) * (1 + relErr)),
    ],
    confidenceScore: nextConf,
    confidenceLabel: nextConf >= 72 ? 'alta' : nextConf >= 45 ? 'media' : 'baja',
    warnings: report.warnings.filter((w) => !w.includes('calibra 1 muro')),
  };
}

/**
 * Decodifica un archivo de video localmente en el navegador (nunca sale del dispositivo),
 * selecciona hasta 36 fotogramas más nítidos y ejecuta la reconstrucción 3D multi-vista.
 */
export async function processVideoFileTo3D(
  file: File,
  opts: { cameraHeightMm: number; ceilingHeightMm: number },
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

    onProgress?.('Fusionando vistas 3D (consenso 2+ cuadros)...', 75);
    const sharp = selectSharpKeyframes(candidates, 36);
    const report = reconstructFromVideoFrames(sharp, {
      cameraHeightMm: opts.cameraHeightMm,
      ceilingHeightMm: opts.ceilingHeightMm,
      durationSec,
    });
    onProgress?.('Listo: plano y nube 3D generados', 100);
    return report;
  } finally {
    video.src = '';
    URL.revokeObjectURL(url);
  }
}
