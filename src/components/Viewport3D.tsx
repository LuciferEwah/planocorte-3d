import { memo, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Eye, EyeOff, RotateCcw, Scale, Sun, X } from 'lucide-react';
import { setScanGroupOpacity } from '../core/scanImporter';
import {
  applyExplodeFactor,
  buildProjectGroup,
  disposeObject3D,
  getRoomBounds,
  MM_TO_M,
  syncModelTransforms,
  type PieceUserData,
} from '../core/sceneBuilder';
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
  const controlsRef = useRef<OrbitControls | null>(null);
  const projectGroupRef = useRef<THREE.Group | null>(null);
  const scanHolderRef = useRef<THREE.Group | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);
  const dirLightRef = useRef<THREE.DirectionalLight | null>(null);
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null);
  const explodeFactorRef = useRef(explodeFactor);
  const requestRenderRef = useRef<(frames?: number) => void>(() => {});
  const onSelectModelRef = useRef(onSelectModel);

  const [selectedPiece, setSelectedPiece] = useState<PieceUserData | null>(null);
  const [activePreset, setActivePreset] = useState<CameraPreset>('iso');
  // Sombras apagadas por defecto para girar a 60-120 FPS instantáneos en cualquier equipo
  const [shadowsEnabled, setShadowsEnabled] = useState(false);

  explodeFactorRef.current = explodeFactor;
  onSelectModelRef.current = onSelectModel;

  const geometryKey = useMemo(
    () =>
      buildGeometryKey(
        room,
        models,
        showWalls,
        selectedModelId,
        selectedPiece?.pieceId ?? null,
        showPhysics
      ),
    [room, models, showWalls, selectedModelId, selectedPiece?.pieceId, showPhysics]
  );

  const applyCameraPreset = (preset: CameraPreset) => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const bounds = getRoomBounds(room);
    const cx = bounds.centerX * MM_TO_M;
    const cz = bounds.centerY * MM_TO_M;
    const maxDim = Math.max(bounds.widthMm, bounds.depthMm, room.ceilingHeightMm) * MM_TO_M;
    const dist = Math.max(3.6, maxDim * 1.45);
    const targetY = preset === 'top' ? 0 : Math.min(1.2, room.ceilingHeightMm * MM_TO_M * 0.42);

    if (preset === 'iso') {
      camera.position.set(cx + dist * 0.72, dist * 0.68, cz + dist * 0.85);
    } else if (preset === 'top') {
      camera.position.set(cx, dist * 1.35, cz + 0.05);
    } else if (preset === 'front') {
      camera.position.set(cx, targetY + 0.6, cz + dist * 1.05);
    } else {
      camera.position.set(cx + dist * 1.05, targetY + 0.6, cz);
    }
    controls.target.set(cx, targetY, cz);
    controls.update();
    setActivePreset(preset);
    requestRenderRef.current(25);
  };

  // Inicialización única del renderer, escena y controles
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0f172a');
    sceneRef.current = scene;

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    const camera = new THREE.PerspectiveCamera(45, width / height, 0.05, 100);
    cameraRef.current = camera;

    const isCoarsePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;

    const renderer = new THREE.WebGLRenderer({
      antialias: !isCoarsePointer,
      powerPreference: 'high-performance',
    });
    const softwareMode = isSoftwareWebGL(renderer.getContext());
    const targetDpr =
      softwareMode || isCoarsePointer ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);

    renderer.setPixelRatio(targetDpr);
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = false;
    renderer.shadowMap.type = THREE.BasicShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.toneMapping = THREE.NoToneMapping;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    // Damping ágil (0.25) para eliminar la sensación de arrastre/lag al girar de lado
    controls.dampingFactor = 0.25;
    controls.rotateSpeed = 1.1;
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    controls.minDistance = 0.6;
    controls.maxDistance = 32;
    controlsRef.current = controls;

    // Iluminación rápida optimizada para MeshLambertMaterial
    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.2);
    hemi.position.set(0, 10, 0);
    scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 0.95);
    dir.position.set(6, 11, 7);
    dir.castShadow = false;
    dir.shadow.mapSize.width = isCoarsePointer ? 512 : 1024;
    dir.shadow.mapSize.height = isCoarsePointer ? 512 : 1024;
    dir.shadow.camera.near = 1;
    dir.shadow.camera.far = 30;
    dir.shadow.bias = -0.001;
    scene.add(dir);
    scene.add(dir.target);
    dirLightRef.current = dir;

    const fill = new THREE.DirectionalLight(0x93c5fd, 0.45);
    fill.position.set(-5, 4, -5);
    scene.add(fill);

    const grid = new THREE.GridHelper(12, 24, 0x38bdf8, 0x1e293b);
    grid.position.y = -0.005;
    scene.add(grid);
    gridRef.current = grid;

    const scanHolder = new THREE.Group();
    scanHolder.name = 'Escaneo_Holder';
    scene.add(scanHolder);
    scanHolderRef.current = scanHolder;

    applyCameraPreset('iso');

    const handlePointerDown = (e: PointerEvent) => {
      pointerDownPosRef.current = { x: e.clientX, y: e.clientY };
    };

    const handlePointerUp = (e: PointerEvent) => {
      const start = pointerDownPosRef.current;
      pointerDownPosRef.current = null;
      if (!start || !projectGroupRef.current) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6) return;

      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      );
      const raycaster = new THREE.Raycaster();
      raycaster.setFromCamera(ndc, camera);
      const modelsObj = projectGroupRef.current.getObjectByName('Modelos');
      if (!modelsObj) return;
      const hits = raycaster.intersectObjects(modelsObj.children, true);
      const meshHit = hits.find((h) => h.object instanceof THREE.Mesh && h.object.userData?.pieceId);
      if (meshHit) {
        const data = meshHit.object.userData as PieceUserData;
        setSelectedPiece(data);
        onSelectModelRef.current?.(data.modelId);
      } else {
        setSelectedPiece(null);
      }
    };

    renderer.domElement.addEventListener('pointerdown', handlePointerDown);
    renderer.domElement.addEventListener('pointerup', handlePointerUp);

    let animId = 0;
    let disposed = false;
    let isInteracting = false;
    let framesLeft = 10;
    let lastFrameTime = 0;
    let slowFrames = 0;
    let downgraded = softwareMode || targetDpr === 1;
    let fpsCounter = 0;
    let fpsWindowStart = 0;

    const renderLoop = (now: number) => {
      animId = 0;
      if (disposed || document.hidden) return;

      if (lastFrameTime > 0 && isInteracting) {
        const delta = now - lastFrameTime;
        fpsCounter += 1;
        if (fpsWindowStart === 0) fpsWindowStart = now;
        if (now - fpsWindowStart >= 450) {
          // Actualizar DOM directo sin disparar re-renders de React al girar
          const fps = Math.min(120, Math.round((fpsCounter * 1000) / (now - fpsWindowStart)));
          if (fpsBadgeRef.current) {
            fpsBadgeRef.current.textContent = `${fps} FPS`;
            fpsBadgeRef.current.style.display = 'inline-block';
          }
          fpsCounter = 0;
          fpsWindowStart = now;
        }
        if (!downgraded && delta > 22 && delta < 200) {
          slowFrames += 1;
          if (slowFrames >= 6) {
            downgraded = true;
            renderer.setPixelRatio(1);
          }
        } else {
          slowFrames = 0;
        }
      }
      lastFrameTime = now;

      controls.update();
      renderer.render(scene, camera);

      if (!isInteracting) {
        framesLeft -= 1;
      }
      if (isInteracting || framesLeft > 0) {
        animId = requestAnimationFrame(renderLoop);
      } else {
        lastFrameTime = 0;
        fpsCounter = 0;
        fpsWindowStart = 0;
      }
    };

    const requestRender = (frames = 3) => {
      if (disposed || document.hidden) return;
      framesLeft = Math.max(framesLeft, frames);
      if (animId === 0) {
        animId = requestAnimationFrame(renderLoop);
      }
    };
    requestRenderRef.current = requestRender;

    const onControlChange = () => requestRender(6);
    const onControlStart = () => {
      isInteracting = true;
      requestRender(25);
    };
    const onControlEnd = () => {
      isInteracting = false;
      requestRender(25);
    };
    const onWheel = () => requestRender(25);
    controls.addEventListener('change', onControlChange);
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('end', onControlEnd);
    renderer.domElement.addEventListener('wheel', onWheel, { passive: true });

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(1, Math.floor(entry.contentRect.width));
        const h = Math.max(1, Math.floor(entry.contentRect.height));
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        requestRender(3);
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
        requestRender(4);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    requestRender(6);

    return () => {
      disposed = true;
      requestRenderRef.current = () => {};
      controls.removeEventListener('change', onControlChange);
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('end', onControlEnd);
      renderer.domElement.removeEventListener('wheel', onWheel);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (animId !== 0) cancelAnimationFrame(animId);
      renderer.domElement.removeEventListener('pointerdown', handlePointerDown);
      renderer.domElement.removeEventListener('pointerup', handlePointerUp);
      resizeObserver.disconnect();
      controls.dispose();
      rendererRef.current = null;
      if (projectGroupRef.current) {
        disposeObject3D(projectGroupRef.current);
        scene.remove(projectGroupRef.current);
        projectGroupRef.current = null;
      }
      grid.geometry.dispose();
      if (Array.isArray(grid.material)) {
        grid.material.forEach((m) => m.dispose());
      } else {
        grid.material.dispose();
      }
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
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
    requestRenderRef.current(2);
  }, [shadowsEnabled]);

  // Reconstrucción de geometría SOLO cuando cambia estructura
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;

    if (projectGroupRef.current) {
      disposeObject3D(projectGroupRef.current);
      scene.remove(projectGroupRef.current);
    }

    const group = buildProjectGroup(
      room,
      models,
      explodeFactorRef.current,
      showWalls,
      selectedModelId,
      selectedPiece?.pieceId ?? null,
      showPhysics
    );
    scene.add(group);
    projectGroupRef.current = group;

    if (gridRef.current) {
      const bounds = getRoomBounds(room);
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
    requestRenderRef.current(3);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geometryKey]);

  // Movimiento rápido de muebles en 3D (<0.02 ms)
  useEffect(() => {
    const group = projectGroupRef.current;
    if (!group) return;
    if (syncModelTransforms(group, models)) {
      if (rendererRef.current?.shadowMap.enabled) {
        rendererRef.current.shadowMap.needsUpdate = true;
      }
      requestRenderRef.current(3);
    }
  }, [models]);

  // Vista explotada sin reconstruir geometrías (<0.05 ms)
  useEffect(() => {
    if (!projectGroupRef.current) return;
    applyExplodeFactor(projectGroupRef.current, explodeFactor);
    if (rendererRef.current?.shadowMap.enabled) {
      rendererRef.current.shadowMap.needsUpdate = true;
    }
    requestRenderRef.current(2);
  }, [explodeFactor]);

  // Re-sincronizar inspector de pieza
  useEffect(() => {
    if (!selectedPiece) return;
    const owner = models.find((m) => m.id === selectedPiece.modelId);
    if (!owner) {
      setSelectedPiece(null);
      return;
    }
    const group = projectGroupRef.current;
    if (!group) return;
    let refreshedData: PieceUserData | null = null;
    group.traverse((child) => {
      if (child instanceof THREE.Mesh && child.userData?.pieceId === selectedPiece.pieceId) {
        refreshedData = child.userData as PieceUserData;
      }
    });
    const nextPiece = refreshedData as PieceUserData | null;
    if (!nextPiece) {
      setSelectedPiece(null);
    } else if (
      nextPiece.lengthMm !== selectedPiece.lengthMm ||
      nextPiece.widthMm !== selectedPiece.widthMm ||
      nextPiece.thicknessMm !== selectedPiece.thicknessMm ||
      nextPiece.material !== selectedPiece.material ||
      nextPiece.modelName !== selectedPiece.modelName ||
      nextPiece.edgeBanding !== selectedPiece.edgeBanding
    ) {
      setSelectedPiece(nextPiece);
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
    requestRenderRef.current(3);
  }, [externalScan, scanTransform, room]);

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
            title="FPS reales al girar"
          />
        </div>

        <div className="hud-actions">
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
            className="hud-icon-btn"
            onClick={onToggleWalls}
            title={showWalls ? 'Ocultar muros' : 'Mostrar muros'}
            aria-label={showWalls ? 'Ocultar muros' : 'Mostrar muros'}
          >
            {showWalls ? <Eye size={15} /> : <EyeOff size={15} />}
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
          <strong>{Math.round(explodeFactor * 100)}%</strong>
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
