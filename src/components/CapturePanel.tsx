import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Camera, Plus, Trash2, Upload, X } from 'lucide-react';
import { getRoomBounds } from '../core/sceneBuilder';
import { ROOM_PRESETS, type Point2D, type RoomConfig } from '../core/types';
import {
  checkWebXRStatus,
  computeFloorAreaM2,
  computeWallLengthsMm,
  snapToGridMm,
  startInteractiveARCapture,
  type WebXRSessionStatus,
} from '../core/webxr';

interface CapturePanelProps {
  room: RoomConfig;
  onChangeRoom: (room: RoomConfig) => void;
  externalScanName: string | null;
  scanScale: number;
  onLoadExternalScan: (file: File) => Promise<void>;
  onChangeScanScale: (scale: number) => void;
  onClearExternalScan: () => void;
}

export function CapturePanel({
  room,
  onChangeRoom,
  externalScanName,
  scanScale,
  onLoadExternalScan,
  onChangeScanScale,
  onClearExternalScan,
}: CapturePanelProps) {
  const [xrStatus, setXrStatus] = useState<WebXRSessionStatus | null>(null);
  const [arFeedback, setArFeedback] = useState<string | null>(null);
  const [scanFeedback, setScanFeedback] = useState<string | null>(null);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const scanInputRef = useRef<HTMLInputElement | null>(null);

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
    const res = await startInteractiveARCapture({
      onCornerCaptured: (_pt, total) => {
        setArFeedback(`Esquinas capturadas: ${total}. Toca más esquinas o cierra AR para finalizar.`);
      },
      onStatus: (msg) => setArFeedback(msg),
    });
    setArFeedback(res.message);
    if (res.ok && res.points.length >= 3) {
      onChangeRoom({
        ...room,
        vertices: res.points,
      });
    }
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

  const bounds = getRoomBounds(room);
  const wallLengths = computeWallLengthsMm(room.vertices);
  const areaM2 = computeFloorAreaM2(room.vertices);

  const updateVertex = (index: number, axis: 'x' | 'y', valCm: number) => {
    const valMm = Math.round((Number.isFinite(valCm) ? valCm : 0) * 10);
    const next = room.vertices.map((v, i) => (i === index ? { ...v, [axis]: valMm } : v));
    onChangeRoom({ ...room, vertices: next });
  };

  const addVertex = () => {
    const last = room.vertices[room.vertices.length - 1] ?? { x: 0, y: 0 };
    const nextPt: Point2D = { x: last.x + 1000, y: last.y };
    onChangeRoom({ ...room, vertices: [...room.vertices, nextPt] });
  };

  const removeVertex = (index: number) => {
    if (room.vertices.length <= 3) return;
    onChangeRoom({
      ...room,
      vertices: room.vertices.filter((_, i) => i !== index),
    });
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

  const clientToSvgPoint = (clientX: number, clientY: number): Point2D | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const transformed = pt.matrixTransform(ctm.inverse());
    return {
      x: snapToGridMm(transformed.x, 50),
      y: snapToGridMm(transformed.y, 50),
    };
  };

  const handleVertexPointerDown = (index: number, e: ReactPointerEvent<SVGCircleElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraggingIdx(index);
  };

  const handleSvgPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (draggingIdx === null) return;
    const pt = clientToSvgPoint(e.clientX, e.clientY);
    if (!pt) return;
    const next = room.vertices.map((v, i) => (i === draggingIdx ? pt : v));
    onChangeRoom({ ...room, vertices: next });
  };

  const handleSvgPointerUp = () => {
    setDraggingIdx(null);
  };

  const isSimpleRect = room.vertices.length === 4;
  const pad = Math.max(600, Math.round(Math.max(bounds.widthMm, bounds.depthMm) * 0.16));
  const vb = `${bounds.minX - pad} ${bounds.minY - pad} ${bounds.widthMm + pad * 2} ${
    bounds.depthMm + pad * 2
  }`;
  const handleRadius = Math.max(95, Math.min(180, Math.max(bounds.widthMm, bounds.depthMm) * 0.032));
  const labelSize = Math.max(120, Math.min(220, Math.max(bounds.widthMm, bounds.depthMm) * 0.044));

  return (
    <div className="panel-section">
      <h2 className="panel-title">1. Capturar Espacio 3D</h2>
      <p className="panel-desc">
        Escanea con AR, importa un escaneo LiDAR (`.obj`/`.glb`) o arrastra las esquinas del plano
        2D con el dedo. Todo se refleja al instante en 3D.
      </p>

      <div className="card">
        <div className="card-header">
          <Camera size={18} className="accent-sky" />
          <strong>Escáner AR móvil (WebXR)</strong>
        </div>
        <p className="muted-text">
          {xrStatus
            ? xrStatus.reason
            : 'Comprobando si tu navegador soporta WebXR immersive-ar...'}
        </p>
        <button
          type="button"
          className="btn-primary full-width"
          onClick={handleARClick}
          disabled={!xrStatus?.supported}
        >
          <Camera size={16} />
          {xrStatus?.supported
            ? 'Escanear habitación con AR (WebXR)'
            : 'AR no disponible en este navegador'}
        </button>
        {arFeedback && <p className="info-note">{arFeedback}</p>}
      </div>

      <div className="card">
        <div className="card-header between">
          <strong>Importar escaneo 3D (.OBJ / .GLB)</strong>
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
          ¿Escaneaste tu casa con una app LiDAR (OpenPlan3D, RoomPlan, Polycam)? Cárgala como guía
          translúcida para calcar tus muros y ubicar muebles.
        </p>
        <button
          type="button"
          className="btn-secondary full-width"
          onClick={() => scanInputRef.current?.click()}
        >
          <Upload size={16} /> {externalScanName ? `Cambiar: ${externalScanName}` : 'Subir archivo .OBJ / .GLB'}
        </button>
        <input
          ref={scanInputRef}
          type="file"
          accept=".obj,.glb,.gltf"
          hidden
          onChange={(e) => handleScanFileChange(e.target.files?.[0] ?? null)}
        />
        {externalScanName && (
          <div className="preset-row">
            {[
              { label: 'Escala 1× (m)', value: 1 },
              { label: '0.01× (cm→m)', value: 0.01 },
              { label: '0.001× (mm→m)', value: 0.001 },
            ].map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`chip-btn ${scanScale === opt.value ? 'active-chip' : ''}`}
                onClick={() => onChangeScanScale(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
        {scanFeedback && <p className="info-note">{scanFeedback}</p>}
      </div>

      <div className="card">
        <div className="card-header between">
          <strong>Plano 2D táctil (arrastra los puntos)</strong>
          <span className="pill">{areaM2} m²</span>
        </div>
        <p className="muted-text">Mueve P1..P{room.vertices.length} con el dedo (ajuste cada 5 cm).</p>
        <svg
          ref={svgRef}
          viewBox={vb}
          className="mini-floorplan interactive-plan"
          onPointerMove={handleSvgPointerMove}
          onPointerUp={handleSvgPointerUp}
          onPointerCancel={handleSvgPointerUp}
          onPointerLeave={handleSvgPointerUp}
        >
          <polygon
            points={room.vertices.map((v) => `${v.x},${v.y}`).join(' ')}
            fill="#1e293b"
            stroke="#38bdf8"
            strokeWidth={Math.max(40, room.wallThicknessMm * 0.7)}
            strokeLinejoin="round"
          />
          {room.vertices.map((a, i) => {
            const b = room.vertices[(i + 1) % room.vertices.length];
            const mx = (a.x + b.x) / 2;
            const my = (a.y + b.y) / 2;
            return (
              <text
                key={`lbl-${i}`}
                x={mx}
                y={my}
                fill="#f8fafc"
                fontSize={labelSize}
                textAnchor="middle"
                dominantBaseline="central"
                fontWeight="600"
                pointerEvents="none"
              >
                {(wallLengths[i] / 1000).toFixed(2)}m
              </text>
            );
          })}
          {room.vertices.map((v, i) => (
            <g key={`pt-${i}`}>
              <circle
                cx={v.x}
                cy={v.y}
                r={handleRadius}
                fill={draggingIdx === i ? '#f59e0b' : '#38bdf8'}
                stroke="#0f172a"
                strokeWidth={Math.max(20, handleRadius * 0.2)}
                className="drag-vertex"
                onPointerDown={(e) => handleVertexPointerDown(i, e)}
              />
              <text
                x={v.x}
                y={v.y - handleRadius * 1.4}
                fill="#38bdf8"
                fontSize={Math.round(labelSize * 0.85)}
                textAnchor="middle"
                fontWeight="700"
                pointerEvents="none"
              >
                P{i + 1}
              </text>
            </g>
          ))}
        </svg>
      </div>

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
              onClick={() => onChangeRoom(structuredClone(preset.room))}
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
