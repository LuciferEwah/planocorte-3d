import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Crosshair,
  Download,
  Film,
  MapPin,
  Square,
  Trash2,
  Undo2,
  Upload,
  Video,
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
import { computeFloorAreaM2, computeWallLengthsMm } from '../core/webxr';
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
  const [spaceName, setSpaceName] = useState(currentRoomName || 'Espacio grabado');
  const [cameraHeightCm, setCameraHeightCm] = useState(150);
  const [manualDistanceM, setManualDistanceM] = useState(2.5);
  const [manualHeadingDeg, setManualHeadingDeg] = useState(0);
  const [useManualDist, setUseManualDist] = useState(false);
  const [ceilingHeightMm, setCeilingHeightMm] = useState(currentCeilingHeightMm);

  const [gyroActive, setGyroActive] = useState(false);
  const [liveHeadingDeg, setLiveHeadingDeg] = useState(0);
  const [liveBetaDeg, setLiveBetaDeg] = useState(65);

  const [corners, setCorners] = useState<CapturedCorner[]>([]);
  const [savedCaptures, setSavedCaptures] = useState<RecordedSpaceCapture[]>([]);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [activeSavedVideoUrl, setActiveSavedVideoUrl] = useState<string | null>(null);
  const [uploadedVideoUrl, setUploadedVideoUrl] = useState<string | null>(null);
  const [uploadedFileBlob, setUploadedFileBlob] = useState<Blob | null>(null);
  const [uploadedMime, setUploadedMime] = useState<string>('video/mp4');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const startTimeRef = useRef<number>(0);

  // Cargar espacios grabados desde IndexedDB al abrir la app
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

  // Crear y revocar URL del video guardado seleccionado sin fugas de memoria
  useEffect(() => {
    if (!activeSaved?.videoBlob) {
      setActiveSavedVideoUrl(null);
      return;
    }
    const url = URL.createObjectURL(activeSaved.videoBlob);
    setActiveSavedVideoUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [activeSaved?.id, activeSaved?.videoBlob]);

  // Limpiar cámara y URLs al desmontar
  useEffect(() => {
    return () => {
      stopMediaResources();
      if (uploadedVideoUrl) URL.revokeObjectURL(uploadedVideoUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Escuchar orientación del dispositivo mientras se graba en vivo
  useEffect(() => {
    if (mode !== 'live') return;
    let receivedAny = false;
    const onOrientation = (e: DeviceOrientationEvent) => {
      if (typeof e.alpha === 'number' && Number.isFinite(e.alpha)) {
        receivedAny = true;
        setGyroActive(true);
        setLiveHeadingDeg(Math.round((360 - e.alpha) % 360));
      }
      if (typeof e.beta === 'number' && Number.isFinite(e.beta)) {
        receivedAny = true;
        setLiveBetaDeg(Math.round(e.beta));
      }
    };
    window.addEventListener('deviceorientation', onOrientation);
    const fallbackTimer = window.setTimeout(() => {
      if (!receivedAny) {
        setGyroActive(false);
        setUseManualDist(true);
      }
    }, 1200);
    return () => {
      window.removeEventListener('deviceorientation', onOrientation);
      window.clearTimeout(fallbackTimer);
    };
  }, [mode]);

  const stopMediaResources = () => {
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
  };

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

  const currentTiltDownDeg = useMemo(
    () => Math.max(6, Math.min(82, 90 - liveBetaDeg)),
    [liveBetaDeg]
  );

  const liveDistanceMm = useMemo(() => {
    if (useManualDist || !gyroActive) {
      return Math.round(Math.max(500, Math.min(12000, manualDistanceM * 1000)));
    }
    return estimateFloorDistanceMm(cameraHeightCm * 10, currentTiltDownDeg);
  }, [useManualDist, gyroActive, manualDistanceM, cameraHeightCm, currentTiltDownDeg]);

  const activeHeading = gyroActive && mode === 'live' ? liveHeadingDeg : manualHeadingDeg;

  const handleStartLiveRecording = async () => {
    setStatusMsg('Activando cámara...');
    await requestOrientationPermissionIfNeeded();
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatusMsg('Tu navegador no permite acceso a la cámara. Usa "Subir video grabado".');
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

      // Enlazar stream cuando el <video> esté montado
      requestAnimationFrame(() => {
        if (videoRef.current && streamRef.current) {
          videoRef.current.srcObject = streamRef.current;
          videoRef.current.play().catch(() => {});
        }
      });

      setStatusMsg('Apunta al piso en cada esquina y toca "+ Marcar esquina".');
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
    setGyroActive(false);
    setMode('review_upload');
    setStatusMsg('Video cargado. Pausa en cada esquina, ajusta ángulo/distancia y toca "+ Marcar esquina".');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleMarkCorner = () => {
    const idx = corners.length + 1;
    const distMm = liveDistanceMm;
    const heading = activeHeading;
    const pointMm = projectCornerPointMm(distMm, heading);
    const thumb = captureThumbnail();

    const corner: CapturedCorner = {
      id: `corner-${Date.now()}-${idx}`,
      label: `P${idx}`,
      pointMm,
      distanceMm: distMm,
      headingDeg: heading,
      tiltDownDeg: currentTiltDownDeg,
      thumbnailDataUrl: thumb,
    };
    setCorners((prev) => [...prev, corner]);
    // Auto-avanzar ángulo 90° en modo manual para agilizar habitaciones rectangulares
    if (!gyroActive || mode === 'review_upload') {
      setManualHeadingDeg((h) => (h + 90) % 360);
    }
    setStatusMsg(
      `Esquina P${idx} marcada (${(distMm / 1000).toFixed(2)} m · ${heading}°).`
    );
  };

  const handleMeasureCeiling = () => {
    const tiltUpDeg = gyroActive ? Math.max(8, liveBetaDeg - 90) : 32;
    const estimated = estimateCeilingHeightMm(cameraHeightCm * 10, liveDistanceMm, tiltUpDeg);
    setCeilingHeightMm(estimated);
    setStatusMsg(`Altura de cielo estimada: ${(estimated / 1000).toFixed(2)} m.`);
  };

  const handleStopAndSave = async () => {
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

    const builtVertices = buildRoomVerticesFromCaptures(corners, 50);
    const finalVertices: Point2D[] =
      builtVertices.length >= 3
        ? builtVertices
        : [
            { x: 0, y: 0 },
            { x: 4000, y: 0 },
            { x: 4000, y: 3200 },
            { x: 0, y: 3200 },
          ];

    const areaM2 = computeFloorAreaM2(finalVertices);
    const entry: RecordedSpaceCapture = {
      id: `cap-${Date.now()}`,
      name: spaceName.trim() || 'Espacio grabado',
      createdAt: Date.now(),
      durationSec: finalDuration,
      mimeType: finalMime,
      videoBlob: recordedBlob,
      keyframes: corners,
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

    onApplyCapturedRoom({
      name: entry.name,
      vertices: entry.vertices,
      ceilingHeightMm: entry.ceilingHeightMm,
    });

    if (uploadedVideoUrl) {
      URL.revokeObjectURL(uploadedVideoUrl);
      setUploadedVideoUrl(null);
      setUploadedFileBlob(null);
    }
    setMode('idle');
    setStatusMsg(
      builtVertices.length >= 3
        ? `¡Guardado! "${entry.name}" (${entry.areaM2} m², ${corners.length} esquinas) cargado al plano 3D.`
        : `Video guardado en "${entry.name}". Marca al menos 3 esquinas o ajusta las medidas abajo en el plano 2D.`
    );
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

  const previewVertices = useMemo(() => buildRoomVerticesFromCaptures(corners, 50), [corners]);
  const previewLengths = useMemo(() => computeWallLengthsMm(previewVertices), [previewVertices]);
  const miniBounds = useMemo(() => {
    if (previewVertices.length === 0) return { minX: 0, minY: 0, w: 4000, h: 3000 };
    const xs = previewVertices.map((p) => p.x);
    const ys = previewVertices.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return {
      minX,
      minY,
      w: Math.max(500, Math.max(...xs) - minX),
      h: Math.max(500, Math.max(...ys) - minY),
    };
  }, [previewVertices]);

  // Atajo Espacio para marcar esquina rápido durante la grabación
  useEffect(() => {
    if (mode === 'idle') return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        handleMarkCorner();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className="recorder-hero">
      {mode === 'idle' ? (
        <div className="card recorder-hero-card">
          <div className="card-header between">
            <div className="card-header">
              <Video size={20} className="accent-sky" />
              <div>
                <h2 className="panel-title">Grabar Espacio → Plano 3D</h2>
                <span className="muted-text">
                  Graba con la cámara, marca cada esquina y queda guardado en tu dispositivo.
                </span>
              </div>
            </div>
          </div>

          <div className="steps-strip">
            <span className="step-pill">1. Graba el cuarto</span>
            <span className="step-pill">2. Marca P1..Pn</span>
            <span className="step-pill">3. Plano 3D listo</span>
          </div>

          <button
            type="button"
            className="btn-record-hero full-width"
            onClick={handleStartLiveRecording}
          >
            <span className="rec-dot" /> Grabar espacio con cámara
          </button>

          <div className="grid-2">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} /> Subir video grabado
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={onStartWebXR}
              disabled={!xrSupported}
              title={xrSupported ? 'Escaneo ARCore WebXR' : 'Requiere Android con ARCore'}
            >
              <Camera size={15} /> {xrSupported ? 'Escáner AR' : 'AR (Android)'}
            </button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*"
            hidden
            onChange={(e) => handleUploadVideoFile(e.target.files?.[0] ?? null)}
          />
          {statusMsg && <p className="info-note">{statusMsg}</p>}
        </div>
      ) : (
        <div className="card recorder-studio-card">
          <div className="card-header between">
            <strong>{mode === 'live' ? 'Grabando espacio' : 'Marcando esquinas en video'}</strong>
            <div className="row-actions">
              {mode === 'live' && (
                <span className="rec-badge">● REC {formatDurationMMSS(elapsedSec)}</span>
              )}
              <button
                type="button"
                className="chip-btn"
                onClick={handleCancelRecording}
              >
                Cancelar
              </button>
            </div>
          </div>

          <div className="recorder-viewport">
            <video
              ref={videoRef}
              className="recorder-video"
              src={mode === 'review_upload' ? uploadedVideoUrl ?? undefined : undefined}
              playsInline
              muted={mode === 'live'}
              autoPlay={mode === 'live'}
              controls={mode === 'review_upload'}
            />

            <div className="reticle-overlay">
              <Crosshair size={34} />
              <span className="reticle-readout mono">
                {(liveDistanceMm / 1000).toFixed(2)} m · {activeHeading}°
              </span>
            </div>

            {previewVertices.length >= 2 && (
              <svg
                className="live-mini-plan"
                viewBox={`${miniBounds.minX - 400} ${miniBounds.minY - 400} ${miniBounds.w + 800} ${miniBounds.h + 800}`}
              >
                <polygon
                  points={previewVertices.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="rgba(56, 189, 248, 0.25)"
                  stroke="#38bdf8"
                  strokeWidth={Math.max(40, miniBounds.w * 0.025)}
                  strokeLinejoin="round"
                />
                {previewVertices.map((p, i) => (
                  <circle
                    key={i}
                    cx={p.x}
                    cy={p.y}
                    r={Math.max(90, miniBounds.w * 0.04)}
                    fill="#f59e0b"
                  />
                ))}
              </svg>
            )}
          </div>

          <label className="field">
            <span>Nombre del espacio a guardar</span>
            <input
              type="text"
              value={spaceName}
              onChange={(e) => setSpaceName(e.target.value)}
              placeholder="Ej: Cocina casa"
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
                value={useManualDist || !gyroActive ? manualDistanceM : Number((liveDistanceMm / 1000).toFixed(2))}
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
                value={activeHeading}
                onChange={(e) => {
                  setGyroActive(false);
                  setManualHeadingDeg(Number(e.target.value) || 0);
                }}
              />
            </label>
            <label className="field">
              <span>Alt. cámara (cm)</span>
              <input
                type="number"
                min={60}
                max={220}
                step={5}
                value={cameraHeightCm}
                onChange={(e) => setCameraHeightCm(Math.max(60, Number(e.target.value) || 150))}
              />
            </label>
          </div>

          <div className="grid-2">
            <button type="button" className="btn-primary" onClick={handleMarkCorner}>
              <MapPin size={16} /> Marcar esquina (P{corners.length + 1})
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setCorners((prev) => prev.slice(0, -1))}
              disabled={corners.length === 0}
            >
              <Undo2 size={15} /> Deshacer ({corners.length})
            </button>
          </div>

          <div className="grid-2">
            <button type="button" className="btn-secondary" onClick={handleMeasureCeiling}>
              Cielo: {(ceilingHeightMm / 1000).toFixed(2)} m
            </button>
            <button type="button" className="btn-save-capture" onClick={handleStopAndSave}>
              <Square size={15} /> Detener y guardar plano
            </button>
          </div>

          {previewLengths.length >= 2 && (
            <div className="muted-text mono">
              Muros: {previewLengths.map((l, i) => `M${i + 1}:${(l / 1000).toFixed(2)}m`).join(' · ')}
            </div>
          )}
          {statusMsg && <p className="info-note">{statusMsg}</p>}
        </div>
      )}

      {/* Biblioteca de espacios grabados (persistidos en IndexedDB) */}
      {savedCaptures.length > 0 && mode === 'idle' && (
        <div className="card">
          <div className="card-header between">
            <div className="card-header">
              <Film size={16} className="accent-amber" />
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
                    {cap.areaM2} m² · {cap.keyframes.length} esquina(s) ·{' '}
                    {formatDurationMMSS(cap.durationSec)}
                  </div>
                </div>
                <CheckCircle2 size={15} className={activeSaved?.id === cap.id ? 'accent-sky' : 'muted-text'} />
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
