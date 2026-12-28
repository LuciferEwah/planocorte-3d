import { useEffect, useRef, useState } from 'react';
import { DoorOpen, Plus, Ruler, Sparkles, Trash2, Upload, X } from 'lucide-react';
import type { SubHistoryController } from './FreehandRoomSketcher';
import { RoomRecorderStudio } from './RoomRecorderStudio';
import { getRoomBounds, type MeasureUnit } from '../core/roomBounds';
import {
  DEFAULT_SCAN_TRANSFORM,
  ROOM_PRESETS,
  type CustomModel,
  type OpeningKind,
  type Point2D,
  type RoomConfig,
  type ScanTransform,
  type WallOpening,
} from '../core/types';
import {
  buildVerticesFromWallSegments,
  checkWebXRStatus,
  snapToGridMm,
  startInteractiveARCapture,
  type WebXRSessionStatus,
} from '../core/webxr';

interface CapturePanelProps {
  section?: 'record' | 'settings';
  room: RoomConfig;
  onChangeRoom: (room: RoomConfig, options?: { coalesce?: boolean }) => void;
  onAppendModels?: (models: CustomModel[]) => void;
  onOpenPlan?: () => void;
  onRegisterHistory?: (ctrl: SubHistoryController | null) => void;
  measureUnit?: MeasureUnit;
  onChangeMeasureUnit?: (unit: MeasureUnit) => void;
  externalScanName: string | null;
  externalScanMeta: { boundsMm: { widthMm: number; heightMm: number; depthMm: number }; triangleCount: number } | null;
  scanFootprint2D: Point2D[];
  scanTransform: ScanTransform;
  onLoadExternalScan: (file: File) => Promise<void>;
  onChangeScanTransform: (next: ScanTransform) => void;
  onClearExternalScan: () => void;
}

export function CapturePanel({
  section = 'settings',
  room,
  onChangeRoom,
  onAppendModels,
  onOpenPlan,
  onRegisterHistory,
  measureUnit,
  onChangeMeasureUnit,
  externalScanName,
  externalScanMeta,
  scanFootprint2D,
  scanTransform,
  onLoadExternalScan,
  onChangeScanTransform,
  onClearExternalScan,
}: CapturePanelProps) {
  const [xrStatus, setXrStatus] = useState<WebXRSessionStatus | null>(null);
  const [arFeedback, setArFeedback] = useState<string | null>(null);
  const [arActive, setArActive] = useState(false);
  const [scanFeedback, setScanFeedback] = useState<string | null>(null);
  const [wallSegments, setWallSegments] = useState<Array<{ lengthMm: number; turnDeg: number }>>([
    { lengthMm: 4000, turnDeg: 90 },
    { lengthMm: 3200, turnDeg: 90 },
    { lengthMm: 4000, turnDeg: 90 },
  ]);

  const scanInputRef = useRef<HTMLInputElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const arCtrlRef = useRef<{ undoLast: () => void; finish: () => void } | null>(null);

  useEffect(() => {
    let active = true;
    checkWebXRStatus().then((status) => {
      if (active) setXrStatus(status);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleARClick = async () => {
    setArFeedback('Iniciando sesión WebXR AR...');
    setArActive(true);
    try {
      const res = await startInteractiveARCapture({
        domOverlayRoot: overlayRef.current ?? undefined,
        onControllerReady: (ctrl) => {
          arCtrlRef.current = ctrl;
        },
        onCornerCaptured: (_pt, total) => {
          setArFeedback(`Esquinas capturadas: ${total}. Toca más esquinas o pulsa Finalizar.`);
        },
        onStatus: (msg) => setArFeedback(msg),
      });
      setArFeedback(res.message);
      if (res.ok && res.points.length >= 3) {
        onChangeRoom(
          {
            ...room,
            vertices: res.points,
            openings: [],
          },
          { coalesce: false }
        );
      }
    } finally {
      arCtrlRef.current = null;
      setArActive(false);
    }
  };

  const handleApplyCapturedRoom = (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
    openings?: WallOpening[];
    extraModels?: CustomModel[];
    meshObjText?: string;
  }) => {
    onChangeRoom(
      {
        ...room,
        name: payload.name,
        vertices: payload.vertices,
        ceilingHeightMm: payload.ceilingHeightMm,
        openings: payload.openings ?? [],
      },
      { coalesce: false }
    );
    if (payload.extraModels && payload.extraModels.length > 0) {
      onAppendModels?.(payload.extraModels);
    }
    if (payload.meshObjText) {
      const file = new File(
        [payload.meshObjText],
        `${payload.name.replace(/\s+/g, '_')}_arcore.obj`,
        { type: 'text/plain' }
      );
      void onLoadExternalScan(file).catch(() => {});
    }
    onOpenPlan?.();
  };

  const handleScanFileChange = async (file: File | null) => {
    if (!file) return;
    setScanFeedback(`Cargando ${file.name}...`);
    try {
      await onLoadExternalScan(file);
      setScanFeedback(`Escaneo "${file.name}" cargado en el visor 3D como guía.`);
    } catch (err) {
      setScanFeedback(err instanceof Error ? err.message : 'Error al leer el archivo 3D.');
    } finally {
      if (scanInputRef.current) scanInputRef.current.value = '';
    }
  };

  const handleTraceScanToRoom = () => {
    if (scanFootprint2D.length < 3) {
      setScanFeedback('El escaneo no tiene suficientes puntos para calcar el contorno.');
      return;
    }
    const scale = scanTransform.scale;
    const rotRad = (scanTransform.rotationDeg * Math.PI) / 180;
    const cos = Math.cos(rotRad);
    const sin = Math.sin(rotRad);
    const raw = scanFootprint2D.map((p) => {
      const sx = p.x * scale;
      const sy = p.y * scale;
      return {
        x: sx * cos - sy * sin,
        y: sx * sin + sy * cos,
      };
    });
    const minX = Math.min(...raw.map((p) => p.x));
    const minY = Math.min(...raw.map((p) => p.y));
    const normalized = raw.map((p) => ({
      x: snapToGridMm(p.x - minX, 50),
      y: snapToGridMm(p.y - minY, 50),
    }));
    const ceilingHeightMm = externalScanMeta
      ? Math.max(2000, Math.min(4500, snapToGridMm(externalScanMeta.boundsMm.heightMm * scale, 50)))
      : room.ceilingHeightMm;
    onChangeRoom(
      {
        ...room,
        vertices: normalized,
        ceilingHeightMm,
        openings: [],
      },
      { coalesce: false }
    );
    setScanFeedback(
      `Contorno calcado al plano (${normalized.length} esquinas, cielo ${(ceilingHeightMm / 1000).toFixed(2)} m).`
    );
  };

  const bounds = getRoomBounds(room);
  const isSimpleRect = room.vertices.length === 4;
  const openings = room.openings ?? [];

  const updateVertex = (index: number, axis: 'x' | 'y', valCm: number) => {
    const valMm = Math.round((Number.isFinite(valCm) ? valCm : 0) * 10);
    const next = room.vertices.map((v, i) => (i === index ? { ...v, [axis]: valMm } : v));
    onChangeRoom({ ...room, vertices: next });
  };

  const addVertex = () => {
    const last = room.vertices[room.vertices.length - 1] ?? { x: 0, y: 0 };
    const nextPt: Point2D = { x: last.x + 1000, y: last.y };
    onChangeRoom({ ...room, vertices: [...room.vertices, nextPt] }, { coalesce: false });
  };

  const removeVertex = (index: number) => {
    if (room.vertices.length <= 3) return;
    onChangeRoom(
      {
        ...room,
        vertices: room.vertices.filter((_, i) => i !== index),
        openings: openings.filter((o) => o.wallIndex < room.vertices.length - 1),
      },
      { coalesce: false }
    );
  };

  const applyRectSize = (widthMm: number, depthMm: number) => {
    const w = Math.max(500, widthMm);
    const d = Math.max(500, depthMm);
    onChangeRoom({
      ...room,
      vertices: [
        { x: 0, y: 0 },
        { x: w, y: 0 },
        { x: w, y: d },
        { x: 0, y: d },
      ],
    });
  };

  const addOpening = (kind: OpeningKind) => {
    const nextOpening: WallOpening = {
      id: `${kind}-${Date.now()}`,
      wallIndex: 0,
      kind,
      offsetMm: 600,
      widthMm: kind === 'door' ? 800 : 1200,
      heightMm: kind === 'door' ? 2050 : 1200,
      sillHeightMm: kind === 'door' ? 0 : 900,
    };
    onChangeRoom({ ...room, openings: [...openings, nextOpening] }, { coalesce: false });
  };

  const updateOpening = (id: string, patch: Partial<WallOpening>) => {
    onChangeRoom({
      ...room,
      openings: openings.map((o) => (o.id === id ? { ...o, ...patch } : o)),
    });
  };

  const removeOpening = (id: string) => {
    onChangeRoom({
      ...room,
      openings: openings.filter((o) => o.id !== id),
    });
  };

  const applyWallSegments = () => {
    const pts = buildVerticesFromWallSegments(wallSegments);
    if (pts.length >= 3) {
      onChangeRoom({ ...room, vertices: pts, openings: [] }, { coalesce: false });
      setArFeedback(`Plano generado desde ${wallSegments.length} muros (${pts.length} esquinas).`);
    }
  };

  if (section === 'record') {
    return (
      <div className="panel-section">
        <RoomRecorderStudio
          currentRoomName={room.name}
          currentCeilingHeightMm={room.ceilingHeightMm}
          xrSupported={Boolean(xrStatus?.supported)}
          onStartWebXR={handleARClick}
          onRegisterHistory={onRegisterHistory}
          measureUnit={measureUnit}
          onChangeMeasureUnit={onChangeMeasureUnit}
          onApplyCapturedRoom={handleApplyCapturedRoom}
        />

        {onOpenPlan && (
          <button type="button" className="btn-secondary full-width" onClick={onOpenPlan}>
            Ir directo a ver el plano (3D / 2D) →
          </button>
        )}

        {arFeedback && <p className="info-note">{arFeedback}</p>}

        {/* Contenedor DOM Overlay para sesiones ARCore en Android */}
        <div ref={overlayRef} className={arActive ? 'ar-overlay active' : 'ar-overlay'}>
          {arActive && (
            <div className="ar-overlay-bar">
              <span>{arFeedback ?? 'Apunta al piso y toca cada esquina'}</span>
              <div className="row-actions">
                <button
                  type="button"
                  className="chip-btn"
                  onClick={() => arCtrlRef.current?.undoLast()}
                >
                  Deshacer
                </button>
                <button
                  type="button"
                  className="banner-btn primary"
                  onClick={() => arCtrlRef.current?.finish()}
                >
                  Finalizar
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="panel-section">
      {/* Ajustes del plano: presets, medidas, puertas/ventanas, escaneo 3D y vértices */}
      <div className="card">
        <label className="field">
          <span>Nombre del espacio</span>
          <input
            type="text"
            value={room.name}
            onChange={(e) => onChangeRoom({ ...room, name: e.target.value })}
          />
        </label>

        <div className="preset-row">
          {Object.entries(ROOM_PRESETS).map(([key, preset]) => (
            <button
              key={key}
              type="button"
              className="chip-btn"
              onClick={() => onChangeRoom(structuredClone(preset.room), { coalesce: false })}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="grid-2">
          <label className="field">
            <span>Alto cielo (mm)</span>
            <input
              type="number"
              min={1500}
              max={6000}
              step={50}
              value={room.ceilingHeightMm}
              onChange={(e) =>
                onChangeRoom({
                  ...room,
                  ceilingHeightMm: Math.max(1500, Number(e.target.value) || 2400),
                })
              }
            />
          </label>
          <label className="field">
            <span>Espesor muro (mm)</span>
            <input
              type="number"
              min={50}
              max={500}
              step={10}
              value={room.wallThicknessMm}
              onChange={(e) =>
                onChangeRoom({
                  ...room,
                  wallThicknessMm: Math.max(50, Number(e.target.value) || 120),
                })
              }
            />
          </label>
        </div>

        {isSimpleRect && (
          <div className="grid-2">
            <label className="field">
              <span>Ancho rápido (cm)</span>
              <input
                type="number"
                min={50}
                max={2000}
                step={10}
                value={Math.round(bounds.widthMm / 10)}
                onChange={(e) => applyRectSize((Number(e.target.value) || 100) * 10, bounds.depthMm)}
              />
            </label>
            <label className="field">
              <span>Largo rápido (cm)</span>
              <input
                type="number"
                min={50}
                max={2000}
                step={10}
                value={Math.round(bounds.depthMm / 10)}
                onChange={(e) => applyRectSize(bounds.widthMm, (Number(e.target.value) || 100) * 10)}
              />
            </label>
          </div>
        )}
      </div>

      {/* Puertas y Ventanas */}
      <div className="card">
        <div className="card-header between">
          <div className="card-header">
            <DoorOpen size={17} className="accent-amber" />
            <strong>Puertas y Ventanas ({openings.length})</strong>
          </div>
          <div className="row-actions">
            <button type="button" className="chip-btn" onClick={() => addOpening('door')}>
              + Puerta
            </button>
            <button type="button" className="chip-btn" onClick={() => addOpening('window')}>
              + Ventana
            </button>
          </div>
        </div>
        {openings.length === 0 ? (
          <p className="muted-text">Agrega puertas o ventanas para ver el espacio real en 2D y 3D.</p>
        ) : (
          <div className="vertex-list">
            {openings.map((op) => (
              <div key={op.id} className="opening-card">
                <div className="card-header between">
                  <strong>{op.kind === 'door' ? 'Puerta' : 'Ventana'}</strong>
                  <button
                    type="button"
                    className="icon-danger-btn"
                    onClick={() => removeOpening(op.id)}
                    title="Eliminar abertura"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <div className="grid-3">
                  <label className="field">
                    <span>Muro</span>
                    <select
                      value={op.wallIndex}
                      onChange={(e) => updateOpening(op.id, { wallIndex: Number(e.target.value) })}
                    >
                      {room.vertices.map((_, idx) => (
                        <option key={idx} value={idx}>
                          Muro {idx + 1}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Inicio (mm)</span>
                    <input
                      type="number"
                      min={0}
                      step={50}
                      value={op.offsetMm}
                      onChange={(e) =>
                        updateOpening(op.id, { offsetMm: Math.max(0, Number(e.target.value) || 0) })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>Ancho (mm)</span>
                    <input
                      type="number"
                      min={300}
                      step={50}
                      value={op.widthMm}
                      onChange={(e) =>
                        updateOpening(op.id, { widthMm: Math.max(300, Number(e.target.value) || 800) })
                      }
                    />
                  </label>
                </div>
                <div className="grid-2">
                  <label className="field">
                    <span>Alto (mm)</span>
                    <input
                      type="number"
                      min={300}
                      step={50}
                      value={op.heightMm}
                      onChange={(e) =>
                        updateOpening(op.id, { heightMm: Math.max(300, Number(e.target.value) || 1200) })
                      }
                    />
                  </label>
                  {op.kind === 'window' && (
                    <label className="field">
                      <span>Antepecho (mm)</span>
                      <input
                        type="number"
                        min={100}
                        step={50}
                        value={op.sillHeightMm}
                        onChange={(e) =>
                          updateOpening(op.id, {
                            sillHeightMm: Math.max(100, Number(e.target.value) || 900),
                          })
                        }
                      />
                    </label>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Herramientas avanzadas secundarias: Importar malla 3D, muro por muro, vértices */}
      <div className="card">
        <div className="card-header between">
          <strong>Importar escaneo 3D (.OBJ / .GLB / .USDZ / .STL)</strong>
          {externalScanName && (
            <button
              type="button"
              className="icon-danger-btn"
              onClick={() => {
                onClearExternalScan();
                setScanFeedback(null);
              }}
              title="Quitar escaneo de referencia"
            >
              <X size={14} />
            </button>
          )}
        </div>
        <p className="muted-text">
          Compatible con Apple RoomPlan (<code>.usdz</code>), OpenPlan3D, Polycam y Scaniverse.
        </p>
        <button
          type="button"
          className="btn-secondary full-width"
          onClick={() => scanInputRef.current?.click()}
        >
          <Upload size={16} />{' '}
          {externalScanName ? `Cambiar: ${externalScanName}` : 'Subir archivo 3D'}
        </button>
        <input
          ref={scanInputRef}
          type="file"
          accept=".obj,.ply,.glb,.gltf,.usdz,.stl"
          hidden
          onChange={(e) => handleScanFileChange(e.target.files?.[0] ?? null)}
        />
        {externalScanName && (
          <>
            {externalScanMeta && (
              <div className="muted-text mono">
                {externalScanMeta.boundsMm.widthMm}×{externalScanMeta.boundsMm.depthMm}×
                {externalScanMeta.boundsMm.heightMm} mm ·{' '}
                {externalScanMeta.triangleCount.toLocaleString()} triángulos
              </div>
            )}
            <div className="preset-row">
              {[
                { label: '1× (m)', value: 1 },
                { label: '0.01× (cm→m)', value: 0.01 },
                { label: '0.001× (mm→m)', value: 0.001 },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`chip-btn ${scanTransform.scale === opt.value ? 'active-chip' : ''}`}
                  onClick={() => onChangeScanTransform({ ...scanTransform, scale: opt.value })}
                >
                  {opt.label}
                </button>
              ))}
              <button
                type="button"
                className="chip-btn"
                onClick={() => onChangeScanTransform({ ...DEFAULT_SCAN_TRANSFORM })}
              >
                Reset
              </button>
            </div>
            <div className="grid-3">
              <label className="field">
                <span>Despl. X (mm)</span>
                <input
                  type="number"
                  step={50}
                  value={scanTransform.offsetXMm}
                  onChange={(e) =>
                    onChangeScanTransform({
                      ...scanTransform,
                      offsetXMm: Number(e.target.value) || 0,
                    })
                  }
                />
              </label>
              <label className="field">
                <span>Despl. Z (mm)</span>
                <input
                  type="number"
                  step={50}
                  value={scanTransform.offsetZMm}
                  onChange={(e) =>
                    onChangeScanTransform({
                      ...scanTransform,
                      offsetZMm: Number(e.target.value) || 0,
                    })
                  }
                />
              </label>
              <label className="field">
                <span>Giro (°)</span>
                <input
                  type="number"
                  step={15}
                  value={scanTransform.rotationDeg}
                  onChange={(e) =>
                    onChangeScanTransform({
                      ...scanTransform,
                      rotationDeg: Number(e.target.value) || 0,
                    })
                  }
                />
              </label>
            </div>
            <label className="field">
              <span>Opacidad guía ({Math.round(scanTransform.opacity * 100)}%)</span>
              <input
                type="range"
                min={0.1}
                max={1}
                step={0.05}
                value={scanTransform.opacity}
                onChange={(e) =>
                  onChangeScanTransform({
                    ...scanTransform,
                    opacity: parseFloat(e.target.value),
                  })
                }
              />
            </label>
            {scanFootprint2D.length >= 3 && (
              <button
                type="button"
                className="btn-primary full-width"
                onClick={handleTraceScanToRoom}
              >
                <Sparkles size={16} /> Calcar contorno al plano
              </button>
            )}
          </>
        )}
        {scanFeedback && <p className="info-note">{scanFeedback}</p>}
      </div>

      <div className="card">
        <div className="card-header between">
          <div className="card-header">
            <Ruler size={17} className="accent-sky" />
            <strong>Medir muro por muro (huincha / láser)</strong>
          </div>
          <button
            type="button"
            className="chip-btn"
            onClick={() => setWallSegments((s) => [...s, { lengthMm: 2000, turnDeg: 90 }])}
          >
            <Plus size={14} /> Tramo
          </button>
        </div>
        <div className="vertex-list">
          {wallSegments.map((seg, i) => (
            <div key={i} className="vertex-row">
              <span className="vertex-idx">M{i + 1}</span>
              <label className="inline-field">
                <span>mm</span>
                <input
                  type="number"
                  step={50}
                  value={seg.lengthMm}
                  onChange={(e) =>
                    setWallSegments((prev) =>
                      prev.map((x, idx) =>
                        idx === i ? { ...x, lengthMm: Number(e.target.value) || 0 } : x
                      )
                    )
                  }
                />
              </label>
              <label className="inline-field">
                <span>°</span>
                <input
                  type="number"
                  step={15}
                  value={seg.turnDeg}
                  onChange={(e) =>
                    setWallSegments((prev) =>
                      prev.map((x, idx) =>
                        idx === i ? { ...x, turnDeg: Number(e.target.value) || 0 } : x
                      )
                    )
                  }
                />
              </label>
              <button
                type="button"
                className="icon-danger-btn"
                disabled={wallSegments.length <= 2}
                onClick={() => setWallSegments((prev) => prev.filter((_, idx) => idx !== i))}
                title="Quitar tramo"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
        <button type="button" className="btn-secondary full-width" onClick={applyWallSegments}>
          Generar plano desde tramos
        </button>
      </div>

      <div className="card">
        <div className="card-header between">
          <strong>Esquinas / Vértices (cm)</strong>
          <button type="button" className="chip-btn" onClick={addVertex}>
            <Plus size={14} /> Agregar
          </button>
        </div>
        <div className="vertex-list">
          {room.vertices.map((v, i) => (
            <div key={i} className="vertex-row">
              <span className="vertex-idx">P{i + 1}</span>
              <label className="inline-field">
                <span>X</span>
                <input
                  type="number"
                  value={Math.round(v.x / 10)}
                  onChange={(e) => updateVertex(i, 'x', Number(e.target.value))}
                />
              </label>
              <label className="inline-field">
                <span>Y</span>
                <input
                  type="number"
                  value={Math.round(v.y / 10)}
                  onChange={(e) => updateVertex(i, 'y', Number(e.target.value))}
                />
              </label>
              <button
                type="button"
                className="icon-danger-btn"
                onClick={() => removeVertex(i)}
                disabled={room.vertices.length <= 3}
                title="Eliminar vértice"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
