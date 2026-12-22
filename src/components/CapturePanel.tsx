import { useEffect, useState } from 'react';
import { Camera, Plus, Trash2 } from 'lucide-react';
import { getRoomBounds } from '../core/sceneBuilder';
import { ROOM_PRESETS, type Point2D, type RoomConfig } from '../core/types';
import {
  checkWebXRStatus,
  computeFloorAreaM2,
  computeWallLengthsMm,
  launchBasicARProbe,
  type WebXRSessionStatus,
} from '../core/webxr';

interface CapturePanelProps {
  room: RoomConfig;
  onChangeRoom: (room: RoomConfig) => void;
}

export function CapturePanel({ room, onChangeRoom }: CapturePanelProps) {
  const [xrStatus, setXrStatus] = useState<WebXRSessionStatus | null>(null);
  const [arFeedback, setArFeedback] = useState<string | null>(null);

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
    setArFeedback('Verificando cámara y soporte WebXR AR...');
    const res = await launchBasicARProbe();
    setArFeedback(res.message);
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

  const isSimpleRect = room.vertices.length === 4;
  const pad = 450;
  const vb = `${bounds.minX - pad} ${bounds.minY - pad} ${bounds.widthMm + pad * 2} ${
    bounds.depthMm + pad * 2
  }`;

  return (
    <div className="panel-section">
      <h2 className="panel-title">1. Capturar Espacio 3D</h2>
      <p className="panel-desc">
        Escanea con AR desde celular o ajusta las medidas reales de tu pieza en centímetros /
        milímetros. Todo se refleja al instante en 3D.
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
          <strong>Plano 2D en vivo</strong>
          <span className="pill">{areaM2} m²</span>
        </div>
        <svg viewBox={vb} className="mini-floorplan">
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
                key={i}
                x={mx}
                y={my}
                fill="#f8fafc"
                fontSize={Math.max(120, Math.min(220, bounds.widthMm * 0.045))}
                textAnchor="middle"
                dominantBaseline="central"
                fontWeight="600"
              >
                {(wallLengths[i] / 1000).toFixed(2)}m
              </text>
            );
          })}
        </svg>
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
