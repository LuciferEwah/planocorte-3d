import { optimizeSheetCuts, type OptimizeOptions } from './sheetOptimizer';
import type {
  CutLine,
  CutPiece,
  NestingResult,
  OffcutRect,
  PackedSheet,
  PlacedPiece,
  Point2D,
  SheetSpec,
} from './types';

interface WasmExports {
  memory: WebAssembly.Memory;
  alloc_i32(len: number): number;
  free_i32(ptr: number, len: number): void;
  alloc_f32(len: number): number;
  free_f32(ptr: number, len: number): void;
  alloc_u32(len: number): number;
  free_u32(ptr: number, len: number): void;
  build_boxes_batch_f32(
    boxesPtr: number,
    boxCount: number,
    explodeFactor: number,
    posOut: number,
    normOut: number,
    colOut: number,
    idxOut: number,
    edgeOut: number
  ): number;
  pack_maxrects_deep(
    itemsPtr: number,
    itemCount: number,
    sheetW: number,
    sheetH: number,
    kerf: number,
    trim: number,
    allowRotation: number,
    respectGrain: number,
    iterations: number,
    outPtr: number,
    outCap: number
  ): number;
  pack_guillotine_deep(
    itemsPtr: number,
    itemCount: number,
    sheetW: number,
    sheetH: number,
    kerf: number,
    trim: number,
    allowRotation: number,
    respectGrain: number,
    iterations: number,
    outPtr: number,
    outCap: number
  ): number;
  convex_hull_2d(
    ptsPtr: number,
    pointCount: number,
    outPtr: number,
    outPointCap: number
  ): number;
  simplify_polygon_2d(
    ptsPtr: number,
    pointCount: number,
    toleranceMm: number,
    outPtr: number,
    outPointCap: number
  ): number;
  polygon_area_mm2_hi_lo(polyPtr: number, vertexCount: number): number;
  polygon_contains_batch(
    polyPtr: number,
    vertexCount: number,
    testPtsPtr: number,
    testCount: number,
    outPtr: number
  ): number;
}

let wasmExports: WasmExports | null = null;
let initPromise: Promise<boolean> | null = null;
let resolvedWasmUrl = './wasm/planocorte_wasm.wasm';

export function isWasmReady(): boolean {
  return wasmExports !== null;
}

/**
 * Inicializa el motor WASM desde un ArrayBuffer directo (útil para tests en Bun/Node o preload).
 */
export async function initWasmFromBuffer(buffer: ArrayBuffer | Uint8Array): Promise<boolean> {
  try {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    wasmExports = instance.exports as unknown as WasmExports;
    return true;
  } catch {
    return false;
  }
}

/**
 * Inicializa el motor nativo Rust/WebAssembly de forma idempotente.
 * Si el entorno no soporta WASM o no encuentra el binario, usa el motor TS como respaldo.
 */
export function initWasmEngine(wasmUrl = './wasm/planocorte_wasm.wasm'): Promise<boolean> {
  if (wasmExports) return Promise.resolve(true);
  if (initPromise) return initPromise;

  resolvedWasmUrl = wasmUrl;
  initPromise = (async () => {
    try {
      if (typeof WebAssembly === 'undefined' || typeof fetch === 'undefined') {
        return false;
      }
      const response = await fetch(wasmUrl);
      if (!response.ok) return false;

      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          const { instance } = await WebAssembly.instantiateStreaming(response.clone(), {});
          wasmExports = instance.exports as unknown as WasmExports;
          return true;
        } catch {
          // Fallback cuando el servidor no envía Content-Type: application/wasm
        }
      }

      const bytes = await response.arrayBuffer();
      return await initWasmFromBuffer(bytes);
    } catch {
      return false;
    }
  })();

  return initPromise;
}

export interface WasmOptimizeResult {
  result: NestingResult;
  elapsedMs: number;
  engine: 'rust-wasm' | 'js';
  worker?: boolean;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Ejecuta el empaquetador 2D (`maxrects` o `guillotine`) en Rust/WASM con búsqueda local determinista.
 * Si WASM no está cargado o falla la asignación de memoria, usa el motor JS.
 */
export function optimizeSheetCutsWasm(
  pieces: CutPiece[],
  sheet: SheetSpec,
  options: OptimizeOptions & { deepIterations?: number } = {}
): WasmOptimizeResult {
  const start = nowMs();
  const algorithm = options.algorithm ?? 'maxrects';
  const allowRotation = options.allowRotation ?? true;
  const respectGrain = options.respectGrain ?? true;
  const sheetW = Math.max(100, Math.round(sheet.widthMm));
  const sheetH = Math.max(100, Math.round(sheet.heightMm));
  const maxTrim = Math.max(0, Math.min(Math.floor((sheetW - 100) / 2), Math.floor((sheetH - 100) / 2)));
  const trim = Math.max(0, Math.min(maxTrim, Math.round(options.trimMm ?? sheet.trimMm ?? 0)));
  const kerf = Math.max(0, Math.round(sheet.kerfMm));
  const iterations = Math.max(0, Math.min(2000, Math.round(options.deepIterations ?? 60)));

  if (!wasmExports) {
    const result = optimizeSheetCuts(pieces, sheet, {
      allowRotation,
      algorithm,
      respectGrain,
      trimMm: trim,
    });
    return {
      result,
      elapsedMs: Math.round((nowMs() - start) * 100) / 100,
      engine: 'js',
    };
  }

  const wasm = wasmExports;
  const isGuillotine = algorithm === 'guillotine';
  const usableW = sheetW - trim * 2;
  const usableH = sheetH - trim * 2;
  const oversizedPieces: CutPiece[] = [];

  interface GroupBucket {
    material: string;
    thicknessMm: number;
    items: CutPiece[];
    codeMap: Map<string, string>;
  }

  const groups = new Map<string, GroupBucket>();
  for (const piece of pieces) {
    const canRotate = allowRotation && !(respectGrain && Boolean(piece.grainLocked));
    const fitsNormal = piece.lengthMm <= usableW && piece.widthMm <= usableH;
    const fitsRotated = canRotate && piece.widthMm <= usableW && piece.lengthMm <= usableH;
    if (!fitsNormal && !fitsRotated) {
      oversizedPieces.push(piece);
      continue;
    }

    const gKey = `${piece.material}__${piece.thicknessMm}`;
    let bucket = groups.get(gKey);
    if (!bucket) {
      bucket = {
        material: piece.material,
        thicknessMm: piece.thicknessMm,
        items: [],
        codeMap: new Map(),
      };
      groups.set(gKey, bucket);
    }

    const cKey = `${piece.label}__${piece.lengthMm}__${piece.widthMm}`;
    if (!bucket.codeMap.has(cKey)) {
      bucket.codeMap.set(cKey, `P${bucket.codeMap.size + 1}`);
    }

    const qty = Math.max(1, Math.floor(piece.quantity));
    for (let i = 0; i < qty; i++) {
      bucket.items.push(piece);
    }
  }

  const allSheets: PackedSheet[] = [];
  let totalPieceAreaMm2 = 0;
  let totalOffcutAreaMm2 = 0;
  const sheetArea = sheetW * sheetH;

  for (const bucket of groups.values()) {
    const count = bucket.items.length;
    if (count === 0) continue;

    const inLen = count * 3;
    const maxOffcuts = Math.max(64, count * 4);
    const maxCutLines = isGuillotine ? Math.max(64, count * 4) : 0;
    const headerLen = isGuillotine ? 4 : 3;
    const outCap = headerLen + count * 7 + maxOffcuts * 5 + maxCutLines * 5;

    const inPtr = wasm.alloc_i32(inLen);
    const outPtr = wasm.alloc_i32(outCap);
    if (!inPtr || !outPtr) {
      if (inPtr) wasm.free_i32(inPtr, inLen);
      if (outPtr) wasm.free_i32(outPtr, outCap);
      const fallback = optimizeSheetCuts(pieces, sheet, {
        allowRotation,
        algorithm,
        respectGrain,
        trimMm: trim,
      });
      return {
        result: fallback,
        elapsedMs: Math.round((nowMs() - start) * 100) / 100,
        engine: 'js',
      };
    }

    try {
      const memIn = new Int32Array(wasm.memory.buffer, inPtr, inLen);
      for (let i = 0; i < count; i++) {
        const p = bucket.items[i];
        memIn[i * 3] = Math.max(1, Math.round(p.lengthMm));
        memIn[i * 3 + 1] = Math.max(1, Math.round(p.widthMm));
        memIn[i * 3 + 2] = p.grainLocked ? 1 : 0;
      }

      const written = isGuillotine
        ? wasm.pack_guillotine_deep(
            inPtr,
            count,
            sheetW,
            sheetH,
            kerf,
            trim,
            allowRotation ? 1 : 0,
            respectGrain ? 1 : 0,
            iterations,
            outPtr,
            outCap
          )
        : wasm.pack_maxrects_deep(
            inPtr,
            count,
            sheetW,
            sheetH,
            kerf,
            trim,
            allowRotation ? 1 : 0,
            respectGrain ? 1 : 0,
            iterations,
            outPtr,
            outCap
          );

      if (written < headerLen) {
        continue;
      }

      const memOut = new Int32Array(wasm.memory.buffer, outPtr, written);
      const groupSheetCount = memOut[0];
      const placementCount = memOut[1];
      const offcutCount = memOut[2];
      const cutLineCount = isGuillotine ? memOut[3] : 0;

      const groupSheets: PackedSheet[] = Array.from({ length: groupSheetCount }, (_, idx) => ({
        index: idx + 1,
        material: bucket.material,
        thicknessMm: bucket.thicknessMm,
        widthMm: sheetW,
        heightMm: sheetH,
        usedAreaMm2: 0,
        utilizationPct: 0,
        placements: [] as PlacedPiece[],
        offcuts: [] as OffcutRect[],
        ...(isGuillotine ? { cutLines: [] as CutLine[] } : {}),
      }));

      let cursor = headerLen;
      for (let i = 0; i < placementCount; i++) {
        const sIdx = memOut[cursor];
        const itemIdx = memOut[cursor + 1];
        const x = memOut[cursor + 2];
        const y = memOut[cursor + 3];
        const w = memOut[cursor + 4];
        const h = memOut[cursor + 5];
        const rotated = memOut[cursor + 6] === 1;
        cursor += 7;

        const piece = bucket.items[itemIdx];
        const target = groupSheets[sIdx];
        if (!piece || !target) continue;

        const cKey = `${piece.label}__${piece.lengthMm}__${piece.widthMm}`;
        target.placements.push({
          pieceId: piece.id,
          label: piece.label,
          modelName: piece.modelName,
          x,
          y,
          w,
          h,
          rotated,
          color: piece.color,
          grainLocked: piece.grainLocked,
          edgeBanding: piece.edgeBanding,
          cutCode: bucket.codeMap.get(cKey),
        });

        const area = w * h;
        target.usedAreaMm2 += area;
        totalPieceAreaMm2 += area;
      }

      for (let i = 0; i < offcutCount; i++) {
        const sIdx = memOut[cursor];
        const x = memOut[cursor + 1];
        const y = memOut[cursor + 2];
        const w = memOut[cursor + 3];
        const h = memOut[cursor + 4];
        cursor += 5;

        const target = groupSheets[sIdx];
        if (!target) continue;
        const areaMm2 = w * h;
        totalOffcutAreaMm2 += areaMm2;
        target.offcuts!.push({
          x,
          y,
          w,
          h,
          areaM2: Math.round((areaMm2 / 1_000_000) * 100) / 100,
        });
      }

      for (let i = 0; i < cutLineCount; i++) {
        const sIdx = memOut[cursor];
        const x1 = memOut[cursor + 1];
        const y1 = memOut[cursor + 2];
        const x2 = memOut[cursor + 3];
        const y2 = memOut[cursor + 4];
        cursor += 5;

        const target = groupSheets[sIdx];
        if (!target?.cutLines) continue;
        target.cutLines.push({ x1, y1, x2, y2 });
      }

      for (const gs of groupSheets) {
        gs.utilizationPct =
          sheetArea > 0 ? Math.round((gs.usedAreaMm2 / sheetArea) * 1000) / 10 : 0;
        allSheets.push(gs);
      }
    } finally {
      wasm.free_i32(inPtr, inLen);
      wasm.free_i32(outPtr, outCap);
    }
  }

  const totalSheetAreaMm2 = allSheets.length * sheetArea;
  const utilizationPct =
    totalSheetAreaMm2 > 0 ? Math.round((totalPieceAreaMm2 / totalSheetAreaMm2) * 1000) / 10 : 0;

  return {
    result: {
      sheets: allSheets,
      oversizedPieces,
      totalSheets: allSheets.length,
      totalPieceAreaM2: Math.round((totalPieceAreaMm2 / 1_000_000) * 100) / 100,
      totalSheetAreaM2: Math.round((totalSheetAreaMm2 / 1_000_000) * 100) / 100,
      utilizationPct,
      wastePct: allSheets.length > 0 ? Math.round((100 - utilizationPct) * 10) / 10 : 0,
      algorithm,
      totalOffcutAreaM2: Math.round((totalOffcutAreaMm2 / 1_000_000) * 100) / 100,
    },
    elapsedMs: Math.round((nowMs() - start) * 100) / 100,
    engine: 'rust-wasm',
  };
}

let optimizerWorker: Worker | null = null;
let nextWorkerReqId = 1;
const pendingWorkerReqs = new Map<
  number,
  { resolve: (res: WasmOptimizeResult) => void; reject: (err: Error) => void }
>();

function getOptimizerWorker(): Worker | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
  if (optimizerWorker) return optimizerWorker;
  try {
    const worker = new Worker(new URL('./optimizerWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<{ id: number; payload?: WasmOptimizeResult; error?: string }>) => {
      const { id, payload, error } = event.data;
      const pending = pendingWorkerReqs.get(id);
      if (!pending) return;
      pendingWorkerReqs.delete(id);
      if (payload) {
        pending.resolve({ ...payload, worker: true });
      } else {
        pending.reject(new Error(error ?? 'Error desconocido en worker'));
      }
    };
    worker.onerror = (err) => {
      for (const pending of pendingWorkerReqs.values()) {
        pending.reject(new Error(err.message || 'Fallo en Web Worker'));
      }
      pendingWorkerReqs.clear();
      worker.terminate();
      optimizerWorker = null;
    };
    optimizerWorker = worker;
    return worker;
  } catch {
    return null;
  }
}

/**
 * Ejecuta optimización profunda (hasta 2.000 permutaciones) en un Web Worker separado
 * para mantener la UI a 60fps. Hace fallback al hilo principal si Worker no está disponible.
 */
export async function optimizeSheetCutsDeepAsync(
  pieces: CutPiece[],
  sheet: SheetSpec,
  options: OptimizeOptions & { deepIterations?: number } = {}
): Promise<WasmOptimizeResult> {
  const worker = getOptimizerWorker();
  if (!worker) {
    return {
      ...optimizeSheetCutsWasm(pieces, sheet, options),
      worker: false,
    };
  }

  const absoluteWasmUrl =
    typeof window !== 'undefined'
      ? new URL(resolvedWasmUrl, window.location.href).href
      : resolvedWasmUrl;

  const id = nextWorkerReqId++;
  try {
    return await new Promise<WasmOptimizeResult>((resolve, reject) => {
      pendingWorkerReqs.set(id, { resolve, reject });
      worker.postMessage({
        id,
        wasmUrl: absoluteWasmUrl,
        pieces,
        sheet,
        options,
      });
    });
  } catch {
    return {
      ...optimizeSheetCutsWasm(pieces, sheet, options),
      worker: false,
    };
  }
}

export interface SheetComparisonRow {
  sheet: SheetSpec;
  totalSheets: number;
  utilizationPct: number;
  wastePct: number;
  oversizedCount: number;
  estimatedCost: number;
  isRecommended: boolean;
}

/**
 * Compara todos los formatos de plancha estándar en milisegundos y recomienda el más rentable.
 */
export function compareStandardSheets(
  pieces: CutPiece[],
  sheets: SheetSpec[],
  options: OptimizeOptions & { sheetPrice?: number } = {}
): SheetComparisonRow[] {
  const rows: SheetComparisonRow[] = sheets.map((sheet) => {
    const { result } = optimizeSheetCutsWasm(pieces, sheet, {
      ...options,
      deepIterations: 24,
    });
    const price = options.sheetPrice ?? 0;
    return {
      sheet,
      totalSheets: result.totalSheets,
      utilizationPct: result.utilizationPct,
      wastePct: result.wastePct,
      oversizedCount: result.oversizedPieces.length,
      estimatedCost: price > 0 ? result.totalSheets * price : 0,
      isRecommended: false,
    };
  });

  const valid = rows.filter((r) => r.totalSheets > 0);
  if (valid.length > 0) {
    valid.sort((a, b) => {
      if (a.oversizedCount !== b.oversizedCount) return a.oversizedCount - b.oversizedCount;
      if (a.totalSheets !== b.totalSheets) return a.totalSheets - b.totalSheets;
      return b.utilizationPct - a.utilizationPct;
    });
    valid[0].isRecommended = true;
  }

  return rows;
}

/**
 * Calcula el casco convexo 2D (mm) de una nube XZ (metros) en Rust/WASM.
 */
export function convexHull2DWasm(pointsXZ: Float32Array): Point2D[] | null {
  if (!wasmExports || pointsXZ.length < 6) return null;
  const pointCount = Math.floor(pointsXZ.length / 2);
  const wasm = wasmExports;
  const inPtr = wasm.alloc_f32(pointCount * 2);
  const outPtr = wasm.alloc_i32(pointCount * 2);
  if (!inPtr || !outPtr) {
    if (inPtr) wasm.free_f32(inPtr, pointCount * 2);
    if (outPtr) wasm.free_i32(outPtr, pointCount * 2);
    return null;
  }
  try {
    new Float32Array(wasm.memory.buffer, inPtr, pointCount * 2).set(
      pointsXZ.subarray(0, pointCount * 2)
    );
    const hullCount = wasm.convex_hull_2d(inPtr, pointCount, outPtr, pointCount);
    const out = new Int32Array(wasm.memory.buffer, outPtr, hullCount * 2);
    const hull: Point2D[] = [];
    for (let i = 0; i < hullCount; i++) {
      hull.push({ x: out[i * 2], y: out[i * 2 + 1] });
    }
    return hull;
  } finally {
    wasm.free_f32(inPtr, pointCount * 2);
    wasm.free_i32(outPtr, pointCount * 2);
  }
}

/**
 * Simplifica un polígono cerrado 2D (mm) usando Douglas-Peucker en Rust/WASM.
 */
export function simplifyPolygon2DWasm(points: Point2D[], toleranceMm = 80): Point2D[] | null {
  if (!wasmExports || points.length <= 3) return null;
  const wasm = wasmExports;
  const len = points.length * 2;
  const inPtr = wasm.alloc_i32(len);
  const outPtr = wasm.alloc_i32(len);
  if (!inPtr || !outPtr) {
    if (inPtr) wasm.free_i32(inPtr, len);
    if (outPtr) wasm.free_i32(outPtr, len);
    return null;
  }
  try {
    const inBuf = new Int32Array(wasm.memory.buffer, inPtr, len);
    for (let i = 0; i < points.length; i++) {
      inBuf[i * 2] = Math.round(points[i].x);
      inBuf[i * 2 + 1] = Math.round(points[i].y);
    }
    const outCount = wasm.simplify_polygon_2d(
      inPtr,
      points.length,
      Math.max(1, Math.round(toleranceMm)),
      outPtr,
      points.length
    );
    const outBuf = new Int32Array(wasm.memory.buffer, outPtr, outCount * 2);
    const result: Point2D[] = [];
    for (let i = 0; i < outCount; i++) {
      result.push({ x: outBuf[i * 2], y: outBuf[i * 2 + 1] });
    }
    return result;
  } finally {
    wasm.free_i32(inPtr, len);
    wasm.free_i32(outPtr, len);
  }
}

/**
 * Calcula el área interior en m² (redondeada a 2 decimales) usando Rust/WASM.
 */
export function computePolygonAreaWasm(vertices: Point2D[]): number | null {
  if (!wasmExports || vertices.length < 3) return null;
  const wasm = wasmExports;
  const len = vertices.length * 2;
  const ptr = wasm.alloc_i32(len);
  if (!ptr) return null;
  try {
    const buf = new Int32Array(wasm.memory.buffer, ptr, len);
    for (let i = 0; i < vertices.length; i++) {
      buf[i * 2] = Math.round(vertices[i].x);
      buf[i * 2 + 1] = Math.round(vertices[i].y);
    }
    const areaM2 = wasm.polygon_area_mm2_hi_lo(ptr, vertices.length);
    return Math.round(areaM2 * 100) / 100;
  } finally {
    wasm.free_i32(ptr, len);
  }
}

/**
 * Evalúa en lote si una lista de puntos (mm) está estrictamente dentro del polígono usando Rust/WASM.
 */
export function pointsInPolygonWasm(polygon: Point2D[], points: Point2D[]): boolean[] | null {
  if (!wasmExports || polygon.length < 3 || points.length === 0) return null;
  const wasm = wasmExports;
  const polyLen = polygon.length * 2;
  const ptsLen = points.length * 2;
  const outLen = points.length;
  const polyPtr = wasm.alloc_i32(polyLen);
  const ptsPtr = wasm.alloc_i32(ptsLen);
  const outPtr = wasm.alloc_i32(outLen);
  if (!polyPtr || !ptsPtr || !outPtr) {
    if (polyPtr) wasm.free_i32(polyPtr, polyLen);
    if (ptsPtr) wasm.free_i32(ptsPtr, ptsLen);
    if (outPtr) wasm.free_i32(outPtr, outLen);
    return null;
  }
  try {
    const polyBuf = new Int32Array(wasm.memory.buffer, polyPtr, polyLen);
    for (let i = 0; i < polygon.length; i++) {
      polyBuf[i * 2] = Math.round(polygon[i].x);
      polyBuf[i * 2 + 1] = Math.round(polygon[i].y);
    }
    const ptsBuf = new Int32Array(wasm.memory.buffer, ptsPtr, ptsLen);
    for (let i = 0; i < points.length; i++) {
      ptsBuf[i * 2] = Math.round(points[i].x);
      ptsBuf[i * 2 + 1] = Math.round(points[i].y);
    }
    const written = wasm.polygon_contains_batch(
      polyPtr,
      polygon.length,
      ptsPtr,
      points.length,
      outPtr
    );
    if (written !== points.length) return null;
    const outBuf = new Int32Array(wasm.memory.buffer, outPtr, outLen);
    const res: boolean[] = new Array(outLen);
    for (let i = 0; i < outLen; i++) res[i] = outBuf[i] === 1;
    return res;
  } finally {
    wasm.free_i32(polyPtr, polyLen);
    wasm.free_i32(ptsPtr, ptsLen);
    wasm.free_i32(outPtr, outLen);
  }
}

export interface BoxBatchDescriptor {
  cx: number;
  cy: number;
  cz: number;
  sx: number;
  sy: number;
  sz: number;
  rotY: number;
  r: number;
  g: number;
  b: number;
  ex: number;
  ey: number;
  ez: number;
}

export interface BoxBatchBuffers {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  edgePositions: Float32Array;
  engine: 'rust-wasm' | 'js';
}

const BOX_FACES: ReadonlyArray<readonly [readonly (readonly [number, number, number])[], readonly [number, number, number], number]> = [
  [[[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], [0, 0, 1], 1.0],
  [[[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]], [0, 0, -1], 1.0],
  [[[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]], [1, 0, 0], 0.91],
  [[[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]], [-1, 0, 0], 0.91],
  [[[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]], [0, 1, 0], 1.07],
  [[[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]], [0, -1, 0], 0.8],
];

const BOX_EDGES: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 0],
  [4, 5], [5, 6], [6, 7], [7, 4],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

const BOX_CORNERS: ReadonlyArray<readonly [number, number, number]> = [
  [-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1],
  [-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1],
];

function buildBoxesBatchJS(boxes: BoxBatchDescriptor[], explodeFactor: number): BoxBatchBuffers {
  const count = boxes.length;
  const positions = new Float32Array(count * 72);
  const normals = new Float32Array(count * 72);
  const colors = new Float32Array(count * 72);
  const indices = new Uint32Array(count * 36);
  const edgePositions = new Float32Array(count * 72);

  for (let bIdx = 0; bIdx < count; bIdx++) {
    const b = boxes[bIdx];
    const cx = b.cx + b.ex * explodeFactor;
    const cy = b.cy + b.ey * explodeFactor;
    const cz = b.cz + b.ez * explodeFactor;
    const hx = b.sx * 0.5;
    const hy = b.sy * 0.5;
    const hz = b.sz * 0.5;
    const cosY = Math.cos(b.rotY);
    const sinY = Math.sin(b.rotY);

    let vCursor = bIdx * 72;
    let iCursor = bIdx * 36;
    const baseVert = bIdx * 24;

    for (let fIdx = 0; fIdx < 6; fIdx++) {
      const [quad, n, shade] = BOX_FACES[fIdx];
      const rnx = n[0] * cosY + n[2] * sinY;
      const rny = n[1];
      const rnz = -n[0] * sinY + n[2] * cosY;

      const sr = Math.min(1, Math.max(0, b.r * shade));
      const sg = Math.min(1, Math.max(0, b.g * shade));
      const sb = Math.min(1, Math.max(0, b.b * shade));

      for (let q = 0; q < 4; q++) {
        const corner = quad[q];
        const lx = corner[0] * hx;
        const ly = corner[1] * hy;
        const lz = corner[2] * hz;
        positions[vCursor] = cx + lx * cosY + lz * sinY;
        positions[vCursor + 1] = cy + ly;
        positions[vCursor + 2] = cz - lx * sinY + lz * cosY;

        normals[vCursor] = rnx;
        normals[vCursor + 1] = rny;
        normals[vCursor + 2] = rnz;

        colors[vCursor] = sr;
        colors[vCursor + 1] = sg;
        colors[vCursor + 2] = sb;

        vCursor += 3;
      }

      const fv = baseVert + fIdx * 4;
      indices[iCursor] = fv;
      indices[iCursor + 1] = fv + 1;
      indices[iCursor + 2] = fv + 2;
      indices[iCursor + 3] = fv;
      indices[iCursor + 4] = fv + 2;
      indices[iCursor + 5] = fv + 3;
      iCursor += 6;
    }

    const wx = new Float32Array(8);
    const wy = new Float32Array(8);
    const wz = new Float32Array(8);
    for (let c = 0; c < 8; c++) {
      const lx = BOX_CORNERS[c][0] * hx;
      const ly = BOX_CORNERS[c][1] * hy;
      const lz = BOX_CORNERS[c][2] * hz;
      wx[c] = cx + lx * cosY + lz * sinY;
      wy[c] = cy + ly;
      wz[c] = cz - lx * sinY + lz * cosY;
    }

    let eCursor = bIdx * 72;
    for (let e = 0; e < 12; e++) {
      const [a, z] = BOX_EDGES[e];
      edgePositions[eCursor] = wx[a];
      edgePositions[eCursor + 1] = wy[a];
      edgePositions[eCursor + 2] = wz[a];
      edgePositions[eCursor + 3] = wx[z];
      edgePositions[eCursor + 4] = wy[z];
      edgePositions[eCursor + 5] = wz[z];
      eCursor += 6;
    }
  }

  return { positions, normals, colors, indices, edgePositions, engine: 'js' };
}

/**
 * Compila un lote de cajas 3D orientadas en buffers planos (posiciones, normales, colores,
 * índices y aristas) usando Rust/WASM nativo (con fallback JS idéntico).
 */
export function buildBoxesBatchWasm(
  boxes: BoxBatchDescriptor[],
  explodeFactor = 0
): BoxBatchBuffers {
  const count = boxes.length;
  if (count === 0) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      colors: new Float32Array(0),
      indices: new Uint32Array(0),
      edgePositions: new Float32Array(0),
      engine: wasmExports ? 'rust-wasm' : 'js',
    };
  }

  if (!wasmExports) {
    return buildBoxesBatchJS(boxes, explodeFactor);
  }

  const wasm = wasmExports;
  const inLen = count * 13;
  const v3Len = count * 72;
  const idxLen = count * 36;

  const inPtr = wasm.alloc_f32(inLen);
  const posPtr = wasm.alloc_f32(v3Len);
  const normPtr = wasm.alloc_f32(v3Len);
  const colPtr = wasm.alloc_f32(v3Len);
  const idxPtr = wasm.alloc_u32(idxLen);
  const edgePtr = wasm.alloc_f32(v3Len);

  if (!inPtr || !posPtr || !normPtr || !colPtr || !idxPtr || !edgePtr) {
    if (inPtr) wasm.free_f32(inPtr, inLen);
    if (posPtr) wasm.free_f32(posPtr, v3Len);
    if (normPtr) wasm.free_f32(normPtr, v3Len);
    if (colPtr) wasm.free_f32(colPtr, v3Len);
    if (idxPtr) wasm.free_u32(idxPtr, idxLen);
    if (edgePtr) wasm.free_f32(edgePtr, v3Len);
    return buildBoxesBatchJS(boxes, explodeFactor);
  }

  try {
    const inBuf = new Float32Array(wasm.memory.buffer, inPtr, inLen);
    for (let i = 0; i < count; i++) {
      const b = boxes[i];
      const o = i * 13;
      inBuf[o] = b.cx;
      inBuf[o + 1] = b.cy;
      inBuf[o + 2] = b.cz;
      inBuf[o + 3] = b.sx;
      inBuf[o + 4] = b.sy;
      inBuf[o + 5] = b.sz;
      inBuf[o + 6] = b.rotY;
      inBuf[o + 7] = b.r;
      inBuf[o + 8] = b.g;
      inBuf[o + 9] = b.b;
      inBuf[o + 10] = b.ex;
      inBuf[o + 11] = b.ey;
      inBuf[o + 12] = b.ez;
    }

    const written = wasm.build_boxes_batch_f32(
      inPtr,
      count,
      explodeFactor,
      posPtr,
      normPtr,
      colPtr,
      idxPtr,
      edgePtr
    );
    if (written !== count) {
      return buildBoxesBatchJS(boxes, explodeFactor);
    }

    const positions = new Float32Array(wasm.memory.buffer, posPtr, v3Len).slice();
    const normals = new Float32Array(wasm.memory.buffer, normPtr, v3Len).slice();
    const colors = new Float32Array(wasm.memory.buffer, colPtr, v3Len).slice();
    const indices = new Uint32Array(wasm.memory.buffer, idxPtr, idxLen).slice();
    const edgePositions = new Float32Array(wasm.memory.buffer, edgePtr, v3Len).slice();

    return { positions, normals, colors, indices, edgePositions, engine: 'rust-wasm' };
  } finally {
    wasm.free_f32(inPtr, inLen);
    wasm.free_f32(posPtr, v3Len);
    wasm.free_f32(normPtr, v3Len);
    wasm.free_f32(colPtr, v3Len);
    wasm.free_u32(idxPtr, idxLen);
    wasm.free_f32(edgePtr, v3Len);
  }
}
