import { createModelPreset, type CustomModel, type Point2D } from './types';
import { computeFloorAreaM2 } from './webxr';

export interface SketchSegment {
  id: string;
  a: Point2D; // mm
  b: Point2D; // mm
}

export interface SketchObstacle {
  id: string;
  xMm: number; // esquina superior izquierda en mm
  yMm: number;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  kind: 'pillar' | 'builtin';
  label: string;
}

export interface StraightenOptions {
  autoStraighten: boolean;
  snapGridMm: number;
  allow45Deg: boolean;
  rdpEpsMm?: number;
}

export interface ExtractedSketchRoom {
  closed: boolean;
  vertices: Point2D[];
  originOffsetX: number;
  originOffsetY: number;
  areaM2: number;
  wallLengthsMm: number[];
}

function perpDistToSegment(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

function roundTo(val: number, step: number): number {
  const s = Math.max(1, step);
  return Math.round(val / s) * s;
}

/**
 * Simplificación Ramer-Douglas-Peucker para convertir trazos hechos a mano en quiebres limpios.
 */
export function simplifyStrokeRdp(pts: Point2D[], eps: number): Point2D[] {
  if (pts.length <= 2) return pts.map((p) => ({ ...p }));
  let maxDist = -1;
  let splitIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];

  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpDistToSegment(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  if (maxDist > eps && splitIdx > 0) {
    const left = simplifyStrokeRdp(pts.slice(0, splitIdx + 1), eps);
    const right = simplifyStrokeRdp(pts.slice(splitIdx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [{ ...first }, { ...last }];
}

function straightenAngle(a: Point2D, b: Point2D, allow45Deg: boolean): Point2D {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return { ...b };

  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const snapTargets = allow45Deg
    ? [-180, -135, -90, -45, 0, 45, 90, 135, 180]
    : [-180, -90, 0, 90, 180];

  let bestTarget: number | null = null;
  let bestDiff = Infinity;
  for (const t of snapTargets) {
    const diff = Math.abs(deg - t);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestTarget = t;
    }
  }

  if (bestTarget !== null && bestDiff <= 14) {
    const rad = (bestTarget * Math.PI) / 180;
    return {
      x: a.x + Math.cos(rad) * len,
      y: a.y + Math.sin(rad) * len,
    };
  }
  return { ...b };
}

/**
 * Convierte un trazo libre de dedo/mouse en uno o más segmentos rectos auto-enderezados.
 */
export function strokeToStraightSegments(
  rawPts: Point2D[],
  opts: StraightenOptions
): Array<{ a: Point2D; b: Point2D }> {
  if (rawPts.length < 2) return [];
  const eps = opts.rdpEpsMm ?? 180;
  const simplified = simplifyStrokeRdp(rawPts, eps);
  if (simplified.length < 2) return [];

  const result: Array<{ a: Point2D; b: Point2D }> = [];
  let currentStart: Point2D = {
    x: roundTo(simplified[0].x, opts.snapGridMm),
    y: roundTo(simplified[0].y, opts.snapGridMm),
  };

  for (let i = 1; i < simplified.length; i++) {
    const rawEnd = simplified[i];
    if (Math.hypot(rawEnd.x - currentStart.x, rawEnd.y - currentStart.y) < 140) continue;
    const endStraight = opts.autoStraighten
      ? straightenAngle(currentStart, rawEnd, opts.allow45Deg)
      : rawEnd;
    const snappedEnd: Point2D = {
      x: roundTo(endStraight.x, opts.snapGridMm),
      y: roundTo(endStraight.y, opts.snapGridMm),
    };
    if (Math.hypot(snappedEnd.x - currentStart.x, snappedEnd.y - currentStart.y) < 140) continue;
    result.push({ a: currentStart, b: snappedEnd });
    currentStart = snappedEnd;
  }

  return result;
}

function projectOntoSegment(p: Point2D, a: Point2D, b: Point2D): { point: Point2D; dist: number; t: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) {
    return { point: { ...a }, dist: Math.hypot(p.x - a.x, p.y - a.y), t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const px = a.x + dx * t;
  const py = a.y + dy * t;
  return { point: { x: px, y: py }, dist: Math.hypot(p.x - px, p.y - py), t };
}

function areCollinearTouching(s1: SketchSegment, s2: SketchSegment): boolean {
  const d1x = s1.b.x - s1.a.x;
  const d1y = s1.b.y - s1.a.y;
  const d2x = s2.b.x - s2.a.x;
  const d2y = s2.b.y - s2.a.y;
  const l1 = Math.hypot(d1x, d1y);
  const l2 = Math.hypot(d2x, d2y);
  if (l1 < 1 || l2 < 1) return false;
  const cos = Math.abs((d1x * d2x + d1y * d2y) / (l1 * l2));
  if (cos < 0.992) return false; // > ~7°
  return Math.hypot(s1.b.x - s2.a.x, s1.b.y - s2.a.y) < 120;
}

let segIdCounter = 1;

/**
 * Une magnéticamente los nuevos trazos con los vértices/paredes existentes,
 * cierra pequeños huecos y fusiona segmentos colineales consecutivos.
 */
export function snapAndMergeSegments(
  existing: SketchSegment[],
  incoming: Array<{ a: Point2D; b: Point2D }>,
  snapRadiusMm = 300
): SketchSegment[] {
  const list: SketchSegment[] = existing.map((s) => ({
    id: s.id,
    a: { ...s.a },
    b: { ...s.b },
  }));

  const snapPoint = (pt: Point2D): Point2D => {
    let bestPt: Point2D = { ...pt };
    let bestDist = snapRadiusMm;

    // 1) Prioridad: esquinas existentes
    for (const s of list) {
      const da = Math.hypot(pt.x - s.a.x, pt.y - s.a.y);
      if (da <= bestDist) {
        bestDist = da;
        bestPt = { ...s.a };
      }
      const db = Math.hypot(pt.x - s.b.x, pt.y - s.b.y);
      if (db <= bestDist) {
        bestDist = db;
        bestPt = { ...s.b };
      }
    }
    if (bestDist < snapRadiusMm) return bestPt;

    // 2) Respaldo: proyectar sobre una pared existente (uniones en T) y dividirla en ese punto
    let splitIdx = -1;
    let splitPt: Point2D | null = null;
    for (let si = 0; si < list.length; si++) {
      const s = list[si];
      const proj = projectOntoSegment(pt, s.a, s.b);
      if (proj.dist <= snapRadiusMm * 0.75 && proj.dist < bestDist) {
        bestDist = proj.dist;
        const snappedOnSeg = { x: Math.round(proj.point.x), y: Math.round(proj.point.y) };
        bestPt = snappedOnSeg;
        const dA = Math.hypot(snappedOnSeg.x - s.a.x, snappedOnSeg.y - s.a.y);
        const dB = Math.hypot(snappedOnSeg.x - s.b.x, snappedOnSeg.y - s.b.y);
        if (dA >= 150 && dB >= 150) {
          splitIdx = si;
          splitPt = snappedOnSeg;
        } else {
          splitIdx = -1;
          splitPt = null;
        }
      }
    }
    if (splitIdx >= 0 && splitPt) {
      const target = list[splitIdx];
      const origB = { ...target.b };
      target.b = { ...splitPt };
      list.splice(splitIdx + 1, 0, { id: `sk-${segIdCounter++}`, a: { ...splitPt }, b: origB });
    }
    return bestPt;
  };

  for (const inc of incoming) {
    let a = snapPoint(inc.a);
    let b = snapPoint(inc.b);
    if (Math.hypot(b.x - a.x, b.y - a.y) < 150) continue;

    // Si el nuevo segmento es colineal con el último, fusionarlo en una sola pared recta
    const last = list[list.length - 1];
    if (last && areCollinearTouching(last, { id: 'tmp', a, b })) {
      const mergedLen = Math.hypot(b.x - last.a.x, b.y - last.a.y);
      if (mergedLen >= 150) {
        last.b = b;
        continue;
      }
    }
    list.push({ id: `sk-${segIdCounter++}`, a, b });
  }

  return list;
}

function signedPolyArea(pts: Point2D[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum * 0.5;
}

function removeCollinearVertices(pts: Point2D[]): Point2D[] {
  if (pts.length <= 3) return pts;
  const out: Point2D[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const prev = pts[(i + n - 1) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const d1x = curr.x - prev.x;
    const d1y = curr.y - prev.y;
    const d2x = next.x - curr.x;
    const d2y = next.y - curr.y;
    const l1 = Math.hypot(d1x, d1y);
    const l2 = Math.hypot(d2x, d2y);
    if (l1 < 50 || l2 < 50) continue;
    const cos = (d1x * d2x + d1y * d2y) / (l1 * l2);
    if (cos < 0.996) {
      out.push(curr);
    }
  }
  return out.length >= 3 ? out : pts;
}

/**
 * Extrae el polígono cerrado más grande (rectángulo, L, U, nichos o irregular) a partir
 * de los trazos dibujados a mano. Si el boceto quedó casi cerrado (<= 600 mm), lo cierra.
 */
export function extractClosedRoomFromSketch(
  segments: SketchSegment[],
  snapMm = 10
): ExtractedSketchRoom {
  if (segments.length < 3) {
    return {
      closed: false,
      vertices: [],
      originOffsetX: 0,
      originOffsetY: 0,
      areaM2: 0,
      wallLengthsMm: segments.map((s) => Math.round(Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y))),
    };
  }

  // Clusterizar vértices cercanos (<= 160 mm)
  const nodes: Array<{ sx: number; sy: number; count: number }> = [];
  const findOrCreateNode = (pt: Point2D): number => {
    for (let i = 0; i < nodes.length; i++) {
      const cx = nodes[i].sx / nodes[i].count;
      const cy = nodes[i].sy / nodes[i].count;
      if (Math.hypot(pt.x - cx, pt.y - cy) <= 160) {
        nodes[i].sx += pt.x;
        nodes[i].sy += pt.y;
        nodes[i].count += 1;
        return i;
      }
    }
    nodes.push({ sx: pt.x, sy: pt.y, count: 1 });
    return nodes.length - 1;
  };

  const edges: Array<[number, number]> = [];
  for (const s of segments) {
    const u = findOrCreateNode(s.a);
    const v = findOrCreateNode(s.b);
    if (u !== v) edges.push([u, v]);
  }

  const pts: Point2D[] = nodes.map((n) => ({ x: n.sx / n.count, y: n.sy / n.count }));
  const adj: number[][] = Array.from({ length: pts.length }, () => []);
  for (const [u, v] of edges) {
    if (!adj[u].includes(v)) adj[u].push(v);
    if (!adj[v].includes(u)) adj[v].push(u);
  }

  let bestCycle: number[] = [];
  let bestAbsArea = 0;
  let budget = 2500;
  const visited = new Array<boolean>(pts.length).fill(false);

  const dfs = (start: number, curr: number, path: number[]) => {
    if (budget <= 0 || path.length > 20) return;
    budget -= 1;
    for (const nxt of adj[curr]) {
      if (nxt === start && path.length >= 3) {
        const poly = path.map((idx) => pts[idx]);
        const area = Math.abs(signedPolyArea(poly));
        if (area > bestAbsArea) {
          bestAbsArea = area;
          bestCycle = path.slice();
        }
      } else if (nxt > start && !visited[nxt] && adj[nxt].length >= 2) {
        visited[nxt] = true;
        path.push(nxt);
        dfs(start, nxt, path);
        path.pop();
        visited[nxt] = false;
      }
    }
  };

  for (let start = 0; start < pts.length; start++) {
    if (adj[start].length < 2) continue;
    visited[start] = true;
    dfs(start, start, [start]);
    visited[start] = false;
    if (budget <= 0) break;
  }

  let rawPoly: Point2D[] = [];
  let closed = false;

  if (bestCycle.length >= 3 && bestAbsArea >= 100_000) {
    rawPoly = bestCycle.map((idx) => pts[idx]);
    closed = true;
  } else {
    // Respaldo: cadena abierta cuyos extremos estén a <= 600 mm
    const ordered: Point2D[] = [{ ...segments[0].a }, { ...segments[0].b }];
    for (let i = 1; i < segments.length; i++) {
      const last = ordered[ordered.length - 1];
      const s = segments[i];
      if (Math.hypot(s.a.x - last.x, s.a.y - last.y) <= 250) {
        ordered.push({ ...s.b });
      } else if (Math.hypot(s.b.x - last.x, s.b.y - last.y) <= 250) {
        ordered.push({ ...s.a });
      } else {
        ordered.push({ ...s.a }, { ...s.b });
      }
    }
    const gap = Math.hypot(
      ordered[ordered.length - 1].x - ordered[0].x,
      ordered[ordered.length - 1].y - ordered[0].y
    );
    if (ordered.length >= 3 && gap <= 600) {
      ordered.pop();
      rawPoly = ordered;
      closed = true;
    }
  }

  if (!closed || rawPoly.length < 3) {
    return {
      closed: false,
      vertices: [],
      originOffsetX: 0,
      originOffsetY: 0,
      areaM2: 0,
      wallLengthsMm: segments.map((s) => Math.round(Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y))),
    };
  }

  if (signedPolyArea(rawPoly) < 0) {
    rawPoly.reverse();
  }
  const clean = removeCollinearVertices(rawPoly);
  const minX = Math.min(...clean.map((p) => p.x));
  const minY = Math.min(...clean.map((p) => p.y));
  const vertices: Point2D[] = clean.map((p) => ({
    x: roundTo(p.x - minX, snapMm),
    y: roundTo(p.y - minY, snapMm),
  }));

  const wallLengthsMm = vertices.map((a, i) => {
    const b = vertices[(i + 1) % vertices.length];
    return Math.round(Math.hypot(b.x - a.x, b.y - a.y));
  });

  return {
    closed: true,
    vertices,
    originOffsetX: minX,
    originOffsetY: minY,
    areaM2: computeFloorAreaM2(vertices),
    wallLengthsMm,
  };
}

/**
 * Re-escala proporcionalmente todo el polígono para que el muro `wallIndex` mida `targetLengthMm`.
 */
export function rescalePolygonByWall(
  vertices: Point2D[],
  wallIndex: number,
  targetLengthMm: number,
  snapMm = 10
): Point2D[] {
  if (vertices.length < 3 || !Number.isFinite(targetLengthMm) || targetLengthMm < 200) {
    return vertices.map((v) => ({ ...v }));
  }
  const idx = ((wallIndex % vertices.length) + vertices.length) % vertices.length;
  const a = vertices[idx];
  const b = vertices[(idx + 1) % vertices.length];
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 50) return vertices.map((v) => ({ ...v }));

  const factor = Math.max(0.1, Math.min(10, targetLengthMm / len));
  const scaled = vertices.map((v) => ({ x: v.x * factor, y: v.y * factor }));
  const minX = Math.min(...scaled.map((v) => v.x));
  const minY = Math.min(...scaled.map((v) => v.y));

  return scaled.map((v) => ({
    x: roundTo(v.x - minX, snapMm),
    y: roundTo(v.y - minY, snapMm),
  }));
}

/**
 * Convierte pilares o muebles fijos dibujados dentro del espacio en modelos 3D posicionados,
 * sin recortar ni deformar el perímetro exterior de la habitación.
 */
export function sketchObstaclesToCustomModels(
  obstacles: SketchObstacle[],
  roomOffsetXMm: number,
  roomOffsetYMm: number,
  scaleFactor = 1
): CustomModel[] {
  return obstacles.map((ob, idx) => {
    const presetType = ob.kind === 'pillar' ? 'tabique' : 'mueble_base';
    const base = createModelPreset(presetType);
    const w = Math.max(150, Math.round((ob.widthMm * scaleFactor) / 10) * 10);
    const d = Math.max(150, Math.round((ob.depthMm * scaleFactor) / 10) * 10);
    const h = Math.max(300, Math.round(ob.heightMm / 10) * 10);
    const cx = Math.round(((ob.xMm - roomOffsetXMm) * scaleFactor + w * 0.5) / 10) * 10;
    const cz = Math.round(((ob.yMm - roomOffsetYMm) * scaleFactor + d * 0.5) / 10) * 10;

    return {
      ...base,
      id: `sk-ob-${Date.now()}-${idx}`,
      name: ob.label || (ob.kind === 'pillar' ? `Pilar fijo ${idx + 1}` : `Mueble fijo ${idx + 1}`),
      widthMm: w,
      depthMm: d,
      heightMm: h,
      posXMm: cx,
      posZMm: cz,
      color: ob.kind === 'pillar' ? '#64748b' : '#f59e0b',
    };
  });
}

// ===== v0.12.1: Cámara 2D (zoom/pan multitáctil y encuadre automático) =====
export const SKETCH_DEFAULT_VIEW_MM = 7200;
export const SKETCH_MIN_VIEW_MM = 1400;
export const SKETCH_MAX_VIEW_MM = 16000;

export interface SketchCamera {
  x: number;
  y: number;
  size: number;
}

export function clampSketchCamera(cam: SketchCamera): SketchCamera {
  const size = Math.max(SKETCH_MIN_VIEW_MM, Math.min(SKETCH_MAX_VIEW_MM, cam.size));
  const x = Math.max(-6000, Math.min(12000, cam.x));
  const y = Math.max(-6000, Math.min(12000, cam.y));
  return { x, y, size };
}

/**
 * Escala el tamaño de vista por `factor` (< 1 acerca, > 1 aleja) manteniendo inmóvil
 * el punto del mundo bajo `(normX, normY)` en coordenadas normalizadas [0..1].
 */
export function zoomSketchCameraAt(
  cam: SketchCamera,
  factor: number,
  normX: number,
  normY: number
): SketchCamera {
  const clampedFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const nextSize = Math.max(
    SKETCH_MIN_VIEW_MM,
    Math.min(SKETCH_MAX_VIEW_MM, cam.size * clampedFactor)
  );
  const worldX = cam.x + normX * cam.size;
  const worldY = cam.y + normY * cam.size;
  return clampSketchCamera({
    x: worldX - normX * nextSize,
    y: worldY - normY * nextSize,
    size: nextSize,
  });
}

export function panSketchCamera(
  cam: SketchCamera,
  dxNorm: number,
  dyNorm: number
): SketchCamera {
  return clampSketchCamera({
    x: cam.x - dxNorm * cam.size,
    y: cam.y - dyNorm * cam.size,
    size: cam.size,
  });
}

export function fitSketchCameraToSegments(segments: SketchSegment[]): SketchCamera {
  if (segments.length === 0) {
    return { x: 0, y: 0, size: SKETCH_DEFAULT_VIEW_MM };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of segments) {
    minX = Math.min(minX, s.a.x, s.b.x);
    maxX = Math.max(maxX, s.a.x, s.b.x);
    minY = Math.min(minY, s.a.y, s.b.y);
    maxY = Math.max(maxY, s.a.y, s.b.y);
  }
  const span = Math.max(maxX - minX, maxY - minY, 1000);
  const pad = Math.max(900, span * 0.28);
  const size = Math.max(SKETCH_MIN_VIEW_MM, Math.min(SKETCH_MAX_VIEW_MM, span + pad * 2));
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  return clampSketchCamera({
    x: cx - size * 0.5,
    y: cy - size * 0.5,
    size,
  });
}

// ===== v0.12.2: Historial atómico Undo/Redo para Dibujo a Mano =====
export interface SketchScaleOverride {
  factor: number;
  vertices: Point2D[];
}

export interface SketchSnapshot {
  segments: SketchSegment[];
  obstacles: SketchObstacle[];
  stampedDoors: number[];
  lockedWalls?: number[];
  scaleOverride: SketchScaleOverride | null;
}

export interface SketchHistoryState {
  present: SketchSnapshot;
  past: SketchSnapshot[];
  future: SketchSnapshot[];
}

function cloneSketchSnapshot(snap: SketchSnapshot): SketchSnapshot {
  return {
    segments: snap.segments.map((s) => ({ ...s, a: { ...s.a }, b: { ...s.b } })),
    obstacles: snap.obstacles.map((o) => ({ ...o })),
    stampedDoors: snap.stampedDoors.slice(),
    lockedWalls: snap.lockedWalls ? snap.lockedWalls.slice() : [],
    scaleOverride: snap.scaleOverride
      ? {
          factor: snap.scaleOverride.factor,
          vertices: snap.scaleOverride.vertices.map((v) => ({ ...v })),
        }
      : null,
  };
}

function snapshotsEqual(a: SketchSnapshot, b: SketchSnapshot): boolean {
  const la = a.lockedWalls ?? [];
  const lb = b.lockedWalls ?? [];
  if (
    a.segments.length !== b.segments.length ||
    a.obstacles.length !== b.obstacles.length ||
    a.stampedDoors.length !== b.stampedDoors.length ||
    la.length !== lb.length
  ) {
    return false;
  }
  for (let i = 0; i < la.length; i++) {
    if (la[i] !== lb[i]) return false;
  }
  if (Boolean(a.scaleOverride) !== Boolean(b.scaleOverride)) return false;
  if (a.scaleOverride && b.scaleOverride) {
    if (a.scaleOverride.factor !== b.scaleOverride.factor) return false;
    if (a.scaleOverride.vertices.length !== b.scaleOverride.vertices.length) return false;
    for (let i = 0; i < a.scaleOverride.vertices.length; i++) {
      if (
        a.scaleOverride.vertices[i].x !== b.scaleOverride.vertices[i].x ||
        a.scaleOverride.vertices[i].y !== b.scaleOverride.vertices[i].y
      ) {
        return false;
      }
    }
  }
  for (let i = 0; i < a.stampedDoors.length; i++) {
    if (a.stampedDoors[i] !== b.stampedDoors[i]) return false;
  }
  for (let i = 0; i < a.segments.length; i++) {
    const s1 = a.segments[i];
    const s2 = b.segments[i];
    if (s1.a.x !== s2.a.x || s1.a.y !== s2.a.y || s1.b.x !== s2.b.x || s1.b.y !== s2.b.y) {
      return false;
    }
  }
  for (let i = 0; i < a.obstacles.length; i++) {
    const o1 = a.obstacles[i];
    const o2 = b.obstacles[i];
    if (
      o1.id !== o2.id ||
      o1.xMm !== o2.xMm ||
      o1.yMm !== o2.yMm ||
      o1.widthMm !== o2.widthMm ||
      o1.depthMm !== o2.depthMm
    ) {
      return false;
    }
  }
  return true;
}

export function createEmptySketchHistory(): SketchHistoryState {
  return {
    present: {
      segments: [],
      obstacles: [],
      stampedDoors: [],
      lockedWalls: [],
      scaleOverride: null,
    },
    past: [],
    future: [],
  };
}

/**
 * Remapea índices de muros bloqueados cuando el polígono se reconstruye y puede haber
 * rotado su vértice inicial o invertido su orientación.
 */
export function remapWallIndices(
  oldVerts: Point2D[],
  newVerts: Point2D[],
  indices: number[]
): number[] {
  if (oldVerts.length < 3 || newVerts.length < 3 || indices.length === 0) return [];

  const norm = (verts: Point2D[]): Point2D[] => {
    const minX = Math.min(...verts.map((v) => v.x));
    const minY = Math.min(...verts.map((v) => v.y));
    return verts.map((v) => ({ x: v.x - minX, y: v.y - minY }));
  };

  const ov = norm(oldVerts);
  const nv = norm(newVerts);
  const out = new Set<number>();

  for (const oi of indices) {
    if (oi < 0 || oi >= ov.length) continue;
    const oa = ov[oi];
    const ob = ov[(oi + 1) % ov.length];
    const omx = (oa.x + ob.x) * 0.5;
    const omy = (oa.y + ob.y) * 0.5;

    let bestIdx = -1;
    let bestScore = Infinity;
    for (let ni = 0; ni < nv.length; ni++) {
      const na = nv[ni];
      const nb = nv[(ni + 1) % nv.length];
      const direct = Math.hypot(oa.x - na.x, oa.y - na.y) + Math.hypot(ob.x - nb.x, ob.y - nb.y);
      const rev = Math.hypot(oa.x - nb.x, oa.y - nb.y) + Math.hypot(ob.x - na.x, ob.y - na.y);
      const nmx = (na.x + nb.x) * 0.5;
      const nmy = (na.y + nb.y) * 0.5;
      const score = Math.min(direct, rev) + Math.hypot(omx - nmx, omy - nmy) * 0.1;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = ni;
      }
    }
    if (bestIdx >= 0 && bestScore <= 220) {
      out.add(bestIdx);
    }
  }

  return Array.from(out).sort((a, b) => a - b);
}

export function commitSketchSnapshot(
  state: SketchHistoryState,
  next: SketchSnapshot,
  maxHistory = 40
): SketchHistoryState {
  if (snapshotsEqual(state.present, next)) return state;
  return {
    present: cloneSketchSnapshot(next),
    past: [...state.past.slice(-(maxHistory - 1)), cloneSketchSnapshot(state.present)],
    future: [],
  };
}

export function undoSketchHistory(state: SketchHistoryState): SketchHistoryState {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1];
  return {
    present: cloneSketchSnapshot(previous),
    past: state.past.slice(0, -1),
    future: [cloneSketchSnapshot(state.present), ...state.future],
  };
}

export function redoSketchHistory(state: SketchHistoryState): SketchHistoryState {
  if (state.future.length === 0) return state;
  const next = state.future[0];
  return {
    present: cloneSketchSnapshot(next),
    past: [...state.past, cloneSketchSnapshot(state.present)],
    future: state.future.slice(1),
  };
}

/**
 * Convierte coordenadas de pantalla (`clientX, clientY`) a coordenadas de mundo del lienzo
 * respetando exactamente `preserveAspectRatio="xMidYMid meet"` para un `viewBox` cuadrado
 * dentro de un contenedor rectangular (como en pantallas anchas de PC).
 */
export function clientPointToSketchWorld(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  cam: SketchCamera
): Point2D {
  const w = Math.max(1, rect.width);
  const h = Math.max(1, rect.height);
  const scale = Math.min(w, h);
  const offsetX = (w - scale) * 0.5;
  const offsetY = (h - scale) * 0.5;
  return {
    x: cam.x + ((clientX - rect.left - offsetX) / scale) * cam.size,
    y: cam.y + ((clientY - rect.top - offsetY) / scale) * cam.size,
  };
}

// ===== v0.12.7: Uniones en T, recorte de colas sueltas y arrastre de esquina con imán 90° =====
function splitExistingTJunctions(segments: SketchSegment[], tolMm = 140): SketchSegment[] {
  const list: SketchSegment[] = segments.map((s) => ({ id: s.id, a: { ...s.a }, b: { ...s.b } }));
  let changed = true;
  let guard = 0;

  while (changed && guard < 40) {
    changed = false;
    guard += 1;
    const endpoints: Point2D[] = [];
    for (const s of list) {
      endpoints.push(s.a, s.b);
    }
    outer: for (let i = 0; i < list.length; i++) {
      const s = list[i];
      for (const ep of endpoints) {
        const dA = Math.hypot(ep.x - s.a.x, ep.y - s.a.y);
        const dB = Math.hypot(ep.x - s.b.x, ep.y - s.b.y);
        if (dA < 150 || dB < 150) continue;
        const proj = projectOntoSegment(ep, s.a, s.b);
        if (proj.dist <= tolMm) {
          const splitPt = { x: Math.round(proj.point.x), y: Math.round(proj.point.y) };
          if (
            Math.hypot(splitPt.x - s.a.x, splitPt.y - s.a.y) >= 150 &&
            Math.hypot(splitPt.x - s.b.x, splitPt.y - s.b.y) >= 150
          ) {
            const origB = { ...s.b };
            s.b = { ...splitPt };
            list.splice(i + 1, 0, { id: `sk-${segIdCounter++}`, a: { ...splitPt }, b: origB });
            changed = true;
            break outer;
          }
        }
      }
    }
  }
  return list;
}

/**
 * Divide uniones en T y elimina iterativamente colas sueltas (extremos de grado 1) que
 * sobresalen de un contorno cerrado. Si no queda un ciclo (>= 3 líneas), no borra nada.
 */
export function removeDanglingSketchSegments(
  segments: SketchSegment[],
  clusterMm = 160
): SketchSegment[] {
  if (segments.length < 4) return segments.map((s) => ({ id: s.id, a: { ...s.a }, b: { ...s.b } }));
  let list = splitExistingTJunctions(segments, clusterMm);

  let changed = true;
  while (changed && list.length >= 3) {
    changed = false;
    const nodes: Array<{ sx: number; sy: number; count: number; degree: number }> = [];
    const getNode = (pt: Point2D): number => {
      for (let i = 0; i < nodes.length; i++) {
        const cx = nodes[i].sx / nodes[i].count;
        const cy = nodes[i].sy / nodes[i].count;
        if (Math.hypot(pt.x - cx, pt.y - cy) <= clusterMm) {
          nodes[i].sx += pt.x;
          nodes[i].sy += pt.y;
          nodes[i].count += 1;
          return i;
        }
      }
      nodes.push({ sx: pt.x, sy: pt.y, count: 1, degree: 0 });
      return nodes.length - 1;
    };

    const mapped = list.map((s) => ({ s, u: getNode(s.a), v: getNode(s.b) }));
    for (const m of mapped) {
      if (m.u !== m.v) {
        nodes[m.u].degree += 1;
        nodes[m.v].degree += 1;
      }
    }

    const filtered = mapped
      .filter((m) => m.u !== m.v && nodes[m.u].degree >= 2 && nodes[m.v].degree >= 2)
      .map((m) => m.s);

    if (filtered.length < list.length) {
      if (filtered.length < 3) {
        return segments.map((s) => ({ id: s.id, a: { ...s.a }, b: { ...s.b } }));
      }
      list = filtered;
      changed = true;
    }
  }
  return list;
}

/**
 * Mueve una esquina (y todos los extremos de líneas unidos a ella) aplicando imán a 90°
 * respecto a las esquinas vecinas conectadas, devolviendo guías verdes si encajó.
 */
export function moveSketchCornerWithSnap(
  segments: SketchSegment[],
  originCorner: Point2D,
  targetPt: Point2D,
  snapRadiusMm = 120
): {
  segments: SketchSegment[];
  snappedPt: Point2D;
  guideX: number | null;
  guideY: number | null;
} {
  const matchA: boolean[] = [];
  const matchB: boolean[] = [];
  const neighbors: Point2D[] = [];

  for (const s of segments) {
    const ma = Math.hypot(s.a.x - originCorner.x, s.a.y - originCorner.y) <= 60;
    const mb = Math.hypot(s.b.x - originCorner.x, s.b.y - originCorner.y) <= 60;
    matchA.push(ma);
    matchB.push(mb);
    if (ma && !mb) neighbors.push(s.b);
    if (mb && !ma) neighbors.push(s.a);
  }

  let sx = targetPt.x;
  let sy = targetPt.y;
  let guideX: number | null = null;
  let guideY: number | null = null;
  let bestDx = snapRadiusMm + 1;
  let bestDy = snapRadiusMm + 1;

  for (const nb of neighbors) {
    const dx = Math.abs(targetPt.x - nb.x);
    if (dx <= snapRadiusMm && dx < bestDx) {
      bestDx = dx;
      sx = nb.x;
      guideX = nb.x;
    }
    const dy = Math.abs(targetPt.y - nb.y);
    if (dy <= snapRadiusMm && dy < bestDy) {
      bestDy = dy;
      sy = nb.y;
      guideY = nb.y;
    }
  }

  const snappedPt = { x: Math.round(sx), y: Math.round(sy) };
  const updated = segments.map((s, i) => ({
    id: s.id,
    a: matchA[i] ? { ...snappedPt } : { ...s.a },
    b: matchB[i] ? { ...snappedPt } : { ...s.b },
  }));

  return { segments: updated, snappedPt, guideX, guideY };
}

/**
 * Mueve un muro completo (ambos extremos y todas las esquinas conectadas a ellos),
 * manteniendo paralela la orientación con bloqueo perpendicular suave e imán a 90°
 * respecto a las demás esquinas del plano.
 */
export function moveSketchSegmentWithSnap(
  segments: SketchSegment[],
  segId: string,
  origA: Point2D,
  origB: Point2D,
  deltaX: number,
  deltaY: number,
  snapRadiusMm = 120
): {
  segments: SketchSegment[];
  delta: Point2D;
  guideX: number | null;
  guideY: number | null;
} {
  const segExists = segments.some((s) => s.id === segId);
  if (!segExists) {
    return {
      segments: segments.map((s) => ({ id: s.id, a: { ...s.a }, b: { ...s.b } })),
      delta: { x: 0, y: 0 },
      guideX: null,
      guideY: null,
    };
  }

  const near = (p: Point2D, q: Point2D) => Math.hypot(p.x - q.x, p.y - q.y) <= 60;
  const matchA_a: boolean[] = [];
  const matchA_b: boolean[] = [];
  const matchB_a: boolean[] = [];
  const matchB_b: boolean[] = [];
  const externalCorners: Point2D[] = [];

  for (const s of segments) {
    const aIsOrigA = near(s.a, origA);
    const aIsOrigB = !aIsOrigA && near(s.a, origB);
    const bIsOrigA = near(s.b, origA);
    const bIsOrigB = !bIsOrigA && near(s.b, origB);
    matchA_a.push(aIsOrigA);
    matchA_b.push(bIsOrigA);
    matchB_a.push(aIsOrigB);
    matchB_b.push(bIsOrigB);
    if (!aIsOrigA && !aIsOrigB) externalCorners.push(s.a);
    if (!bIsOrigA && !bIsOrigB) externalCorners.push(s.b);
  }

  let dx = deltaX;
  let dy = deltaY;
  const segDx = Math.abs(origB.x - origA.x);
  const segDy = Math.abs(origB.y - origA.y);
  const isVertical = segDx <= Math.max(80, segDy * 0.25);
  const isHorizontal = segDy <= Math.max(80, segDx * 0.25);

  if (isVertical && Math.abs(dy) <= snapRadiusMm * 1.1) {
    dy = 0;
  } else if (isHorizontal && Math.abs(dx) <= snapRadiusMm * 1.1) {
    dx = 0;
  }

  const movedA = { x: origA.x + dx, y: origA.y + dy };
  const movedB = { x: origB.x + dx, y: origB.y + dy };
  let guideX: number | null = null;
  let guideY: number | null = null;
  let bestDx = snapRadiusMm + 1;
  let bestDy = snapRadiusMm + 1;

  for (const ext of externalCorners) {
    for (const ep of [movedA, movedB]) {
      const diffX = Math.abs(ep.x - ext.x);
      if (diffX <= snapRadiusMm && diffX < bestDx) {
        bestDx = diffX;
        dx += ext.x - ep.x;
        guideX = ext.x;
      }
      const diffY = Math.abs(ep.y - ext.y);
      if (diffY <= snapRadiusMm && diffY < bestDy) {
        bestDy = diffY;
        dy += ext.y - ep.y;
        guideY = ext.y;
      }
    }
  }

  const finalDx = Math.round(dx);
  const finalDy = Math.round(dy);

  const updated = segments.map((s, i) => ({
    id: s.id,
    a:
      matchA_a[i] || matchB_a[i]
        ? { x: Math.round(s.a.x + finalDx), y: Math.round(s.a.y + finalDy) }
        : { ...s.a },
    b:
      matchA_b[i] || matchB_b[i]
        ? { x: Math.round(s.b.x + finalDx), y: Math.round(s.b.y + finalDy) }
        : { ...s.b },
  }));

  return { segments: updated, delta: { x: finalDx, y: finalDy }, guideX, guideY };
}

/**
 * Endereza exactamente a 90° (vertical u horizontal según su orientación predominante)
 * el muro indicado, moviendo ambos extremos y conservando soldadas las paredes adyacentes.
 */
export function straightenSketchSegment(
  segments: SketchSegment[],
  segId: string
): SketchSegment[] {
  const target = segments.find((s) => s.id === segId);
  if (!target) return segments.map((s) => ({ id: s.id, a: { ...s.a }, b: { ...s.b } }));

  const origA = { ...target.a };
  const origB = { ...target.b };
  const near = (p: Point2D, q: Point2D) => Math.hypot(p.x - q.x, p.y - q.y) <= 60;
  const isVertical = Math.abs(origB.y - origA.y) >= Math.abs(origB.x - origA.x);

  const alignedCoord = isVertical
    ? Math.round(((origA.x + origB.x) * 0.5) / 10) * 10
    : Math.round(((origA.y + origB.y) * 0.5) / 10) * 10;

  return segments.map((s) => {
    const moveA = near(s.a, origA) || near(s.a, origB);
    const moveB = near(s.b, origA) || near(s.b, origB);
    return {
      id: s.id,
      a: moveA
        ? isVertical
          ? { x: alignedCoord, y: s.a.y }
          : { x: s.a.x, y: alignedCoord }
        : { ...s.a },
      b: moveB
        ? isVertical
          ? { x: alignedCoord, y: s.b.y }
          : { x: s.b.x, y: alignedCoord }
        : { ...s.b },
    };
  });
}
