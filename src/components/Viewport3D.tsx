import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Eye, EyeOff, RotateCcw } from 'lucide-react';
import {
  buildProjectGroup,
  disposeObject3D,
  getRoomBounds,
  MM_TO_M,
} from '../core/sceneBuilder';
import type { CustomModel, RoomConfig } from '../core/types';

interface Viewport3DProps {
  room: RoomConfig;
  models: CustomModel[];
  explodeFactor: number;
  onExplodeChange: (value: number) => void;
  showWalls: boolean;
  onToggleWalls: () => void;
  selectedModelId: string | null;
  externalScan: THREE.Group | null;
  scanScale: number;
}

export function Viewport3D({
  room,
  models,
  explodeFactor,
  onExplodeChange,
  showWalls,
  onToggleWalls,
  selectedModelId,
  externalScan,
  scanScale,
}: Viewport3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const projectGroupRef = useRef<THREE.Group | null>(null);
  const scanHolderRef = useRef<THREE.Group | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);

  const resetCamera = () => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const bounds = getRoomBounds(room);
    const cx = bounds.centerX * MM_TO_M;
    const cz = bounds.centerY * MM_TO_M;
    const maxDim = Math.max(bounds.widthMm, bounds.depthMm, room.ceilingHeightMm) * MM_TO_M;
    const dist = Math.max(3.5, maxDim * 1.45);
    camera.position.set(cx + dist * 0.72, dist * 0.68, cz + dist * 0.85);
    controls.target.set(cx, 0.8, cz);
    controls.update();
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

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI / 2 - 0.03;
    controls.minDistance = 0.8;
    controls.maxDistance = 30;
    controlsRef.current = controls;

    // Iluminación
    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.05);
    hemi.position.set(0, 10, 0);
    scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 1.1);
    dir.position.set(5, 10, 6);
    scene.add(dir);

    const fill = new THREE.DirectionalLight(0x93c5fd, 0.45);
    fill.position.set(-5, 4, -5);
    scene.add(fill);

    // Grilla métrica base
    const grid = new THREE.GridHelper(12, 24, 0x38bdf8, 0x1e293b);
    grid.position.y = -0.005;
    scene.add(grid);
    gridRef.current = grid;

    const scanHolder = new THREE.Group();
    scanHolder.name = 'Escaneo_Holder';
    scene.add(scanHolder);
    scanHolderRef.current = scanHolder;

    resetCamera();

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(1, Math.floor(entry.contentRect.width));
        const h = Math.max(1, Math.floor(entry.contentRect.height));
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    });
    resizeObserver.observe(container);

    let animId = 0;
    const animate = () => {
      animId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(animId);
      resizeObserver.disconnect();
      controls.dispose();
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

  // Reconstrucción reactiva de la geometría 3D
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;

    if (projectGroupRef.current) {
      disposeObject3D(projectGroupRef.current);
      scene.remove(projectGroupRef.current);
    }

    const group = buildProjectGroup(room, models, explodeFactor, showWalls, selectedModelId);
    scene.add(group);
    projectGroupRef.current = group;

    if (gridRef.current) {
      const bounds = getRoomBounds(room);
      gridRef.current.position.set(bounds.centerX * MM_TO_M, -0.005, bounds.centerY * MM_TO_M);
    }
  }, [room, models, explodeFactor, showWalls, selectedModelId]);

  // Montar/actualizar escaneo 3D externo sin destruir la malla al editar muebles
  useEffect(() => {
    const holder = scanHolderRef.current;
    if (!holder) return;

    while (holder.children.length > 0) {
      holder.remove(holder.children[0]);
    }

    if (externalScan) {
      const bounds = getRoomBounds(room);
      externalScan.scale.setScalar(scanScale);
      holder.position.set(bounds.centerX * MM_TO_M, 0, bounds.centerY * MM_TO_M);
      holder.add(externalScan);
    }
  }, [externalScan, scanScale, room]);

  return (
    <div className="viewport-shell">
      <div ref={containerRef} className="viewport-canvas" />

      <div className="viewport-hud-top">
        <span className="hud-badge">Escala 1:1 (metros) · Arrastra para rotar</span>
        <div className="hud-actions">
          <button
            type="button"
            className="hud-icon-btn"
            onClick={onToggleWalls}
            title={showWalls ? 'Ocultar muros' : 'Mostrar muros'}
            aria-label={showWalls ? 'Ocultar muros' : 'Mostrar muros'}
          >
            {showWalls ? <Eye size={16} /> : <EyeOff size={16} />}
            <span className="hud-btn-label">{showWalls ? 'Muros' : 'Sin muros'}</span>
          </button>
          <button
            type="button"
            className="hud-icon-btn"
            onClick={resetCamera}
            title="Centrar vista 3D"
            aria-label="Centrar vista 3D"
          >
            <RotateCcw size={16} />
            <span className="hud-btn-label">Centrar</span>
          </button>
        </div>
      </div>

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
