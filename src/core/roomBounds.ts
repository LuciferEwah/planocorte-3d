import type { Point2D, RoomConfig } from './types';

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
