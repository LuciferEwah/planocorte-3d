import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  CheckCircle2,
  Download,
  Film,
  Pause,
  Play,
  Plus,
  Settings2,
  Trash2,
  Undo2,
  Upload,
  Video,
  X,
} from 'lucide-react';
import {
  deleteRecordedCapture,
  listRecordedCaptures,
  saveRecordedCapture,
} from '../core/captureStorage';
import { downloadBlob } from '../core/exporters';
import {
  buildRoomVerticesFromCaptures,
  estimateCeilingHeightMm,
  estimateFloorDistanceMm,
  formatDurationMMSS,
  pickSupportedVideoMimeType,
  projectCornerPointMm,
  requestOrientationPermissionIfNeeded,
  type CapturedCorner,
  type RecordedSpaceCapture,
} from '../core/roomRecorder';
import {
  analyzeScanProgress,
  projectWorldPointToScreen,
  VisualRoomTracker,
  type CameraPose,
  type ScanProgress,
  type VisualFeature,
} from '../core/visualTracker';
import { computeFloorAreaM2 } from '../core/webxr';
import type { Point2D } from '../core/types';

interface RoomRecorderStudioProps {
  currentRoomName: string;
  currentCeilingHeightMm: number;
  xrSupported: boolean;
  onStartWebXR: () => void;
  onApplyCapturedRoom: (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
  }) => void;
}

type StudioMode = 'idle' | 'live' | 'review_upload';

const EMPTY_PROGRESS: ScanProgress = {
  coveragePct: 0,
  coveredSectors: new Array<boolean>(12).fill(false),
  missingHint: 'Apunta al piso en una esquina y toca +',
  canCloseLoop: false,
  isReadyToBuild: false,
};

function normalizeDeg360(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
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
  const [elapsedSec, setElapsedSec] = useState(0);
  const [spaceName, setSpaceName] = useState(
    currentRoomName && currentRoomName !== 'Espacio sin grabar' ? currentRoomName : 'Mi espacio'
  );
  const [cameraHeightCm, setCameraHeightCm] = useState(150);
  const [manualDistanceM, setManualDistanceM] = useState(2.5);
  const [useManualDist, setUseManualDist] = useState(false);
  const [ceilingHeightMm, setCeilingHeightMm] = useState(currentCeilingHeightMm || 2400);
  const [ceilingCalibrated, setCeilingCalibrated] = useState(false);
  const [showControls, setShowControls] = useState(false);
  const [gyroActive, setGyroActive] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgress>(EMPTY_PROGRESS);
  const [hudDistMm, setHudDistMm] = useState(2500);
  const [hudHeadingDeg, setHudHeadingDeg] = useState(0);

  // Estado de reproducción cuando se sube un video
  const [isPlayingUpload, setIsPlayingUpload] = useState(false);
  const [uploadCurrentSec, setUploadCurrentSec] = useState(0);
  const [uploadDurationSec, setUploadDurationSec] = useState(0);

  const [corners, setCorners] = useState<CapturedCorner[]>([]);
  const [savedCaptures, setSavedCaptures] = useState<RecordedSpaceCapture[]>([]);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [activeSavedVideoUrl, setActiveSavedVideoUrl] = useState<string | null>(null);
  const [uploadedVideoUrl, setUploadedVideoUrl] = useState<string | null>(null);
  const [uploadedFileBlob, setUploadedFileBlob] = useState<Blob | null>(null);
  const [uploadedMime, setUploadedMime] = useState<string>('video/mp4');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const startTimeRef = useRef<number>(0);

  // Refs de alta frecuencia para 60fps sin React setState por cuadro
  const trackerRef = useRef<VisualRoomTracker | null>(null);
  const featuresRef = useRef<VisualFeature[]>([]);
  const lastCvAtRef = useRef<number>(0);
  const gyroActiveRef = useRef<boolean>(false);
  const poseRef = useRef<{ yawDeg: number; pitchDownDeg: number; betaDeg: number }>({
    yawDeg: 0,
    pitchDownDeg: 28,
    betaDeg: 62,
  });
  const visitedYawRef = useRef<number[]>([]);
  const cornersRef = useRef<CapturedCorner[]>([]);
  const ceilingHeightRef = useRef<number>(ceilingHeightMm);
  const cameraHeightCmRef = useRef<number>(cameraHeightCm);
  const manualDistMRef = useRef<number>(manualDistanceM);
  const useManualDistRef = useRef<boolean>(useManualDist);
  const ceilingCalibratedRef = useRef<boolean>(ceilingCalibrated);
  const dragRef = useRef<{ active: boolean; x: number; y: number } | null>(null);

  useEffect(() => {
    cornersRef.current = corners;
  }, [corners]);

  useEffect(() => {
    ceilingHeightRef.current = ceilingHeightMm;
  }, [ceilingHeightMm]);

  useEffect(() => {
    cameraHeightCmRef.current = cameraHeightCm;
  }, [cameraHeightCm]);

  useEffect(() => {
    manualDistMRef.current = manualDistanceM;
  }, [manualDistanceM]);

  useEffect(() => {
    useManualDistRef.current = useManualDist;
  }, [useManualDist]);

  useEffect(() => {
    ceilingCalibratedRef.current = ceilingCalibrated;
  }, [ceilingCalibrated]);

  // Cargar espacios grabados desde IndexedDB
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

  // URL del video guardado seleccionado
  useEffect(() => {
    if (!activeSaved?.videoBlob) {
      setActiveSavedVideoUrl(null);
      return;
    }
    const url = URL.createObjectURL(activeSaved.videoBlob);
    setActiveSavedVideoUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [activeSaved?.id, activeSaved?.videoBlob]);

  const stopMediaResources = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  // Limpiar cámara y URLs al desmontar
  useEffect(() => {
    return () => {
      stopMediaResources();
      if (uploadedVideoUrl) URL.revokeObjectURL(uploadedVideoUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Bloquear scroll del body mientras el escáner está en pantalla completa
  useEffect(() => {
    if (mode === 'idle') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [mode]);

  // Escuchar giroscopio del dispositivo mientras graba en vivo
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
        setUseManualDist(true);
      }
    }, 1200);
    return () => {
      window.removeEventListener('deviceorientation', onOrientation);
      window.clearTimeout(fallbackTimer);
    };
  }, [mode]);

  const computeCurrentDistanceMm = useCallback((): number => {
    if (useManualDistRef.current || !gyroActiveRef.current) {
      return Math.round(Math.max(500, Math.min(12000, manualDistMRef.current * 1000)));
    }
    return estimateFloorDistanceMm(
      cameraHeightCmRef.current * 10,
      Math.max(6, Math.min(82, poseRef.current.pitchDownDeg))
    );
  }, []);

  // Bucle 60fps: tracker visual de puntos + flujo óptico + wireframe 3D proyectado
  useEffect(() => {
    if (mode === 'idle') return;
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (!trackerRef.current) {
      trackerRef.current = new VisualRoomTracker();
    }
    trackerRef.current.reset();
    featuresRef.current = [];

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

      // Procesar visión por computador a ~18 Hz para mantener fluidez total
      if (video && video.readyState >= 2 && trackerRef.current && now - lastCvAtRef.current >= 55) {
        lastCvAtRef.current = now;
        const { features, flow } = trackerRef.current.processFrame(video, 58);
        featuresRef.current = features;

        // Fusión de sensores: si no hay giroscopio, integrar rotación estimada desde flujo óptico
        if (!gyroActiveRef.current && flow.confidence > 0.08 && !dragRef.current?.active) {
          poseRef.current.yawDeg = normalizeDeg360(poseRef.current.yawDeg + flow.deltaYawDeg);
          poseRef.current.pitchDownDeg = Math.max(
            6,
            Math.min(78, poseRef.current.pitchDownDeg + flow.deltaPitchDeg)
          );
        }

        // Registrar sector recorrido
        const lastYaw = visitedYawRef.current[visitedYawRef.current.length - 1];
        if (
          lastYaw === undefined ||
          Math.abs(normalizeDeg360(poseRef.current.yawDeg - lastYaw)) >= 6
        ) {
          visitedYawRef.current.push(Math.round(poseRef.current.yawDeg));
          if (visitedYawRef.current.length > 240) {
            visitedYawRef.current.shift();
          }
        }
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, screenW, screenH);

      // 1) Puntos característicos estilo Measure 3D
      const features = featuresRef.current;
      const pulse = 0.85 + 0.15 * Math.sin(now * 0.006);
      for (let i = 0; i < features.length; i++) {
        const f = features[i];
        const fx = f.nx * screenW;
        const fy = f.ny * screenH;
        const r = (1.6 + f.strength * 2.0) * pulse;
        ctx.beginPath();
        ctx.arc(fx, fy, r + 2.2, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 255, 255, ${(0.08 + f.strength * 0.12).toFixed(3)})`;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(fx, fy, r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 255, 255, ${(0.35 + f.strength * 0.45).toFixed(3)})`;
        ctx.fill();
      }

      // 2) Pose y punto objetivo en el piso
      const distMm = computeCurrentDistanceMm();
      const yawDeg = poseRef.current.yawDeg;
      const pitchDownDeg = poseRef.current.pitchDownDeg;
      const aimPointMm = projectCornerPointMm(distMm, yawDeg);
      const list = cornersRef.current;
      const ceilingMm = ceilingHeightRef.current;
      const pose: CameraPose = {
        camXMm: 0,
        camYMm: 0,
        camZMm: cameraHeightCmRef.current * 10,
        yawDeg,
        pitchDownDeg,
      };

      const canCloseLoop =
        list.length >= 3 &&
        Math.hypot(aimPointMm.x - list[0].pointMm.x, aimPointMm.y - list[0].pointMm.y) <= 650;

      // 3) Proyección 3D del plano sobre el video en tiempo real
      const floorProj = list.map((c) =>
        projectWorldPointToScreen({ x: c.pointMm.x, y: c.pointMm.y, z: 0 }, pose, screenW, screenH)
      );
      const ceilProj = list.map((c) =>
        projectWorldPointToScreen(
          { x: c.pointMm.x, y: c.pointMm.y, z: ceilingMm },
          pose,
          screenW,
          screenH
        )
      );
      const aimProj = projectWorldPointToScreen(
        { x: aimPointMm.x, y: aimPointMm.y, z: 0 },
        pose,
        screenW,
        screenH
      );

      // Relleno tenue del piso si ya hay >= 3 puntos visibles
      if (list.length >= 3 && floorProj.every((p) => p.visible)) {
        ctx.beginPath();
        ctx.moveTo(floorProj[0].x, floorProj[0].y);
        for (let i = 1; i < floorProj.length; i++) {
          ctx.lineTo(floorProj[i].x, floorProj[i].y);
        }
        ctx.closePath();
        ctx.fillStyle = canCloseLoop ? 'rgba(34, 197, 94, 0.14)' : 'rgba(255, 255, 255, 0.08)';
        ctx.fill();
      }

      // Líneas verticales hasta el cielo
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
      ctx.setLineDash([5, 5]);
      for (let i = 0; i < list.length; i++) {
        if (floorProj[i].visible && ceilProj[i].visible) {
          ctx.beginPath();
          ctx.moveTo(floorProj[i].x, floorProj[i].y);
          ctx.lineTo(ceilProj[i].x, ceilProj[i].y);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);

      // Perímetro del cielo (sutil)
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      for (let i = 1; i < list.length; i++) {
        if (ceilProj[i - 1].visible && ceilProj[i].visible) {
          ctx.beginPath();
          ctx.moveTo(ceilProj[i - 1].x, ceilProj[i - 1].y);
          ctx.lineTo(ceilProj[i].x, ceilProj[i].y);
          ctx.stroke();
        }
      }

      // Aristas del piso confirmadas + etiquetas de metros
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)';
      ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      for (let i = 1; i < list.length; i++) {
        const pA = floorProj[i - 1];
        const pB = floorProj[i];
        if (!pA.visible || !pB.visible) continue;
        ctx.beginPath();
        ctx.moveTo(pA.x, pA.y);
        ctx.lineTo(pB.x, pB.y);
        ctx.stroke();

        const segM =
          Math.hypot(
            list[i].pointMm.x - list[i - 1].pointMm.x,
            list[i].pointMm.y - list[i - 1].pointMm.y
          ) / 1000;
        const mx = (pA.x + pB.x) / 2;
        const my = (pA.y + pB.y) / 2;
        const label = `${segM.toFixed(2)} m`;
        const tw = ctx.measureText(label).width + 12;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
        ctx.beginPath();
        ctx.roundRect(mx - tw / 2, my - 10, tw, 20, 10);
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(label, mx, my);
      }

      // Línea elástica desde la última esquina hasta la mira actual (verde si cierra en P1)
      if (list.length >= 1) {
        const lastIdx = list.length - 1;
        const pLast = floorProj[lastIdx];
        const targetProj = canCloseLoop ? floorProj[0] : aimProj;
        const targetPt = canCloseLoop ? list[0].pointMm : aimPointMm;
        if (pLast.visible && targetProj.visible) {
          ctx.save();
          ctx.lineWidth = canCloseLoop ? 3 : 2;
          ctx.strokeStyle = canCloseLoop ? '#22c55e' : 'rgba(255, 255, 255, 0.72)';
          ctx.setLineDash([7, 6]);
          ctx.beginPath();
          ctx.moveTo(pLast.x, pLast.y);
          ctx.lineTo(targetProj.x, targetProj.y);
          ctx.stroke();
          ctx.restore();

          const liveSegM =
            Math.hypot(
              targetPt.x - list[lastIdx].pointMm.x,
              targetPt.y - list[lastIdx].pointMm.y
            ) / 1000;
          const mx = (pLast.x + targetProj.x) / 2;
          const my = (pLast.y + targetProj.y) / 2;
          const label = `${liveSegM.toFixed(2)} m`;
          const tw = ctx.measureText(label).width + 12;
          ctx.fillStyle = canCloseLoop ? 'rgba(22, 163, 74, 0.92)' : 'rgba(0, 0, 0, 0.72)';
          ctx.beginPath();
          ctx.roundRect(mx - tw / 2, my - 10, tw, 20, 10);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(label, mx, my);
        }
      }

      // Puntos anclados P1..Pn
      for (let i = 0; i < list.length; i++) {
        const p = floorProj[i];
        if (!p.visible) continue;
        const isSnapP1 = i === 0 && canCloseLoop;
        if (isSnapP1) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 16 + Math.sin(now * 0.01) * 3, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(34, 197, 94, 0.85)';
          ctx.lineWidth = 2.5;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, isSnapP1 ? 8 : 6, 0, Math.PI * 2);
        ctx.fillStyle = isSnapP1 ? '#22c55e' : '#ffffff';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.65)';
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.font = '700 11px system-ui, sans-serif';
        ctx.fillText(list[i].label, p.x, p.y - 16);
      }

      // 4) Retícula central estilo Measure 3D
      const cx = screenW / 2;
      const cy = screenH / 2;
      const retColor = canCloseLoop ? '#22c55e' : 'rgba(255, 255, 255, 0.92)';

      ctx.strokeStyle = retColor;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, canCloseLoop ? 25 : 22, 0, Math.PI * 2);
      ctx.stroke();

      // Marcas finas en cruz
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - 30, cy);
      ctx.lineTo(cx - 18, cy);
      ctx.moveTo(cx + 18, cy);
      ctx.lineTo(cx + 30, cy);
      ctx.moveTo(cx, cy - 30);
      ctx.lineTo(cx, cy - 18);
      ctx.moveTo(cx, cy + 18);
      ctx.lineTo(cx, cy + 30);
      ctx.stroke();

      // Punto central
      ctx.beginPath();
      ctx.arc(cx, cy, canCloseLoop ? 4 : 3, 0, Math.PI * 2);
      ctx.fillStyle = retColor;
      ctx.fill();

      // Lectura de distancia debajo de la retícula
      const readText = canCloseLoop
        ? 'Cerrar en P1'
        : `${(distMm / 1000).toFixed(2)} m · ${Math.round(yawDeg)}°`;
      ctx.font = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
      const rw = ctx.measureText(readText).width + 16;
      ctx.fillStyle = canCloseLoop ? 'rgba(22, 163, 74, 0.9)' : 'rgba(0, 0, 0, 0.65)';
      ctx.beginPath();
      ctx.roundRect(cx - rw / 2, cy + 32, rw, 22, 11);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(readText, cx, cy + 43);

      ctx.restore();
    };

    rafId = window.requestAnimationFrame(renderFrame);

    // Actualizar indicadores HUD en React solo a 4 Hz para cero lag
    const hudTimer = window.setInterval(() => {
      const distMm = computeCurrentDistanceMm();
      const yawDeg = poseRef.current.yawDeg;
      const aimPt = projectCornerPointMm(distMm, yawDeg);
      const prog = analyzeScanProgress(
        visitedYawRef.current,
        cornersRef.current,
        aimPt,
        ceilingCalibratedRef.current
      );
      setScanProgress(prog);
      setHudDistMm(distMm);
      setHudHeadingDeg(Math.round(yawDeg));
    }, 250);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearInterval(hudTimer);
      window.removeEventListener('resize', resizeCanvas);
    };
  }, [mode, computeCurrentDistanceMm]);

  const captureThumbnail = (): string | undefined => {
    const vid = videoRef.current;
    if (!vid || vid.videoWidth === 0 || vid.videoHeight === 0) return undefined;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 135;
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.65);
    } catch {
      return undefined;
    }
  };

  const resetScannerPose = () => {
    poseRef.current = { yawDeg: 0, pitchDownDeg: 28, betaDeg: 62 };
    visitedYawRef.current = [0];
    setScanProgress(EMPTY_PROGRESS);
    setCeilingCalibrated(false);
    setShowControls(false);
  };

  const handleStartLiveRecording = async () => {
    setStatusMsg('Activando cámara...');
    await requestOrientationPermissionIfNeeded();
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatusMsg('Tu navegador no permite acceso a la cámara. Usa "Subir video".');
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
      chunksRef.current = [];
      setCorners([]);
      setElapsedSec(0);
      setSpaceName(`Espacio ${savedCaptures.length + 1}`);
      resetScannerPose();
      setMode('live');

      const mimeType = pickSupportedVideoMimeType();
      if (typeof MediaRecorder !== 'undefined') {
        const recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
        };
        recorder.start(500);
        recorderRef.current = recorder;
      }

      startTimeRef.current = Date.now();
      timerRef.current = window.setInterval(() => {
        setElapsedSec(Math.floor((Date.now() - startTimeRef.current) / 1000));
      }, 250);

      requestAnimationFrame(() => {
        if (videoRef.current && streamRef.current) {
          videoRef.current.srcObject = streamRef.current;
          videoRef.current.play().catch(() => {});
        }
      });

      setStatusMsg(null);
    } catch (err) {
      stopMediaResources();
      setMode('idle');
      const msg = err instanceof Error ? err.message : 'Permiso de cámara denegado.';
      setStatusMsg(`No se pudo abrir la cámara: ${msg}. También puedes subir un video grabado.`);
    }
  };

  const handleUploadVideoFile = (file: File | null) => {
    if (!file) return;
    if (uploadedVideoUrl) URL.revokeObjectURL(uploadedVideoUrl);
    const url = URL.createObjectURL(file);
    setUploadedVideoUrl(url);
    setUploadedFileBlob(file);
    setUploadedMime(file.type || 'video/mp4');
    setCorners([]);
    setSpaceName(file.name.replace(/\.[^.]+$/, '') || `Espacio ${savedCaptures.length + 1}`);
    setUseManualDist(true);
    gyroActiveRef.current = false;
    setGyroActive(false);
    setIsPlayingUpload(false);
    setUploadCurrentSec(0);
    setUploadDurationSec(0);
    resetScannerPose();
    setMode('review_upload');
    setStatusMsg(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleStopAndSave = useCallback(async () => {
    let recordedBlob: Blob | undefined;
    let finalMime = uploadedMime;
    let finalDuration = elapsedSec;

    if (mode === 'live') {
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        await new Promise<void>((resolve) => {
          recorder.onstop = () => resolve();
          try {
            recorder.stop();
          } catch {
            resolve();
          }
        });
      }
      finalMime = recorder?.mimeType || 'video/webm';
      if (chunksRef.current.length > 0) {
        recordedBlob = new Blob(chunksRef.current, { type: finalMime });
      }
      finalDuration = Math.max(1, Math.floor((Date.now() - startTimeRef.current) / 1000));
      stopMediaResources();
      recorderRef.current = null;
    } else if (mode === 'review_upload' && uploadedFileBlob) {
      recordedBlob = uploadedFileBlob;
      finalDuration = Math.round(videoRef.current?.duration || 0);
    }

    const builtVertices = buildRoomVerticesFromCaptures(cornersRef.current, 50);
    const hasValidPolygon = builtVertices.length >= 3;
    const areaM2 = hasValidPolygon ? computeFloorAreaM2(builtVertices) : 0;

    const entry: RecordedSpaceCapture = {
      id: `cap-${Date.now()}`,
      name: spaceName.trim() || 'Espacio grabado',
      createdAt: Date.now(),
      durationSec: finalDuration,
      mimeType: finalMime,
      videoBlob: recordedBlob,
      keyframes: cornersRef.current,
      vertices: builtVertices,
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

    if (uploadedVideoUrl) {
      URL.revokeObjectURL(uploadedVideoUrl);
      setUploadedVideoUrl(null);
      setUploadedFileBlob(null);
    }
    setMode('idle');

    if (hasValidPolygon) {
      onApplyCapturedRoom({
        name: entry.name,
        vertices: entry.vertices,
        ceilingHeightMm: entry.ceilingHeightMm,
      });
      setStatusMsg(
        `Plano "${entry.name}" creado (${entry.areaM2} m², ${cornersRef.current.length} esquinas).`
      );
    } else {
      setStatusMsg(
        `Video "${entry.name}" guardado. Marca al menos 3 esquinas para construir el plano 3D.`
      );
    }
  }, [
    ceilingHeightMm,
    elapsedSec,
    mode,
    onApplyCapturedRoom,
    spaceName,
    stopMediaResources,
    uploadedFileBlob,
    uploadedMime,
    uploadedVideoUrl,
  ]);

  const handleMarkCorner = useCallback(() => {
    const distMm = computeCurrentDistanceMm();
    const heading = Math.round(poseRef.current.yawDeg);
    const pointMm = projectCornerPointMm(distMm, heading);
    const current = cornersRef.current;

    // Si estamos cerca de P1 con >= 3 puntos, cerrar el polígono automáticamente
    if (
      current.length >= 3 &&
      Math.hypot(pointMm.x - current[0].pointMm.x, pointMm.y - current[0].pointMm.y) <= 650
    ) {
      handleStopAndSave();
      return;
    }

    const idx = current.length + 1;
    const corner: CapturedCorner = {
      id: `corner-${Date.now()}-${idx}`,
      label: `P${idx}`,
      pointMm,
      distanceMm: distMm,
      headingDeg: heading,
      tiltDownDeg: Math.round(poseRef.current.pitchDownDeg),
      thumbnailDataUrl: captureThumbnail(),
    };
    const next = [...current, corner];
    cornersRef.current = next;
    setCorners(next);

    if (!gyroActiveRef.current) {
      visitedYawRef.current.push(heading);
    }
  }, [computeCurrentDistanceMm, handleStopAndSave]);

  const handleMeasureCeiling = () => {
    const tiltUpDeg = gyroActiveRef.current
      ? Math.max(8, poseRef.current.betaDeg - 90)
      : 32;
    const estimated = estimateCeilingHeightMm(
      cameraHeightCmRef.current * 10,
      computeCurrentDistanceMm(),
      tiltUpDeg
    );
    setCeilingHeightMm(estimated);
    setCeilingCalibrated(true);
  };

  const handleCancelRecording = () => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Ignorar
      }
    }
    stopMediaResources();
    recorderRef.current = null;
    if (uploadedVideoUrl) {
      URL.revokeObjectURL(uploadedVideoUrl);
      setUploadedVideoUrl(null);
      setUploadedFileBlob(null);
    }
    setCorners([]);
    cornersRef.current = [];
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

  // Soporte táctil/mouse en la vista para apuntar manualmente (útil en PC o al revisar video)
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

  // Atajo Espacio para marcar esquina rápido
  useEffect(() => {
    if (mode === 'idle') return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        handleMarkCorner();
      } else if (e.key === 'Escape') {
        setShowControls(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, handleMarkCorner]);

  // Geometría del minimapa radar (top-right)
  const radarData = useMemo(() => {
    const size = 76;
    const cx = size / 2;
    const cy = size / 2;
    const maxR = 26;
    const maxDistMm = Math.max(
      3000,
      ...corners.map((c) => Math.hypot(c.pointMm.x, c.pointMm.y)),
      hudDistMm
    );
    const scale = maxR / maxDistMm;
    const pts = corners.map((c) => ({
      x: cx + c.pointMm.x * scale,
      y: cy + c.pointMm.y * scale,
    }));
    const fovRad1 = ((hudHeadingDeg - 28) * Math.PI) / 180;
    const fovRad2 = ((hudHeadingDeg + 28) * Math.PI) / 180;
    const wedge = `M ${cx} ${cy} L ${cx + Math.cos(fovRad1) * 28} ${
      cy + Math.sin(fovRad1) * 28
    } A 28 28 0 0 1 ${cx + Math.cos(fovRad2) * 28} ${cy + Math.sin(fovRad2) * 28} Z`;

    return { size, cx, cy, pts, wedge };
  }, [corners, hudDistMm, hudHeadingDeg]);

  const toggleUploadPlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      vid.play().catch(() => {});
      setIsPlayingUpload(true);
    } else {
      vid.pause();
      setIsPlayingUpload(false);
    }
  };

  return (
    <div className="recorder-hero">
      {mode === 'idle' ? (
        <div className="card scanner-idle-card">
          <div className="card-header">
            <Video size={20} />
            <div>
              <h2 className="panel-title">Escáner de espacio 3D</h2>
              <span className="muted-text">
                Cámara en pantalla completa estilo Measure: detecta puntos, arma el plano en vivo y
                marca lo que falta recorrer.
              </span>
            </div>
          </div>

          <button
            type="button"
            className="btn-scanner-start full-width"
            onClick={handleStartLiveRecording}
          >
            <span className="rec-dot-dark" /> Grabar espacio en pantalla completa
          </button>

          <div className="grid-2">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} /> Subir video
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={onStartWebXR}
              disabled={!xrSupported}
              title={xrSupported ? 'Escaneo ARCore WebXR' : 'Requiere Android con ARCore'}
            >
              <Camera size={15} /> {xrSupported ? 'WebXR AR' : 'AR (Android)'}
            </button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*"
            hidden
            onChange={(e) => handleUploadVideoFile(e.target.files?.[0] ?? null)}
          />
          {statusMsg && <p className="scanner-status-note">{statusMsg}</p>}
        </div>
      ) : (
        <div className="measure-fullscreen-overlay" role="dialog" aria-label="Escáner 3D en vivo">
          <video
            ref={videoRef}
            className="measure-fullscreen-video"
            src={mode === 'review_upload' ? uploadedVideoUrl ?? undefined : undefined}
            playsInline
            muted={mode === 'live'}
            autoPlay={mode === 'live'}
            onLoadedMetadata={(e) => setUploadDurationSec(e.currentTarget.duration || 0)}
            onTimeUpdate={(e) => setUploadCurrentSec(e.currentTarget.currentTime || 0)}
            onEnded={() => setIsPlayingUpload(false)}
          />

          <canvas
            ref={overlayCanvasRef}
            className="measure-fullscreen-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          />

          {/* Barra superior mínima flotante */}
          <div className="measure-top-bar">
            <div className="measure-top-left">
              <div className="measure-pill-row">
                {mode === 'live' ? (
                  <span className="measure-rec-pill">
                    <span className="measure-rec-dot" /> REC {formatDurationMMSS(elapsedSec)}
                  </span>
                ) : (
                  <span className="measure-pill">VIDEO</span>
                )}
                <span className="measure-pill mono">{scanProgress.coveragePct}% 360°</span>
                <span className="measure-pill mono">{corners.length} pts</span>
              </div>
              <div className="measure-hint-pill">{scanProgress.missingHint}</div>
            </div>

            <div className="measure-top-right">
              {/* Radar minimapa 360° */}
              <svg
                className="measure-radar"
                viewBox={`0 0 ${radarData.size} ${radarData.size}`}
                aria-label="Cobertura 360 grados"
              >
                <circle
                  cx={radarData.cx}
                  cy={radarData.cy}
                  r={33}
                  fill="rgba(0,0,0,0.68)"
                  stroke="rgba(255,255,255,0.16)"
                  strokeWidth={1}
                />
                {/* Anillo de 12 sectores de cobertura */}
                {scanProgress.coveredSectors.map((covered, idx) => {
                  const a1 = ((idx * 30 - 14) * Math.PI) / 180;
                  const a2 = ((idx * 30 + 14) * Math.PI) / 180;
                  const r = 34;
                  const x1 = radarData.cx + Math.cos(a1) * r;
                  const y1 = radarData.cy + Math.sin(a1) * r;
                  const x2 = radarData.cx + Math.cos(a2) * r;
                  const y2 = radarData.cy + Math.sin(a2) * r;
                  return (
                    <path
                      key={idx}
                      d={`M ${x1} ${y1} A ${r} ${r} 0 0 1 ${x2} ${y2}`}
                      fill="none"
                      stroke={covered ? '#22c55e' : 'rgba(255,255,255,0.18)'}
                      strokeWidth={3}
                      strokeLinecap="round"
                    />
                  );
                })}
                {/* Cono FOV de la cámara */}
                <path d={radarData.wedge} fill="rgba(255,255,255,0.16)" />
                {/* Polígono marcado en vivo */}
                {radarData.pts.length >= 2 && (
                  <polyline
                    points={radarData.pts.map((p) => `${p.x},${p.y}`).join(' ')}
                    fill="none"
                    stroke="#ffffff"
                    strokeWidth={1.6}
                    strokeLinejoin="round"
                  />
                )}
                {radarData.pts.map((p, i) => (
                  <circle
                    key={i}
                    cx={p.x}
                    cy={p.y}
                    r={2.5}
                    fill={i === 0 && scanProgress.canCloseLoop ? '#22c55e' : '#ffffff'}
                  />
                ))}
                <circle cx={radarData.cx} cy={radarData.cy} r={2} fill="#ffffff" />
              </svg>

              <button
                type="button"
                className="measure-icon-btn"
                onClick={handleCancelRecording}
                aria-label="Cerrar escáner"
              >
                <X size={20} />
              </button>
            </div>
          </div>

          {/* Dock inferior flotante */}
          <div className="measure-bottom-dock">
            {showControls && (
              <div className="measure-controls-popover">
                <label className="field">
                  <span>Nombre del espacio</span>
                  <input
                    type="text"
                    value={spaceName}
                    onChange={(e) => setSpaceName(e.target.value)}
                    placeholder="Ej: Cocina"
                  />
                </label>
                <div className="grid-3">
                  <label className="field">
                    <span>Dist. (m)</span>
                    <input
                      type="number"
                      min={0.5}
                      max={12}
                      step={0.1}
                      value={
                        useManualDist || !gyroActive
                          ? manualDistanceM
                          : Number((hudDistMm / 1000).toFixed(2))
                      }
                      onChange={(e) => {
                        setUseManualDist(true);
                        setManualDistanceM(Math.max(0.5, Number(e.target.value) || 2.5));
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>Ángulo (°)</span>
                    <input
                      type="number"
                      step={15}
                      value={hudHeadingDeg}
                      onChange={(e) => {
                        gyroActiveRef.current = false;
                        setGyroActive(false);
                        poseRef.current.yawDeg = normalizeDeg360(Number(e.target.value) || 0);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>Cámara (cm)</span>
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
                </div>
                <div className="grid-2">
                  <button
                    type="button"
                    className="measure-popover-btn"
                    onClick={handleMeasureCeiling}
                  >
                    Cielo: {(ceilingHeightMm / 1000).toFixed(2)} m
                  </button>
                  <button
                    type="button"
                    className="measure-popover-btn"
                    onClick={() => setUseManualDist((v) => !v)}
                  >
                    Dist.: {useManualDist || !gyroActive ? 'Manual' : 'Giroscopio'}
                  </button>
                </div>
              </div>
            )}

            {mode === 'review_upload' && (
              <div className="measure-video-scrubber">
                <button
                  type="button"
                  className="measure-scrub-btn"
                  onClick={toggleUploadPlay}
                  aria-label={isPlayingUpload ? 'Pausar' : 'Reproducir'}
                >
                  {isPlayingUpload ? <Pause size={16} /> : <Play size={16} />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0.1, uploadDurationSec)}
                  step={0.05}
                  value={uploadCurrentSec}
                  onChange={(e) => {
                    const t = Number(e.target.value);
                    if (videoRef.current) videoRef.current.currentTime = t;
                    setUploadCurrentSec(t);
                  }}
                />
                <span className="mono measure-scrub-time">
                  {formatDurationMMSS(uploadCurrentSec)}
                </span>
              </div>
            )}

            <div className="measure-action-row">
              <button
                type="button"
                className={`measure-round-btn ${showControls ? 'active' : ''}`}
                onClick={() => setShowControls((v) => !v)}
                aria-label="Ajustes de medición"
              >
                <Settings2 size={20} />
              </button>

              <button
                type="button"
                className="measure-round-btn"
                onClick={() => {
                  const next = cornersRef.current.slice(0, -1);
                  cornersRef.current = next;
                  setCorners(next);
                }}
                disabled={corners.length === 0}
                aria-label="Deshacer último punto"
              >
                <Undo2 size={20} />
              </button>

              <button
                type="button"
                className={`measure-add-btn ${scanProgress.canCloseLoop ? 'snap-close' : ''}`}
                onClick={handleMarkCorner}
                aria-label={
                  scanProgress.canCloseLoop ? 'Cerrar plano en P1' : `Marcar esquina P${corners.length + 1}`
                }
              >
                {scanProgress.canCloseLoop ? <Check size={30} /> : <Plus size={32} />}
              </button>

              <button
                type="button"
                className={`measure-finish-btn ${corners.length >= 3 ? 'ready' : ''}`}
                onClick={handleStopAndSave}
              >
                {corners.length >= 3 ? 'Crear plano' : 'Guardar video'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Biblioteca de espacios grabados (IndexedDB) */}
      {savedCaptures.length > 0 && mode === 'idle' && (
        <div className="card">
          <div className="card-header between">
            <div className="card-header">
              <Film size={16} />
              <strong>Espacios grabados ({savedCaptures.length})</strong>
            </div>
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
                    {cap.keyframes.length} esquina(s) · {formatDurationMMSS(cap.durationSec)}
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
            <>
              {activeSavedVideoUrl && (
                <video
                  src={activeSavedVideoUrl}
                  controls
                  playsInline
                  className="saved-video-player"
                />
              )}

              {activeSaved.keyframes.length > 0 && (
                <div className="keyframe-strip">
                  {activeSaved.keyframes.map((kf) => (
                    <div key={kf.id} className="keyframe-card">
                      {kf.thumbnailDataUrl ? (
                        <img src={kf.thumbnailDataUrl} alt={kf.label} className="keyframe-thumb" />
                      ) : (
                        <div className="keyframe-thumb placeholder">{kf.label}</div>
                      )}
                      <div className="keyframe-meta">
                        <strong>{kf.label}</strong>
                        <span className="mono">{(kf.distanceMm / 1000).toFixed(2)}m</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="grid-3">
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
                  className="btn-secondary"
                  disabled={!activeSaved.videoBlob}
                  onClick={() => {
                    if (!activeSaved.videoBlob) return;
                    const ext = activeSaved.mimeType.includes('mp4') ? 'mp4' : 'webm';
                    downloadBlob(
                      activeSaved.videoBlob,
                      `${activeSaved.name.replace(/\s+/g, '_')}.${ext}`,
                      activeSaved.mimeType
                    );
                  }}
                >
                  <Download size={14} /> Video
                </button>
                <button
                  type="button"
                  className="btn-secondary danger-outline"
                  onClick={() => handleDeleteSaved(activeSaved.id)}
                >
                  <Trash2 size={14} /> Borrar
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
