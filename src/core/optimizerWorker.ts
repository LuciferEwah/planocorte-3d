/// <reference lib="webworker" />
import { initWasmEngine, optimizeSheetCutsWasm, type WasmOptimizeResult } from './wasmBridge';
import type { OptimizeOptions } from './sheetOptimizer';
import type { CutPiece, SheetSpec } from './types';

interface WorkerRequest {
  id: number;
  wasmUrl: string;
  pieces: CutPiece[];
  sheet: SheetSpec;
  options: OptimizeOptions & { deepIterations?: number };
}

interface WorkerResponse {
  id: number;
  payload?: WasmOptimizeResult;
  error?: string;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { id, wasmUrl, pieces, sheet, options } = event.data;
  try {
    await initWasmEngine(wasmUrl);
    const payload = optimizeSheetCutsWasm(pieces, sheet, options);
    const response: WorkerResponse = { id, payload };
    self.postMessage(response);
  } catch (err) {
    const response: WorkerResponse = {
      id,
      error: err instanceof Error ? err.message : 'Error en worker de optimización',
    };
    self.postMessage(response);
  }
};
