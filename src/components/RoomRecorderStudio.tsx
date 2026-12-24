import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Eye,
  EyeOff,
  Map as MapIcon,
  Plus,
  RotateCcw,
  ScanLine,
  Settings2,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import {
  deleteRecordedCapture,
  listRecordedCaptures,
  saveRecordedCapture,
} from '../core/captureStorage';
import {
  analyzeFloorWallProfile,
  LiveRoomMapper,
  mappedFurnitureToCustomModels,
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
import type { CustomModel, Point2D } from '../core/types';

interface RoomRecorderStudioProps {
  currentRoomName: string;
  currentCeilingHeightMm: number;
  xrSupported: boolean;
  onStartWebXR: () => void;
  onApplyCapturedRoom: (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
    detectedModels?: CustomModel[];
  }) => void;
}

type StudioMode = 'idle' | 'live' | 'calibrate';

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
  statusHint: 'Gira despacio mostrando la unión piso-pared',
  isReadyToBuild: false,
};

function normalizeDeg360(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function drawCornerBrackets(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string
): void {
  const len = Math.max(10, Math.min(22, Math.min(w, h) * 0.28));
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  // Superior izquierda
  ctx.moveTo(x, y + len);
  ctx.lineTo(x, y);
  ctx.lineTo(x + len, y);
  // Superior derecha
  ctx.moveTo(x + w - len, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + len);
  // Inferior izquierda
  ctx.moveTo(x, y + h - len);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x + len, y + h);
  // Inferior derecha
  ctx.moveTo(x + w - len, y + h);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w, y + h - len);
  ctx.stroke();
}

export function RoomRecorderStudio({
  currentRoomName,
  currentCeilingHeightMm,
  xrSupported,
  onStartWebXR,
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
  const [includeFurnitureIn3D, setIncludeFurnitureIn3D] = useState(true);
  const [aiStatus, setAiStatus] = useState<DetectorStatus>('idle');
  const [gyroActive, setGyroActive] = useState(false);
  const [hudHeadingDeg, setHudHeadingDeg] = useState(0);
  const [hudSnapshot, setHudSnapshot] = useState<LiveMapSnapshot>(EMPTY_SNAPSHOT);
  const [manualCount, setManualCount] = useState(0);

  // Calibración rápida de 1 muro antes de abrir el 3D
  const [calibSnapshot, setCalibSnapshot] = useState<LiveMapSnapshot | null>(null);
  const [calibWall1M, setCalibWall1M] = useState<string>('3.50');
  const [calibThumb, setCalibThumb] = useState<string | undefined>(undefined);

  const [savedCaptures, setSavedCaptures] = useState<RecordedSpaceCapture[]>([]);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Refs de alta frecuencia para 60fps sin re-renders de React por frame
  const trackerRef = useRef<VisualRoomTracker | null>(null);
  const detectorRef = useRef<SemanticFurnitureDetector | null>(null);
  const mapperRef = useRef<LiveRoomMapper | null>(null);
  const featuresRef = useRef<VisualFeature[]>([]);
  const columnsRef = useRef<WallColumnSample[]>([]);
  const detectionsRef = useRef<DetectedSemanticObject[]>([]);
  const lastCvAtRef = useRef<number>(0);
  const lastAiAtRef = useRef<number>(0);
  const gyroActiveRef = useRef<boolean>(false);
  const showAiLayersRef = useRef<boolean>(showAiLayers);
  const cameraHeightCmRef = useRef<number>(cameraHeightCm);
  const ceilingHeightRef = useRef<number>(ceilingHeightMm);
  const poseRef = useRef<{ yawDeg: number; pitchDownDeg: number; betaDeg: number }>({
    yawDeg: 0,
    pitchDownDeg: 28,
    betaDeg: 62,
  });
  const dragRef = useRef<{ active: boolean; x: number; y: number } | null>(null);

  showAiLayersRef.current = showAiLayers;
  cameraHeightCmRef.current = cameraHeightCm;
  ceilingHeightRef.current = ceilingHeightMm;

  // Cargar espacios mapeados guardados en IndexedDB
  useEffect(() => {
    let mounted = true;
    listRecordedCaptures().then((rows) => {
      if (!mounted) return;
      setSavedCaptures(rows);
      if (rows.length > 0) setActiveSavedId(rows[0].id);
    });
    return () => {
      mounted = false;
    };
  }, []);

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

  // Limpiar cámara y detector IA al desmontar
  useEffect(() => {
    return () => {
      stopCamera();
      detectorRef.current?.dispose();
      detectorRef.current = null;
    };
  }, [stopCamera]);

  // Bloquear scroll del documento mientras el mapeo o calibración está abierto
  useEffect(() => {
    if (mode === 'idle') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [mode]);

  // Escuchar giroscopio mientras mapeamos en vivo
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
        poseRef.current.pitchDownDeg = Math.max(6, Math.min(82, 90 - e.beta));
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

  // Bucle principal 60fps: análisis piso-pared + detección IA + overlay semántico en vivo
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

    // Inicializar Edge AI en segundo plano (dynamic import, nunca bloquea la cámara)
    setAiStatus('loading');
    detectorRef.current.init().then((st) => {
      setAiStatus(st);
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

      // 1) Inferencia IA muebles (EfficientDet-Lite0) ~5-6 Hz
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

      // 2) Flujo óptico + análisis geométrico piso vs pared ~15 Hz
      if (
        video &&
        video.readyState >= 2 &&
        trackerRef.current &&
        mapperRef.current &&
        now - lastCvAtRef.current >= 66
      ) {
        lastCvAtRef.current = now;
        const { features, flow } = trackerRef.current.processFrame(video, 44);
        featuresRef.current = features;

        if (!gyroActiveRef.current && flow.confidence > 0.08 && !dragRef.current?.active) {
          poseRef.current.yawDeg = normalizeDeg360(poseRef.current.yawDeg + flow.deltaYawDeg);
          poseRef.current.pitchDownDeg = Math.max(
            6,
            Math.min(78, poseRef.current.pitchDownDeg + flow.deltaPitchDeg)
          );
        }

        const rgba = trackerRef.current.getLastRgba();
        if (rgba) {
          const cols = analyzeFloorWallProfile(
            rgba,
            trackerRef.current.width,
            trackerRef.current.height,
            detectionsRef.current,
            cameraHeightCmRef.current * 10,
            { yawDeg: poseRef.current.yawDeg, pitchDownDeg: poseRef.current.pitchDownDeg },
            24
          );
          columnsRef.current = cols;
          mapperRef.current.ingestFrame(
            cols,
            detectionsRef.current,
            cameraHeightCmRef.current * 10,
            { yawDeg: poseRef.current.yawDeg, pitchDownDeg: poseRef.current.pitchDownDeg },
            now
          );
        }
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, screenW, screenH);

      const layersOn = showAiLayersRef.current;
      const cols = columnsRef.current;
      const boxes = detectionsRef.current;
      const mapper = mapperRef.current;

      // 3) Capa semántica: PISO (esmeralda translúcido) + frontera PISO-PARED
      if (layersOn && cols.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(0, screenH);
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          ctx.lineTo(c.nx * screenW, c.boundaryNy * screenH);
        }
        ctx.lineTo(screenW, screenH);
        ctx.closePath();
        ctx.fillStyle = 'rgba(16, 185, 129, 0.14)';
        ctx.fill();

        // Línea de zócalo / pared detectada + rayos verticales de análisis
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.9)';
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          const x = c.nx * screenW;
          const y = c.boundaryNy * screenH;
          if (c.kind === 'wall') {
            if (!started) {
              ctx.moveTo(x, y);
              started = true;
            } else {
              ctx.lineTo(x, y);
            }
          } else {
            started = false;
          }
        }
        ctx.stroke();

        // Pequeños marcadores verticales cyan en cada columna clasificada como pared
        ctx.lineWidth = 1.25;
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i];
          const x = c.nx * screenW;
          const y = c.boundaryNy * screenH;
          if (c.kind === 'wall') {
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
            ctx.beginPath();
            ctx.moveTo(x, Math.max(0, y - 34));
            ctx.lineTo(x, y);
            ctx.stroke();

            ctx.fillStyle = '#38bdf8';
            ctx.beginPath();
            ctx.arc(x, y, 2.5, 0, Math.PI * 2);
            ctx.fill();
          } else if (c.kind === 'furniture') {
            ctx.fillStyle = 'rgba(245, 158, 11, 0.7)';
            ctx.beginPath();
            ctx.arc(x, y, 2.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // 4) Puntos característicos suaves para feedback de tracking visual
      if (layersOn) {
        const feats = featuresRef.current;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
        for (let i = 0; i < feats.length; i++) {
          const f = feats[i];
          ctx.beginPath();
          ctx.arc(f.nx * screenW, f.ny * screenH, 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 5) Wireframe 3D proyectado del polígono de paredes construido automáticamente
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

          ctx.lineWidth = 2.4;
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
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
                ctx.beginPath();
                ctx.fillRect(mx - tw / 2, my - 9, tw, 18);
                ctx.fillStyle = '#f8fafc';
                ctx.fillText(label, mx, my);
              }
            }
            if (floorProj[i].visible && ceilProj[i].visible) {
              ctx.save();
              ctx.lineWidth = 1.25;
              ctx.strokeStyle = 'rgba(56, 189, 248, 0.5)';
              ctx.setLineDash([4, 4]);
              ctx.beginPath();
              ctx.moveTo(floorProj[i].x, floorProj[i].y);
              ctx.lineTo(ceilProj[i].x, ceilProj[i].y);
              ctx.stroke();
              ctx.restore();
            }
          }
        }
      }

      // 6) Capa semántica: MUEBLES (cajas ámbar estilo CAD + etiqueta "Excluido de muro")
      if (layersOn && boxes.length > 0) {
        ctx.font = '700 11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        for (let i = 0; i < boxes.length; i++) {
          const b = boxes[i];
          const x = b.nx * screenW;
          const y = b.ny * screenH;
          const w = b.nw * screenW;
          const h = b.nh * screenH;

          ctx.fillStyle = 'rgba(245, 158, 11, 0.14)';
          ctx.fillRect(x, y, w, h);
          drawCornerBrackets(ctx, x, y, w, h, '#f59e0b');

          const pct = Math.round(b.score * 100);
          const tag = `MUEBLE · ${b.labelEs} ${pct}%`;
          const tw = ctx.measureText(tag).width + 14;
          const pillY = y >= 26 ? y - 22 : y + 6;
          ctx.fillStyle = 'rgba(15, 15, 18, 0.88)';
          ctx.fillRect(x, pillY, tw, 18);
          ctx.fillStyle = '#fcd34d';
          ctx.fillText(tag, x + 7, pillY + 9);
        }
      }

      // 7) Retícula minimalista central
      const cx = screenW / 2;
      const cy = screenH / 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, cy, 18, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    };

    rafId = window.requestAnimationFrame(renderFrame);

    // Actualizar métricas HUD en React solo a 4 Hz (cero lag en renderLoop)
    const hudTimer = window.setInterval(() => {
      if (mapperRef.current) {
        const snap = mapperRef.current.buildSnapshot(50);
        setHudSnapshot(snap);
        setManualCount(mapperRef.current.getManualCorners().length);
      }
      setHudHeadingDeg(Math.round(poseRef.current.yawDeg));
    }, 250);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearInterval(hudTimer);
      window.removeEventListener('resize', resizeCanvas);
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
    poseRef.current = { yawDeg: 0, pitchDownDeg: 28, betaDeg: 62 };
    mapperRef.current?.reset();
    detectionsRef.current = [];
    columnsRef.current = [];
    setHudSnapshot(EMPTY_SNAPSHOT);
    setManualCount(0);
    setShowControls(false);
  };

  const handleStartLiveMapping = async () => {
    setStatusMsg('Activando cámara para mapeo en vivo...');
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

    const a = snap.autoPolygonNormalized[0];
    const b = snap.autoPolygonNormalized[1];
    const estWall1M = Math.max(0.5, Math.hypot(b.x - a.x, b.y - a.y) / 1000);

    setCalibSnapshot(snap);
    setCalibThumb(thumb);
    setCalibWall1M(estWall1M.toFixed(2));
    setMode('calibrate');
  };

  const handleConfirmBuild3D = async () => {
    if (!calibSnapshot) return;
    const parsedM = Number(calibWall1M.replace(',', '.'));
    const targetWallMm = Number.isFinite(parsedM) && parsedM >= 0.4 ? parsedM * 1000 : 0;

    const scaled =
      targetWallMm > 0
        ? scaleVerticesByReferenceWall(calibSnapshot.autoPolygonNormalized, 0, targetWallMm)
        : { vertices: calibSnapshot.autoPolygonNormalized, scaleFactor: 1 };

    const areaM2 = computeFloorAreaM2(scaled.vertices);
    const detectedModels = includeFurnitureIn3D
      ? mappedFurnitureToCustomModels(
          calibSnapshot.furniture,
          scaled.vertices,
          calibSnapshot.worldOffsetX,
          calibSnapshot.worldOffsetY,
          scaled.scaleFactor
        )
      : [];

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
      vertices: scaled.vertices,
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

    onApplyCapturedRoom({
      name: entry.name,
      vertices: entry.vertices,
      ceilingHeightMm: entry.ceilingHeightMm,
      detectedModels,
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

  // Soporte táctil/mouse para girar manualmente cuando no hay giroscopio (PC)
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
      6,
      Math.min(78, poseRef.current.pitchDownDeg + dy * 0.18)
    );
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  // Datos del radar 104x104 con muros + muebles ámbar + cono FOV
  const radarData = useMemo(() => {
    const size = 104;
    const cx = size / 2;
    const cy = size / 2;
    const maxR = 38;
    const allPts = [
      ...hudSnapshot.wallPointsWorld,
      ...hudSnapshot.autoPolygonWorld,
      ...hudSnapshot.furniture.map((f) => ({ x: f.xMm, y: f.yMm })),
    ];
    const maxDistMm = Math.max(
      3200,
      ...allPts.map((p) => Math.hypot(p.x, p.y))
    );
    const scale = maxR / maxDistMm;

    const polyPts = hudSnapshot.autoPolygonWorld.map((p) => ({
      x: cx + p.x * scale,
      y: cy + p.y * scale,
    }));
    const rawDots = hudSnapshot.wallPointsWorld.map((p) => ({
      x: cx + p.x * scale,
      y: cy + p.y * scale,
    }));
    const furnDots = hudSnapshot.furniture.map((f) => ({
      x: cx + f.xMm * scale,
      y: cy + f.yMm * scale,
    }));

    const a1 = ((hudHeadingDeg - 28) * Math.PI) / 180;
    const a2 = ((hudHeadingDeg + 28) * Math.PI) / 180;
    const wedge = `M ${cx} ${cy} L ${cx + Math.cos(a1) * 40} ${
      cy + Math.sin(a1) * 40
    } A 40 40 0 0 1 ${cx + Math.cos(a2) * 40} ${cy + Math.sin(a2) * 40} Z`;

    return { size, cx, cy, polyPts, rawDots, furnDots, wedge };
  }, [hudSnapshot, hudHeadingDeg]);

  const aiBadgeText =
    aiStatus === 'ready'
      ? 'IA: Paredes + Muebles'
      : aiStatus === 'loading'
        ? 'Cargando IA...'
        : 'Modo Geométrico';

  const calibPreviewData = useMemo(() => {
    if (!calibSnapshot || calibSnapshot.autoPolygonNormalized.length < 3) return null;
    const pts = calibSnapshot.autoPolygonNormalized;
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const maxX = Math.max(...xs);
    const maxY = Math.max(...ys);
    const w = Math.max(500, maxX - minX);
    const h = Math.max(500, maxY - minY);
    const pad = Math.max(400, Math.max(w, h) * 0.16);
    const furn = calibSnapshot.furniture.map((f) => ({
      x: f.xMm - calibSnapshot.worldOffsetX,
      y: f.yMm - calibSnapshot.worldOffsetY,
      label: f.labelEs,
    }));
    return {
      vb: `${minX - pad} ${minY - pad} ${w + pad * 2} ${h + pad * 2}`,
      pts,
      furn,
      strokeW: Math.max(35, Math.max(w, h) * 0.018),
      dotR: Math.max(70, Math.max(w, h) * 0.03),
    };
  }, [calibSnapshot]);

  const presetFurnitureCount = useMemo(
    () => (calibSnapshot ? calibSnapshot.furniture.filter((f) => f.suggestedPreset).length : 0),
    [calibSnapshot]
  );

  return (
    <div className="recorder-hero">
      {mode === 'idle' && (
        <div className="card scanner-idle-card">
          <div className="card-header">
            <ScanLine size={20} />
            <div>
              <h2 className="panel-title">Mapeo 3D en vivo</h2>
              <span className="muted-text">
                Analiza la cámara en tiempo real, separa <strong>Piso</strong>,{' '}
                <strong>Paredes</strong> y <strong>Muebles</strong> y construye el plano
                automáticamente al girar.
              </span>
            </div>
          </div>

          <div className="semantic-legend">
            <span className="legend-chip floor">Piso</span>
            <span className="legend-chip wall">Paredes</span>
            <span className="legend-chip furniture">Muebles (IA)</span>
          </div>

          <button
            type="button"
            className="btn-scanner-start full-width"
            onClick={handleStartLiveMapping}
          >
            <ScanLine size={17} /> Iniciar mapeo en vivo
          </button>

          <div className="grid-2">
            <button
              type="button"
              className="btn-secondary"
              onClick={onStartWebXR}
              disabled={!xrSupported}
              title={xrSupported ? 'Escaneo ARCore WebXR' : 'Requiere Android con ARCore'}
            >
              <Camera size={15} /> {xrSupported ? 'WebXR ARCore' : 'ARCore (Android)'}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={handleOpenCalibration}
              disabled={!hudSnapshot.isReadyToBuild}
              style={{ opacity: hudSnapshot.isReadyToBuild ? 1 : 0.45 }}
            >
              <MapIcon size={15} /> Ver último mapa
            </button>
          </div>

          <p className="muted-text">
            Tip: sin LiDAR/ARCore, la escala exacta se ajusta al final ingresando el largo de{' '}
            <strong>1 solo muro</strong>.
          </p>
          {statusMsg && <p className="scanner-status-note">{statusMsg}</p>}
        </div>
      )}

      {mode === 'live' && (
        <div className="measure-fullscreen-overlay" role="dialog" aria-label="Mapeo 3D en vivo">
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

          {/* Barra superior con estado IA, métricas y radar 104×104 */}
          <div className="measure-top-bar">
            <div className="measure-top-left">
              <div className="measure-pill-row">
                <span className={`ai-status-pill ${aiStatus}`}>{aiBadgeText}</span>
                <span className="measure-pill mono">{hudSnapshot.coveragePct}% 360°</span>
                <span className="measure-pill mono">
                  {hudSnapshot.autoPolygonNormalized.length} muros · {hudSnapshot.furniture.length}{' '}
                  muebles
                </span>
              </div>
              <div className="measure-hint-pill">{hudSnapshot.statusHint}</div>
              <div className="semantic-legend compact">
                <span className="legend-chip floor">Piso</span>
                <span className="legend-chip wall">Pared</span>
                <span className="legend-chip furniture">Mueble</span>
              </div>
            </div>

            <div className="measure-top-right">
              <svg
                className="measure-radar large"
                viewBox={`0 0 ${radarData.size} ${radarData.size}`}
                aria-label="Radar de paredes y muebles 360 grados"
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
                {/* Muestras individuales de pared */}
                {radarData.rawDots.map((d, i) => (
                  <circle key={`w-${i}`} cx={d.x} cy={d.y} r={1.3} fill="rgba(56,189,248,0.65)" />
                ))}
                {/* Polígono automático de paredes */}
                {radarData.polyPts.length >= 3 && (
                  <polygon
                    points={radarData.polyPts.map((p) => `${p.x},${p.y}`).join(' ')}
                    fill="rgba(16, 185, 129, 0.16)"
                    stroke="#ffffff"
                    strokeWidth={1.8}
                    strokeLinejoin="round"
                  />
                )}
                {/* Muebles detectados en ámbar */}
                {radarData.furnDots.map((f, i) => (
                  <circle key={`f-${i}`} cx={f.x} cy={f.y} r={3.1} fill="#f59e0b" />
                ))}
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

          {/* Dock inferior minimalista */}
          <div className="measure-bottom-dock">
            {showControls && (
              <div className="measure-controls-popover">
                <label className="field">
                  <span>Nombre del espacio</span>
                  <input
                    type="text"
                    value={spaceName}
                    onChange={(e) => setSpaceName(e.target.value)}
                    placeholder="Ej: Living"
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
                <div className="grid-2">
                  <button
                    type="button"
                    className="measure-popover-btn"
                    onClick={() => setShowAiLayers((v) => !v)}
                  >
                    {showAiLayers ? <Eye size={13} /> : <EyeOff size={13} />} Capas IA:{' '}
                    {showAiLayers ? 'ON' : 'OFF'}
                  </button>
                  <button
                    type="button"
                    className="measure-popover-btn"
                    onClick={() => setIncludeFurnitureIn3D((v) => !v)}
                  >
                    Muebles IA al 3D: {includeFurnitureIn3D ? 'Sí' : 'No'}
                  </button>
                </div>
                {!gyroActive && (
                  <p className="muted-text">
                    Sin giroscopio: arrastra sobre la pantalla para simular giro o usa flujo óptico
                    de la cámara.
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

      {/* Modal rápido de calibración de escala (1 muro) */}
      {mode === 'calibrate' && calibSnapshot && (
        <div className="calib-backdrop" role="dialog" aria-label="Calibrar plano mapeado">
          <div className="card calib-card">
            <div className="card-header between">
              <h3 className="panel-title">Confirmar plano mapeado</h3>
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
                  fill="rgba(16, 185, 129, 0.16)"
                  stroke="#38bdf8"
                  strokeWidth={calibPreviewData.strokeW}
                  strokeLinejoin="round"
                />
                {/* Muro 1 resaltado para calibración */}
                <line
                  x1={calibPreviewData.pts[0].x}
                  y1={calibPreviewData.pts[0].y}
                  x2={calibPreviewData.pts[1].x}
                  y2={calibPreviewData.pts[1].y}
                  stroke="#22c55e"
                  strokeWidth={calibPreviewData.strokeW * 1.45}
                  strokeLinecap="round"
                />
                {calibPreviewData.furn.map((f, i) => (
                  <g key={i}>
                    <circle
                      cx={f.x}
                      cy={f.y}
                      r={calibPreviewData.dotR}
                      fill="#f59e0b"
                    />
                  </g>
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

            {presetFurnitureCount > 0 && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={includeFurnitureIn3D}
                  onChange={(e) => setIncludeFurnitureIn3D(e.target.checked)}
                />
                Agregar {presetFurnitureCount} mueble(s) detectado(s) por IA al 3D
              </label>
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

      {/* Biblioteca de espacios mapeados guardados en IndexedDB */}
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
