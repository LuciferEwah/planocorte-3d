import { useMemo, useRef, useState } from 'react';
import { AlertTriangle, Camera, CheckCircle2, Download, Film, Ruler, Upload, X } from 'lucide-react';
import { isMobileCameraEnvironment, NeuralDepthClient } from '../core/neuralDepthWeb';
import { formatUncertaintyRange } from '../core/roomColorPalette';
import {
  calibrateVideoReportByWall,
  processVideoFileTo3D,
  type VideoTo3DReport,
} from '../core/videoTo3D';
import type { Point2D } from '../core/types';

interface VideoTo3DStudioProps {
  initialCeilingHeightMm: number;
  onCancel: () => void;
  onApply: (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
    meshObjText?: string;
  }) => void;
}

export function VideoTo3DStudio({
  initialCeilingHeightMm,
  onCancel,
  onApply,
}: VideoTo3DStudioProps) {
  const [spaceName, setSpaceName] = useState('Video 3D');
  const [cameraHeightM, setCameraHeightM] = useState('1.50');
  const [ceilingM, setCeilingM] = useState(((initialCeilingHeightMm || 2400) / 1000).toFixed(2));
  const [busy, setBusy] = useState(false);
  const [progressStage, setProgressStage] = useState('');
  const [progressPct, setProgressPct] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [report, setReport] = useState<VideoTo3DReport | null>(null);
  const [calibWallM, setCalibWallM] = useState('');
  const [copiedHex, setCopiedHex] = useState<string | null>(null);
  const [useNeuralDepth, setUseNeuralDepth] = useState(true);
  const isMobileCamera = useMemo(() => isMobileCameraEnvironment(false), []);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const captureInputRef = useRef<HTMLInputElement | null>(null);

  const handleDownloadPly = () => {
    if (!report || !report.plyText) return;
    const blob = new Blob([report.plyText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(spaceName.trim() || 'video3d').replace(/\s+/g, '_')}.ply`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleFile = async (file: File | null) => {
    if (!file) return;
    setErrorMsg(null);
    setReport(null);
    setBusy(true);
    setProgressPct(5);
    setProgressStage('Analizando video localmente...');
    const neuralClient = useNeuralDepth ? new NeuralDepthClient() : null;
    try {
      let estimateDepth:
        | ((rgba: Uint8ClampedArray, w: number, h: number) => Promise<import('../core/neuralDepthWeb').NeuralDepthMap | null>)
        | undefined;
      if (neuralClient) {
        setProgressStage('Cargando IA de profundidad real (Depth Anything V2)...');
        const ok = await neuralClient.init((st) => {
          if (st.state === 'loading') {
            setProgressStage(st.message || `Descargando IA: ${st.progressPct}%`);
            setProgressPct(Math.min(35, Math.max(5, Math.round(st.progressPct * 0.35))));
          }
        });
        if (ok) {
          estimateDepth = (rgba, w, h) => neuralClient.estimateFromRgba(rgba, w, h);
        } else {
          setProgressStage('IA offline no disponible, usando reconstrucción geométrica...');
        }
      }
      const camMm = Math.round((Number(cameraHeightM.replace(',', '.')) || 1.5) * 1000);
      const ceilMm = Math.round((Number(ceilingM.replace(',', '.')) || 2.4) * 1000);
      const res = await processVideoFileTo3D(
        file,
        { cameraHeightMm: camMm, ceilingHeightMm: ceilMm, estimateDepth },
        (stage, pct) => {
          setProgressStage(stage);
          setProgressPct(pct);
        }
      );
      setReport(res);
      if (res.vertices.length >= 2) {
        const lenM = Math.hypot(res.vertices[1].x - res.vertices[0].x, res.vertices[1].y - res.vertices[0].y) / 1000;
        setCalibWallM(lenM.toFixed(2));
      }
      setSpaceName(file.name.replace(/\.[^.]+$/, '').slice(0, 28) || 'Video 3D');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo procesar el video.');
    } finally {
      neuralClient?.dispose();
      setBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (captureInputRef.current) captureInputRef.current.value = '';
    }
  };

  const handleCalibrate = () => {
    if (!report) return;
    const m = Number(calibWallM.replace(',', '.'));
    if (!Number.isFinite(m) || m < 0.4) return;
    setReport(calibrateVideoReportByWall(report, 0, m));
  };

  const previewSvg = (() => {
    if (!report || report.vertices.length < 3) return null;
    const xs = report.vertices.map((p) => p.x);
    const ys = report.vertices.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const w = Math.max(500, Math.max(...xs) - minX);
    const h = Math.max(500, Math.max(...ys) - minY);
    const pad = Math.max(400, Math.max(w, h) * 0.16);
    return {
      vb: `${minX - pad} ${minY - pad} ${w + pad * 2} ${h + pad * 2}`,
      pts: report.vertices.map((p) => `${p.x},${p.y}`).join(' '),
      strokeW: Math.max(40, Math.max(w, h) * 0.018),
    };
  })();

  return (
    <div className="card video3d-card">
      <div className="card-header between">
        <div>
          <h2 className="panel-title">Video a 3D (Local, sin servidor)</h2>
          <span className="muted-text">
            Inspirado en <code>Srijjit-V/video-to-3d</code>: frames nítidos, consenso 2+ vistas y rangos de confianza reales.
          </span>
        </div>
        <button type="button" className="measure-icon-btn small" onClick={onCancel} aria-label="Volver">
          <X size={16} />
        </button>
      </div>

      <div className="grid-2">
        <label className="field">
          <span>Altura cámara (m)</span>
          <input
            type="number"
            min={0.6}
            max={2.2}
            step={0.05}
            value={cameraHeightM}
            onChange={(e) => setCameraHeightM(e.target.value)}
            disabled={busy}
          />
        </label>
        <label className="field">
          <span>Altura cielo (m)</span>
          <input
            type="number"
            min={1.8}
            max={5.0}
            step={0.05}
            value={ceilingM}
            onChange={(e) => setCeilingM(e.target.value)}
            disabled={busy}
          />
        </label>
      </div>

      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={useNeuralDepth}
          disabled={busy}
          onChange={(e) => setUseNeuralDepth(e.target.checked)}
        />
        <span>IA Profundidad Real (Depth Anything V2 Metric Indoor · WebGPU/WASM)</span>
      </label>

      {isMobileCamera && (
        <>
          <input
            ref={captureInputRef}
            type="file"
            accept="video/*"
            capture="environment"
            style={{ display: 'none' }}
            onChange={(e) => void handleFile(e.target.files?.[0] ?? null)}
          />
          <button
            type="button"
            className="btn-scanner-start full-width"
            disabled={busy}
            onClick={() => captureInputRef.current?.click()}
          >
            <Camera size={17} />
            {busy ? 'Procesando en tu celular...' : 'Grabar video con cámara (con IA real)'}
          </button>
        </>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="video/*"
        style={{ display: 'none' }}
        onChange={(e) => void handleFile(e.target.files?.[0] ?? null)}
      />

      <button
        type="button"
        className={isMobileCamera ? 'btn-secondary full-width' : 'btn-scanner-start full-width'}
        disabled={busy}
        onClick={() => fileInputRef.current?.click()}
      >
        {busy ? <Film size={17} /> : <Upload size={17} />}
        {busy ? 'Procesando en tu dispositivo...' : 'Elegir video recorrido (.mp4 / .mov / .webm)'}
      </button>

      {busy && (
        <div className="video3d-progress">
          <div className="video3d-progress-bar">
            <div className="video3d-progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
          <span className="muted-text">{progressStage} ({progressPct}%)</span>
        </div>
      )}

      {errorMsg && <p className="scanner-status-note">{errorMsg}</p>}

      {report && (
        <div className="video3d-report">
          <div className="video3d-badge-row">
            <span className={`conf-badge ${report.confidenceLabel}`}>
              <CheckCircle2 size={13} /> Confianza {report.confidenceLabel} ({report.confidenceScore}/100)
            </span>
            <span className="measure-pill mono">
              {report.usedNeuralDepth ? 'IA Depth V2 · ' : ''}
              {report.keyframesUsed} frames · {report.fusedPointsCount} pts 3D · {report.coveragePct}%
            </span>
          </div>

          {previewSvg && (
            <svg viewBox={previewSvg.vb} className="calib-preview-svg">
              <polygon
                points={previewSvg.pts}
                fill="rgba(56, 189, 248, 0.16)"
                stroke="#38bdf8"
                strokeWidth={previewSvg.strokeW}
                strokeLinejoin="round"
              />
              <line
                x1={report.vertices[0].x}
                y1={report.vertices[0].y}
                x2={report.vertices[1].x}
                y2={report.vertices[1].y}
                stroke="#22c55e"
                strokeWidth={previewSvg.strokeW * 1.4}
              />
            </svg>
          )}

          <div className="video3d-metrics">
            <div>
              <strong>Ancho:</strong> {report.widthM.toFixed(2)} m{' '}
              <span className="muted-text">({formatUncertaintyRange(report.widthRangeM, 'm')})</span>
            </div>
            <div>
              <strong>Largo:</strong> {report.depthM.toFixed(2)} m{' '}
              <span className="muted-text">({formatUncertaintyRange(report.depthRangeM, 'm')})</span>
            </div>
            <div>
              <strong>Área:</strong> {report.areaM2} m²{' '}
              <span className="muted-text">({formatUncertaintyRange(report.areaRangeM2, 'm²')})</span>
            </div>
          </div>

          {report.palette.length > 0 && (
            <div className="video3d-palette">
              <span className="muted-text">Paleta dominante (toca para copiar):</span>
              <div className="video3d-swatches">
                {report.palette.map((sw) => (
                  <button
                    key={sw.hex}
                    type="button"
                    className="color-swatch-chip"
                    onClick={() => {
                      navigator.clipboard?.writeText(sw.hex).catch(() => {});
                      setCopiedHex(sw.hex);
                      window.setTimeout(() => setCopiedHex(null), 1500);
                    }}
                  >
                    <span className="color-swatch-dot" style={{ background: sw.hex }} />
                    <span className="mono">{copiedHex === sw.hex ? '¡Copiado!' : sw.hex}</span>
                    <span className="muted-text">{sw.sharePct}%</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {report.warnings.length > 0 && (
            <div className="video3d-warnings">
              {report.warnings.map((w, i) => (
                <div key={i} className="video3d-warn-row">
                  <AlertTriangle size={13} /> <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          <div className="sketcher-inline-edit">
            <Ruler size={14} />
            <span>Muro verde (m):</span>
            <input
              type="number"
              min={0.4}
              max={40}
              step={0.05}
              value={calibWallM}
              onChange={(e) => setCalibWallM(e.target.value)}
            />
            <button type="button" className="btn-secondary" onClick={handleCalibrate}>
              Calibrar
            </button>
          </div>

          <label className="field">
            <span>Nombre del espacio</span>
            <input type="text" value={spaceName} onChange={(e) => setSpaceName(e.target.value)} />
          </label>

          <div className="grid-2">
            <button
              type="button"
              className="btn-secondary"
              onClick={handleDownloadPly}
              disabled={!report.plyText}
            >
              <Download size={15} /> Descargar .PLY
            </button>
            <button
              type="button"
              className="btn-finish-green"
              onClick={() =>
                onApply({
                  name: spaceName.trim() || 'Video 3D',
                  vertices: report.vertices,
                  ceilingHeightMm: report.ceilingHeightMm,
                  meshObjText: report.meshObjText,
                })
              }
            >
              Abrir plano 3D ({report.areaM2} m²)
            </button>
          </div>
        </div>
      )}

      <p className="muted-text">
        Privacidad total: tu video se procesa <strong>100% en tu teléfono/PC</strong> y nunca se sube a ningún servidor.
      </p>
    </div>
  );
}
