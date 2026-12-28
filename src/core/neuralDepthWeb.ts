import type { WallColumnSample } from './liveRoomMapper';
import type { DetectedSemanticObject } from './semanticDetector';

export interface NeuralDepthMap {
  data: Float32Array;
  width: number;
  height: number;
  isMetric: boolean;
  backend: 'webgpu' | 'wasm';
  modelId: string;
  inferenceMs: number;
}

export interface NeuralDepthStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  progressPct: number;
  backend?: 'webgpu' | 'wasm';
  modelId?: string;
  isMetric?: boolean;
  message?: string;
}

/**
 * Determina si el dispositivo es un celular / tablet táctil (o APK Android con ARCore)
 * donde tiene sentido habilitar el escaneo con cámara en vivo e IA de profundidad.
 */
export function isMobileDevice(
  userAgent = '',
  maxTouchPoints = 0,
  coarsePointer = false,
  hasNativeAR = false
): boolean {
  if (hasNativeAR) return true;
  if (/Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(userAgent)) return true;
  return maxTouchPoints > 0 && coarsePointer;
}

export function isMobileCameraEnvironment(hasNativeAR = false): boolean {
  if (hasNativeAR) return true;
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const touch = typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0;
  const coarse =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false;
  return isMobileDevice(ua, touch, coarse, false);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function isInsideAnyBox(nx: number, ny: number, boxes: DetectedSemanticObject[]): DetectedSemanticObject | null {
  for (const b of boxes) {
    if (nx >= b.nx && nx <= b.nx + b.nw && ny >= b.ny && ny <= b.ny + b.nh) {
      return b;
    }
  }
  return null;
}

function hasFurnitureInLowerColumn(nx: number, boxes: DetectedSemanticObject[]): DetectedSemanticObject | null {
  for (const b of boxes) {
    if (nx >= b.nx && nx <= b.nx + b.nw && b.ny + b.nh >= 0.48) {
      return b;
    }
  }
  return null;
}

/**
 * Convierte un mapa de profundidad neuronal (Depth Anything V2 Metric Indoor o relativo)
 * en columnas de distancia hacia **paredes** en mm, muestreando la banda media-alta
 * (`ny ∈ [0.22, 0.54]`) y enmascarando muebles para capturar la pared detrás.
 */
export function extractWallColumnsFromDepthMap(
  depthMap: NeuralDepthMap,
  detections: DetectedSemanticObject[],
  cameraHeightMm: number,
  pose: { yawDeg: number; pitchDownDeg: number; ceilingHeightMm: number },
  columnCount = 24,
  fovH = 62,
  fovV = 48
): WallColumnSample[] {
  const { data, width, height, isMetric } = depthMap;
  if (width < 4 || height < 4 || data.length < width * height) return [];

  // Si es profundidad relativa (disparidad: valores altos = más cerca), calibrar escala con la banda de piso
  let relativeScaleMm = 0;
  if (!isMetric) {
    const floorVals: number[] = [];
    const yStart = Math.floor(height * 0.74);
    const yEnd = Math.floor(height * 0.9);
    const xStep = Math.max(1, Math.floor(width / 24));
    const yStep = Math.max(1, Math.floor((yEnd - yStart) / 6));
    for (let y = yStart; y <= yEnd; y += yStep) {
      const ny = y / Math.max(1, height - 1);
      const pitchRad = ((pose.pitchDownDeg + (ny - 0.5) * fovV) * Math.PI) / 180;
      if (pitchRad < 0.1) continue;
      for (let x = 0; x < width; x += xStep) {
        const val = data[y * width + x];
        if (!Number.isFinite(val) || val <= 0.01) continue;
        const estDistMm = Math.min(8500, Math.max(500, cameraHeightMm / Math.tan(pitchRad)));
        floorVals.push(estDistMm * val);
      }
    }
    relativeScaleMm = floorVals.length > 0 ? percentile(floorVals, 0.5) : 1400;
  }

  const samples: WallColumnSample[] = [];
  const yTop = Math.floor(height * 0.22);
  const yBot = Math.floor(height * 0.54);
  const yStride = Math.max(1, Math.floor((yBot - yTop) / 14));

  for (let c = 0; c < columnCount; c++) {
    const nx = (c + 0.5) / columnCount;
    const x = Math.min(width - 1, Math.max(0, Math.floor(nx * width)));
    const lowerFurniture = hasFurnitureInLowerColumn(nx, detections);

    const upperValues: number[] = [];
    const fallbackValues: number[] = [];

    for (let y = yTop; y <= yBot; y += yStride) {
      const ny = y / Math.max(1, height - 1);
      const val = data[y * width + x];
      if (!Number.isFinite(val) || val <= 0.01) continue;
      fallbackValues.push(val);
      if (!isInsideAnyBox(nx, ny, detections)) {
        upperValues.push(val);
      }
    }

    const pool = upperValues.length >= 2 ? upperValues : fallbackValues;
    if (pool.length === 0) continue;

    // Percentil 75 (más lejano) para Depth métrico; percentil 25 (menor disparidad = más lejano) para relativo
    let distMm: number;
    const centerRayPitchRad = ((pose.pitchDownDeg - 0.12 * fovV) * Math.PI) / 180;
    const cosPitch = Math.max(0.45, Math.cos(centerRayPitchRad));

    if (isMetric) {
      const wallDepthM = percentile(pool, 0.75);
      distMm = Math.round(Math.max(450, Math.min(9000, wallDepthM * 1000 * cosPitch)));
    } else {
      const wallDisp = Math.max(0.05, percentile(pool, 0.25));
      distMm = Math.round(Math.max(450, Math.min(9000, relativeScaleMm / wallDisp)));
    }

    const rayYawRad = ((pose.yawDeg + (nx - 0.5) * fovH) * Math.PI) / 180;
    const worldXMm = Math.round(Math.cos(rayYawRad) * distMm);
    const worldYMm = Math.round(Math.sin(rayYawRad) * distMm);

    samples.push({
      nx,
      boundaryNy: 0.62,
      ceilingNy: 0.24,
      source: 'both',
      kind: lowerFurniture ? 'wall_behind_furniture' : 'wall',
      distanceMm: distMm,
      worldXMm,
      worldYMm,
      confidence: isMetric ? 0.92 : 0.78,
      furnitureLabel: lowerFurniture?.labelEs,
    });
  }

  return samples;
}

/**
 * Distancia frontal métrica estimada en el centro del mapa de profundidad (en metros).
 */
export function getCenterDepthMeters(depthMap: NeuralDepthMap): number | null {
  const { data, width, height, isMetric } = depthMap;
  if (!isMetric || width < 4 || height < 4 || data.length < width * height) return null;
  const cx = Math.floor(width * 0.5);
  const cy = Math.floor(height * 0.42);
  const vals: number[] = [];
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const x = Math.min(width - 1, Math.max(0, cx + dx));
      const y = Math.min(height - 1, Math.max(0, cy + dy));
      const v = data[y * width + x];
      if (Number.isFinite(v) && v >= 0.3 && v <= 15) vals.push(v);
    }
  }
  if (vals.length === 0) return null;
  return Math.round(percentile(vals, 0.5) * 100) / 100;
}

type WorkerOutMsg =
  | { type: 'status'; status: NeuralDepthStatus }
  | { type: 'init_done'; ok: boolean; status: NeuralDepthStatus }
  | { type: 'result'; requestId: number; map: NeuralDepthMap | null };

/**
 * Cliente no-bloqueante hacia el Web Worker que ejecuta Depth Anything V2 (WebGPU / WASM).
 * Descarta frames superpuestos automáticamente mientras la GPU/CPU calcula el anterior.
 */
export class NeuralDepthClient {
  private worker: Worker | null = null;
  private status: NeuralDepthStatus = { state: 'idle', progressPct: 0 };
  private statusListener: ((s: NeuralDepthStatus) => void) | null = null;
  private busy = false;
  private initPromise: Promise<boolean> | null = null;
  private initTimer: ReturnType<typeof setTimeout> | null = null;
  private nextRequestId = 1;
  private pending = new Map<
    number,
    { resolve: (map: NeuralDepthMap | null) => void; timer: ReturnType<typeof setTimeout> }
  >();

  private clearPending(result: NeuralDepthMap | null = null): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(result);
    }
    this.pending.clear();
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./neuralDepthWorker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (evt: MessageEvent<WorkerOutMsg>) => {
        const msg = evt.data;
        if (!msg) return;
        if (msg.type === 'status') {
          this.status = msg.status;
          this.statusListener?.(msg.status);
        } else if (msg.type === 'init_done') {
          if (this.initTimer !== null) {
            clearTimeout(this.initTimer);
            this.initTimer = null;
          }
          this.status = msg.status;
          this.statusListener?.(msg.status);
        } else if (msg.type === 'result') {
          this.busy = false;
          const entry = this.pending.get(msg.requestId);
          if (entry) {
            this.pending.delete(msg.requestId);
            clearTimeout(entry.timer);
            entry.resolve(msg.map);
          }
        }
      };
      this.worker.onerror = () => {
        if (this.initTimer !== null) {
          clearTimeout(this.initTimer);
          this.initTimer = null;
        }
        this.busy = false;
        this.status = {
          state: 'error',
          progressPct: 0,
          message: 'Error iniciando el motor neuronal de profundidad.',
        };
        this.statusListener?.(this.status);
        this.clearPending(null);
      };
    }
    return this.worker;
  }

  public getStatus(): NeuralDepthStatus {
    return this.status;
  }

  public isBusy(): boolean {
    return this.busy;
  }

  public init(onStatus?: (s: NeuralDepthStatus) => void, timeoutMs = 25_000): Promise<boolean> {
    if (onStatus) this.statusListener = onStatus;
    if (this.status.state === 'ready') return Promise.resolve(true);
    if (this.initPromise) return this.initPromise;

    const worker = this.ensureWorker();
    this.status = { state: 'loading', progressPct: 2, message: 'Iniciando IA de profundidad...' };
    this.statusListener?.(this.status);

    this.initPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (this.initTimer !== null) {
          clearTimeout(this.initTimer);
          this.initTimer = null;
        }
        worker.removeEventListener('message', onMsg);
        resolve(ok);
      };
      const onMsg = (evt: MessageEvent<WorkerOutMsg>) => {
        if (evt.data?.type === 'init_done') {
          finish(evt.data.ok);
        }
      };
      this.initTimer = setTimeout(() => {
        const timeoutStatus: NeuralDepthStatus = {
          state: 'error',
          progressPct: 0,
          message: 'Tiempo agotado cargando IA neuronal',
        };
        this.status = timeoutStatus;
        this.statusListener?.(timeoutStatus);
        this.dispose();
        this.status = timeoutStatus;
        finish(false);
      }, timeoutMs);
      worker.addEventListener('message', onMsg);
      worker.postMessage({ type: 'init' });
    });

    return this.initPromise;
  }

  public estimateFromRgba(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    timeoutMs = 10_000
  ): Promise<NeuralDepthMap | null> {
    if (this.status.state !== 'ready' || this.busy || !this.worker) {
      return Promise.resolve(null);
    }
    const requestId = this.nextRequestId++;
    this.busy = true;
    const copy = new Uint8ClampedArray(rgba);

    return new Promise<NeuralDepthMap | null>((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        this.busy = false;
        const timeoutStatus: NeuralDepthStatus = {
          state: 'error',
          progressPct: 0,
          message: 'Tiempo agotado en IA neuronal',
        };
        const listener = this.statusListener;
        this.clearPending(null);
        if (this.worker) {
          this.worker.terminate();
          this.worker = null;
        }
        this.initPromise = null;
        this.status = timeoutStatus;
        listener?.(timeoutStatus);
        entry.resolve(null);
      }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      this.worker!.postMessage(
        { type: 'estimate', requestId, rgba: copy, width, height },
        [copy.buffer]
      );
    });
  }

  public dispose(): void {
    if (this.initTimer !== null) {
      clearTimeout(this.initTimer);
      this.initTimer = null;
    }
    this.clearPending(null);
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.busy = false;
    this.initPromise = null;
    this.status = { state: 'idle', progressPct: 0 };
    this.statusListener = null;
  }
}
