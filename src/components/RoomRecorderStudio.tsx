import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Eye,
  EyeOff,
  Film,
  Pencil,
  Plus,
  RotateCcw,
  ScanLine,
  Settings2,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
const FreehandRoomSketcher = lazy(() =>
  import('./FreehandRoomSketcher').then((m) => ({ default: m.FreehandRoomSketcher }))
);
const VideoTo3DStudio = lazy(() =>
  import('./VideoTo3DStudio').then((m) => ({ default: m.VideoTo3DStudio }))
);
import {
  buildRoomFromARCoreResult,
  checkNativeARCoreAvailability,
  startNativeARCoreRoomScan,
  type ARCoreAvailability,
} from '../core/nativeARCore';
import {
  deleteRecordedCapture,
  listRecordedCaptures,
  saveRecordedCapture,
} from '../core/captureStorage';
import {
  analyzeFloorWallProfile,
  LiveRoomMapper,
  scaleRectRoomDimensions,
  scaleVerticesByReferenceWall,
  type LiveMapSnapshot,
  type WallColumnSample,
} from '../core/liveRoomMapper';
import {
  estimateCeilingHeightMm,
  estimateFloorDistanceMm,
  projectCornerPointMm,
  requestOrientationPermissionIfNeeded,
  type CapturedCorner,
  type RecordedSpaceCapture,
} from '../core/roomRecorder';
import {
  SemanticFurnitureDetector,
  type DetectedSemanticObject,
  type DetectorStatus,
} from '../core/semanticDetector';
import {
  projectWorldPointToScreen,
  VisualRoomTracker,
  type CameraPose,
  type VisualFeature,
} from '../core/visualTracker';
import { computeFloorAreaM2 } from '../core/webxr';
import type { CustomModel, Point2D, WallOpening } from '../core/types';

import {
  extractWallColumnsFromDepthMap,
  getCenterDepthMeters,
  isMobileCameraEnvironment,
  NeuralDepthClient,
  type NeuralDepthStatus,
} from '../core/neuralDepthWeb';
import { filterFlyingPixels } from '../core/videoTo3D';
import type { SubHistoryController } from './FreehandRoomSketcher';
import type { MeasureUnit } from '../core/roomBounds';

interface RoomRecorderStudioProps {
  currentRoomName: string;
  currentCeilingHeightMm: number;
  xrSupported: boolean;
  onStartWebXR: () => void;
  onRegisterHistory?: (ctrl: SubHistoryController | null) => void;
  measureUnit?: MeasureUnit;
  onChangeMeasureUnit?: (unit: MeasureUnit) => void;
  onApplyCapturedRoom: (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
    openings?: WallOpening[];
    extraModels?: CustomModel[];
    meshObjText?: string;
  }) => void;
}

type StudioMode = 'idle' | 'live' | 'calibrate' | 'draw' | 'video3d';

const EMPTY_SNAPSHOT: LiveMapSnapshot = {
  coveragePct: 0,
  coveredSectors: new Array<boolean>(12).fill(false),
  mappedBins: 0,
  totalBins: 72,
  wallPointsWorld: [],
  autoPolygonWorld: [],
  autoPolygonNormalized: [],
  worldOffsetX: 0,
  worldOffsetY: 0,
  areaM2: 0,
  furniture: [],
  shapeKind: 'none',
  behindFurnitureCount: 0,
  statusHint: 'Gira despacio mostrando el borde cielo-pared o piso-pared',
  isReadyToBuild: false,
};

function normalizeDeg360(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

export function RoomRecorderStudio({
  currentRoomName,
  currentCeilingHeightMm,
  onRegisterHistory,
  measureUnit,
  onChangeMeasureUnit,
  onApplyCapturedRoom,
}: RoomRecorderStudioProps) {
  const [mode, setMode] = useState<StudioMode>('idle');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [spaceName, setSpaceName] = useState(
    currentRoomName && currentRoomName !== 'Espacio sin grabar' ? currentRoomName : 'Mi espacio'
  );
  const [cameraHeightCm, setCameraHeightCm] = useState(150);
  const [ceilingHeightMm, setCeilingHeightMm] = useState(currentCeilingHeightMm || 2400);
  const [showControls, setShowControls] = useState(false);
  const [showAiLayers, setShowAiLayers] = useState(true);
  const [aiStatus, setAiStatus] = useState<DetectorStatus>('idle');
  const [gyroActive, setGyroActive] = useState(false);
  const [hudHeadingDeg, setHudHeadingDeg] = useState(0);
  const [hudSnapshot, setHudSnapshot] = useState<LiveMapSnapshot>(EMPTY_SNAPSHOT);
  const [manualCount, setManualCount] = useState(0);

  // Calibración limpia de medidas de muros antes de abrir el 3D
  const [calibSnapshot, setCalibSnapshot] = useState<LiveMapSnapshot | null>(null);
  const [calibWall1M, setCalibWall1M] = useState<string>('3.50');
  const [calibWall2M, setCalibWall2M] = useState<string>('3.00');
  const [calibThumb, setCalibThumb] = useState<string | undefined>(undefined);

  const [savedCaptures, setSavedCaptures] = useState<RecordedSpaceCapture[]>([]);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [nativeAR, setNativeAR] = useState<ARCoreAvailability | null>(null);
  const [neuralStatus, setNeuralStatus] = useState<NeuralDepthStatus>({
    state: 'idle',
    progressPct: 0,
  });
  const [centerDepthM, setCenterDepthM] = useState<number | null>(null);

  const isMobileCamera = useMemo(
    () => isMobileCameraEnvironment(Boolean(nativeAR?.available)),
    [nativeAR?.available]
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Refs de alta frecuencia para 60fps sin re-renders de React por frame
  const trackerRef = useRef<VisualRoomTracker | null>(null);
  const detectorRef = useRef<SemanticFurnitureDetector | null>(null);
  const neuralClientRef = useRef<NeuralDepthClient | null>(null);
  const mapperRef = useRef<LiveRoomMapper | null>(null);
  const featuresRef = useRef<VisualFeature[]>([]);
  const columnsRef = useRef<WallColumnSample[]>([]);
  const neuralColsAtRef = useRef<number>(0);
  const lastNeuralAtRef = useRef<number>(0);
  const detectionsRef = useRef<DetectedSemanticObject[]>([]);
  const lastCvAtRef = useRef<number>(0);
  const lastAiAtRef = useRef<number>(0);
  const gyroActiveRef = useRef<boolean>(false);
  const showAiLayersRef = useRef<boolean>(showAiLayers);
  const cameraHeightCmRef = useRef<number>(cameraHeightCm);
  const ceilingHeightRef = useRef<number>(ceilingHeightMm);
  const poseRef = useRef<{ yawDeg: number; pitchDownDeg: number; betaDeg: number }>({
    yawDeg: 0,
    pitchDownDeg: 10,
    betaDeg: 80,
  });
  const dragRef = useRef<{ active: boolean; x: number; y: number } | null>(null);

  showAiLayersRef.current = showAiLayers;
  cameraHeightCmRef.current = cameraHeightCm;
  ceilingHeightRef.current = ceilingHeightMm;

  // Cargar espacios mapeados guardados en IndexedDB y verificar ARCore nativo (Android APK)
  useEffect(() => {
    let mounted = true;
    listRecordedCaptures().then((rows) => {
      if (!mounted) return;
      setSavedCaptures(rows);
      if (rows.length > 0) setActiveSavedId(rows[0].id);
    });
    checkNativeARCoreAvailability().then((st) => {
      if (mounted) setNativeAR(st);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const handleStartNativeARCore = async () => {
    setStatusMsg('Abriendo escáner nativo Google ARCore Depth...');
    const res = await startNativeARCoreRoomScan();
    if (!res.ok) {
      setStatusMsg(res.cancelled ? null : res.message ?? 'No se pudo completar el escaneo ARCore.');
      return;
    }

    const built = buildRoomFromARCoreResult(res, 10);
    if (!built) {
      setStatusMsg('ARCore no recibió suficientes esquinas o paredes (mínimo 3).');
      return;
    }

    const entry: RecordedSpaceCapture = {
      id: `arcore-${Date.now()}`,
      name: `ARCore ${savedCaptures.length + 1}`,
      createdAt: Date.now(),
      durationSec: 0,
      mimeType: 'application/json',
      keyframes: [],
      vertices: built.vertices,
      ceilingHeightMm: built.ceilingHeightMm,
      areaM2: built.areaM2,
    };

    try {
      await saveRecordedCapture(entry);
      const updated = await listRecordedCaptures();
      setSavedCaptures(updated);
      setActiveSavedId(entry.id);
    } catch {
      setSavedCaptures((prev) => [entry, ...prev]);
      setActiveSavedId(entry.id);
    }

    onApplyCapturedRoom({
      name: entry.name,
      vertices: entry.vertices,
      ceilingHeightMm: entry.ceilingHeightMm,
      openings: built.openings,
      meshObjText: built.meshObjText,
    });
    const srcLabel =
      built.source === 'corners'
        ? 'esquinas 6DoF'
        : built.source === 'voxels'
          ? `Auto-VR Rust (${built.voxelCount} vóx)`
          : 'planos verticales';
    const opLabel = built.openings.length > 0 ? ` · ${built.openings.length} abertura(s)` : '';
    setStatusMsg(
      `Plano ARCore creado (${entry.areaM2} m² · ${srcLabel}${opLabel}${built.meshObjText ? ' + malla 3D .OBJ' : ''}).`
    );
  };

  const activeSaved = useMemo(
    () => savedCaptures.find((c) => c.id === activeSavedId) ?? savedCaptures[0] ?? null,
    [savedCaptures, activeSavedId]
  );

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
      detectorRef.current?.dispose();
      detectorRef.current = null;
    };
  }, [stopCamera]);

  useEffect(() => {
    if (mode === 'idle') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [mode]);

  useEffect(() => {
    if (mode !== 'live') return;
    let receivedAny = false;
    const onOrientation = (e: DeviceOrientationEvent) => {
      if (typeof e.alpha === 'number' && Number.isFinite(e.alpha)) {
        receivedAny = true;
        if (!gyroActiveRef.current) {
          gyroActiveRef.current = true;
          setGyroActive(true);
        }
        poseRef.current.yawDeg = normalizeDeg360(360 - e.alpha);
      }
      if (typeof e.beta === 'number' && Number.isFinite(e.beta)) {
        receivedAny = true;
        poseRef.current.betaDeg = e.beta;
        poseRef.current.pitchDownDeg = Math.max(-25, Math.min(72, 90 - e.beta));
      }
    };
    window.addEventListener('deviceorientation', onOrientation);
    const fallbackTimer = window.setTimeout(() => {
      if (!receivedAny) {
        gyroActiveRef.current = false;
        setGyroActive(false);
      }
    }, 1200);
    return () => {
      window.removeEventListener('deviceorientation', onOrientation);
      window.clearTimeout(fallbackTimer);
    };
  }, [mode]);

  // Bucle 60fps enfocado 100% en PAREDES (línea cielo-pared detrás de muebles + piso-pared despejado)
  useEffect(() => {
    if (mode !== 'live') return;
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (!trackerRef.current) trackerRef.current = new VisualRoomTracker();
    if (!mapperRef.current) mapperRef.current = new LiveRoomMapper();
    if (!detectorRef.current) detectorRef.current = new SemanticFurnitureDetector();

    trackerRef.current.reset();
    featuresRef.current = [];
    columnsRef.current = [];
    detectionsRef.current = [];
    lastCvAtRef.current = 0;
    lastAiAtRef.current = 0;
    lastNeuralAtRef.current = 0;
    neuralColsAtRef.current = 0;
    setCenterDepthM(null);

    setAiStatus('loading');
    detectorRef.current.init().then((st) => {
      setAiStatus(st);
    });

    const neuralClient = new NeuralDepthClient();
    neuralClientRef.current = neuralClient;
    let liveActive = true;
    void neuralClient.init((st) => {
      if (liveActive) setNeuralStatus(st);
    });

    const resizeCanvas = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
    };
    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);

    let rafId = 0;

    const renderFrame = (now: number) => {
      rafId = window.requestAnimationFrame(renderFrame);
      const video = videoRef.current;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const screenW = canvas.width / dpr;
      const screenH = canvas.height / dpr;

      // 1) Inferencia IA para ENMASCARAR muebles y ver la pared detrás (~5-6 Hz)
      if (
        video &&
        video.readyState >= 2 &&
        detectorRef.current &&
        detectorRef.current.getStatus() === 'ready' &&
        now - lastAiAtRef.current >= 180
      ) {
        lastAiAtRef.current = now;
        detectionsRef.current = detectorRef.current.detect(video, now);
      }

      // 2) Flujo óptico + detección dual cielo-pared / piso-pared (~15 Hz)
      if (
        video &&
        video.readyState >= 2 &&
        trackerRef.current &&
        mapperRef.current &&
        now - lastCvAtRef.current >= 66
      ) {
        lastCvAtRef.current = now;
        const { features, flow } = trackerRef.current.processFrame(video, 40);
        featuresRef.current = features;

        if (!gyroActiveRef.current && flow.confidence > 0.08 && !dragRef.current?.active) {
          poseRef.current.yawDeg = normalizeDeg360(poseRef.current.yawDeg + flow.deltaYawDeg);
          poseRef.current.pitchDownDeg = Math.max(
            -25,
            Math.min(72, poseRef.current.pitchDownDeg + flow.deltaPitchDeg)
          );
        }

        const rgba = trackerRef.current.getLastRgba();
        if (rgba) {
          const poseArg = {
            yawDeg: poseRef.current.yawDeg,
            pitchDownDeg: poseRef.current.pitchDownDeg,
            ceilingHeightMm: ceilingHeightRef.current,
          };

          // 2b) Profundidad métrica neuronal real (Depth Anything V2 WebGPU/WASM en Worker)
          const nc = neuralClientRef.current;
          const neuralMinInterval = nc?.getStatus().backend === 'webgpu' ? 160 : 500;
          if (
            nc &&
            nc.getStatus().state === 'ready' &&
            !nc.isBusy() &&
            now - lastNeuralAtRef.current >= neuralMinInterval
          ) {
            lastNeuralAtRef.current = now;
            const framePose = { ...poseArg };
            const frameDetections = detectionsRef.current;
            const frameCamMm = cameraHeightCmRef.current * 10;
            void nc
              .estimateFromRgba(rgba, trackerRef.current.width, trackerRef.current.height)
              .then((depthMap) => {
                if (!liveActive || !depthMap || !mapperRef.current) return;
                const dM = getCenterDepthMeters(depthMap);
                if (dM !== null) setCenterDepthM(dM);
                const rawCols = extractWallColumnsFromDepthMap(
                  depthMap,
                  frameDetections,
                  frameCamMm,
                  framePose,
                  24
                );
                const cols = filterFlyingPixels(rawCols, 650);
                if (cols.length >= 4) {
                  neuralColsAtRef.current = performance.now();
                  columnsRef.current = cols;
                  mapperRef.current.ingestFrame(cols, frameDetections, frameCamMm, framePose, performance.now());
                }
              });
          }

          // Fallback geométrico liviano solo mientras descarga la IA neuronal o si no está disponible
          if (now - neuralColsAtRef.current > 1800) {
            const cols = analyzeFloorWallProfile(
              rgba,
              trackerRef.current.width,
              trackerRef.current.height,
              detectionsRef.current,
              cameraHeightCmRef.current * 10,
              poseArg,
              24
            );
            columnsRef.current = cols;
            mapperRef.current.ingestFrame(
              cols,
              detectionsRef.current,
              cameraHeightCmRef.current * 10,
              poseArg,
              now
            );
          }
        }
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, screenW, screenH);

      const layersOn = showAiLayersRef.current;
      const cols = columnsRef.current;
      const boxes = detectionsRef.current;
      const mapper = mapperRef.current;

      // 3) Línea de CIELO-PARED detectada (funciona incluso detrás de muebles)
      if (layersOn && cols.length >= 2) {
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.92)';
        ctx.beginPath();
        let ceilStarted = false;
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          if (typeof c.ceilingNy === 'number') {
            const x = c.nx * screenW;
            const y = c.ceilingNy * screenH;
            if (!ceilStarted) {
              ctx.moveTo(x, y);
              ceilStarted = true;
            } else {
              ctx.lineTo(x, y);
            }
          } else {
            ceilStarted = false;
          }
        }
        ctx.stroke();

        // Pequeñas bajadas cyan indicando pared detectada (sólida = detrás de mueble)
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          const x = c.nx * screenW;
          if (typeof c.ceilingNy === 'number') {
            const cy = c.ceilingNy * screenH;
            ctx.fillStyle = c.kind === 'wall_behind_furniture' ? '#ffffff' : '#38bdf8';
            ctx.beginPath();
            ctx.arc(x, cy, c.kind === 'wall_behind_furniture' ? 3 : 2.3, 0, Math.PI * 2);
            ctx.fill();

            ctx.strokeStyle =
              c.kind === 'wall_behind_furniture'
                ? 'rgba(255, 255, 255, 0.45)'
                : 'rgba(56, 189, 248, 0.45)';
            ctx.lineWidth = 1.1;
            ctx.beginPath();
            ctx.moveTo(x, cy);
            ctx.lineTo(x, Math.min(screenH, cy + 26));
            ctx.stroke();
          }
        }

        // Línea de PISO-PARED despejada (verde esmeralda sutil)
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.8)';
        ctx.beginPath();
        let floorStarted = false;
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          if (c.kind === 'wall' && (c.source === 'floor' || c.source === 'both')) {
            const x = c.nx * screenW;
            const y = c.boundaryNy * screenH;
            if (!floorStarted) {
              ctx.moveTo(x, y);
              floorStarted = true;
            } else {
              ctx.lineTo(x, y);
            }
          } else {
            floorStarted = false;
          }
        }
        ctx.stroke();
      }

      // 4) Puntos de tracking sutiles
      if (layersOn) {
        const feats = featuresRef.current;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.32)';
        for (let i = 0; i < feats.length; i++) {
          const f = feats[i];
          ctx.beginPath();
          ctx.arc(f.nx * screenW, f.ny * screenH, 1.3, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 5) Wireframe 3D ortogonal de PAREDES proyectado en tiempo real
      if (mapper) {
        const snap = mapper.buildSnapshot(50);
        const poly = snap.autoPolygonWorld;
        if (poly.length >= 3) {
          const pose: CameraPose = {
            camXMm: 0,
            camYMm: 0,
            camZMm: cameraHeightCmRef.current * 10,
            yawDeg: poseRef.current.yawDeg,
            pitchDownDeg: poseRef.current.pitchDownDeg,
          };
          const ceilMm = ceilingHeightRef.current;
          const floorProj = poly.map((p) =>
            projectWorldPointToScreen({ x: p.x, y: p.y, z: 0 }, pose, screenW, screenH)
          );
          const ceilProj = poly.map((p) =>
            projectWorldPointToScreen({ x: p.x, y: p.y, z: ceilMm }, pose, screenW, screenH)
          );

          ctx.lineWidth = 2.6;
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)';
          ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';

          for (let i = 0; i < poly.length; i++) {
            const j = (i + 1) % poly.length;
            const pA = floorProj[i];
            const pB = floorProj[j];
            if (pA.visible && pB.visible) {
              ctx.beginPath();
              ctx.moveTo(pA.x, pA.y);
              ctx.lineTo(pB.x, pB.y);
              ctx.stroke();

              const segM =
                Math.hypot(poly[j].x - poly[i].x, poly[j].y - poly[i].y) / 1000;
              if (segM >= 0.4) {
                const mx = (pA.x + pB.x) / 2;
                const my = (pA.y + pB.y) / 2;
                const label = `${segM.toFixed(2)} m`;
                const tw = ctx.measureText(label).width + 12;
                ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
                ctx.fillRect(mx - tw / 2, my - 9, tw, 18);
                ctx.fillStyle = '#f8fafc';
                ctx.fillText(label, mx, my);
              }
            }
            if (floorProj[i].visible && ceilProj[i].visible) {
              ctx.save();
              ctx.lineWidth = 1.4;
              ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
              ctx.setLineDash([4, 4]);
              ctx.beginPath();
              ctx.moveTo(floorProj[i].x, floorProj[i].y);
              ctx.lineTo(ceilProj[i].x, ceilProj[i].y);
              ctx.stroke();
              ctx.restore();
            }
            if (ceilProj[i].visible && ceilProj[j].visible) {
              ctx.save();
              ctx.lineWidth = 1.4;
              ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
              ctx.beginPath();
              ctx.moveTo(ceilProj[i].x, ceilProj[i].y);
              ctx.lineTo(ceilProj[j].x, ceilProj[j].y);
              ctx.stroke();
              ctx.restore();
            }
          }
        }
      }

      // 6) Máscara sutil de muebles IGNORADOS (confirma visualmente que se lee la pared detrás)
      if (layersOn && boxes.length > 0) {
        ctx.save();
        ctx.font = '600 10px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.setLineDash([5, 5]);
        ctx.lineWidth = 1.4;

        for (let i = 0; i < boxes.length; i++) {
          const b = boxes[i];
          const x = b.nx * screenW;
          const y = b.ny * screenH;
          const w = b.nw * screenW;
          const h = b.nh * screenH;

          ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
          ctx.strokeRect(x, y, w, h);

          const tag = `Ignorado: ${b.labelEs}`;
          const tw = ctx.measureText(tag).width + 10;
          const pillY = y >= 22 ? y - 18 : y + 4;
          ctx.fillStyle = 'rgba(12, 12, 14, 0.7)';
          ctx.fillRect(x, pillY, tw, 15);
          ctx.fillStyle = 'rgba(203, 213, 225, 0.9)';
          ctx.fillText(tag, x + 5, pillY + 7.5);
        }
        ctx.restore();
      }

      // 7) Retícula minimalista central
      const cx = screenW / 2;
      const cy = screenH / 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(cx, cy, 16, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(cx, cy, 2, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    };

    rafId = window.requestAnimationFrame(renderFrame);

    const hudTimer = window.setInterval(() => {
      if (mapperRef.current) {
        const snap = mapperRef.current.buildSnapshot(50);
        setHudSnapshot(snap);
        setManualCount(mapperRef.current.getManualCorners().length);
      }
      setHudHeadingDeg(Math.round(poseRef.current.yawDeg));
    }, 250);

    return () => {
      liveActive = false;
      window.cancelAnimationFrame(rafId);
      window.clearInterval(hudTimer);
      window.removeEventListener('resize', resizeCanvas);
      neuralClientRef.current?.dispose();
      neuralClientRef.current = null;
      setNeuralStatus({ state: 'idle', progressPct: 0 });
      setCenterDepthM(null);
    };
  }, [mode]);

  const captureThumbnail = (): string | undefined => {
    const vid = videoRef.current;
    if (!vid || vid.videoWidth === 0 || vid.videoHeight === 0) return undefined;
    try {
      const c = document.createElement('canvas');
      c.width = 240;
      c.height = 135;
      const ctx = c.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(vid, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.65);
    } catch {
      return undefined;
    }
  };

  const resetPoseAndMap = () => {
    poseRef.current = { yawDeg: 0, pitchDownDeg: 10, betaDeg: 80 };
    mapperRef.current?.reset();
    detectionsRef.current = [];
    columnsRef.current = [];
    setHudSnapshot(EMPTY_SNAPSHOT);
    setManualCount(0);
    setShowControls(false);
  };

  const handleStartLiveMapping = async () => {
    if (!isMobileCamera) {
      setStatusMsg(
        'El escaneo con cámara e IA de profundidad real está disponible solo en celular (Android / iOS). En PC usa Dibujo a Mano o sube un video.'
      );
      return;
    }
    setStatusMsg('Activando cámara para mapear paredes...');
    await requestOrientationPermissionIfNeeded();
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatusMsg('Tu navegador no permite acceso a la cámara. Usa medidas manuales o WebXR AR.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      streamRef.current = stream;
      setSpaceName(`Espacio ${savedCaptures.length + 1}`);
      resetPoseAndMap();
      setMode('live');

      requestAnimationFrame(() => {
        if (videoRef.current && streamRef.current) {
          videoRef.current.srcObject = streamRef.current;
          videoRef.current.play().catch(() => {});
        }
      });

      setStatusMsg(null);
    } catch (err) {
      stopCamera();
      setMode('idle');
      const msg = err instanceof Error ? err.message : 'Permiso de cámara denegado.';
      setStatusMsg(`No se pudo abrir la cámara: ${msg}.`);
    }
  };

  const handlePinManualCorner = () => {
    if (!mapperRef.current) return;
    const distMm = estimateFloorDistanceMm(
      cameraHeightCmRef.current * 10,
      Math.max(6, Math.min(82, poseRef.current.pitchDownDeg))
    );
    const heading = Math.round(poseRef.current.yawDeg);
    const idx = mapperRef.current.getManualCorners().length + 1;
    const corner: CapturedCorner = {
      id: `pin-${Date.now()}-${idx}`,
      label: `P${idx}`,
      pointMm: projectCornerPointMm(distMm, heading),
      distanceMm: distMm,
      headingDeg: heading,
      tiltDownDeg: Math.round(poseRef.current.pitchDownDeg),
    };
    mapperRef.current.addManualCorner(corner);
    setManualCount(idx);
  };

  const handleMeasureCeiling = () => {
    const tiltUpDeg = gyroActiveRef.current ? Math.max(8, poseRef.current.betaDeg - 90) : 32;
    const distMm = estimateFloorDistanceMm(
      cameraHeightCmRef.current * 10,
      Math.max(6, Math.min(82, poseRef.current.pitchDownDeg))
    );
    const estimated = estimateCeilingHeightMm(cameraHeightCmRef.current * 10, distMm, tiltUpDeg);
    setCeilingHeightMm(estimated);
  };

  const handleOpenCalibration = () => {
    if (!mapperRef.current) return;
    const snap = mapperRef.current.buildSnapshot(50);
    if (!snap.isReadyToBuild) return;

    const thumb = captureThumbnail();
    stopCamera();

    const pts = snap.autoPolygonNormalized;
    const estWall1M = Math.max(0.5, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) / 1000);
    const estWall2M =
      pts.length >= 3
        ? Math.max(0.5, Math.hypot(pts[2].x - pts[1].x, pts[2].y - pts[1].y) / 1000)
        : 3.0;

    setCalibSnapshot(snap);
    setCalibThumb(thumb);
    setCalibWall1M(estWall1M.toFixed(2));
    setCalibWall2M(estWall2M.toFixed(2));
    setMode('calibrate');
  };

  const handleConfirmBuild3D = async () => {
    if (!calibSnapshot) return;
    const w1M = Number(calibWall1M.replace(',', '.'));
    const w2M = Number(calibWall2M.replace(',', '.'));

    let finalVertices: Point2D[];
    if (
      calibSnapshot.shapeKind === 'rect' &&
      calibSnapshot.autoPolygonNormalized.length === 4 &&
      Number.isFinite(w1M) &&
      w1M >= 0.5 &&
      Number.isFinite(w2M) &&
      w2M >= 0.5
    ) {
      finalVertices = scaleRectRoomDimensions(
        calibSnapshot.autoPolygonNormalized,
        w1M * 1000,
        w2M * 1000
      );
    } else if (Number.isFinite(w1M) && w1M >= 0.4) {
      finalVertices = scaleVerticesByReferenceWall(
        calibSnapshot.autoPolygonNormalized,
        0,
        w1M * 1000
      ).vertices;
    } else {
      finalVertices = calibSnapshot.autoPolygonNormalized;
    }

    const areaM2 = computeFloorAreaM2(finalVertices);
    const entry: RecordedSpaceCapture = {
      id: `map-${Date.now()}`,
      name: spaceName.trim() || 'Espacio mapeado',
      createdAt: Date.now(),
      durationSec: 0,
      mimeType: 'application/json',
      keyframes: calibThumb
        ? [
            {
              id: `thumb-${Date.now()}`,
              label: 'Vista',
              pointMm: { x: 0, y: 0 },
              distanceMm: 0,
              headingDeg: 0,
              tiltDownDeg: 0,
              thumbnailDataUrl: calibThumb,
            },
          ]
        : [],
      vertices: finalVertices,
      ceilingHeightMm,
      areaM2,
    };

    try {
      await saveRecordedCapture(entry);
      const updated = await listRecordedCaptures();
      setSavedCaptures(updated);
      setActiveSavedId(entry.id);
    } catch {
      setSavedCaptures((prev) => [entry, ...prev]);
      setActiveSavedId(entry.id);
    }

    setCalibSnapshot(null);
    setMode('idle');

    // Solo paredes limpias al 3D (cero cajas automáticas de muebles)
    onApplyCapturedRoom({
      name: entry.name,
      vertices: entry.vertices,
      ceilingHeightMm: entry.ceilingHeightMm,
    });
  };

  const handleCancel = () => {
    stopCamera();
    setCalibSnapshot(null);
    setMode('idle');
    setStatusMsg(null);
  };

  const handleDeleteSaved = async (id: string) => {
    await deleteRecordedCapture(id);
    const remaining = await listRecordedCaptures();
    setSavedCaptures(remaining);
    if (activeSavedId === id) {
      setActiveSavedId(remaining[0]?.id ?? null);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    dragRef.current = { active: true, x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current?.active || gyroActiveRef.current) return;
    const dx = e.clientX - dragRef.current.x;
    const dy = e.clientY - dragRef.current.y;
    dragRef.current.x = e.clientX;
    dragRef.current.y = e.clientY;
    poseRef.current.yawDeg = normalizeDeg360(poseRef.current.yawDeg + dx * 0.25);
    poseRef.current.pitchDownDeg = Math.max(
      -25,
      Math.min(72, poseRef.current.pitchDownDeg + dy * 0.18)
    );
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  // Radar 104×104 enfocado 100% en paredes limpias (sin nube de puntos de muebles)
  const radarData = useMemo(() => {
    const size = 104;
    const cx = size / 2;
    const cy = size / 2;
    const maxR = 38;
    const allPts = [...hudSnapshot.wallPointsWorld, ...hudSnapshot.autoPolygonWorld];
    const maxDistMm = Math.max(3200, ...allPts.map((p) => Math.hypot(p.x, p.y)));
    const scale = maxR / maxDistMm;

    const polyPts = hudSnapshot.autoPolygonWorld.map((p) => ({
      x: cx + p.x * scale,
      y: cy + p.y * scale,
    }));
    const rawDots = hudSnapshot.wallPointsWorld.map((p) => ({
      x: cx + p.x * scale,
      y: cy + p.y * scale,
    }));

    const a1 = ((hudHeadingDeg - 28) * Math.PI) / 180;
    const a2 = ((hudHeadingDeg + 28) * Math.PI) / 180;
    const wedge = `M ${cx} ${cy} L ${cx + Math.cos(a1) * 40} ${
      cy + Math.sin(a1) * 40
    } A 40 40 0 0 1 ${cx + Math.cos(a2) * 40} ${cy + Math.sin(a2) * 40} Z`;

    return { size, cx, cy, polyPts, rawDots, wedge };
  }, [hudSnapshot, hudHeadingDeg]);

  const aiBadgeText =
    neuralStatus.state === 'ready'
      ? `IA ${neuralStatus.backend === 'webgpu' ? 'WebGPU' : 'WASM'}${neuralStatus.isMetric ? ' Métrica' : ''}${
          centerDepthM !== null ? ` · ${centerDepthM.toFixed(2).replace('.', ',')} m` : ''
        }`
      : neuralStatus.state === 'loading'
        ? `IA Profundidad ${neuralStatus.progressPct}%`
        : aiStatus === 'ready'
          ? 'IA: Solo paredes'
          : aiStatus === 'loading'
            ? 'Cargando IA...'
            : 'Modo Cielo + Piso';

  // Preview de calibración limpio con etiquetas M1..Mn en cada muro
  const calibPreviewData = useMemo(() => {
    if (!calibSnapshot || calibSnapshot.autoPolygonNormalized.length < 3) return null;
    const isRect = calibSnapshot.shapeKind === 'rect' && calibSnapshot.autoPolygonNormalized.length === 4;
    const w1M = Number(calibWall1M.replace(',', '.'));
    const w2M = Number(calibWall2M.replace(',', '.'));

    let pts = calibSnapshot.autoPolygonNormalized;
    if (isRect && Number.isFinite(w1M) && w1M >= 0.5 && Number.isFinite(w2M) && w2M >= 0.5) {
      pts = scaleRectRoomDimensions(pts, w1M * 1000, w2M * 1000);
    }

    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const maxX = Math.max(...xs);
    const maxY = Math.max(...ys);
    const w = Math.max(500, maxX - minX);
    const h = Math.max(500, maxY - minY);
    const pad = Math.max(480, Math.max(w, h) * 0.2);

    const wallLabels = pts.map((a, i) => {
      const b = pts[(i + 1) % pts.length];
      const lenM = Math.hypot(b.x - a.x, b.y - a.y) / 1000;
      return {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        text: `M${i + 1}: ${lenM.toFixed(2)}m`,
      };
    });

    return {
      vb: `${minX - pad} ${minY - pad} ${w + pad * 2} ${h + pad * 2}`,
      pts,
      wallLabels,
      strokeW: Math.max(35, Math.max(w, h) * 0.018),
      fontSize: Math.max(120, Math.max(w, h) * 0.06),
    };
  }, [calibSnapshot, calibWall1M, calibWall2M]);

  return (
    <div className="recorder-hero">
      {mode === 'idle' && (
        <div className="card scanner-idle-card">
          <div className="card-header">
            <ScanLine size={20} />
            <div>
              <h2 className="panel-title">Elige cómo mapear tu espacio</h2>
              <span className="muted-text">
                3 modos limpios que soportan habitaciones rectas, en L, en U, nichos y pilares fijos.
              </span>
            </div>
          </div>

          <div className="map-modes-grid">
            <button
              type="button"
              disabled={!isMobileCamera}
              className={`map-mode-card ${isMobileCamera ? 'primary' : 'disabled-mode'}`}
              onClick={() => {
                if (!isMobileCamera) return;
                if (nativeAR?.available) {
                  void handleStartNativeARCore();
                } else {
                  void handleStartLiveMapping();
                }
              }}
            >
              <div className="map-mode-icon">
                {nativeAR?.available ? <Camera size={22} /> : <ScanLine size={22} />}
              </div>
              <div className="map-mode-copy">
                <strong>
                  Espacio de Puntos 3D{' '}
                  {!isMobileCamera && <span className="mobile-only-badge">📱 Solo celular</span>}
                </strong>
                <span>
                  {!isMobileCamera
                    ? 'Escaneo con cámara e IA de profundidad 3D disponible solo en celular (Android / iOS).'
                    : nativeAR?.available
                      ? 'Auto-VR + IA neuronal offline (ARCore + Depth Anything V2 + Rust 3D).'
                      : 'Cámara + IA de profundidad métrica real (Depth Anything V2 WebGPU/WASM) + giroscopio.'}
                </span>
              </div>
            </button>

            <button
              type="button"
              className={`map-mode-card ${!isMobileCamera ? 'primary' : ''}`}
              onClick={() => setMode('draw')}
            >
              <div className="map-mode-icon">
                <Pencil size={22} />
              </div>
              <div className="map-mode-copy">
                <strong>Dibujo a Mano</strong>
                <span>
                  Dibuja cualquier forma (L, U, nichos). Endereza, une esquinas y agrega pilares/muebles fijos.
                </span>
              </div>
            </button>

            <button
              type="button"
              className="map-mode-card"
              onClick={() => setMode('video3d')}
            >
              <div className="map-mode-icon">
                <Film size={22} />
              </div>
              <div className="map-mode-copy">
                <strong>Video a 3D (Local)</strong>
                <span>
                  Sube un video recorrido: consenso 2+ vistas, nube 3D .OBJ y rangos de confianza reales.
                </span>
              </div>
            </button>
          </div>

          {!nativeAR?.available && (
            <p className="scanner-status-note">
              ¿Android? Para <strong>Espacio de Puntos 3D con Auto-VR + IA offline</strong>, instala el APK en{' '}
              <strong>Releases v0.13.0</strong>.
            </p>
          )}
          {statusMsg && <p className="scanner-status-note">{statusMsg}</p>}
        </div>
      )}

      {mode === 'draw' && (
        <Suspense fallback={<div className="panel-skeleton">Cargando herramienta de dibujo...</div>}>
          <FreehandRoomSketcher
            initialCeilingHeightMm={ceilingHeightMm}
            onRegisterHistory={onRegisterHistory}
            measureUnit={measureUnit}
            onChangeMeasureUnit={onChangeMeasureUnit}
            onCancel={() => setMode('idle')}
            onApply={(payload) => {
              setMode('idle');
              onApplyCapturedRoom(payload);
            }}
          />
        </Suspense>
      )}

      {mode === 'video3d' && (
        <Suspense fallback={<div className="panel-skeleton">Cargando Video a 3D...</div>}>
          <VideoTo3DStudio
            initialCeilingHeightMm={ceilingHeightMm}
            onCancel={() => setMode('idle')}
            onApply={(payload) => {
              setMode('idle');
              onApplyCapturedRoom(payload);
            }}
          />
        </Suspense>
      )}

      {mode === 'live' && (
        <div className="measure-fullscreen-overlay" role="dialog" aria-label="Mapeo de paredes en vivo">
          <video
            ref={videoRef}
            className="measure-fullscreen-video"
            playsInline
            muted
            autoPlay
          />

          <canvas
            ref={overlayCanvasRef}
            className="measure-fullscreen-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          />

          <div className="measure-top-bar">
            <div className="measure-top-left">
              <div className="measure-pill-row">
                <span className={`ai-status-pill ${aiStatus}`}>{aiBadgeText}</span>
                <span className="measure-pill mono">{hudSnapshot.coveragePct}% 360°</span>
                <span className="measure-pill mono">
                  {hudSnapshot.autoPolygonNormalized.length} muros
                  {hudSnapshot.behindFurnitureCount > 0 ? ' · tras mueble ✓' : ''}
                </span>
              </div>
              <div className="measure-hint-pill">{hudSnapshot.statusHint}</div>
            </div>

            <div className="measure-top-right">
              <svg
                className="measure-radar large"
                viewBox={`0 0 ${radarData.size} ${radarData.size}`}
                aria-label="Radar de paredes 360 grados"
              >
                <circle
                  cx={radarData.cx}
                  cy={radarData.cy}
                  r={45}
                  fill="rgba(0,0,0,0.72)"
                  stroke="rgba(255,255,255,0.16)"
                  strokeWidth={1}
                />
                {hudSnapshot.coveredSectors.map((covered, idx) => {
                  const a1 = ((idx * 30 - 14) * Math.PI) / 180;
                  const a2 = ((idx * 30 + 14) * Math.PI) / 180;
                  const r = 47;
                  return (
                    <path
                      key={idx}
                      d={`M ${radarData.cx + Math.cos(a1) * r} ${
                        radarData.cy + Math.sin(a1) * r
                      } A ${r} ${r} 0 0 1 ${radarData.cx + Math.cos(a2) * r} ${
                        radarData.cy + Math.sin(a2) * r
                      }`}
                      fill="none"
                      stroke={covered ? '#22c55e' : 'rgba(255,255,255,0.16)'}
                      strokeWidth={3}
                      strokeLinecap="round"
                    />
                  );
                })}
                <path d={radarData.wedge} fill="rgba(255,255,255,0.14)" />
                {radarData.rawDots.map((d, i) => (
                  <circle key={`w-${i}`} cx={d.x} cy={d.y} r={1.3} fill="rgba(56,189,248,0.65)" />
                ))}
                {radarData.polyPts.length >= 3 && (
                  <polygon
                    points={radarData.polyPts.map((p) => `${p.x},${p.y}`).join(' ')}
                    fill="rgba(56, 189, 248, 0.14)"
                    stroke="#ffffff"
                    strokeWidth={2}
                    strokeLinejoin="round"
                  />
                )}
                <circle cx={radarData.cx} cy={radarData.cy} r={2.2} fill="#ffffff" />
              </svg>

              <button
                type="button"
                className="measure-icon-btn"
                onClick={handleCancel}
                aria-label="Cerrar mapeo"
              >
                <X size={20} />
              </button>
            </div>
          </div>

          <div className="measure-bottom-dock">
            {showControls && (
              <div className="measure-controls-popover">
                <label className="field">
                  <span>Nombre del espacio</span>
                  <input
                    type="text"
                    value={spaceName}
                    onChange={(e) => setSpaceName(e.target.value)}
                    placeholder="Ej: Pieza"
                  />
                </label>
                <div className="grid-2">
                  <label className="field">
                    <span>Altura cámara (cm)</span>
                    <input
                      type="number"
                      min={60}
                      max={220}
                      step={5}
                      value={cameraHeightCm}
                      onChange={(e) =>
                        setCameraHeightCm(Math.max(60, Number(e.target.value) || 150))
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="measure-popover-btn"
                    style={{ alignSelf: 'end', height: '38px' }}
                    onClick={handleMeasureCeiling}
                  >
                    Cielo: {(ceilingHeightMm / 1000).toFixed(2)} m
                  </button>
                </div>
                <button
                  type="button"
                  className="measure-popover-btn"
                  onClick={() => setShowAiLayers((v) => !v)}
                >
                  {showAiLayers ? <Eye size={13} /> : <EyeOff size={13} />} Líneas de pared y
                  máscara IA: {showAiLayers ? 'ON' : 'OFF'}
                </button>
                {!gyroActive && (
                  <p className="muted-text">
                    Sin giroscopio: arrastra sobre la pantalla para girar o usa el flujo óptico.
                  </p>
                )}
              </div>
            )}

            <div className="measure-action-row">
              <button
                type="button"
                className={`measure-round-btn ${showControls ? 'active' : ''}`}
                onClick={() => setShowControls((v) => !v)}
                aria-label="Ajustes del escáner"
              >
                <Settings2 size={19} />
              </button>

              <button
                type="button"
                className="measure-round-btn"
                onClick={resetPoseAndMap}
                title="Reiniciar mapa"
                aria-label="Reiniciar mapa"
              >
                <RotateCcw size={18} />
              </button>

              <button
                type="button"
                className="measure-round-btn"
                onClick={handlePinManualCorner}
                title="Fijar esquina manual opcional"
                aria-label="Fijar esquina manual"
              >
                <Plus size={20} />
              </button>

              {manualCount > 0 && (
                <button
                  type="button"
                  className="measure-round-btn"
                  onClick={() => {
                    mapperRef.current?.undoManualCorner();
                    setManualCount(mapperRef.current?.getManualCorners().length ?? 0);
                  }}
                  aria-label="Deshacer esquina manual"
                >
                  <Undo2 size={18} />
                </button>
              )}

              <button
                type="button"
                className={`measure-finish-btn wide ${hudSnapshot.isReadyToBuild ? 'ready' : ''}`}
                disabled={!hudSnapshot.isReadyToBuild}
                onClick={handleOpenCalibration}
              >
                {hudSnapshot.isReadyToBuild ? 'Construir plano 3D' : 'Escaneando...'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal limpio de confirmación de paredes (sin cajas de muebles) */}
      {mode === 'calibrate' && calibSnapshot && (
        <div className="calib-backdrop" role="dialog" aria-label="Confirmar plano de paredes">
          <div className="card calib-card">
            <div className="card-header between">
              <h3 className="panel-title">Confirmar plano de paredes</h3>
              <button
                type="button"
                className="measure-icon-btn small"
                onClick={handleCancel}
                aria-label="Cancelar"
              >
                <X size={16} />
              </button>
            </div>

            {calibPreviewData && (
              <svg viewBox={calibPreviewData.vb} className="calib-preview-svg">
                <polygon
                  points={calibPreviewData.pts.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="rgba(56, 189, 248, 0.14)"
                  stroke="#38bdf8"
                  strokeWidth={calibPreviewData.strokeW}
                  strokeLinejoin="round"
                />
                <line
                  x1={calibPreviewData.pts[0].x}
                  y1={calibPreviewData.pts[0].y}
                  x2={calibPreviewData.pts[1].x}
                  y2={calibPreviewData.pts[1].y}
                  stroke="#22c55e"
                  strokeWidth={calibPreviewData.strokeW * 1.4}
                  strokeLinecap="round"
                />
                {calibPreviewData.wallLabels.map((wl, i) => (
                  <text
                    key={i}
                    x={wl.x}
                    y={wl.y}
                    fill="#f8fafc"
                    fontSize={calibPreviewData.fontSize}
                    fontWeight="700"
                    textAnchor="middle"
                    dominantBaseline="central"
                  >
                    {wl.text}
                  </text>
                ))}
              </svg>
            )}

            <label className="field">
              <span>Nombre del espacio</span>
              <input
                type="text"
                value={spaceName}
                onChange={(e) => setSpaceName(e.target.value)}
              />
            </label>

            {calibSnapshot.shapeKind === 'rect' ? (
              <div className="grid-3">
                <label className="field">
                  <span>Ancho M1 (m)</span>
                  <input
                    type="number"
                    min={0.5}
                    max={25}
                    step={0.05}
                    value={calibWall1M}
                    onChange={(e) => setCalibWall1M(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Largo M2 (m)</span>
                  <input
                    type="number"
                    min={0.5}
                    max={25}
                    step={0.05}
                    value={calibWall2M}
                    onChange={(e) => setCalibWall2M(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Cielo (m)</span>
                  <input
                    type="number"
                    min={1.8}
                    max={5}
                    step={0.05}
                    value={(ceilingHeightMm / 1000).toFixed(2)}
                    onChange={(e) =>
                      setCeilingHeightMm(Math.round((Number(e.target.value) || 2.4) * 1000))
                    }
                  />
                </label>
              </div>
            ) : (
              <div className="grid-2">
                <label className="field">
                  <span>Largo real Muro 1 verde (m)</span>
                  <input
                    type="number"
                    min={0.5}
                    max={25}
                    step={0.05}
                    value={calibWall1M}
                    onChange={(e) => setCalibWall1M(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Altura cielo (m)</span>
                  <input
                    type="number"
                    min={1.8}
                    max={5}
                    step={0.05}
                    value={(ceilingHeightMm / 1000).toFixed(2)}
                    onChange={(e) =>
                      setCeilingHeightMm(Math.round((Number(e.target.value) || 2.4) * 1000))
                    }
                  />
                </label>
              </div>
            )}

            <div className="grid-2">
              <button type="button" className="btn-secondary" onClick={handleStartLiveMapping}>
                Re-escanear
              </button>
              <button type="button" className="btn-finish-green" onClick={handleConfirmBuild3D}>
                Abrir plano en 3D
              </button>
            </div>
          </div>
        </div>
      )}

      {savedCaptures.length > 0 && mode === 'idle' && (
        <div className="card">
          <div className="card-header between">
            <strong>Espacios mapeados ({savedCaptures.length})</strong>
          </div>

          <div className="saved-captures-list">
            {savedCaptures.map((cap) => (
              <button
                key={cap.id}
                type="button"
                className={`model-item ${activeSaved?.id === cap.id ? 'active' : ''}`}
                onClick={() => setActiveSavedId(cap.id)}
              >
                <div>
                  <div className="model-item-title">{cap.name}</div>
                  <div className="model-item-sub">
                    {cap.vertices.length >= 3 ? `${cap.areaM2} m²` : 'Sin plano'} ·{' '}
                    {cap.vertices.length} muros
                  </div>
                </div>
                <CheckCircle2
                  size={15}
                  className={activeSaved?.id === cap.id ? 'accent-sky' : 'muted-text'}
                />
              </button>
            ))}
          </div>

          {activeSaved && (
            <div className="grid-2">
              <button
                type="button"
                className="btn-primary"
                disabled={activeSaved.vertices.length < 3}
                onClick={() =>
                  onApplyCapturedRoom({
                    name: activeSaved.name,
                    vertices: activeSaved.vertices,
                    ceilingHeightMm: activeSaved.ceilingHeightMm,
                  })
                }
              >
                Cargar al 3D
              </button>
              <button
                type="button"
                className="btn-secondary danger-outline"
                onClick={() => handleDeleteSaved(activeSaved.id)}
              >
                <Trash2 size={14} /> Borrar
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
