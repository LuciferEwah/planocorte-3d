import type { NeuralDepthMap, NeuralDepthStatus } from './neuralDepthWeb';

type DepthPipe = (input: unknown) => Promise<{
  predicted_depth?: { data: ArrayLike<number>; dims?: number[]; dispose?: () => void };
  depth?: {
    data: Uint8Array | Uint8ClampedArray;
    width: number;
    height: number;
    channels?: number;
    dispose?: () => void;
  };
}>;

let activePipe: DepthPipe | null = null;
let activeRawImageCtor: (new (data: Uint8ClampedArray, w: number, h: number, ch: 1 | 2 | 3 | 4) => unknown) | null = null;
let activeBackend: 'webgpu' | 'wasm' = 'wasm';
let activeModelId = '';
let activeIsMetric = false;

function emitStatus(status: NeuralDepthStatus) {
  (self as unknown as { postMessage: (msg: unknown) => void }).postMessage({
    type: 'status',
    status,
  });
}

async function detectWebGPU(): Promise<boolean> {
  try {
    const nav = self.navigator as Navigator & {
      gpu?: { requestAdapter: () => Promise<unknown | null> };
    };
    if (!nav?.gpu) return false;
    const adapter = await nav.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function initModel() {
  try {
    const transformers = await import('@huggingface/transformers');
    transformers.env.allowLocalModels = false;
    transformers.env.useBrowserCache = true;
    activeRawImageCtor = transformers.RawImage as unknown as typeof activeRawImageCtor;

    const hasWebGPU = await detectWebGPU();
    activeBackend = hasWebGPU ? 'webgpu' : 'wasm';

    const candidates: Array<{
      id: string;
      isMetric: boolean;
      dtype: 'fp16' | 'q4f16' | 'q8';
      label: string;
    }> = [
      {
        id: 'Rishabh12j/depth-anything-v2-metric-indoor-small-ONNX',
        isMetric: true,
        dtype: hasWebGPU ? 'fp16' : 'q8',
        label: 'Depth Anything V2 Metric Indoor',
      },
      {
        id: 'onnx-community/depth-anything-v2-small',
        isMetric: false,
        dtype: hasWebGPU ? 'q4f16' : 'q8',
        label: 'Depth Anything V2 Small',
      },
    ];

    let lastErr: unknown = null;
    for (const cand of candidates) {
      try {
        emitStatus({
          state: 'loading',
          progressPct: 6,
          backend: activeBackend,
          modelId: cand.id,
          isMetric: cand.isMetric,
          message: `Cargando ${cand.label} (${activeBackend.toUpperCase()})...`,
        });

        const pipe = await transformers.pipeline('depth-estimation', cand.id, {
          device: activeBackend,
          dtype: cand.dtype,
          progress_callback: (info: { status?: string; progress?: number }) => {
            if (typeof info?.progress === 'number' && Number.isFinite(info.progress)) {
              const pct = Math.min(98, Math.max(8, Math.round(info.progress)));
              emitStatus({
                state: 'loading',
                progressPct: pct,
                backend: activeBackend,
                modelId: cand.id,
                isMetric: cand.isMetric,
                message: `Descargando ${cand.label}: ${pct}%`,
              });
            }
          },
        });

        activePipe = pipe as unknown as DepthPipe;
        activeModelId = cand.id;
        activeIsMetric = cand.isMetric;

        const readyStatus: NeuralDepthStatus = {
          state: 'ready',
          progressPct: 100,
          backend: activeBackend,
          modelId: activeModelId,
          isMetric: activeIsMetric,
          message: `${cand.label} listo (${activeBackend.toUpperCase()})`,
        };
        (self as unknown as { postMessage: (msg: unknown) => void }).postMessage({
          type: 'init_done',
          ok: true,
          status: readyStatus,
        });
        return;
      } catch (err) {
        lastErr = err;
      }
    }

    const msg = lastErr instanceof Error ? lastErr.message : 'No se pudo cargar el modelo neuronal.';
    (self as unknown as { postMessage: (msg: unknown) => void }).postMessage({
      type: 'init_done',
      ok: false,
      status: {
        state: 'error',
        progressPct: 0,
        message: msg,
      } satisfies NeuralDepthStatus,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Error inicializando Transformers.js.';
    (self as unknown as { postMessage: (msg: unknown) => void }).postMessage({
      type: 'init_done',
      ok: false,
      status: {
        state: 'error',
        progressPct: 0,
        message: msg,
      } satisfies NeuralDepthStatus,
    });
  }
}

async function runEstimate(
  requestId: number,
  rgba: Uint8ClampedArray,
  width: number,
  height: number
) {
  if (!activePipe || !activeRawImageCtor) {
    (self as unknown as { postMessage: (msg: unknown) => void }).postMessage({
      type: 'result',
      requestId,
      map: null,
    });
    return;
  }

  const t0 = performance.now();
  let out: Awaited<ReturnType<DepthPipe>> | null = null;
  try {
    const img = new activeRawImageCtor(rgba, width, height, 4);
    out = await activePipe(img);

    let floatData: Float32Array | null = null;
    let outW = width;
    let outH = height;
    let isMetric = activeIsMetric;

    if (out?.predicted_depth?.data && out.predicted_depth.data.length > 0) {
      const dims = out.predicted_depth.dims ?? [];
      if (dims.length >= 2) {
        outH = dims[dims.length - 2];
        outW = dims[dims.length - 1];
      }
      const raw = out.predicted_depth.data;
      floatData = new Float32Array(raw.length);
      for (let i = 0; i < raw.length; i++) {
        floatData[i] = Number(raw[i]);
      }
    } else if (out?.depth?.data && out.depth.width > 0 && out.depth.height > 0) {
      outW = out.depth.width;
      outH = out.depth.height;
      const ch = out.depth.channels ?? 1;
      const src = out.depth.data;
      floatData = new Float32Array(outW * outH);
      for (let i = 0; i < outW * outH; i++) {
        floatData[i] = src[i * ch] / 255;
      }
      isMetric = false;
    }

    if (!floatData || outW <= 0 || outH <= 0) {
      (self as unknown as { postMessage: (msg: unknown) => void }).postMessage({
        type: 'result',
        requestId,
        map: null,
      });
      return;
    }

    const resultMap: NeuralDepthMap = {
      data: floatData,
      width: outW,
      height: outH,
      isMetric,
      backend: activeBackend,
      modelId: activeModelId,
      inferenceMs: Math.round(performance.now() - t0),
    };

    (self as unknown as { postMessage: (msg: unknown, transfer?: Transferable[]) => void }).postMessage(
      { type: 'result', requestId, map: resultMap },
      [floatData.buffer]
    );
  } catch {
    (self as unknown as { postMessage: (msg: unknown) => void }).postMessage({
      type: 'result',
      requestId,
      map: null,
    });
  } finally {
    try {
      (out?.predicted_depth as { dispose?: () => void } | undefined)?.dispose?.();
    } catch {
      // ignore tensor dispose error
    }
    try {
      (out?.depth as { dispose?: () => void } | undefined)?.dispose?.();
    } catch {
      // ignore image dispose error
    }
  }
}

self.onmessage = (
  evt: MessageEvent<
    | { type: 'init' }
    | { type: 'estimate'; requestId: number; rgba: Uint8ClampedArray; width: number; height: number }
  >
) => {
  const msg = evt.data;
  if (!msg) return;
  if (msg.type === 'init') {
    void initModel();
  } else if (msg.type === 'estimate') {
    void runEstimate(msg.requestId, msg.rgba, msg.width, msg.height);
  }
};
