import { simplifyPolygon2DWasm } from './wasmBridge';
import type { Point2D } from './types';

export interface CapturedCorner {
  id: string;
  label: string;
  pointMm: Point2D;
  distanceMm: number;
  headingDeg: number;
  tiltDownDeg: number;
  thumbnailDataUrl?: string;
}

export interface RecordedSpaceCapture {
  id: string;
  name: string;
  createdAt: number;
  durationSec: number;
  mimeType: string;
  videoBlob?: Blob;
  keyframes: CapturedCorner[];
  vertices: Point2D[];
  ceilingHeightMm: number;
  areaM2: number;
}

/**
 * Estima la distancia horizontal (mm) desde la cámara hasta la unión muro-piso
 * según la altura de la cámara y el ángulo de inclinación hacia abajo (grados).
 */
export function estimateFloorDistanceMm(cameraHeightMm: number, tiltDownDeg: number): number {
  const safeHeight = Math.max(400, Math.min(2600, cameraHeightMm));
  const safeTilt = Math.max(6, Math.min(82, tiltDownDeg));
  const rad = (safeTilt * Math.PI) / 180;
  const dist = safeHeight / Math.tan(rad);
  return Math.round(Math.max(500, Math.min(12000, dist)));
}

/**
 * Proyecta una distancia horizontal y rumbo (grados) a coordenadas 2D (x, y) en mm.
 */
export function projectCornerPointMm(distanceMm: number, headingDeg: number): Point2D {
  const rad = (headingDeg * Math.PI) / 180;
  return {
    x: Math.round(Math.cos(rad) * distanceMm),
    y: Math.round(Math.sin(rad) * distanceMm),
  };
}

/**
 * Estima la altura del cielo (mm) apuntando a la esquina superior de un muro
 * cuya distancia horizontal ya se conoce.
 */
export function estimateCeilingHeightMm(
  cameraHeightMm: number,
  horizontalDistMm: number,
  tiltUpDeg: number
): number {
  const safeHeight = Math.max(400, Math.min(2600, cameraHeightMm));
  const safeDist = Math.max(500, Math.min(12000, horizontalDistMm));
  const safeTilt = Math.max(5, Math.min(72, tiltUpDeg));
  const rad = (safeTilt * Math.PI) / 180;
  const ceiling = safeHeight + safeDist * Math.tan(rad);
  return Math.round(Math.max(1800, Math.min(5000, ceiling)));
}

function snapMmValue(value: number, stepMm: number): number {
  const step = Math.max(1, stepMm);
  return Math.round(value / step) * step;
}

/**
 * Convierte las esquinas capturadas en un polígono limpio y normalizado (minX=0, minY=0).
 */
export function buildRoomVerticesFromCaptures(
  corners: CapturedCorner[],
  snapMm = 50
): Point2D[] {
  if (corners.length === 0) return [];

  // Filtrar puntos consecutivos casi duplicados (< 150 mm)
  const filtered: Point2D[] = [];
  for (const c of corners) {
    const prev = filtered[filtered.length - 1];
    if (!prev || Math.hypot(c.pointMm.x - prev.x, c.pointMm.y - prev.y) >= 150) {
      filtered.push({ x: c.pointMm.x, y: c.pointMm.y });
    }
  }

  if (filtered.length < 3) {
    return filtered.map((p) => ({
      x: snapMmValue(p.x, snapMm),
      y: snapMmValue(p.y, snapMm),
    }));
  }

  const minX = Math.min(...filtered.map((p) => p.x));
  const minY = Math.min(...filtered.map((p) => p.y));
  const normalized = filtered.map((p) => ({
    x: snapMmValue(p.x - minX, snapMm),
    y: snapMmValue(p.y - minY, snapMm),
  }));

  if (normalized.length > 8) {
    const simplified = simplifyPolygon2DWasm(normalized, 60);
    if (simplified && simplified.length >= 3) {
      return simplified;
    }
  }

  return normalized;
}

/**
 * Elige el mejor formato de grabación de video soportado por el navegador actual.
 */
export function pickSupportedVideoMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // Continuar con el siguiente formato
    }
  }
  return '';
}

/**
 * Solicita permiso de giroscopio en iOS 13+ (debe llamarse desde un gesto del usuario).
 */
export async function requestOrientationPermissionIfNeeded(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') {
    return false;
  }
  const doe = DeviceOrientationEvent as unknown as {
    requestPermission?: () => Promise<'granted' | 'denied'>;
  };
  if (typeof doe.requestPermission !== 'function') {
    return true;
  }
  try {
    const res = await doe.requestPermission();
    return res === 'granted';
  } catch {
    return false;
  }
}

export function formatDurationMMSS(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}
