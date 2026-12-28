import { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Download,
  Film,
  Lock,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import { isMobileCameraEnvironment, NeuralDepthClient } from '../core/neuralDepthWeb';
import {
  formatMeasureInput,
  formatWallLength,
  parseMeasureInputToMm,
  resizeRoomWallWithLocks,
  resizeSingleWallOnly,
  type MeasureUnit,
} from '../core/roomBounds';
import { formatUncertaintyRange } from '../core/roomColorPalette';
import {
  buildShapeFromDetectedBounds,
  processVideoFileTo3D,
  type VideoTo3DReport,
} from '../core/videoTo3D';
import { computeFloorAreaM2 } from '../core/webxr';
import type { Point2D } from '../core/types';

interface VideoTo3DStudioProps {
  initialCeilingHeightMm: number;
  measureUnit?: MeasureUnit;
  onChangeMeasureUnit?: (unit: MeasureUnit) => void;
  onCancel: () => void;
  onApply: (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
    meshObjText?: string;
  }) => void;
}

type ShapeChoice = 'auto' | 'rect' | 'l_shape' | 'u_shape';

export function VideoTo3DStudio({
  initialCeilingHeightMm,
  measureUnit: propUnit,
  onChangeMeasureUnit,
  onCancel,
  onApply,
}: VideoTo3DStudioProps) {
  const [localUnit, setLocalUnit] = useState<MeasureUnit>('cm');
  const unit: MeasureUnit = propUnit ?? localUnit;
  const [spaceName, setSpaceName] = useState('Video 3D');
  const [cameraHeightM, setCameraHeightM] = useState('1.50');
  const [ceilingM, setCeilingM] = useState(((initialCeilingHeightMm || 2400) / 1000).toFixed(2));
  const [busy, setBusy] = useState(false);
  const [progressStage, setProgressStage] = useState('');
  const [progressPct, setProgressPct] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [report, setReport] = useState<VideoTo3DReport | null>(null);
  const [activeVertices, setActiveVertices] = useState<Point2D[]>([]);
  const [activeShapeChoice, setActiveShapeChoice] = useState<ShapeChoice>('auto');
  const [lockedWalls, setLockedWalls] = useState<number[]>([]);
  const [editingWallIdx, setEditingWallIdx] = useState<number | null>(null);
  const [editingWallInput, setEditingWallInput] = useState('');
  const [lockConflict, setLockConflict] = useState<{
    message: string;
    wallIndices: number[];
  } | null>(null);
  const [copiedHex, setCopiedHex] = useState<string | null>(null);
  const [useNeuralDepth, setUseNeuralDepth] = useState(true);
  const isMobileCamera = useMemo(() => isMobileCameraEnvironment(false), []);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const captureInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeNeuralRef = useRef<NeuralDepthClient | null>(null);

  const handleCancelProcessing = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    activeNeuralRef.current?.dispose();
    activeNeuralRef.current = null;
    setBusy(false);
    setProgressPct(0);
    setProgressStage('Cancelado.');
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (captureInputRef.current) captureInputRef.current.value = '';
  };

  const activeAreaM2 = useMemo(
    () => (activeVertices.length >= 3 ? computeFloorAreaM2(activeVertices) : 0),
    [activeVertices]
  );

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
    setActiveVertices([]);
    setLockedWalls([]);
    setEditingWallIdx(null);
    setLockConflict(null);
    setBusy(true);
    setProgressPct(5);
    setProgressStage('Analizando forma de la pieza...');
    const controller = new AbortController();
    abortRef.current = controller;
    const neuralClient = useNeuralDepth ? new NeuralDepthClient() : null;
    activeNeuralRef.current = neuralClient;
    try {
      let estimateDepth:
        | ((rgba: Uint8ClampedArray, w: number, h: number) => Promise<import('../core/neuralDepthWeb').NeuralDepthMap | null>)
        | undefined;
      if (neuralClient) {
        setProgressStage('Cargando IA de profundidad real (Depth Anything V2)...');
        const ok = await neuralClient.init((st) => {
          if (controller.signal.aborted) return;
          if (st.state === 'loading') {
            setProgressStage(st.message || `Descargando IA: ${st.progressPct}%`);
            setProgressPct(Math.min(35, Math.max(5, Math.round(st.progressPct * 0.35))));
          }
        });
        if (controller.signal.aborted) return;
        if (ok) {
          estimateDepth = (rgba, w, h) => neuralClient.estimateFromRgba(rgba, w, h);
        } else {
          setProgressStage('IA offline no disponible, detectando forma geométrica...');
        }
      }
      const camMm = Math.round((Number(cameraHeightM.replace(',', '.')) || 1.5) * 1000);
      const ceilMm = Math.round((Number(ceilingM.replace(',', '.')) || 2.4) * 1000);
      const res = await processVideoFileTo3D(
        file,
        { cameraHeightMm: camMm, ceilingHeightMm: ceilMm, signal: controller.signal, estimateDepth },
        (stage, pct) => {
          if (controller.signal.aborted) return;
          setProgressStage(stage);
          setProgressPct(pct);
        }
      );
      if (controller.signal.aborted) return;
      setReport(res);
      setActiveVertices(res.vertices);
      setActiveShapeChoice('auto');
      setSpaceName(file.name.replace(/\.[^.]+$/, '').slice(0, 28) || 'Video 3D');
    } catch (err) {
      if (controller.signal.aborted) {
        setProgressStage('Cancelado.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'No se pudo procesar el video.');
      }
    } finally {
      neuralClient?.dispose();
      if (activeNeuralRef.current === neuralClient) {
        activeNeuralRef.current = null;
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (captureInputRef.current) captureInputRef.current.value = '';
    }
  };

  const handleChooseShape = (choice: ShapeChoice) => {
    if (!report) return;
    setActiveShapeChoice(choice);
    setLockedWalls([]);
    setEditingWallIdx(null);
    setLockConflict(null);
    if (choice === 'auto') {
      setActiveVertices(report.vertices);
    } else {
      setActiveVertices(
        buildShapeFromDetectedBounds(choice, report.widthM * 1000, report.depthM * 1000)
      );
    }
  };

  const handleSelectUnit = (next: MeasureUnit) => {
    if (next === unit) return;
    if (editingWallIdx !== null && activeVertices[editingWallIdx]) {
      const parsedMm = parseMeasureInputToMm(editingWallInput, unit);
      if (parsedMm !== null) {
        setEditingWallInput(formatMeasureInput(parsedMm, next));
      } else {
        const a = activeVertices[editingWallIdx];
        const b = activeVertices[(editingWallIdx + 1) % activeVertices.length];
        setEditingWallInput(formatMeasureInput(Math.hypot(b.x - a.x, b.y - a.y), next));
      }
    }
    if (onChangeMeasureUnit) onChangeMeasureUnit(next);
    else setLocalUnit(next);
  };

  const handleOpenWallEdit = (idx: number) => {
    const a = activeVertices[idx];
    const b = activeVertices[(idx + 1) % activeVertices.length];
    if (!a || !b) return;
    setEditingWallIdx(idx);
    setEditingWallInput(formatMeasureInput(Math.hypot(b.x - a.x, b.y - a.y), unit));
    setLockConflict(null);
  };

  const handleConfirmWall = (squareWalls: boolean) => {
    if (editingWallIdx === null || activeVertices.length < 3) return;
    const targetMm = parseMeasureInputToMm(editingWallInput, unit);
    if (targetMm === null) return;
    let nextVerts: Point2D[];
    if (squareWalls) {
      const res = resizeRoomWallWithLocks(activeVertices, editingWallIdx, targetMm, lockedWalls, 10);
      if (!res.applied) {
        if (res.violatedLocks.length > 0) {
          const names = res.violatedLocks.map((i) => `Muro ${i + 1}`).join(', ');
          setLockConflict({
            message: `No se pudo cuadrar sin mover ${names} (bloqueado).`,
            wallIndices: res.violatedLocks,
          });
        }
        return;
      }
      nextVerts = res.vertices;
    } else {
      nextVerts = resizeSingleWallOnly(activeVertices, editingWallIdx, targetMm, 10);
    }
    setActiveVertices(nextVerts);
    setLockedWalls((prev) =>
      prev.includes(editingWallIdx) ? prev : [...prev, editingWallIdx].sort((a, b) => a - b)
    );
    setLockConflict(null);
    setEditingWallIdx(null);
  };

  const previewSvg = (() => {
    if (activeVertices.length < 3) return null;
    const xs = activeVertices.map((p) => p.x);
    const ys = activeVertices.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const w = Math.max(500, Math.max(...xs) - minX);
    const h = Math.max(500, Math.max(...ys) - minY);
    const maxSpan = Math.max(w, h);
    const pad = Math.max(480, maxSpan * 0.22);
    const labelSize = Math.max(115, Math.min(220, maxSpan * 0.044));
    return {
      vb: `${minX - pad} ${minY - pad} ${w + pad * 2} ${h + pad * 2}`,
      pts: activeVertices.map((p) => `${p.x},${p.y}`).join(' '),
      strokeW: Math.max(40, maxSpan * 0.018),
      labelSize,
    };
  })();

  const shapeLabelEs =
    report?.detectedShape === 'l_shape'
      ? 'Forma L'
      : report?.detectedShape === 'u_shape'
        ? 'Forma U'
        : report?.detectedShape === 'rect'
          ? 'Rectángulo'
          : 'Irregular';

  return (
    <div className="card video3d-card">
      <div className="card-header between">
        <div>
          <h2 className="panel-title">Video a 3D (Forma primero)</h2>
          <span className="muted-text">
            Enfocado en detectar la forma de tu pieza (Rectángulo, L, U). Luego ajustas las medidas exactas a mano tocando cada muro.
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
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span className="muted-text">{progressStage} ({progressPct}%)</span>
            <button
              type="button"
              className="btn-danger-compact"
              onClick={handleCancelProcessing}
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      {errorMsg && <p className="scanner-status-note">{errorMsg}</p>}

      {report && (
        <div className="video3d-report">
          <div className="video3d-badge-row">
            <span className={`conf-badge ${report.confidenceLabel}`}>
              <CheckCircle2 size={13} /> {shapeLabelEs} · {activeVertices.length} muros
            </span>
            <span className="measure-pill mono">
              {report.usedNeuralDepth ? 'IA Depth V2 · ' : ''}
              {report.keyframesUsed} frames · {report.coveragePct}%
            </span>
          </div>

          <div className="sketcher-toolbar">
            <button
              type="button"
              className={`chip-btn ${activeShapeChoice === 'auto' ? 'active-chip' : ''}`}
              onClick={() => handleChooseShape('auto')}
            >
              Detectada ({report.vertices.length})
            </button>
            <button
              type="button"
              className={`chip-btn ${activeShapeChoice === 'rect' ? 'active-chip' : ''}`}
              onClick={() => handleChooseShape('rect')}
            >
              Rectángulo
            </button>
            <button
              type="button"
              className={`chip-btn ${activeShapeChoice === 'l_shape' ? 'active-chip' : ''}`}
              onClick={() => handleChooseShape('l_shape')}
            >
              Forma L
            </button>
            <button
              type="button"
              className={`chip-btn ${activeShapeChoice === 'u_shape' ? 'active-chip' : ''}`}
              onClick={() => handleChooseShape('u_shape')}
            >
              Forma U
            </button>
            {lockedWalls.length > 0 && (
              <button
                type="button"
                className="chip-btn active-chip"
                onClick={() => {
                  setLockedWalls([]);
                  setLockConflict(null);
                }}
              >
                <Unlock size={12} /> Soltar ({lockedWalls.length})
              </button>
            )}
          </div>

          <span className="muted-text">
            Toca cualquier medida para escribir el largo real. Cada pared editada se bloquea (🔒).
          </span>

          {previewSvg && (
            <svg viewBox={previewSvg.vb} className="calib-preview-svg interactive-plan">
              <polygon
                points={previewSvg.pts}
                fill="rgba(56, 189, 248, 0.16)"
                stroke="#38bdf8"
                strokeWidth={previewSvg.strokeW}
                strokeLinejoin="round"
              />
              {activeVertices.map((a, idx) => {
                const b = activeVertices[(idx + 1) % activeVertices.length];
                const mx = (a.x + b.x) * 0.5;
                const my = (a.y + b.y) * 0.5;
                const lenMm = Math.hypot(b.x - a.x, b.y - a.y);
                const isLocked = lockedWalls.includes(idx);
                const isEdit = editingWallIdx === idx;
                const pillW = Math.max(isLocked ? 860 : 760, previewSvg.labelSize * (isLocked ? 5.6 : 4.9));
                const pillH = Math.max(240, previewSvg.labelSize * 1.55);
                const txt = `${isLocked ? '🔒 ' : ''}${formatWallLength(lenMm, unit)}`;
                return (
                  <g
                    key={`vw-${idx}`}
                    className="floorplan-wall-pill"
                    onClick={() => handleOpenWallEdit(idx)}
                  >
                    <rect
                      x={mx - pillW * 0.5}
                      y={my - pillH * 0.5}
                      width={pillW}
                      height={pillH}
                      rx={pillH * 0.5}
                      fill={isEdit ? '#15803d' : 'rgba(15, 23, 42, 0.94)'}
                      stroke={isEdit ? '#4ade80' : isLocked ? '#22c55e' : '#38bdf8'}
                      strokeWidth={Math.max(16, previewSvg.labelSize * (isLocked ? 0.16 : 0.12))}
                    />
                    <text
                      x={mx}
                      y={my}
                      fill="#f8fafc"
                      fontSize={Math.round(previewSvg.labelSize * 0.88)}
                      fontWeight="700"
                      textAnchor="middle"
                      dominantBaseline="central"
                      pointerEvents="none"
                    >
                      {txt}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}

          {editingWallIdx !== null && (
            <div className="sketcher-inline-edit">
              <strong>Muro {editingWallIdx + 1}:</strong>
              <input
                type="text"
                inputMode="decimal"
                placeholder={unit === 'cm' ? 'Ej: 295' : 'Ej: 2,95'}
                value={editingWallInput}
                onChange={(e) => setEditingWallInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleConfirmWall(true);
                  if (e.key === 'Escape') setEditingWallIdx(null);
                }}
              />
              <div className="unit-toggle" role="group" aria-label="Unidad">
                <button
                  type="button"
                  className={`unit-toggle-btn ${unit === 'm' ? 'active' : ''}`}
                  onClick={() => handleSelectUnit('m')}
                >
                  m
                </button>
                <button
                  type="button"
                  className={`unit-toggle-btn ${unit === 'cm' ? 'active' : ''}`}
                  onClick={() => handleSelectUnit('cm')}
                >
                  cm
                </button>
              </div>
              <button
                type="button"
                className="btn-primary compact"
                onClick={() => handleConfirmWall(true)}
              >
                Cuadrar paredes
              </button>
              <button
                type="button"
                className="btn-secondary compact"
                onClick={() => handleConfirmWall(false)}
              >
                Solo este muro
              </button>
              <button
                type="button"
                className={`chip-btn ${lockedWalls.includes(editingWallIdx) ? 'active-chip' : ''}`}
                onClick={() => {
                  setLockedWalls((prev) =>
                    prev.includes(editingWallIdx)
                      ? prev.filter((i) => i !== editingWallIdx)
                      : [...prev, editingWallIdx].sort((a, b) => a - b)
                  );
                  setLockConflict(null);
                }}
              >
                {lockedWalls.includes(editingWallIdx) ? (
                  <>
                    <Lock size={12} /> Bloqueado
                  </>
                ) : (
                  <>
                    <Unlock size={12} /> Libre
                  </>
                )}
              </button>
              <button
                type="button"
                className="banner-close"
                onClick={() => {
                  setEditingWallIdx(null);
                  setLockConflict(null);
                }}
                aria-label="Cerrar editor"
              >
                <X size={15} />
              </button>
            </div>
          )}

          {lockConflict && (
            <div className="lock-conflict-note" role="alert">
              <span>🔒 {lockConflict.message}</span>
              <button
                type="button"
                className="btn-danger-compact"
                onClick={() => {
                  const drop = new Set(lockConflict.wallIndices);
                  setLockedWalls((prev) => prev.filter((i) => !drop.has(i)));
                  setLockConflict(null);
                }}
              >
                <Unlock size={12} /> Desbloquear conflicto
              </button>
            </div>
          )}

          <div className="video3d-metrics">
            <div>
              <strong>Área actual:</strong> {activeAreaM2} m²{' '}
              <span className="muted-text">(ref. video: {formatUncertaintyRange(report.areaRangeM2, 'm²')})</span>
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
                  vertices: activeVertices.length >= 3 ? activeVertices : report.vertices,
                  ceilingHeightMm: report.ceilingHeightMm,
                  meshObjText: undefined,
                })
              }
            >
              Abrir plano 3D ({activeAreaM2} m²)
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
