import { Capacitor, registerPlugin } from '@capacitor/core';
import { computeFloorAreaM2 } from './webxr';
import type { OpeningKind, Point2D, WallOpening } from './types';

export interface ARCoreAvailability {
  available: boolean;
  installed: boolean;
  status?: string;
  reason: string;
}

export interface ARCoreCorner3DMm {
  x: number;
  y: number;
  z: number;
}

export interface ARCoreWallPlaneMm {
  cxMm: number;
  czMm: number;
  nx: number;
  nz: number;
  extentXMm: number;
  extentZMm: number;
}

export interface ARCoreDetectedOpening {
  wallIndex: number;
  kind: OpeningKind;
  offsetMm: number;
  widthMm: number;
  heightMm: number;
  sillHeightMm: number;
}

export interface ARCoreScanResult {
  ok: boolean;
  cancelled?: boolean;
  message?: string;
  ceilingHeightMm?: number;
  depthUsed?: boolean;
  source?: 'corners' | 'voxels' | 'planes';
  cornersMm?: ARCoreCorner3DMm[];
  voxelWallCornersMm?: Point2D[];
  detectedOpenings?: ARCoreDetectedOpening[];
  voxelCount?: number;
  meshObjText?: string;
  wallPlanes?: ARCoreWallPlaneMm[];
}

interface ARCoreScannerPluginInterface {
  checkAvailability(): Promise<ARCoreAvailability>;
  startRoomScan(): Promise<ARCoreScanResult>;
}

const ARCoreScanner = registerPlugin<ARCoreScannerPluginInterface>('ARCoreScanner');

export async function checkNativeARCoreAvailability(): Promise<ARCoreAvailability> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    return {
      available: false,
      installed: false,
      reason: 'Google ARCore nativo está disponible en el APK de Android.',
    };
  }
  try {
    return await ARCoreScanner.checkAvailability();
  } catch (err) {
    return {
      available: false,
      installed: false,
      reason: err instanceof Error ? err.message : 'Plugin ARCore no disponible.',
    };
  }
}

export async function startNativeARCoreRoomScan(): Promise<ARCoreScanResult> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    return {
      ok: false,
      message: 'Descarga el APK de Android para usar el escáner nativo Google ARCore Depth.',
    };
  }
  try {
    return await ARCoreScanner.startRoomScan();
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Error al lanzar el escáner ARCore.',
    };
  }
}

interface MergedWall {
  nx: number;
  nz: number;
  cx: number;
  cz: number;
  weight: number;
}

function snapMmVal(val: number, stepMm: number): number {
  const step = Math.max(1, stepMm);
  return Math.round(val / step) * step;
}

function normalizeAndSnap(pts: Point2D[], snapMm: number): Point2D[] {
  const minX = Math.min(...pts.map((p) => p.x));
  const minY = Math.min(...pts.map((p) => p.y));
  return pts.map((p) => ({
    x: snapMmVal(p.x - minX, snapMm),
    y: snapMmVal(p.y - minY, snapMm),
  }));
}

/**
 * Agrupa parches coplanares de planos verticales ARCore e intersecta muros adyacentes
 * para reconstruir esquinas exactas en milímetros.
 */
function buildPolygonFromWallPlanes(planes: ARCoreWallPlaneMm[], snapMm: number): Point2D[] {
  const COS_22_DEG = Math.cos((22 * Math.PI) / 180);
  const clusters: MergedWall[] = [];

  for (const p of planes) {
    const nLen = Math.hypot(p.nx, p.nz);
    if (!Number.isFinite(nLen) || nLen < 0.2) continue;
    let nx = p.nx / nLen;
    let nz = p.nz / nLen;
    const weight = Math.max(1, Math.abs(p.extentXMm * p.extentZMm));

    let merged: MergedWall | null = null;
    for (const c of clusters) {
      const dot = c.nx * nx + c.nz * nz;
      if (Math.abs(dot) < COS_22_DEG) continue;
      const dist = Math.abs((p.cxMm - c.cx) * c.nx + (p.czMm - c.cz) * c.nz);
      if (dist <= 350) {
        if (dot < 0) {
          nx = -nx;
          nz = -nz;
        }
        const totalW = c.weight + weight;
        const avgNx = (c.nx * c.weight + nx * weight) / totalW;
        const avgNz = (c.nz * c.weight + nz * weight) / totalW;
        const avgLen = Math.hypot(avgNx, avgNz) || 1;
        c.nx = avgNx / avgLen;
        c.nz = avgNz / avgLen;
        c.cx = (c.cx * c.weight + p.cxMm * weight) / totalW;
        c.cz = (c.cz * c.weight + p.czMm * weight) / totalW;
        c.weight = totalW;
        merged = c;
        break;
      }
    }

    if (!merged) {
      clusters.push({ nx, nz, cx: p.cxMm, cz: p.czMm, weight });
    }
  }

  if (clusters.length < 3) return [];

  const roomCx = clusters.reduce((acc, c) => acc + c.cx, 0) / clusters.length;
  const roomCz = clusters.reduce((acc, c) => acc + c.cz, 0) / clusters.length;

  clusters.sort(
    (a, b) =>
      Math.atan2(a.cz - roomCz, a.cx - roomCx) - Math.atan2(b.cz - roomCz, b.cx - roomCx)
  );

  const corners: Point2D[] = [];
  for (let i = 0; i < clusters.length; i++) {
    const a = clusters[i];
    const b = clusters[(i + 1) % clusters.length];
    const d1 = a.nx * a.cx + a.nz * a.cz;
    const d2 = b.nx * b.cx + b.nz * b.cz;
    const det = a.nx * b.nz - a.nz * b.nx;

    if (Math.abs(det) >= 0.25) {
      const ix = (d1 * b.nz - d2 * a.nz) / det;
      const iz = (a.nx * d2 - b.nx * d1) / det;
      if (Math.hypot(ix - roomCx, iz - roomCz) <= 35000) {
        corners.push({ x: ix, y: iz });
        continue;
      }
    }
    corners.push({ x: (a.cx + b.cx) * 0.5, y: (a.cz + b.cz) * 0.5 });
  }

  return normalizeAndSnap(corners, snapMm);
}

function sanitizeDetectedOpenings(
  raw: ARCoreDetectedOpening[] | undefined,
  vertices: Point2D[],
  ceilingHeightMm: number
): WallOpening[] {
  if (!Array.isArray(raw) || raw.length === 0 || vertices.length < 3) return [];
  const out: WallOpening[] = [];
  for (let i = 0; i < raw.length; i++) {
    const o = raw[i];
    if (!o || (o.kind !== 'door' && o.kind !== 'window')) continue;
    const wi = Math.floor(Number(o.wallIndex));
    if (!Number.isFinite(wi) || wi < 0 || wi >= vertices.length) continue;
    const a = vertices[wi];
    const b = vertices[(wi + 1) % vertices.length];
    const wallLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (wallLen < 700) continue;

    const widthMm = Math.round(Number(o.widthMm));
    const offsetMm = Math.round(Number(o.offsetMm));
    const heightMm = Math.round(Number(o.heightMm));
    const sillHeightMm = Math.max(0, Math.round(Number(o.sillHeightMm) || 0));
    if (!Number.isFinite(widthMm) || widthMm < 400 || widthMm >= wallLen) continue;
    if (!Number.isFinite(offsetMm) || offsetMm < 0 || offsetMm + widthMm > wallLen + 50) continue;
    if (!Number.isFinite(heightMm) || heightMm < 500 || sillHeightMm + heightMm > ceilingHeightMm) continue;

    const clampedOffset = Math.min(offsetMm, Math.max(0, Math.round(wallLen - widthMm)));
    out.push({
      id: `vr-op-${wi}-${o.kind}-${i}`,
      wallIndex: wi,
      kind: o.kind,
      offsetMm: clampedOffset,
      widthMm,
      heightMm,
      sillHeightMm,
    });
  }
  return out;
}

/**
 * Convierte el resultado nativo de Google ARCore (esquinas 6DoF, vóxeles Rust Raw Depth o planos)
 * en un polígono limpio en milímetros listo para PlanoCorte 3D (incluyendo puertas/ventanas VR).
 */
export function buildRoomFromARCoreResult(
  res: ARCoreScanResult,
  snapMm = 10
): {
  vertices: Point2D[];
  ceilingHeightMm: number;
  areaM2: number;
  source: 'corners' | 'voxels' | 'planes';
  depthUsed: boolean;
  voxelCount: number;
  openings: WallOpening[];
  meshObjText?: string;
} | null {
  if (!res || !res.ok) return null;

  const ceilingHeightMm = Math.max(
    1800,
    Math.min(5000, Math.round(Number(res.ceilingHeightMm) || 2400))
  );
  const depthUsed = Boolean(res.depthUsed);
  const voxelCount = Number.isFinite(res.voxelCount) ? Math.max(0, Math.floor(res.voxelCount!)) : 0;
  const meshObjText = typeof res.meshObjText === 'string' && res.meshObjText.length > 0
    ? res.meshObjText
    : undefined;

  const rawCorners = Array.isArray(res.cornersMm) ? res.cornersMm : [];
  if (rawCorners.length >= 3) {
    const filtered: Point2D[] = [];
    for (const c of rawCorners) {
      const prev = filtered[filtered.length - 1];
      if (!prev || Math.hypot(c.x - prev.x, c.y - prev.y) >= 120) {
        filtered.push({ x: c.x, y: c.y });
      }
    }
    if (filtered.length >= 3) {
      const vertices = normalizeAndSnap(filtered, snapMm);
      return {
        vertices,
        ceilingHeightMm,
        areaM2: computeFloorAreaM2(vertices),
        source: 'corners',
        depthUsed,
        voxelCount,
        openings: [],
        meshObjText,
      };
    }
  }

  const voxelCorners = Array.isArray(res.voxelWallCornersMm) ? res.voxelWallCornersMm : [];
  if (voxelCorners.length >= 3) {
    const vertices = normalizeAndSnap(voxelCorners, snapMm);
    return {
      vertices,
      ceilingHeightMm,
      areaM2: computeFloorAreaM2(vertices),
      source: 'voxels',
      depthUsed,
      voxelCount,
      openings: sanitizeDetectedOpenings(res.detectedOpenings, vertices, ceilingHeightMm),
      meshObjText,
    };
  }

  const rawPlanes = Array.isArray(res.wallPlanes) ? res.wallPlanes : [];
  if (rawPlanes.length >= 3) {
    const vertices = buildPolygonFromWallPlanes(rawPlanes, snapMm);
    if (vertices.length >= 3) {
      return {
        vertices,
        ceilingHeightMm,
        areaM2: computeFloorAreaM2(vertices),
        source: 'planes',
        depthUsed,
        voxelCount,
        openings: [],
        meshObjText,
      };
    }
  }

  return null;
}
