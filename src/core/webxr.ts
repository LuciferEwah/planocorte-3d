import type { Point2D } from './types';

// Declaraciones mínimas locales para WebXR sin conflictos con lib.dom.d.ts
interface XRSystemLike {
  isSessionSupported(mode: 'immersive-ar' | 'immersive-vr' | 'inline'): Promise<boolean>;
  requestSession(
    mode: 'immersive-ar',
    options?: {
      requiredFeatures?: string[];
      optionalFeatures?: string[];
    }
  ): Promise<XRSessionLike>;
}

interface XRSessionLike {
  end(): Promise<void>;
  addEventListener(type: string, listener: () => void): void;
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
        'Tu navegador no expone WebXR AR. En Android usa Chrome con ARCore; en iPhone/iPad se requiere app nativa con Apple RoomPlan (LiDAR) o usar el editor rápido de medidas aquí abajo.',
    };
  }
  const ok = await isWebXRARSupported();
  if (!ok) {
    return {
      supported: false,
      reason:
        'Este dispositivo no soporta sesiones immersive-ar (requiere Android con ARCore o visor XR). Puedes ingresar las medidas manualmente o desde un plano en segundos.',
    };
  }
  return {
    supported: true,
    reason: 'Dispositivo compatible con escaneo WebXR AR (Android/ARCore).',
  };
}

/**
 * Inicia una sesión AR básica para validar permisos de cámara/WebXR en móvil.
 * Nota: la captura continua de esquinas via hit-test se expande en la Fase 2.
 */
export async function launchBasicARProbe(): Promise<{ ok: boolean; message: string }> {
  const xr = getXR();
  if (!xr) {
    return { ok: false, message: 'WebXR no disponible en este navegador.' };
  }
  try {
    const session = await xr.requestSession('immersive-ar', {
      requiredFeatures: ['local'],
      optionalFeatures: ['hit-test', 'dom-overlay'],
    });
    await session.end();
    return {
      ok: true,
      message:
        'Sesión WebXR AR iniciada correctamente. Por ahora usa el editor guiado de medidas para guardar los vértices exactos de tu habitación.',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'No se pudo iniciar AR.';
    return { ok: false, message: `Error al abrir WebXR AR: ${msg}` };
  }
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
  let sum = 0;
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.round((Math.abs(sum) / 2 / 1_000_000) * 100) / 100;
}
