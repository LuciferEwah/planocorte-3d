import type { CustomModel, Point2D, RoomConfig } from './types';

export interface RoomBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  widthMm: number;
  depthMm: number;
  centerX: number;
  centerY: number;
}

export function getRoomBounds(room: RoomConfig): RoomBounds {
  if (room.vertices.length === 0) {
    return {
      minX: 0,
      maxX: 4000,
      minY: 0,
      maxY: 3200,
      widthMm: 4000,
      depthMm: 3200,
      centerX: 2000,
      centerY: 1600,
    };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of room.vertices) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    widthMm: Math.max(100, maxX - minX),
    depthMm: Math.max(100, maxY - minY),
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
  };
}

function roundToStep(value: number, stepMm: number): number {
  const step = stepMm > 0 ? stepMm : 10;
  return Math.round(value / step) * step;
}

function normalizePolygonOrigin(vertices: Point2D[], snapMm = 10): Point2D[] {
  let minX = Infinity;
  let minY = Infinity;
  for (const v of vertices) {
    if (v.x < minX) minX = v.x;
    if (v.y < minY) minY = v.y;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return vertices.map((v) => ({ ...v }));
  return vertices.map((v) => ({
    x: roundToStep(v.x - minX, snapMm),
    y: roundToStep(v.y - minY, snapMm),
  }));
}

export interface WallResizeResult {
  vertices: Point2D[];
  violatedLocks: number[];
  applied: boolean;
}

function getPolygonWallLength(vertices: Point2D[], idx: number): number {
  const n = vertices.length;
  if (n < 2) return 0;
  const a = vertices[idx];
  const b = vertices[(idx + 1) % n];
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function applySquaredWallShift(
  vertices: Point2D[],
  wallIndex: number,
  targetMm: number,
  moveFirst: boolean,
  snapMm: number
): Point2D[] {
  const n = vertices.length;
  const j = (wallIndex + 1) % n;
  const a = vertices[wallIndex];
  const b = vertices[j];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const curLen = Math.hypot(dx, dy);
  if (curLen < 10) return vertices.map((v) => ({ ...v }));

  const isHorizontal = Math.abs(dy) <= Math.max(40, Math.abs(dx) * 0.27);
  const isVertical = Math.abs(dx) <= Math.max(40, Math.abs(dy) * 0.27);

  const delta = targetMm - curLen;
  const shiftX = (dx / curLen) * delta;
  const shiftY = (dy / curLen) * delta;

  const next = vertices.map((v) => ({ ...v }));
  const moveIdx = moveFirst ? wallIndex : j;
  const fixedIdx = moveFirst ? j : wallIndex;
  const step = moveFirst ? -1 : 1;

  if (moveFirst) {
    next[moveIdx].x -= shiftX;
    next[moveIdx].y -= shiftY;
  } else {
    next[moveIdx].x += shiftX;
    next[moveIdx].y += shiftY;
  }

  if (isHorizontal) {
    if (Math.abs(dy) <= 40) next[moveIdx].y = next[fixedIdx].y;
    let curr = moveIdx;
    for (let steps = 0; steps < n - 1; steps++) {
      const nbr = (curr + step + n) % n;
      if (nbr === fixedIdx) break;
      const segDx = Math.abs(vertices[nbr].x - vertices[curr].x);
      const segDy = Math.abs(vertices[nbr].y - vertices[curr].y);
      if (segDx <= Math.max(120, segDy * 0.42)) {
        next[nbr].x = next[moveIdx].x;
        curr = nbr;
      } else {
        break;
      }
    }
  } else if (isVertical) {
    if (Math.abs(dx) <= 40) next[moveIdx].x = next[fixedIdx].x;
    let curr = moveIdx;
    for (let steps = 0; steps < n - 1; steps++) {
      const nbr = (curr + step + n) % n;
      if (nbr === fixedIdx) break;
      const segDx = Math.abs(vertices[nbr].x - vertices[curr].x);
      const segDy = Math.abs(vertices[nbr].y - vertices[curr].y);
      if (segDy <= Math.max(120, segDx * 0.42)) {
        next[nbr].y = next[moveIdx].y;
        curr = nbr;
      } else {
        break;
      }
    }
  }

  return normalizePolygonOrigin(next, snapMm);
}

/**
 * Redimensiona el muro `wallIndex` cuadrando a 90° en **ambas direcciones** (`moveFirst = false`
 * y `moveFirst = true`) y elige la solución que no modifique ningún otro muro bloqueado.
 * Si ambas direcciones entran en conflicto con paredes bloqueadas, no altera la geometría.
 */
export function resizeRoomWallWithLocks(
  vertices: Point2D[],
  wallIndex: number,
  targetMm: number,
  lockedWallIndices: number[],
  snapMm = 10
): WallResizeResult {
  const n = vertices.length;
  if (n < 3 || wallIndex < 0 || wallIndex >= n || !Number.isFinite(targetMm) || targetMm < 200) {
    return { vertices: vertices.map((v) => ({ ...v })), violatedLocks: [], applied: false };
  }
  const j = (wallIndex + 1) % n;
  const a = vertices[wallIndex];
  const b = vertices[j];
  if (Math.hypot(b.x - a.x, b.y - a.y) < 10) {
    return { vertices: vertices.map((v) => ({ ...v })), violatedLocks: [], applied: false };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of vertices) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }
  const isInterior = (v: Point2D) =>
    v.x > minX + 25 && v.x < maxX - 25 && v.y > minY + 25 && v.y < maxY - 25;

  const otherLocks = Array.from(
    new Set(lockedWallIndices.filter((li) => li >= 0 && li < n && li !== wallIndex))
  );
  const oldLengths = vertices.map((_, idx) => getPolygonWallLength(vertices, idx));

  const evaluate = (moveFirst: boolean) => {
    const candidate = applySquaredWallShift(vertices, wallIndex, targetMm, moveFirst, snapMm);
    const violated = otherLocks.filter(
      (li) => Math.abs(getPolygonWallLength(candidate, li) - oldLengths[li]) > 15
    );
    const editedLen = getPolygonWallLength(candidate, wallIndex);
    let minWallLen = Infinity;
    for (let idx = 0; idx < n; idx++) {
      const l = getPolygonWallLength(candidate, idx);
      if (l < minWallLen) minWallLen = l;
    }
    const valid = Math.abs(editedLen - targetMm) <= snapMm + 15 && minWallLen >= 150;
    return { vertices: candidate, violated, valid };
  };

  const candB = evaluate(false);
  const candA = evaluate(true);
  const preferA = isInterior(a) && !isInterior(b);

  const ordered = preferA ? [candA, candB] : [candB, candA];
  const cleanMatch = ordered.find((c) => c.valid && c.violated.length === 0);
  if (cleanMatch) {
    return { vertices: cleanMatch.vertices, violatedLocks: [], applied: true };
  }

  const validCandidates = ordered.filter((c) => c.valid);
  if (validCandidates.length > 0) {
    const best = validCandidates.reduce((acc, cur) =>
      cur.violated.length < acc.violated.length ? cur : acc
    );
    return {
      vertices: vertices.map((v) => ({ ...v })),
      violatedLocks: best.violated,
      applied: false,
    };
  }

  const fallback = ordered[0];
  if (fallback.violated.length === 0) {
    return { vertices: fallback.vertices, violatedLocks: [], applied: true };
  }
  return {
    vertices: vertices.map((v) => ({ ...v })),
    violatedLocks: fallback.violated,
    applied: false,
  };
}

/**
 * Redimensiona el largo exacto del muro `wallIndex` (Pi -> Pj) y **cuadra a 90°** la cadena de
 * muros adyacentes (evitando diagonales accidentales aunque haya pequeños desfases).
 * Si el muro conecta una esquina interior (nicho/L/U) con una pared exterior, mantiene fija
 * la pared exterior y mueve la esquina interior.
 */
export function resizeRoomWallLength(
  vertices: Point2D[],
  wallIndex: number,
  targetMm: number,
  snapMm = 10
): Point2D[] {
  return resizeRoomWallWithLocks(vertices, wallIndex, targetMm, [], snapMm).vertices;
}

/**
 * Ajusta únicamente el largo del muro `wallIndex` moviendo solo 1 esquina,
 * sin propagar el desplazamiento a las demás paredes.
 */
export function resizeSingleWallOnly(
  vertices: Point2D[],
  wallIndex: number,
  targetMm: number,
  snapMm = 10
): Point2D[] {
  const n = vertices.length;
  if (n < 3 || wallIndex < 0 || wallIndex >= n || !Number.isFinite(targetMm) || targetMm < 200) {
    return vertices.map((v) => ({ ...v }));
  }
  const j = (wallIndex + 1) % n;
  const a = vertices[wallIndex];
  const b = vertices[j];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const curLen = Math.hypot(dx, dy);
  if (curLen < 10) return vertices.map((v) => ({ ...v }));

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of vertices) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }
  const isInterior = (v: Point2D) =>
    v.x > minX + 25 && v.x < maxX - 25 && v.y > minY + 25 && v.y < maxY - 25;

  const delta = targetMm - curLen;
  const shiftX = (dx / curLen) * delta;
  const shiftY = (dy / curLen) * delta;
  const next = vertices.map((v) => ({ ...v }));

  if (isInterior(a) && !isInterior(b)) {
    next[wallIndex].x -= shiftX;
    next[wallIndex].y -= shiftY;
  } else {
    next[j].x += shiftX;
    next[j].y += shiftY;
  }

  return normalizePolygonOrigin(next, snapMm);
}

/**
 * Elimina vértices intermedios colineales (en línea recta) para limpiar paredes divididas
 * accidentalmente, preservando siempre al menos 3 esquinas.
 */
export function removeCollinearRoomVertices(vertices: Point2D[], toleranceDeg = 4): Point2D[] {
  if (vertices.length <= 3) return vertices.map((v) => ({ ...v }));
  const cosThreshold = Math.cos((toleranceDeg * Math.PI) / 180);
  const current = vertices.map((v) => ({ ...v }));

  let changed = true;
  while (changed && current.length > 3) {
    changed = false;
    for (let i = 0; i < current.length; i++) {
      if (current.length <= 3) break;
      const prev = current[(i - 1 + current.length) % current.length];
      const curr = current[i];
      const next = current[(i + 1) % current.length];

      const v1x = curr.x - prev.x;
      const v1y = curr.y - prev.y;
      const v2x = next.x - curr.x;
      const v2y = next.y - curr.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);

      if (l1 < 10 || l2 < 10) {
        current.splice(i, 1);
        changed = true;
        break;
      }
      const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (dot >= cosThreshold) {
        current.splice(i, 1);
        changed = true;
        break;
      }
    }
  }

  return current;
}

/**
 * Escala proporcionalmente todo el polígono para que el muro `wallIndex` mida `targetMm`.
 */
export function scaleRoomVerticesProportional(
  vertices: Point2D[],
  wallIndex: number,
  targetMm: number,
  snapMm = 10
): Point2D[] {
  const n = vertices.length;
  if (n < 3 || wallIndex < 0 || wallIndex >= n || !Number.isFinite(targetMm) || targetMm < 200) {
    return vertices.map((v) => ({ ...v }));
  }
  const a = vertices[wallIndex];
  const b = vertices[(wallIndex + 1) % n];
  const curLen = Math.hypot(b.x - a.x, b.y - a.y);
  if (curLen < 10) return vertices.map((v) => ({ ...v }));

  const factor = targetMm / curLen;
  const scaled = vertices.map((v) => ({ x: v.x * factor, y: v.y * factor }));
  return normalizePolygonOrigin(scaled, snapMm);
}

// ===== v0.12.5: Unidades m (con coma) / cm =====
export type MeasureUnit = 'm' | 'cm';

export function formatWallLength(mm: number, unit: MeasureUnit): string {
  if (unit === 'cm') {
    const cm = Math.round(mm) / 10;
    if (Math.abs(cm - Math.round(cm)) < 0.05) {
      return `${Math.round(cm)} cm`;
    }
    return `${cm.toFixed(1).replace('.', ',')} cm`;
  }
  return `${(mm / 1000).toFixed(2).replace('.', ',')} m`;
}

export function formatMeasureInput(mm: number, unit: MeasureUnit): string {
  if (unit === 'cm') {
    const cm = Math.round(mm) / 10;
    if (Math.abs(cm - Math.round(cm)) < 0.05) {
      return `${Math.round(cm)}`;
    }
    return cm.toFixed(1).replace('.', ',');
  }
  return (mm / 1000).toFixed(2).replace('.', ',');
}

/**
 * Parsea una medida escrita por el usuario aceptando coma `,` o punto `.` decimal y sufijo
 * opcional (`cm` o `m`). Devuelve milímetros en `[200, 40000]` o `null` si es inválida.
 */
export function parseMeasureInputToMm(raw: string, unit: MeasureUnit): number | null {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;

  let effectiveUnit: MeasureUnit = unit;
  let numStr = cleaned;
  if (numStr.endsWith('cm')) {
    effectiveUnit = 'cm';
    numStr = numStr.slice(0, -2).trim();
  } else if (numStr.endsWith('m')) {
    effectiveUnit = 'm';
    numStr = numStr.slice(0, -1).trim();
  }

  const normalized = numStr.replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) return null;
  const val = Number(normalized);
  if (!Number.isFinite(val) || val <= 0) return null;

  const mm = effectiveUnit === 'cm' ? val * 10 : val * 1000;
  if (mm < 200 || mm > 40000) return null;
  return Math.round(mm);
}

// ===== v0.12.9: Límite estricto del perímetro para muebles =====
export function getModelFootprintCorners(
  widthMm: number,
  depthMm: number,
  rotationDeg: number,
  posXMm: number,
  posZMm: number
): Point2D[] {
  const hw = widthMm * 0.5;
  const hd = depthMm * 0.5;
  const rad = (-rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [
    { x: -hw, y: -hd },
    { x: hw, y: -hd },
    { x: hw, y: hd },
    { x: -hw, y: hd },
  ].map((p) => ({
    x: posXMm + p.x * cos - p.y * sin,
    y: posZMm + p.x * sin + p.y * cos,
  }));
}

function cross2D(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

function pointToSegmentDistMm(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function closestPointOnSegment(p: Point2D, a: Point2D, b: Point2D): Point2D {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return { x: a.x, y: a.y };
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return { x: a.x + t * dx, y: a.y + t * dy };
}

function isPointInsideOrOnPolygon(point: Point2D, polygon: Point2D[], toleranceMm: number): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersect =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  if (inside) return true;
  for (let i = 0; i < polygon.length; i++) {
    if (pointToSegmentDistMm(point, polygon[i], polygon[(i + 1) % polygon.length]) <= toleranceMm) {
      return true;
    }
  }
  return false;
}

function segmentsProperlyCross(a: Point2D, b: Point2D, c: Point2D, d: Point2D, tol: number): boolean {
  const abLen = Math.hypot(b.x - a.x, b.y - a.y);
  const cdLen = Math.hypot(d.x - c.x, d.y - c.y);
  if (abLen < 1e-6 || cdLen < 1e-6) return false;
  const dc = cross2D(b.x - a.x, b.y - a.y, c.x - a.x, c.y - a.y) / abLen;
  const dd = cross2D(b.x - a.x, b.y - a.y, d.x - a.x, d.y - a.y) / abLen;
  if (!((dc > tol && dd < -tol) || (dc < -tol && dd > tol))) return false;
  const da = cross2D(d.x - c.x, d.y - c.y, a.x - c.x, a.y - c.y) / cdLen;
  const db = cross2D(d.x - c.x, d.y - c.y, b.x - c.x, b.y - c.y) / cdLen;
  return (da > tol && db < -tol) || (da < -tol && db > tol);
}

/**
 * Verifica de forma exacta si un mueble rectangular (posiblemente rotado) cabe completo
 * dentro de un polígono arbitrario (rectángulo, L, U, nichos), permitiendo contacto al ras.
 */
export function isModelFootprintInsidePolygon(
  polygon: Point2D[],
  widthMm: number,
  depthMm: number,
  rotationDeg: number,
  posXMm: number,
  posZMm: number,
  toleranceMm = 1.5
): boolean {
  if (polygon.length < 3) return true;
  const hw = widthMm * 0.5;
  const hd = depthMm * 0.5;
  const corners = getModelFootprintCorners(widthMm, depthMm, rotationDeg, posXMm, posZMm);

  for (const c of corners) {
    if (!isPointInsideOrOnPolygon(c, polygon, toleranceMm)) return false;
  }
  if (!isPointInsideOrOnPolygon({ x: posXMm, y: posZMm }, polygon, toleranceMm)) return false;

  const n = polygon.length;
  for (let i = 0; i < 4; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    for (let j = 0; j < n; j++) {
      const c = polygon[j];
      const d = polygon[(j + 1) % n];
      if (segmentsProperlyCross(a, b, c, d, toleranceMm)) return false;
    }
  }

  const rad = (-rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  for (const v of polygon) {
    const vx = v.x - posXMm;
    const vy = v.y - posZMm;
    const lx = vx * cos + vy * sin;
    const ly = -vx * sin + vy * cos;
    if (Math.abs(lx) < hw - toleranceMm && Math.abs(ly) < hd - toleranceMm) {
      return false;
    }
  }

  return true;
}

/**
 * Limita la posición de un mueble dentro del perímetro real del cuarto (incluyendo L/U/nichos),
 * deslizando suavemente al ras de las paredes al arrastrar o reubicar al interior al rotar.
 */
export function clampModelPositionToRoom(
  polygon: Point2D[],
  model: { widthMm: number; depthMm: number; rotationDeg: number },
  targetXMm: number,
  targetZMm: number,
  currentAnchor?: Point2D
): { posXMm: number; posZMm: number; clamped: boolean } {
  const rx = Math.round(targetXMm);
  const rz = Math.round(targetZMm);
  if (polygon.length < 3) {
    return { posXMm: rx, posZMm: rz, clamped: false };
  }

  const isValid = (x: number, z: number) =>
    isModelFootprintInsidePolygon(polygon, model.widthMm, model.depthMm, model.rotationDeg, x, z);

  if (isValid(targetXMm, targetZMm)) {
    return { posXMm: rx, posZMm: rz, clamped: false };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of polygon) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }

  const hw = model.widthMm * 0.5;
  const hd = model.depthMm * 0.5;
  const rad = (-model.rotationDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const halfW = hw * cos + hd * sin;
  const halfD = hw * sin + hd * cos;

  const usableMinX = minX + halfW;
  const usableMaxX = maxX - halfW;
  const usableMinZ = minY + halfD;
  const usableMaxZ = maxY - halfD;

  const aabbX =
    usableMinX <= usableMaxX
      ? Math.max(usableMinX, Math.min(usableMaxX, targetXMm))
      : (minX + maxX) * 0.5;
  const aabbZ =
    usableMinZ <= usableMaxZ
      ? Math.max(usableMinZ, Math.min(usableMaxZ, targetZMm))
      : (minY + maxY) * 0.5;

  if (isValid(aabbX, aabbZ)) {
    return { posXMm: Math.round(aabbX), posZMm: Math.round(aabbZ), clamped: true };
  }

  const binarySlideAxis = (fromX: number, fromZ: number, toX: number, toZ: number): Point2D => {
    if (Math.abs(toX - fromX) < 1e-4 && Math.abs(toZ - fromZ) < 1e-4) {
      return { x: fromX, y: fromZ };
    }
    if (isValid(toX, toZ)) return { x: toX, y: toZ };
    let lo = 0;
    let hi = 1;
    for (let step = 0; step < 12; step++) {
      const mid = (lo + hi) * 0.5;
      const mx = fromX + (toX - fromX) * mid;
      const mz = fromZ + (toZ - fromZ) * mid;
      if (isValid(mx, mz)) lo = mid;
      else hi = mid;
    }
    return {
      x: fromX + (toX - fromX) * lo,
      y: fromZ + (toZ - fromZ) * lo,
    };
  };

  const slideXZ = (ax: number, az: number, tx: number, tz: number): Point2D => {
    const p1 = binarySlideAxis(ax, az, tx, az);
    return binarySlideAxis(p1.x, p1.y, p1.x, tz);
  };

  const slideZX = (ax: number, az: number, tx: number, tz: number): Point2D => {
    const p1 = binarySlideAxis(ax, az, ax, tz);
    return binarySlideAxis(p1.x, p1.y, tx, p1.y);
  };

  const distSqToTarget = (p: Point2D) =>
    (p.x - targetXMm) * (p.x - targetXMm) + (p.y - targetZMm) * (p.y - targetZMm);

  if (currentAnchor && isValid(currentAnchor.x, currentAnchor.y)) {
    const cXZ = slideXZ(currentAnchor.x, currentAnchor.y, aabbX, aabbZ);
    const cZX = slideZX(currentAnchor.x, currentAnchor.y, aabbX, aabbZ);
    const best = distSqToTarget(cXZ) <= distSqToTarget(cZX) ? cXZ : cZX;
    return { posXMm: Math.round(best.x), posZMm: Math.round(best.y), clamped: true };
  }

  // Recuperación cuando no hay ancla válida (rotación, redimensión, agregar o duplicar)
  const candidates: Point2D[] = [];
  const corners = getModelFootprintCorners(model.widthMm, model.depthMm, model.rotationDeg, aabbX, aabbZ);
  for (const c of corners) {
    if (isPointInsideOrOnPolygon(c, polygon, 1.5)) continue;
    let bestEdgePt: Point2D | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < polygon.length; i++) {
      const cp = closestPointOnSegment(c, polygon[i], polygon[(i + 1) % polygon.length]);
      const d = Math.hypot(cp.x - c.x, cp.y - c.y);
      if (d < bestDist) {
        bestDist = d;
        bestEdgePt = cp;
      }
    }
    if (bestEdgePt) {
      candidates.push({
        x: aabbX + (bestEdgePt.x - c.x),
        y: aabbZ + (bestEdgePt.y - c.y),
      });
    }
  }

  const maxSpan = Math.max(maxX - minX, maxY - minY, 600);
  const ringRadii = [0.06, 0.14, 0.25, 0.4].map((f) => maxSpan * f);
  for (const r of ringRadii) {
    for (let k = 0; k < 12; k++) {
      const ang = (k / 12) * Math.PI * 2;
      candidates.push({ x: aabbX + Math.cos(ang) * r, y: aabbZ + Math.sin(ang) * r });
    }
  }

  if (usableMinX <= usableMaxX && usableMinZ <= usableMaxZ) {
    const steps = 12;
    for (let ix = 0; ix <= steps; ix++) {
      const px = usableMinX + ((usableMaxX - usableMinX) * ix) / steps;
      for (let iz = 0; iz <= steps; iz++) {
        const pz = usableMinZ + ((usableMaxZ - usableMinZ) * iz) / steps;
        candidates.push({ x: px, y: pz });
      }
    }
  }

  let bestValid: Point2D | null = null;
  let bestDistSq = Infinity;
  for (const cand of candidates) {
    if (!isValid(cand.x, cand.y)) continue;
    const dSq = distSqToTarget(cand);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestValid = cand;
    }
  }

  if (bestValid) {
    const rXZ = slideXZ(bestValid.x, bestValid.y, aabbX, aabbZ);
    const rZX = slideZX(bestValid.x, bestValid.y, aabbX, aabbZ);
    const refined = distSqToTarget(rXZ) <= distSqToTarget(rZX) ? rXZ : rZX;
    return { posXMm: Math.round(refined.x), posZMm: Math.round(refined.y), clamped: true };
  }

  return { posXMm: Math.round(aabbX), posZMm: Math.round(aabbZ), clamped: true };
}

// ===== v0.13.2: Unidades de detalle (m / cm / mm), holguras 4 lados y zonas libres subdivididas =====
export type DetailMeasureUnit = 'm' | 'cm' | 'mm';

export function formatDetailLength(mm: number, unit: DetailMeasureUnit): string {
  const safe = Number.isFinite(mm) ? mm : 0;
  if (unit === 'mm') return `${Math.round(safe)} mm`;
  if (unit === 'cm') {
    const cm = Math.round(safe) / 10;
    if (Math.abs(cm - Math.round(cm)) < 0.05) return `${Math.round(cm)} cm`;
    return `${cm.toFixed(1).replace('.', ',')} cm`;
  }
  return `${(safe / 1000).toFixed(2).replace('.', ',')} m`;
}

export function formatDetailInput(mm: number, unit: DetailMeasureUnit): string {
  const safe = Number.isFinite(mm) ? mm : 0;
  if (unit === 'mm') return `${Math.round(safe)}`;
  if (unit === 'cm') {
    const cm = Math.round(safe) / 10;
    if (Math.abs(cm - Math.round(cm)) < 0.05) return `${Math.round(cm)}`;
    return cm.toFixed(1).replace('.', ',');
  }
  return (safe / 1000).toFixed(2).replace('.', ',');
}

export function parseDetailInputToMm(
  raw: string,
  unit: DetailMeasureUnit,
  minMm = 0,
  maxMm = 40000
): number | null {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;

  let eff: DetailMeasureUnit = unit;
  let numStr = cleaned;
  if (numStr.endsWith('mm')) {
    eff = 'mm';
    numStr = numStr.slice(0, -2).trim();
  } else if (numStr.endsWith('cm')) {
    eff = 'cm';
    numStr = numStr.slice(0, -2).trim();
  } else if (numStr.endsWith('m')) {
    eff = 'm';
    numStr = numStr.slice(0, -1).trim();
  }

  const normalized = numStr.replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  const val = Number(normalized);
  if (!Number.isFinite(val)) return null;

  const mm = eff === 'mm' ? val : eff === 'cm' ? val * 10 : val * 1000;
  if (mm < minMm || mm > maxMm) return null;
  return Math.round(mm);
}

interface AxisBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  label: string;
}

function getModelAxisBox(m: CustomModel): AxisBox {
  const corners = getModelFootprintCorners(m.widthMm, m.depthMm, m.rotationDeg, m.posXMm, m.posZMm);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const c of corners) {
    if (c.x < minX) minX = c.x;
    if (c.x > maxX) maxX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.y > maxY) maxY = c.y;
  }
  return { minX, maxX, minY, maxY, label: m.name };
}

function polygonAreaM2Local(vertices: Point2D[]): number {
  if (vertices.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.round((Math.abs(sum) * 0.5) / 1_000_000 * 100) / 100;
}

export interface ClearanceRay {
  distanceMm: number;
  from: Point2D;
  to: Point2D;
  hitKind: 'wall' | 'model';
  hitLabel: string;
}

export interface ModelClearanceReport {
  left: ClearanceRay;
  right: ClearanceRay;
  top: ClearanceRay;
  bottom: ClearanceRay;
  ceilingGapMm: number;
}

function rayHitDistAgainstSegment(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  a: Point2D,
  b: Point2D
): number | null {
  const sx = b.x - a.x;
  const sy = b.y - a.y;
  const denom = dx * sy - dy * sx;
  if (Math.abs(denom) < 1e-6) return null;
  const qpx = a.x - ox;
  const qpy = a.y - oy;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * dy - qpy * dx) / denom;
  if (t >= -1 && u >= -1e-4 && u <= 1 + 1e-4) {
    return Math.max(0, t);
  }
  return null;
}

/**
 * Calcula las 4 holguras reales (izquierda, derecha, arriba, abajo) desde el mueble seleccionado
 * hacia el muro más cercano u otro mueble, más el espacio libre hasta el cielo.
 */
export function computeModelClearances(
  room: RoomConfig,
  models: CustomModel[],
  selectedId: string
): ModelClearanceReport | null {
  const target = models.find((m) => m.id === selectedId);
  if (!target || room.vertices.length < 3) return null;

  const box = getModelAxisBox(target);
  const others = models.filter((m) => m.id !== selectedId).map(getModelAxisBox);
  const verts = room.vertices;

  const castDir = (dx: number, dy: number): ClearanceRay => {
    const fracs = [0.2, 0.5, 0.8];
    let bestDist = Infinity;
    let bestFrom: Point2D = {
      x: (box.minX + box.maxX) * 0.5,
      y: (box.minY + box.maxY) * 0.5,
    };
    let bestKind: 'wall' | 'model' = 'wall';
    let bestLabel = 'Muro';

    for (const f of fracs) {
      let ox: number;
      let oy: number;
      if (dx < 0) {
        ox = box.minX;
        oy = box.minY + (box.maxY - box.minY) * f;
      } else if (dx > 0) {
        ox = box.maxX;
        oy = box.minY + (box.maxY - box.minY) * f;
      } else if (dy < 0) {
        ox = box.minX + (box.maxX - box.minX) * f;
        oy = box.minY;
      } else {
        ox = box.minX + (box.maxX - box.minX) * f;
        oy = box.maxY;
      }

      for (let i = 0; i < verts.length; i++) {
        const hit = rayHitDistAgainstSegment(ox, oy, dx, dy, verts[i], verts[(i + 1) % verts.length]);
        if (hit !== null && hit < bestDist) {
          bestDist = hit;
          bestFrom = { x: ox, y: oy };
          bestKind = 'wall';
          bestLabel = `Muro ${i + 1}`;
        }
      }

      for (const ob of others) {
        if (dx !== 0 && oy >= ob.minY + 1 && oy <= ob.maxY - 1) {
          const hit = dx > 0 ? ob.minX - ox : ox - ob.maxX;
          if (hit >= -1 && hit < bestDist) {
            bestDist = Math.max(0, hit);
            bestFrom = { x: ox, y: oy };
            bestKind = 'model';
            bestLabel = ob.label;
          }
        } else if (dy !== 0 && ox >= ob.minX + 1 && ox <= ob.maxX - 1) {
          const hit = dy > 0 ? ob.minY - oy : oy - ob.maxY;
          if (hit >= -1 && hit < bestDist) {
            bestDist = Math.max(0, hit);
            bestFrom = { x: ox, y: oy };
            bestKind = 'model';
            bestLabel = ob.label;
          }
        }
      }
    }

    const d = Number.isFinite(bestDist) ? Math.round(bestDist) : 0;
    return {
      distanceMm: d,
      from: bestFrom,
      to: { x: bestFrom.x + dx * d, y: bestFrom.y + dy * d },
      hitKind: bestKind,
      hitLabel: bestLabel,
    };
  };

  return {
    left: castDir(-1, 0),
    right: castDir(1, 0),
    top: castDir(0, -1),
    bottom: castDir(0, 1),
    ceilingGapMm: Math.max(0, Math.round(room.ceilingHeightMm - ((target.elevationMm ?? 0) + target.heightMm))),
  };
}

export interface FreeSpaceZone {
  id: string;
  xMm: number;
  yMm: number;
  widthMm: number;
  depthMm: number;
  centerXMm: number;
  centerZMm: number;
  areaM2: number;
}

export interface RoomFreeSpaceReport {
  roomAreaM2: number;
  occupiedAreaM2: number;
  freeAreaM2: number;
  freePct: number;
  zones: FreeSpaceZone[];
}

function dedupeSorted(vals: number[], eps = 15): number[] {
  const sorted = vals.slice().sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || Math.abs(v - out[out.length - 1]) > eps) {
      out.push(Math.round(v));
    }
  }
  return out;
}

/**
 * Subdivide el espacio libre restante del cuarto en rectángulos máximos sin solapamiento
 * usando compresión de coordenadas (vértices del cuarto + AABBs de muebles).
 */
export function computeRoomFreeSpaceZones(
  room: RoomConfig,
  models: CustomModel[]
): RoomFreeSpaceReport {
  const roomAreaM2 = polygonAreaM2Local(room.vertices);
  if (room.vertices.length < 3) {
    return { roomAreaM2: 0, occupiedAreaM2: 0, freeAreaM2: 0, freePct: 0, zones: [] };
  }

  const boxes = models.map(getModelAxisBox);
  const xsRaw = room.vertices.map((v) => v.x);
  const ysRaw = room.vertices.map((v) => v.y);
  for (const b of boxes) {
    xsRaw.push(b.minX, b.maxX);
    ysRaw.push(b.minY, b.maxY);
  }
  const xs = dedupeSorted(xsRaw, 15);
  const ys = dedupeSorted(ysRaw, 15);

  const cols = Math.max(0, xs.length - 1);
  const rows = Math.max(0, ys.length - 1);
  const free: boolean[][] = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));
  const used: boolean[][] = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));

  let freeAreaMm2 = 0;
  let roomGridMm2 = 0;

  for (let r = 0; r < rows; r++) {
    const y0 = ys[r];
    const y1 = ys[r + 1];
    const cy = (y0 + y1) * 0.5;
    for (let c = 0; c < cols; c++) {
      const x0 = xs[c];
      const x1 = xs[c + 1];
      const cx = (x0 + x1) * 0.5;
      const cellArea = (x1 - x0) * (y1 - y0);
      if (!isPointInsideOrOnPolygon({ x: cx, y: cy }, room.vertices, 0.5)) continue;
      roomGridMm2 += cellArea;
      const hitModel = boxes.some(
        (b) => cx > b.minX + 1 && cx < b.maxX - 1 && cy > b.minY + 1 && cy < b.maxY - 1
      );
      if (!hitModel) {
        free[r][c] = true;
        freeAreaMm2 += cellArea;
      }
    }
  }

  const zones: FreeSpaceZone[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!free[r][c] || used[r][c]) continue;
      // Expandir ancho primero
      let cEnd = c;
      while (cEnd + 1 < cols && free[r][cEnd + 1] && !used[r][cEnd + 1]) {
        cEnd += 1;
      }
      // Expandir alto solo si TODAS las celdas de la fila están libres y sin usar
      let rEnd = r;
      while (rEnd + 1 < rows) {
        let allOk = true;
        for (let cc = c; cc <= cEnd; cc++) {
          if (!free[rEnd + 1][cc] || used[rEnd + 1][cc]) {
            allOk = false;
            break;
          }
        }
        if (allOk) rEnd += 1;
        else break;
      }
      for (let rr = r; rr <= rEnd; rr++) {
        for (let cc = c; cc <= cEnd; cc++) {
          used[rr][cc] = true;
        }
      }
      const xMm = xs[c];
      const yMm = ys[r];
      const widthMm = xs[cEnd + 1] - xMm;
      const depthMm = ys[rEnd + 1] - yMm;
      if (widthMm >= 250 && depthMm >= 250) {
        zones.push({
          id: `zone-${zones.length + 1}`,
          xMm,
          yMm,
          widthMm,
          depthMm,
          centerXMm: Math.round(xMm + widthMm * 0.5),
          centerZMm: Math.round(yMm + depthMm * 0.5),
          areaM2: Math.round((widthMm * depthMm) / 1_000_000 * 100) / 100,
        });
      }
    }
  }

  const freeAreaM2 = Math.round((freeAreaMm2 / 1_000_000) * 100) / 100;
  const occupiedAreaM2 = Math.max(0, Math.round((roomAreaM2 - freeAreaM2) * 100) / 100);
  const denom = roomGridMm2 > 0 ? roomGridMm2 : roomAreaM2 * 1_000_000;
  const freePct = denom > 0 ? Math.max(0, Math.min(100, Math.round((freeAreaMm2 / denom) * 100))) : 0;

  return { roomAreaM2, occupiedAreaM2, freeAreaM2, freePct, zones };
}
