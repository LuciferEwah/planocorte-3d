import type { ModelPresetType } from './types';

export type SemanticCategory = 'furniture' | 'appliance' | 'decor';
export type DetectorStatus = 'idle' | 'loading' | 'ready' | 'offline';

export interface SemanticClassMeta {
  labelEs: string;
  category: SemanticCategory;
  suggestedPreset: ModelPresetType | null;
  approxSizeMm: { w: number; h: number; d: number };
}

export interface DetectedSemanticObject {
  id: string;
  rawClass: string;
  labelEs: string;
  category: SemanticCategory;
  score: number;
  /** Coordenadas normalizadas (0..1) en el cuadro de video */
  nx: number;
  ny: number;
  nw: number;
  nh: number;
  suggestedPreset: ModelPresetType | null;
  approxSizeMm: { w: number; h: number; d: number };
}

const COCO_FURNITURE_MAP: Record<string, SemanticClassMeta> = {
  chair: {
    labelEs: 'Silla',
    category: 'furniture',
    suggestedPreset: null,
    approxSizeMm: { w: 500, h: 850, d: 500 },
  },
  couch: {
    labelEs: 'Sofá',
    category: 'furniture',
    suggestedPreset: 'rack_tv',
    approxSizeMm: { w: 1900, h: 820, d: 880 },
  },
  bed: {
    labelEs: 'Cama',
    category: 'furniture',
    suggestedPreset: 'mueble_base',
    approxSizeMm: { w: 1600, h: 600, d: 2000 },
  },
  'dining table': {
    labelEs: 'Mesa',
    category: 'furniture',
    suggestedPreset: 'escritorio',
    approxSizeMm: { w: 1400, h: 750, d: 800 },
  },
  tv: {
    labelEs: 'TV / Rack',
    category: 'appliance',
    suggestedPreset: 'rack_tv',
    approxSizeMm: { w: 1400, h: 550, d: 420 },
  },
  refrigerator: {
    labelEs: 'Refrigerador',
    category: 'appliance',
    suggestedPreset: 'closet',
    approxSizeMm: { w: 780, h: 1800, d: 720 },
  },
  oven: {
    labelEs: 'Horno / Cocina',
    category: 'appliance',
    suggestedPreset: 'mueble_base',
    approxSizeMm: { w: 760, h: 880, d: 620 },
  },
  microwave: {
    labelEs: 'Microondas',
    category: 'appliance',
    suggestedPreset: 'mueble_aereo',
    approxSizeMm: { w: 550, h: 350, d: 380 },
  },
  sink: {
    labelEs: 'Lavaplatos',
    category: 'appliance',
    suggestedPreset: 'mueble_base',
    approxSizeMm: { w: 900, h: 850, d: 600 },
  },
  'potted plant': {
    labelEs: 'Planta',
    category: 'decor',
    suggestedPreset: null,
    approxSizeMm: { w: 400, h: 750, d: 400 },
  },
  toilet: {
    labelEs: 'Baño',
    category: 'appliance',
    suggestedPreset: null,
    approxSizeMm: { w: 420, h: 750, d: 680 },
  },
  bench: {
    labelEs: 'Banca',
    category: 'furniture',
    suggestedPreset: 'escritorio',
    approxSizeMm: { w: 1200, h: 480, d: 400 },
  },
};

/**
 * Mapea una etiqueta COCO en inglés a su descripción en español y metadatos de mueble.
 * Ignora personas, autos, mascotas y objetos que no corresponden al interior de la habitación.
 */
export function mapCocoClassToSemantic(rawClass: string): SemanticClassMeta | null {
  const key = rawClass.trim().toLowerCase();
  return COCO_FURNITURE_MAP[key] ?? null;
}

interface MediaPipeObjectDetectorLike {
  detectForVideo(
    video: HTMLVideoElement,
    timestampMs: number
  ): {
    detections?: Array<{
      boundingBox?: { originX: number; originY: number; width: number; height: number };
      categories?: Array<{ categoryName?: string; score?: number }>;
    }>;
  };
  close?: () => void;
}

const MEDIAPIPE_WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const EFFICIENTDET_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';

/**
 * Detector IA en el borde (Edge AI) basado en @mediapipe/tasks-vision (EfficientDet-Lite0).
 * Se carga de forma perezosa (dynamic import) para no engordar el bundle inicial.
 */
export class SemanticFurnitureDetector {
  private detector: MediaPipeObjectDetectorLike | null = null;
  private status: DetectorStatus = 'idle';
  private initPromise: Promise<DetectorStatus> | null = null;
  private lastTimestampMs = 0;

  getStatus(): DetectorStatus {
    return this.status;
  }

  async init(): Promise<DetectorStatus> {
    if (this.status === 'ready') return 'ready';
    if (this.initPromise) return this.initPromise;

    this.status = 'loading';
    this.initPromise = (async () => {
      try {
        const visionMod = await import('@mediapipe/tasks-vision');
        const fileset = await visionMod.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

        let created: MediaPipeObjectDetectorLike | null = null;
        try {
          created = (await visionMod.ObjectDetector.createFromOptions(fileset, {
            baseOptions: {
              modelAssetPath: EFFICIENTDET_MODEL_URL,
              delegate: 'GPU',
            },
            runningMode: 'VIDEO',
            scoreThreshold: 0.35,
            maxResults: 10,
          })) as unknown as MediaPipeObjectDetectorLike;
        } catch {
          created = (await visionMod.ObjectDetector.createFromOptions(fileset, {
            baseOptions: {
              modelAssetPath: EFFICIENTDET_MODEL_URL,
              delegate: 'CPU',
            },
            runningMode: 'VIDEO',
            scoreThreshold: 0.35,
            maxResults: 10,
          })) as unknown as MediaPipeObjectDetectorLike;
        }

        this.detector = created;
        this.status = 'ready';
        return 'ready';
      } catch {
        this.detector = null;
        this.status = 'offline';
        return 'offline';
      }
    })();

    return this.initPromise;
  }

  detect(video: HTMLVideoElement, timestampMs: number): DetectedSemanticObject[] {
    if (
      this.status !== 'ready' ||
      !this.detector ||
      video.readyState < 2 ||
      video.videoWidth === 0 ||
      video.videoHeight === 0
    ) {
      return [];
    }

    const safeTs = Math.max(this.lastTimestampMs + 1, Math.round(timestampMs));
    this.lastTimestampMs = safeTs;

    try {
      const result = this.detector.detectForVideo(video, safeTs);
      const rawList = result.detections ?? [];
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const out: DetectedSemanticObject[] = [];

      for (let i = 0; i < rawList.length; i++) {
        const d = rawList[i];
        const cat = d.categories?.[0];
        const bb = d.boundingBox;
        if (!cat?.categoryName || !bb) continue;

        const meta = mapCocoClassToSemantic(cat.categoryName);
        if (!meta) continue;

        const nx = Math.max(0, Math.min(1, bb.originX / vw));
        const ny = Math.max(0, Math.min(1, bb.originY / vh));
        const nw = Math.max(0, Math.min(1 - nx, bb.width / vw));
        const nh = Math.max(0, Math.min(1 - ny, bb.height / vh));
        if (nw < 0.04 || nh < 0.04) continue;

        out.push({
          id: `${cat.categoryName}-${i}`,
          rawClass: cat.categoryName,
          labelEs: meta.labelEs,
          category: meta.category,
          score: typeof cat.score === 'number' ? cat.score : 0.5,
          nx,
          ny,
          nw,
          nh,
          suggestedPreset: meta.suggestedPreset,
          approxSizeMm: meta.approxSizeMm,
        });
      }

      return out;
    } catch {
      return [];
    }
  }

  dispose(): void {
    try {
      this.detector?.close?.();
    } catch {
      // Ignorar errores de cierre
    }
    this.detector = null;
    this.initPromise = null;
    this.status = 'idle';
  }
}
