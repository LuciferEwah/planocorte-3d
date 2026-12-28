import { memo, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Eye, EyeOff, Layers, Palette, RotateCcw, Ruler, Scale, Sun, X } from 'lucide-react';
import { setScanColorMode, setScanGroupOpacity, type ScanColorMode } from '../core/scanImporter';
import {
  applyBatchedExplodeFactor,
  buildBatchedViewportGroup,
  disposeObject3D,
  getRoomBounds,
  MM_TO_M,
  pickBatchedPieceByRay,
  syncModelTransforms,
  updateAutoCutawayWalls,
  type PieceUserData,
  type WallDisplayMode,
} from '../core/sceneBuilder';
import { initWasmEngine } from '../core/wasmBridge';
import type { CustomModel, RoomConfig, ScanTransform } from '../core/types';

export type CameraPreset = 'iso' | 'top' | 'front' | 'side';

interface Viewport3DProps {
  room: RoomConfig;
  models: CustomModel[];
  explodeFactor: number;
  onExplodeChange: (value: number) => void;
  showWalls: boolean;
  onToggleWalls: () => void;
  showPhysics?: boolean;
  onTogglePhysics?: () => void;
  selectedModelId: string | null;
  onSelectModel?: (modelId: string | null) => void;
  externalScan: THREE.Group | null;
  scanTransform: ScanTransform;
}

interface OrbitCameraState {
  theta: number;
  phi: number;
  radius: number;
  tx: number;
  ty: number;
  tz: number;
  goalTheta: number;
  goalPhi: number;
  goalRadius: number;
  goalTx: number;
  goalTy: number;
  goalTz: number;
}

const MIN_PHI = 0.08;
const MAX_PHI = Math.PI / 2 - 0.03;
const MIN_RADIUS = 0.6;
const MAX_RADIUS = 65;
const SMOOTH_SPEED = 26;

function isSoftwareWebGL(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (!dbg) return false;
    const rendererName = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '');
    return /swiftshader|llvmpipe|software|mesa offscreen|basic render/i.test(rendererName);
  } catch {
    return false;
  }
}

function buildGeometryKey(
  room: RoomConfig,
  models: CustomModel[],
  showWalls: boolean,
  selectedModelId: string | null,
  selectedPieceId: string | null,
  showPhysics: boolean
): string {
  const roomPart = `${room.ceilingHeightMm}:${room.wallThicknessMm}:${room.vertices
    .map((v) => `${v.x},${v.y}`)
    .join(';')}:${(room.openings ?? [])
    .map((o) => `${o.id},${o.wallIndex},${o.kind},${o.offsetMm},${o.widthMm},${o.heightMm},${o.sillHeightMm}`)
    .join(';')}`;
  const modelPart = models
    .map(
      (m) =>
        `${m.id}|${m.name}|${m.type}|${m.material}|${m.widthMm}x${m.heightMm}x${m.depthMm}x${m.thicknessMm}|${m.shelves}|${m.dividers}|${m.drawers ?? 0}|${m.hasBackPanel ? 1 : 0}|${m.hasDoors ? 1 : 0}|${m.color}|${m.grainDirection ?? 'none'}|${m.mountMode ?? ''}|${m.wallSubstrate ?? ''}|${m.anchorCount ?? ''}|${m.extraLoadKg ?? ''}`
    )
    .join('§');
  return `${showWalls ? 1 : 0}|${showPhysics ? 1 : 0}|${selectedModelId ?? ''}|${selectedPieceId ?? ''}|${roomPart}|${modelPart}`;
}

function syncThreeCameraFromOrbit(camera: THREE.PerspectiveCamera, cam: OrbitCameraState): void {
  const sinPhi = Math.sin(cam.phi);
  const cosPhi = Math.cos(cam.phi);
  const sinTheta = Math.sin(cam.theta);
  const cosTheta = Math.cos(cam.theta);
  camera.position.set(
    cam.tx + cam.radius * sinPhi * sinTheta,
    cam.ty + cam.radius * cosPhi,
    cam.tz + cam.radius * sinPhi * cosTheta
  );
  camera.lookAt(cam.tx, cam.ty, cam.tz);
}

function Viewport3DInner({
  room,
  models,
  explodeFactor,
  onExplodeChange,
  showWalls,
  onToggleWalls,
  showPhysics = false,
  onTogglePhysics,
  selectedModelId,
  onSelectModel,
  externalScan,
  scanTransform,
}: Viewport3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fpsBadgeRef = useRef<HTMLSpanElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const projectGroupRef = useRef<THREE.Group | null>(null);
  const scanHolderRef = useRef<THREE.Group | null>(null);
  const rulerGroupRef = useRef<THREE.Group | null>(null);
  const rulerPtsRef = useRef<THREE.Vector3[]>([]);
  const gridRef = useRef<THREE.GridHelper | null>(null);
  const dirLightRef = useRef<THREE.DirectionalLight | null>(null);
  const explodeFactorRef = useRef(explodeFactor);
  const markDirtyRef = useRef<() => void>(() => {});
  const onSelectModelRef = useRef(onSelectModel);
  const justRebuiltRef = useRef(false);
  const applyPresetRef = useRef<(preset: CameraPreset) => void>(() => {});
  const clearRulerRef = useRef<() => void>(() => {});

  const camStateRef = useRef<OrbitCameraState>({
    theta: 0.72,
    phi: 0.92,
    radius: 6.2,
    tx: 2,
    ty: 1,
    tz: 1.6,
    goalTheta: 0.72,
    goalPhi: 0.92,
    goalRadius: 6.2,
    goalTx: 2,
    goalTy: 1,
    goalTz: 1.6,
  });

  const [selectedPiece, setSelectedPiece] = useState<PieceUserData | null>(null);
  const [activePreset, setActivePreset] = useState<CameraPreset>('iso');
  const [shadowsEnabled, setShadowsEnabled] = useState(false);
  const [rulerMode, setRulerMode] = useState(false);
  const rulerModeRef = useRef(false);
  rulerModeRef.current = rulerMode;
  const [rulerMeasurement, setRulerMeasurement] = useState<{
    distM: number;
    dxMm: number;
    dyMm: number;
    dzMm: number;
  } | null>(null);
  const [scanColorMode, setScanColorModeState] = useState<ScanColorMode>('original');
  const [wallMode, setWallMode] = useState<WallDisplayMode>(() => (showWalls ? 'cutaway' : 'hidden'));
  const wallModeRef = useRef<WallDisplayMode>(wallMode);

  explodeFactorRef.current = explodeFactor;
  onSelectModelRef.current = onSelectModel;
  wallModeRef.current = wallMode;

  useEffect(() => {
    if (!showWalls && wallMode !== 'hidden') {
      setWallMode('hidden');
    } else if (showWalls && wallMode === 'hidden') {
      setWallMode('cutaway');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showWalls]);

  const geometryKey = useMemo(
    () =>
      buildGeometryKey(
        room,
        models,
        wallMode !== 'hidden',
        selectedModelId,
        selectedPiece?.pieceId ?? null,
        showPhysics
      ),
    [room, models, wallMode, selectedModelId, selectedPiece?.pieceId, showPhysics]
  );

  const applyCameraPreset = (preset: CameraPreset) => {
    const camera = cameraRef.current;
    const bounds = getRoomBounds(room);
    const cx = bounds.centerX * MM_TO_M;
    const cz = bounds.centerY * MM_TO_M;
    const maxDim = Math.max(bounds.widthMm, bounds.depthMm, room.ceilingHeightMm) * MM_TO_M;
    const dist = Math.max(3.8, maxDim * 1.48);
    const targetY = preset === 'top' ? 0 : Math.min(1.2, room.ceilingHeightMm * MM_TO_M * 0.42);

    let theta = 0.72;
    let phi = 0.94;
    if (preset === 'top') {
      theta = 0;
      phi = MIN_PHI + 0.02;
    } else if (preset === 'front') {
      theta = 0;
      phi = 1.24;
    } else if (preset === 'side') {
      theta = Math.PI / 2;
      phi = 1.24;
    }

    const cam = camStateRef.current;
    cam.goalTheta = theta;
    cam.goalPhi = phi;
    cam.goalRadius = preset === 'top' ? dist * 1.22 : dist;
    cam.goalTx = cx;
    cam.goalTy = targetY;
    cam.goalTz = cz;

    if (camera) {
      // Snap inmediato en presets al inicializar o si aún no hay primer frame
      cam.theta = cam.goalTheta;
      cam.phi = cam.goalPhi;
      cam.radius = cam.goalRadius;
      cam.tx = cam.goalTx;
      cam.ty = cam.goalTy;
      cam.tz = cam.goalTz;
      syncThreeCameraFromOrbit(camera, cam);
    }

    setActivePreset(preset);
    markDirtyRef.current();
  };
  applyPresetRef.current = applyCameraPreset;

  const handleCycleWallMode = () => {
    const next: WallDisplayMode =
      wallMode === 'cutaway' ? 'all' : wallMode === 'all' ? 'hidden' : 'cutaway';
    setWallMode(next);
    wallModeRef.current = next;
    const wantVisible = next !== 'hidden';
    if (wantVisible !== showWalls) {
      onToggleWalls();
    }
    markDirtyRef.current();
  };

  // Inicialización única del renderer WebGL2 con GPU-Fence Pacing y controlador de cámara propio
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    initWasmEngine().catch(() => {});

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0f172a');
    sceneRef.current = scene;

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    const camera = new THREE.PerspectiveCamera(45, width / height, 0.05, 160);
    cameraRef.current = camera;

    const isCoarsePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;

    const renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: 'high-performance',
      stencil: false,
    });
    const rawGl = renderer.getContext();
    const gl2 =
      typeof WebGL2RenderingContext !== 'undefined' &&
      rawGl instanceof WebGL2RenderingContext &&
      typeof rawGl.fenceSync === 'function'
        ? rawGl
        : null;

    const softwareMode = isSoftwareWebGL(rawGl);
    const dprLevels = softwareMode
      ? [1, 0.75]
      : isCoarsePointer
        ? [1, 0.8]
        : [Math.min(window.devicePixelRatio || 1, 1.25), 1, 0.75];
    let dprIdx = 0;

    renderer.setPixelRatio(dprLevels[dprIdx]);
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = false;
    renderer.shadowMap.type = THREE.BasicShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.toneMapping = THREE.NoToneMapping;

    const canvas = renderer.domElement;
    canvas.style.touchAction = 'none';
    canvas.style.display = 'block';
    container.appendChild(canvas);
    rendererRef.current = renderer;

    // Iluminación ligera para MeshLambertMaterial con colores de vértice pre-sombreados
    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.25);
    hemi.position.set(0, 10, 0);
    scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 0.8);
    dir.position.set(6, 11, 7);
    dir.castShadow = false;
    dir.shadow.mapSize.width = 512;
    dir.shadow.mapSize.height = 512;
    dir.shadow.camera.near = 1;
    dir.shadow.camera.far = 30;
    dir.shadow.bias = -0.001;
    scene.add(dir);
    scene.add(dir.target);
    dirLightRef.current = dir;

    const grid = new THREE.GridHelper(12, 24, 0x38bdf8, 0x1e293b);
    grid.position.y = -0.005;
    scene.add(grid);
    gridRef.current = grid;

    const scanHolder = new THREE.Group();
    scanHolder.name = 'Escaneo_Holder';
    scene.add(scanHolder);
    scanHolderRef.current = scanHolder;

    const rulerGroup = new THREE.Group();
    rulerGroup.name = 'Regla_3D';
    scene.add(rulerGroup);
    rulerGroupRef.current = rulerGroup;

    applyCameraPreset('iso');

    // --- Controlador de cámara de cero asignaciones (pointermove solo acumula deltas) ---
    const activePointers = new Map<number, { x: number; y: number }>();
    let downPos: { x: number; y: number } | null = null;
    let isPanButton = false;
    let prevPinchDist = 0;
    let prevMidX = 0;
    let prevMidY = 0;
    let isInteracting = false;

    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();

    const applyPanDelta = (dxPx: number, dyPx: number) => {
      const cam = camStateRef.current;
      const h = Math.max(1, canvas.clientHeight);
      const scale = (2 * cam.goalRadius * Math.tan((camera.fov * Math.PI) / 360)) / h;

      const cosT = Math.cos(cam.theta);
      const sinT = Math.sin(cam.theta);
      const cosP = Math.cos(cam.phi);
      const sinP = Math.sin(cam.phi);

      // Vectores right y screenUp ortonormales calculados en escalares (0 allocs)
      const rightX = cosT;
      const rightZ = -sinT;
      const upX = -sinT * cosP;
      const upY = sinP;
      const upZ = -cosT * cosP;

      cam.goalTx += (-dxPx * rightX + dyPx * upX) * scale;
      cam.goalTy += dyPx * upY * scale;
      cam.goalTz += (-dxPx * rightZ + dyPx * upZ) * scale;
    };

    let animId = 0;
    let disposed = false;
    let sceneDirty = true;
    let lastRafTime = 0;
    let inFlightSync: WebGLSync | null = null;
    let inFlightSubmitTime = 0;
    let slowGpuStreak = 0;
    let fpsCompleted = 0;
    let fpsWindowStart = 0;

    const recordCompletedFrame = (now: number, gpuMs: number) => {
      if (isInteracting) {
        fpsCompleted += 1;
        if (fpsWindowStart === 0) fpsWindowStart = now;
        if (now - fpsWindowStart >= 400) {
          const fps = Math.min(240, Math.round((fpsCompleted * 1000) / (now - fpsWindowStart)));
          if (fpsBadgeRef.current) {
            fpsBadgeRef.current.textContent = `${fps} FPS · ${renderer.info.render.calls} DC`;
            fpsBadgeRef.current.style.display = 'inline-block';
          }
          fpsCompleted = 0;
          fpsWindowStart = now;
        }
      }

      if (gpuMs > 20 && gpuMs < 500 && dprIdx < dprLevels.length - 1) {
        slowGpuStreak += 1;
        if (slowGpuStreak >= 4) {
          slowGpuStreak = 0;
          dprIdx += 1;
          renderer.setPixelRatio(dprLevels[dprIdx]);
          sceneDirty = true;
        }
      } else {
        slowGpuStreak = 0;
      }
    };

    const scheduleLoop = () => {
      if (disposed || document.hidden || animId !== 0) return;
      animId = requestAnimationFrame(renderLoop);
    };

    const markDirty = () => {
      sceneDirty = true;
      scheduleLoop();
    };
    markDirtyRef.current = markDirty;

    const renderLoop = (now: number) => {
      animId = 0;
      if (disposed || document.hidden) return;

      const dt = lastRafTime > 0 ? Math.min(0.05, Math.max(0.001, (now - lastRafTime) / 1000)) : 1 / 60;
      lastRafTime = now;

      // 1) Non-blocking WebGL2 GPU Fence Pacing: no encolar otro frame si la GPU sigue ocupada
      if (gl2 && inFlightSync !== null) {
        const status = gl2.getSyncParameter(inFlightSync, gl2.SYNC_STATUS);
        if (status === gl2.UNSIGNALED) {
          scheduleLoop();
          return;
        }
        gl2.deleteSync(inFlightSync);
        inFlightSync = null;
        recordCompletedFrame(now, now - inFlightSubmitTime);
      }

      // 2) Suavizado exponencial independiente de FPS (idéntico en 60Hz y 120Hz)
      const cam = camStateRef.current;
      const k = 1 - Math.exp(-SMOOTH_SPEED * dt);
      const dTheta = cam.goalTheta - cam.theta;
      const dPhi = cam.goalPhi - cam.phi;
      const dRadius = cam.goalRadius - cam.radius;
      const dTx = cam.goalTx - cam.tx;
      const dTy = cam.goalTy - cam.ty;
      const dTz = cam.goalTz - cam.tz;

      let cameraMoving = false;
      if (
        Math.abs(dTheta) > 1e-4 ||
        Math.abs(dPhi) > 1e-4 ||
        Math.abs(dRadius) > 1e-4 ||
        Math.abs(dTx) > 1e-4 ||
        Math.abs(dTy) > 1e-4 ||
        Math.abs(dTz) > 1e-4
      ) {
        cam.theta += dTheta * k;
        cam.phi += dPhi * k;
        cam.radius += dRadius * k;
        cam.tx += dTx * k;
        cam.ty += dTy * k;
        cam.tz += dTz * k;
        cameraMoving = true;
      } else if (
        dTheta !== 0 ||
        dPhi !== 0 ||
        dRadius !== 0 ||
        dTx !== 0 ||
        dTy !== 0 ||
        dTz !== 0
      ) {
        cam.theta = cam.goalTheta;
        cam.phi = cam.goalPhi;
        cam.radius = cam.goalRadius;
        cam.tx = cam.goalTx;
        cam.ty = cam.goalTy;
        cam.tz = cam.goalTz;
        sceneDirty = true;
      }

      const shouldRender = sceneDirty || cameraMoving;
      if (!shouldRender) {
        lastRafTime = 0;
        if (!isInteracting) {
          fpsCompleted = 0;
          fpsWindowStart = 0;
        }
        return;
      }

      sceneDirty = false;
      syncThreeCameraFromOrbit(camera, cam);

      if (projectGroupRef.current) {
        updateAutoCutawayWalls(projectGroupRef.current, camera.position, wallModeRef.current);
      }

      const submitStart = performance.now();
      renderer.render(scene, camera);

      if (gl2) {
        inFlightSync = gl2.fenceSync(gl2.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl2.flush();
        inFlightSubmitTime = now;
        scheduleLoop();
      } else {
        recordCompletedFrame(now, performance.now() - submitStart);
        if (cameraMoving || isInteracting) {
          scheduleLoop();
        }
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      canvas.setPointerCapture(e.pointerId);
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      isInteracting = true;

      if (activePointers.size === 1) {
        downPos = { x: e.clientX, y: e.clientY };
        isPanButton = e.button === 2 || e.button === 1 || e.shiftKey;
      } else if (activePointers.size === 2) {
        downPos = null;
        const pts = Array.from(activePointers.values());
        prevPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        prevMidX = (pts[0].x + pts[1].x) * 0.5;
        prevMidY = (pts[0].y + pts[1].y) * 0.5;
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const prev = activePointers.get(e.pointerId);
      if (!prev) return;
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      prev.x = e.clientX;
      prev.y = e.clientY;

      const cam = camStateRef.current;
      if (activePointers.size === 1) {
        if (isPanButton) {
          applyPanDelta(dx, dy);
        } else {
          const rotScale = (2 * Math.PI) / Math.max(240, canvas.clientHeight);
          cam.goalTheta -= dx * rotScale * 0.85;
          cam.goalPhi = Math.max(MIN_PHI, Math.min(MAX_PHI, cam.goalPhi - dy * rotScale * 0.78));
        }
        scheduleLoop();
      } else if (activePointers.size === 2) {
        const pts = Array.from(activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        if (prevPinchDist > 10 && dist > 10) {
          const ratio = prevPinchDist / dist;
          cam.goalRadius = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, cam.goalRadius * ratio));
        }
        applyPanDelta(midX - prevMidX, midY - prevMidY);
        prevPinchDist = dist;
        prevMidX = midX;
        prevMidY = midY;
        scheduleLoop();
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (activePointers.size === 1 && downPos) {
        const moved = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
        if (moved < 6) {
          const rect = canvas.getBoundingClientRect();
          ndc.set(
            ((e.clientX - rect.left) / rect.width) * 2 - 1,
            -((e.clientY - rect.top) / rect.height) * 2 + 1
          );
          raycaster.setFromCamera(ndc, camera);

          if (rulerModeRef.current) {
            const targets: THREE.Object3D[] = [];
            if (projectGroupRef.current) targets.push(projectGroupRef.current);
            if (scanHolderRef.current && scanHolderRef.current.children.length > 0) {
              targets.push(scanHolderRef.current);
            }
            raycaster.params.Points = { threshold: 0.14 };
            const hits = raycaster.intersectObjects(targets, true);
            const pt = hits[0]?.point;
            if (pt && rulerGroupRef.current) {
              const pts = rulerPtsRef.current;
              if (pts.length >= 2) {
                disposeObject3D(rulerGroupRef.current);
                while (rulerGroupRef.current.children.length > 0) {
                  const ch = rulerGroupRef.current.children[0];
                  rulerGroupRef.current.remove(ch);
                }
                pts.length = 0;
                setRulerMeasurement(null);
              }
              pts.push(pt.clone());
              const sphere = new THREE.Mesh(
                new THREE.SphereGeometry(0.055, 12, 12),
                new THREE.MeshBasicMaterial({ color: 0xf59e0b })
              );
              sphere.position.copy(pt);
              rulerGroupRef.current.add(sphere);

              if (pts.length === 2) {
                const lineGeom = new THREE.BufferGeometry().setFromPoints([pts[0], pts[1]]);
                const lineMat = new THREE.LineBasicMaterial({ color: 0xfbbf24 });
                rulerGroupRef.current.add(new THREE.Line(lineGeom, lineMat));
                const distM = pts[0].distanceTo(pts[1]);
                setRulerMeasurement({
                  distM,
                  dxMm: Math.round(Math.abs(pts[1].x - pts[0].x) * 1000),
                  dyMm: Math.round(Math.abs(pts[1].y - pts[0].y) * 1000),
                  dzMm: Math.round(Math.abs(pts[1].z - pts[0].z) * 1000),
                });
              }
              markDirty();
            }
          } else if (projectGroupRef.current) {
            const hit = pickBatchedPieceByRay(
              projectGroupRef.current,
              raycaster.ray,
              explodeFactorRef.current
            );
            if (hit) {
              setSelectedPiece(hit);
              onSelectModelRef.current?.(hit.modelId);
            } else {
              setSelectedPiece(null);
            }
          }
        }
      }
      activePointers.delete(e.pointerId);
      if (activePointers.size === 0) {
        isInteracting = false;
        downPos = null;
        isPanButton = false;
        prevPinchDist = 0;
        scheduleLoop();
      }
    };

    let wheelIdleTimer = 0;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      isInteracting = true;
      const factor = Math.pow(1.0014, e.deltaY);
      camStateRef.current.goalRadius = Math.max(
        MIN_RADIUS,
        Math.min(MAX_RADIUS, camStateRef.current.goalRadius * factor)
      );
      scheduleLoop();
      // Finalizar bandera de interacción si no hay punteros activos (sin spam de timers)
      if (wheelIdleTimer) window.clearTimeout(wheelIdleTimer);
      wheelIdleTimer = window.setTimeout(() => {
        wheelIdleTimer = 0;
        if (activePointers.size === 0) isInteracting = false;
      }, 250);
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(1, Math.floor(entry.contentRect.width));
        const h = Math.max(1, Math.floor(entry.contentRect.height));
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        markDirty();
      }
    });
    resizeObserver.observe(container);

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (animId !== 0) {
          cancelAnimationFrame(animId);
          animId = 0;
        }
      } else {
        markDirty();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    markDirty();

    return () => {
      disposed = true;
      markDirtyRef.current = () => {};
      if (wheelIdleTimer) window.clearTimeout(wheelIdleTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (animId !== 0) cancelAnimationFrame(animId);
      if (gl2 && inFlightSync !== null) {
        gl2.deleteSync(inFlightSync);
        inFlightSync = null;
      }
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
      resizeObserver.disconnect();
      rendererRef.current = null;
      if (projectGroupRef.current) {
        disposeObject3D(projectGroupRef.current);
        scene.remove(projectGroupRef.current);
        projectGroupRef.current = null;
      }
      if (rulerGroupRef.current) {
        disposeObject3D(rulerGroupRef.current);
        scene.remove(rulerGroupRef.current);
        rulerGroupRef.current = null;
      }
      grid.geometry.dispose();
      if (Array.isArray(grid.material)) {
        grid.material.forEach((m) => m.dispose());
      } else {
        grid.material.dispose();
      }
      renderer.dispose();
      if (canvas.parentNode === container) {
        container.removeChild(canvas);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Activar/desactivar sombras opcionales desde el HUD
  useEffect(() => {
    const renderer = rendererRef.current;
    const dir = dirLightRef.current;
    if (!renderer || !dir) return;
    renderer.shadowMap.enabled = shadowsEnabled;
    dir.castShadow = shadowsEnabled;
    if (shadowsEnabled) {
      renderer.shadowMap.needsUpdate = true;
    }
    markDirtyRef.current();
  }, [shadowsEnabled]);

  // Reconstrucción por lotes Rust/WASM SOLO cuando cambia estructura
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;

    if (projectGroupRef.current) {
      disposeObject3D(projectGroupRef.current);
      scene.remove(projectGroupRef.current);
    }

    const group = buildBatchedViewportGroup(
      room,
      models,
      explodeFactorRef.current,
      wallMode !== 'hidden',
      selectedModelId,
      selectedPiece?.pieceId ?? null,
      showPhysics
    );
    scene.add(group);
    projectGroupRef.current = group;

    if (gridRef.current) {
      const bounds = getRoomBounds(room);
      const maxSpanM = Math.max(bounds.widthMm, bounds.depthMm) * MM_TO_M;
      const gridScale = Math.max(1, maxSpanM / 10);
      gridRef.current.scale.set(gridScale, 1, gridScale);
      gridRef.current.position.set(bounds.centerX * MM_TO_M, -0.005, bounds.centerY * MM_TO_M);
    }

    if (dirLightRef.current) {
      const bounds = getRoomBounds(room);
      const cx = bounds.centerX * MM_TO_M;
      const cz = bounds.centerY * MM_TO_M;
      const halfSpan = Math.max(4, Math.max(bounds.widthMm, bounds.depthMm) * MM_TO_M * 0.85);
      dirLightRef.current.position.set(cx + 5, 11, cz + 6);
      dirLightRef.current.target.position.set(cx, 0, cz);
      dirLightRef.current.target.updateMatrixWorld();
      dirLightRef.current.shadow.camera.left = -halfSpan;
      dirLightRef.current.shadow.camera.right = halfSpan;
      dirLightRef.current.shadow.camera.top = halfSpan;
      dirLightRef.current.shadow.camera.bottom = -halfSpan;
      dirLightRef.current.shadow.camera.updateProjectionMatrix();
    }
    if (rendererRef.current?.shadowMap.enabled) {
      rendererRef.current.shadowMap.needsUpdate = true;
    }
    justRebuiltRef.current = true;
    markDirtyRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geometryKey]);

  // Movimiento instantáneo de muebles sin reconstruir geometrías (<0.01 ms)
  useEffect(() => {
    if (justRebuiltRef.current) {
      justRebuiltRef.current = false;
      return;
    }
    const group = projectGroupRef.current;
    if (!group) return;
    if (syncModelTransforms(group, models)) {
      if (rendererRef.current?.shadowMap.enabled) {
        rendererRef.current.shadowMap.needsUpdate = true;
      }
      markDirtyRef.current();
    }
  }, [models]);

  // Vista explotada in-place vía Rust/WASM (<0.1 ms, cero nuevos draw calls)
  useEffect(() => {
    if (!projectGroupRef.current) return;
    applyBatchedExplodeFactor(projectGroupRef.current, explodeFactor);
    if (rendererRef.current?.shadowMap.enabled) {
      rendererRef.current.shadowMap.needsUpdate = true;
    }
    markDirtyRef.current();
  }, [explodeFactor]);

  // Re-sincronizar inspector de pieza si cambia un modelo
  useEffect(() => {
    if (!selectedPiece) return;
    const owner = models.find((m) => m.id === selectedPiece.modelId);
    if (!owner) {
      setSelectedPiece(null);
      return;
    }
    const group = projectGroupRef.current;
    if (!group) return;
    const modelsObj = group.getObjectByName('Modelos');
    if (!modelsObj) return;
    let refreshed: PieceUserData | null = null;
    for (const child of modelsObj.children) {
      const hitBoxes = child.userData?.hitBoxes as Array<{ data: PieceUserData }> | undefined;
      if (!hitBoxes) continue;
      const found = hitBoxes.find((hb) => hb.data.pieceId === selectedPiece.pieceId);
      if (found) {
        refreshed = found.data;
        break;
      }
    }
    if (!refreshed) {
      setSelectedPiece(null);
    } else if (
      refreshed.lengthMm !== selectedPiece.lengthMm ||
      refreshed.widthMm !== selectedPiece.widthMm ||
      refreshed.thicknessMm !== selectedPiece.thicknessMm ||
      refreshed.material !== selectedPiece.material ||
      refreshed.modelName !== selectedPiece.modelName ||
      refreshed.edgeBanding !== selectedPiece.edgeBanding
    ) {
      setSelectedPiece(refreshed);
    }
  }, [models, selectedPiece]);

  // Montar/actualizar escaneo 3D externo
  useEffect(() => {
    const holder = scanHolderRef.current;
    if (!holder) return;

    while (holder.children.length > 0) {
      holder.remove(holder.children[0]);
    }

    if (externalScan) {
      const bounds = getRoomBounds(room);
      externalScan.scale.setScalar(scanTransform.scale);
      externalScan.rotation.y = (-scanTransform.rotationDeg * Math.PI) / 180;
      setScanGroupOpacity(externalScan, scanTransform.opacity);
      setScanColorMode(externalScan, scanColorMode);
      holder.position.set(
        (bounds.centerX + scanTransform.offsetXMm) * MM_TO_M,
        0,
        (bounds.centerY + scanTransform.offsetZMm) * MM_TO_M
      );
      holder.add(externalScan);
    }
    if (rendererRef.current?.shadowMap.enabled) {
      rendererRef.current.shadowMap.needsUpdate = true;
    }
    markDirtyRef.current();
  }, [externalScan, scanTransform, room, scanColorMode]);

  const handleClearRuler = () => {
    rulerPtsRef.current.length = 0;
    if (rulerGroupRef.current) {
      disposeObject3D(rulerGroupRef.current);
      while (rulerGroupRef.current.children.length > 0) {
        rulerGroupRef.current.remove(rulerGroupRef.current.children[0]);
      }
    }
    setRulerMeasurement(null);
    markDirtyRef.current();
  };
  clearRulerRef.current = handleClearRuler;

  // Atajos de teclado del visor 3D (1-4 vistas, R regla, Escape cierra regla/inspector)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === 'escape') {
        if (rulerModeRef.current) {
          clearRulerRef.current();
          setRulerMode(false);
        } else {
          setSelectedPiece(null);
        }
      } else if (key === '1') {
        applyPresetRef.current('iso');
      } else if (key === '2') {
        applyPresetRef.current('top');
      } else if (key === '3') {
        applyPresetRef.current('front');
      } else if (key === '4') {
        applyPresetRef.current('side');
      } else if (key === 'r') {
        setRulerMode((v) => {
          if (v) clearRulerRef.current();
          return !v;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const wallTitle =
    wallMode === 'cutaway'
      ? 'Muros: Corte auto (clic: ver todos)'
      : wallMode === 'all'
        ? 'Muros: Todos visibles (clic: ocultar)'
        : 'Muros: Ocultos (clic: corte auto)';

  return (
    <div className="viewport-shell">
      <div ref={containerRef} className="viewport-canvas" />

      <div className="viewport-hud-top">
        <div className="camera-presets">
          {([
            ['iso', '3D'],
            ['top', 'Planta'],
            ['front', 'Frente'],
            ['side', 'Lateral'],
          ] as Array<[CameraPreset, string]>).map(([preset, label]) => (
            <button
              key={preset}
              type="button"
              className={`preset-pill-btn ${activePreset === preset ? 'active' : ''}`}
              onClick={() => applyCameraPreset(preset)}
            >
              {label}
            </button>
          ))}
          <span
            ref={fpsBadgeRef}
            className="fps-pill mono"
            style={{ display: 'none' }}
            title="FPS reales completados por GPU · Draw Calls"
          />
        </div>

        <div className="hud-actions">
          <button
            type="button"
            className={`hud-icon-btn ${rulerMode ? 'active-hud-btn' : ''}`}
            onClick={() => {
              setRulerMode((v) => {
                if (v) handleClearRuler();
                return !v;
              });
            }}
            title={rulerMode ? 'Desactivar Regla 3D' : 'Medir 2 puntos en 3D (Regla)'}
            aria-label="Regla 3D"
          >
            <Ruler size={15} />
          </button>
          {externalScan && (
            <button
              type="button"
              className={`hud-icon-btn ${scanColorMode === 'height' ? 'active-hud-btn' : ''}`}
              onClick={() =>
                setScanColorModeState((m) => (m === 'original' ? 'height' : 'original'))
              }
              title={
                scanColorMode === 'height'
                  ? 'Nube: Color por altura (clic: original)'
                  : 'Nube: Original (clic: color por altura)'
              }
              aria-label="Alternar color por altura"
            >
              <Palette size={15} />
            </button>
          )}
          <button
            type="button"
            className={`hud-icon-btn ${shadowsEnabled ? 'active-hud-btn' : ''}`}
            onClick={() => setShadowsEnabled((v) => !v)}
            title={shadowsEnabled ? 'Desactivar sombras (más FPS)' : 'Activar sombras'}
            aria-label="Alternar sombras"
          >
            <Sun size={15} />
          </button>
          {onTogglePhysics && (
            <button
              type="button"
              className={`hud-icon-btn ${showPhysics ? 'active-hud-btn' : ''}`}
              onClick={onTogglePhysics}
              title={showPhysics ? 'Ocultar centro de gravedad' : 'Mostrar física / CG'}
              aria-label="Alternar física 3D"
            >
              <Scale size={15} />
              <span className="hud-btn-label">CG</span>
            </button>
          )}
          <button
            type="button"
            className={`hud-icon-btn ${wallMode === 'cutaway' ? 'active-hud-btn' : ''}`}
            onClick={handleCycleWallMode}
            title={wallTitle}
            aria-label={wallTitle}
          >
            {wallMode === 'cutaway' ? (
              <Layers size={15} />
            ) : wallMode === 'all' ? (
              <Eye size={15} />
            ) : (
              <EyeOff size={15} />
            )}
          </button>
          <button
            type="button"
            className="hud-icon-btn"
            onClick={() => applyCameraPreset('iso')}
            title="Centrar vista 3D"
            aria-label="Centrar vista 3D"
          >
            <RotateCcw size={15} />
          </button>
        </div>
      </div>

      {rulerMode && (
        <div className="ruler-hud-pill" role="status">
          {rulerMeasurement ? (
            <>
              <strong className="mono">
                {rulerMeasurement.distM.toFixed(2)} m ({Math.round(rulerMeasurement.distM * 1000)} mm)
              </strong>
              <span className="muted-text mono">
                ΔX {rulerMeasurement.dxMm} · ΔY {rulerMeasurement.dyMm} · ΔZ {rulerMeasurement.dzMm}
              </span>
              <button type="button" className="banner-close" onClick={handleClearRuler} aria-label="Limpiar regla">
                <X size={13} />
              </button>
            </>
          ) : (
            <span>Regla 3D activa: toca 2 puntos en la escena para medir</span>
          )}
        </div>
      )}

      {selectedPiece && (
        <div className="piece-inspector" role="status">
          <div className="piece-inspector-head">
            <strong>{selectedPiece.pieceLabel}</strong>
            <button
              type="button"
              className="banner-close"
              onClick={() => setSelectedPiece(null)}
              aria-label="Cerrar inspector de pieza"
            >
              <X size={14} />
            </button>
          </div>
          <div className="piece-inspector-meta">
            <span>{selectedPiece.modelName}</span>
            <span className="mono">
              {selectedPiece.lengthMm}×{selectedPiece.widthMm}×{selectedPiece.thicknessMm} mm
            </span>
          </div>
          <div className="piece-inspector-meta">
            <span>{selectedPiece.material}</span>
            {selectedPiece.edgeBanding && <span>Canto: {selectedPiece.edgeBanding}</span>}
          </div>
        </div>
      )}

      <div className="viewport-hud-bottom">
        <label htmlFor="explode-slider" className="explode-label">
          <span>Separar piezas (Vista explotada)</span>
          <span className="explode-readout">
            <strong>{Math.round(explodeFactor * 100)}%</strong>
            {explodeFactor > 0 && (
              <button
                type="button"
                className="explode-reset-btn"
                onClick={() => onExplodeChange(0)}
                title="Volver a armado (0%)"
              >
                0%
              </button>
            )}
          </span>
        </label>
        <input
          id="explode-slider"
          type="range"
          min={0}
          max={1}
          step={0.02}
          value={explodeFactor}
          onChange={(e) => onExplodeChange(parseFloat(e.target.value))}
        />
      </div>
    </div>
  );
}

export const Viewport3D = memo(Viewport3DInner);
