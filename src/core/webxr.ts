import { computePolygonAreaWasm } from './wasmBridge';
import type { Point2D } from './types';

// Declaraciones mínimas locales para WebXR sin conflictos con lib.dom.d.ts
interface XRTransformLike {
  position: { x: number; y: number; z: number };
}

interface XRPoseLike {
  transform: XRTransformLike;
}

interface XRHitTestResultLike {
  getPose(baseSpace: XRReferenceSpaceLike): XRPoseLike | null;
}

interface XRHitTestSourceLike {
  cancel(): void;
}

interface XRReferenceSpaceLike {
  readonly _brand?: 'XRReferenceSpace';
}

interface XRFrameLike {
  getHitTestResults(source: XRHitTestSourceLike): XRHitTestResultLike[];
}

interface XRSessionLike {
  end(): Promise<void>;
  addEventListener(type: string, listener: (event?: unknown) => void): void;
  requestReferenceSpace(type: 'local' | 'viewer'): Promise<XRReferenceSpaceLike>;
  requestHitTestSource?(options: { space: XRReferenceSpaceLike }): Promise<XRHitTestSourceLike>;
  requestAnimationFrame(cb: (time: number, frame: XRFrameLike) => void): number;
}

interface XRSessionOptionsLike {
  requiredFeatures?: string[];
  optionalFeatures?: string[];
  domOverlay?: { root: HTMLElement };
}

interface XRSystemLike {
  isSessionSupported(mode: 'immersive-ar' | 'immersive-vr' | 'inline'): Promise<boolean>;
  requestSession(mode: 'immersive-ar', options?: XRSessionOptionsLike): Promise<XRSessionLike>;
}

function getXR(): XRSystemLike | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as unknown as { xr?: XRSystemLike };
  return nav.xr ?? null;
}

export async function isWebXRARSupported(): Promise<boolean> {
  const xr = getXR();
  if (!xr || typeof xr.isSessionSupported !== 'function') return false;
  try {
    return await xr.isSessionSupported('immersive-ar');
  } catch {
    return false;
  }
}

export interface WebXRSessionStatus {
  supported: boolean;
  reason: string;
}

export async function checkWebXRStatus(): Promise<WebXRSessionStatus> {
  const xr = getXR();
  if (!xr) {
    return {
      supported: false,
      reason:
        'Tu navegador no expone WebXR AR. En Android usa Chrome con ARCore; en iPhone/iPad usa una app con LiDAR (RoomPlan) e importa el .USDZ/.OBJ/.GLB aquí abajo, o arrastra las esquinas en el plano 2D.',
    };
  }
  const ok = await isWebXRARSupported();
  if (!ok) {
    return {
      supported: false,
      reason:
        'Este dispositivo no soporta sesiones immersive-ar (requiere Android con ARCore o visor XR). Puedes importar un escaneo .USDZ/.OBJ/.GLB o arrastrar las esquinas en el plano 2D.',
    };
  }
  return {
    supported: true,
    reason: 'Dispositivo compatible con escaneo WebXR AR (Android/ARCore).',
  };
}

export interface InteractiveAROptions {
  onCornerCaptured: (pointMm: Point2D, total: number) => void;
  onStatus?: (message: string) => void;
  domOverlayRoot?: HTMLElement;
  onControllerReady?: (ctrl: { undoLast: () => void; finish: () => void }) => void;
}

/**
 * Inicia una sesión AR WebXR interactiva con hit-test.
 * Cada toque en la pantalla registra una esquina (X, Z) en milímetros.
 */
export async function startInteractiveARCapture(
  options: InteractiveAROptions
): Promise<{ ok: boolean; message: string; points: Point2D[] }> {
  const xr = getXR();
  if (!xr) {
    return { ok: false, message: 'WebXR no disponible en este navegador.', points: [] };
  }

  let session: XRSessionLike | null = null;
  let hitTestSource: XRHitTestSourceLike | null = null;
  const captured: Point2D[] = [];
  let latestHitMm: Point2D | null = null;

  const lastSegmentDistanceMm = (): number | null => {
    if (captured.length < 2) return null;
    const a = captured[captured.length - 2];
    const b = captured[captured.length - 1];
    return Math.round(Math.hypot(b.x - a.x, b.y - a.y));
  };

  const reportCaptureStatus = (prefix = ''): void => {
    const distance = lastSegmentDistanceMm();
    const distanceMessage = distance === null ? '' : ` Último tramo: ${distance} mm.`;
    options.onStatus?.(
      `${prefix}Esquinas capturadas: ${captured.length}.${distanceMessage} Toca más esquinas o cierra AR para finalizar.`
    );
  };

  try {
    const sessionOptions: XRSessionOptionsLike = {
      requiredFeatures: ['local'],
      optionalFeatures: options.domOverlayRoot ? ['hit-test', 'dom-overlay'] : ['hit-test'],
    };
    if (options.domOverlayRoot) {
      sessionOptions.domOverlay = { root: options.domOverlayRoot };
    }

    let domOverlayRejected = false;
    try {
      session = await xr.requestSession('immersive-ar', sessionOptions);
    } catch (error) {
      if (!options.domOverlayRoot) throw error;
      domOverlayRejected = true;
      session = await xr.requestSession('immersive-ar', {
        requiredFeatures: ['local'],
        optionalFeatures: ['hit-test'],
      });
    }

    const localSpace = await session.requestReferenceSpace('local');
    let viewerSpace: XRReferenceSpaceLike | null = null;

    if (typeof session.requestHitTestSource === 'function') {
      try {
        viewerSpace = await session.requestReferenceSpace('viewer');
        hitTestSource = await session.requestHitTestSource({ space: viewerSpace });
      } catch {
        hitTestSource = null;
      }
    }

    options.onControllerReady?.({
      undoLast: () => {
        if (captured.length === 0) {
          options.onStatus?.('No hay esquinas capturadas para deshacer.');
          return;
        }
        captured.pop();
        reportCaptureStatus('Se eliminó la última esquina. ');
      },
      finish: () => {
        if (!session) return;
        void session.end().catch(() => undefined);
      },
    });

    const onFrame = (_time: number, frame: XRFrameLike) => {
      if (!session) return;
      if (hitTestSource) {
        const hits = frame.getHitTestResults(hitTestSource);
        if (hits.length > 0) {
          const pose = hits[0].getPose(localSpace);
          if (pose) {
            latestHitMm = {
              x: snapToGridMm(pose.transform.position.x * 1000, 10),
              y: snapToGridMm(pose.transform.position.z * 1000, 10),
            };
          }
        }
      }
      session.requestAnimationFrame(onFrame);
    };

    session.addEventListener('select', () => {
      if (latestHitMm) {
        captured.push(latestHitMm);
        options.onCornerCaptured(latestHitMm, captured.length);
        reportCaptureStatus();
      }
    });

    await new Promise<void>((resolve) => {
      session!.addEventListener('end', () => resolve());
      if (hitTestSource) {
        session!.requestAnimationFrame(onFrame);
        options.onStatus?.(
          `${domOverlayRejected ? 'La superposición DOM no está disponible; se continuará sin ella. ' : ''}Apunta al piso y toca la pantalla en cada esquina de la pieza. Cierra la sesión AR al terminar.`
        );
      } else {
        options.onStatus?.('No se pudo activar hit-test. Cierra la sesión AR y usa el editor táctil 2D.');
        session!.end().catch(() => resolve());
      }
    });

    hitTestSource?.cancel();

    if (captured.length >= 3) {
      const minX = Math.min(...captured.map((p) => p.x));
      const minY = Math.min(...captured.map((p) => p.y));
      const normalized = captured.map((p) => ({ x: p.x - minX, y: p.y - minY }));
      const distance = lastSegmentDistanceMm();
      return {
        ok: true,
        message: `Se capturaron ${normalized.length} esquinas en AR y se cargaron al plano.${distance === null ? '' : ` Último tramo: ${distance} mm.`}`,
        points: normalized,
      };
    }

    return {
      ok: true,
      message:
        captured.length > 0
          ? `Se registraron ${captured.length} punto(s). Se necesitan al menos 3 esquinas para formar una habitación.`
          : 'Sesión AR iniciada correctamente. Si tu dispositivo no envió puntos de hit-test, usa el editor táctil 2D.',
      points: [],
    };
  } catch (err) {
    hitTestSource?.cancel();
    const msg = err instanceof Error ? err.message : 'No se pudo iniciar AR.';
    return { ok: false, message: `Error al abrir WebXR AR: ${msg}`, points: [] };
  }
}

/**
 * Redondea un valor en mm al múltiplo de grilla más cercano (por defecto 50 mm = 5 cm).
 */
export function snapToGridMm(valueMm: number, stepMm = 50): number {
  const step = Math.max(1, stepMm);
  return Math.round(valueMm / step) * step;
}

/**
 * Calcula las longitudes de cada muro (en mm) a partir de los vértices.
 */
export function computeWallLengthsMm(vertices: Point2D[]): number[] {
  if (vertices.length < 2) return [];
  return vertices.map((a, i) => {
    const b = vertices[(i + 1) % vertices.length];
    return Math.round(Math.hypot(b.x - a.x, b.y - a.y));
  });
}

/**
 * Calcula el área interior aproximada (m²) con fórmula del cordón (shoelace).
 */
export function computeFloorAreaM2(vertices: Point2D[]): number {
  if (vertices.length < 3) return 0;
  const wasmArea = computePolygonAreaWasm(vertices);
  if (wasmArea !== null) return wasmArea;
  let sum = 0;
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.round((Math.abs(sum) / 2 / 1_000_000) * 100) / 100;
}

export function buildVerticesFromWallSegments(
  segments: Array<{ lengthMm: number; turnDeg: number }>
): Point2D[] {
  let x = 0;
  let y = 0;
  let headingRad = 0;
  const vertices: Point2D[] = [{ x: 0, y: 0 }];

  for (const segment of segments) {
    if (!Number.isFinite(segment.lengthMm) || segment.lengthMm <= 0) continue;
    x += Math.cos(headingRad) * segment.lengthMm;
    y += Math.sin(headingRad) * segment.lengthMm;
    vertices.push({ x, y });
    const turnDeg = Number.isFinite(segment.turnDeg) ? segment.turnDeg : 0;
    headingRad += (turnDeg * Math.PI) / 180;
  }

  const minX = Math.min(...vertices.map((point) => point.x));
  const minY = Math.min(...vertices.map((point) => point.y));
  return vertices.map((point) => ({ x: point.x - minX, y: point.y - minY }));
}
