import { useMemo, useRef, useState } from 'react';
import { Box, CheckCircle2, Eraser, Pencil, RotateCcw, Sparkles, Undo2, X } from 'lucide-react';
import {
  extractClosedRoomFromSketch,
  rescalePolygonByWall,
  sketchObstaclesToCustomModels,
  snapAndMergeSegments,
  strokeToStraightSegments,
  type SketchObstacle,
  type SketchSegment,
} from '../core/freehandSketch';
import type { CustomModel, Point2D } from '../core/types';
import { computeFloorAreaM2 } from '../core/webxr';

interface FreehandRoomSketcherProps {
  initialCeilingHeightMm: number;
  onCancel: () => void;
  onApply: (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
    extraModels?: CustomModel[];
  }) => void;
}

type SketchTool = 'wall' | 'pillar' | 'builtin';

const MM_PER_PX = 20; // 1 px = 20 mm (canvas virtual 360px ≈ 7.2 m)

export function FreehandRoomSketcher({
  initialCeilingHeightMm,
  onCancel,
  onApply,
}: FreehandRoomSketcherProps) {
  const [spaceName, setSpaceName] = useState('Plano dibujado');
  const [ceilingM, setCeilingM] = useState(((initialCeilingHeightMm || 2400) / 1000).toFixed(2));
  const [tool, setTool] = useState<SketchTool>('wall');
  const [autoStraighten, setAutoStraighten] = useState(true);
  const [segments, setSegments] = useState<SketchSegment[]>([]);
  const [obstacles, setObstacles] = useState<SketchObstacle[]>([]);
  const [activeStroke, setActiveStroke] = useState<Point2D[]>([]);
  const [activeObstacleBox, setActiveObstacleBox] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const [editingWallIdx, setEditingWallIdx] = useState<number | null>(null);
  const [editingWallMeters, setEditingWallMeters] = useState('');
  const [scaleOverride, setScaleOverride] = useState<{ factor: number; vertices: Point2D[] } | null>(null);
  const [history, setHistory] = useState<Array<{ segments: SketchSegment[]; obstacles: SketchObstacle[] }>>([]);

  const svgRef = useRef<SVGSVGElement | null>(null);

  const extracted = useMemo(() => extractClosedRoomFromSketch(segments, 10), [segments]);
  const finalVertices = scaleOverride?.vertices ?? extracted.vertices;
  const finalAreaM2 = finalVertices.length >= 3 ? computeFloorAreaM2(finalVertices) : 0;

  const toWorldMm = (clientX: number, clientY: number): Point2D => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    return {
      x: Math.round(((clientX - rect.left) * MM_PER_PX) / 25) * 25,
      y: Math.round(((clientY - rect.top) * MM_PER_PX) / 25) * 25,
    };
  };

  const pushHistory = () => {
    setHistory((h) => [
      ...h.slice(-20),
      {
        segments: segments.map((s) => ({ ...s, a: { ...s.a }, b: { ...s.b } })),
        obstacles: obstacles.map((o) => ({ ...o })),
      },
    ]);
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if ((e.target as HTMLElement)?.dataset?.wallLabel) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = toWorldMm(e.clientX, e.clientY);
    if (tool === 'wall') {
      setActiveStroke([pt]);
    } else {
      setActiveObstacleBox({ x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (tool === 'wall' && activeStroke.length > 0) {
      const pt = toWorldMm(e.clientX, e.clientY);
      const last = activeStroke[activeStroke.length - 1];
      if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 80) {
        setActiveStroke((prev) => [...prev, pt]);
      }
    } else if (tool !== 'wall' && activeObstacleBox) {
      const pt = toWorldMm(e.clientX, e.clientY);
      setActiveObstacleBox((prev) => (prev ? { ...prev, x2: pt.x, y2: pt.y } : null));
    }
  };

  const handlePointerUp = () => {
    if (tool === 'wall' && activeStroke.length >= 2) {
      pushHistory();
      const incoming = strokeToStraightSegments(activeStroke, {
        autoStraighten,
        snapGridMm: 50,
        allow45Deg: true,
        rdpEpsMm: 180,
      });
      if (incoming.length > 0) {
        setSegments((prev) => snapAndMergeSegments(prev, incoming, 340));
        setScaleOverride(null);
      }
    } else if (tool !== 'wall' && activeObstacleBox) {
      const x = Math.min(activeObstacleBox.x1, activeObstacleBox.x2);
      const y = Math.min(activeObstacleBox.y1, activeObstacleBox.y2);
      const w = Math.abs(activeObstacleBox.x2 - activeObstacleBox.x1);
      const d = Math.abs(activeObstacleBox.y2 - activeObstacleBox.y1);
      if (w >= 180 && d >= 180) {
        pushHistory();
        const ceilMm = Math.round((Number(ceilingM.replace(',', '.')) || 2.4) * 1000);
        setObstacles((prev) => [
          ...prev,
          {
            id: `ob-${Date.now()}`,
            xMm: x,
            yMm: y,
            widthMm: Math.max(200, w),
            depthMm: Math.max(200, d),
            heightMm: tool === 'pillar' ? ceilMm : 900,
            kind: tool === 'pillar' ? 'pillar' : 'builtin',
            label:
              tool === 'pillar'
                ? `Pilar ${prev.filter((p) => p.kind === 'pillar').length + 1}`
                : `Mueble fijo ${prev.filter((p) => p.kind === 'builtin').length + 1}`,
          },
        ]);
      }
    }
    setActiveStroke([]);
    setActiveObstacleBox(null);
  };

  const handleUndo = () => {
    if (history.length === 0) return;
    const prev = history[history.length - 1];
    setHistory((h) => h.slice(0, -1));
    setSegments(prev.segments);
    setObstacles(prev.obstacles);
    setScaleOverride(null);
  };

  const handleClear = () => {
    if (segments.length === 0 && obstacles.length === 0) return;
    pushHistory();
    setSegments([]);
    setObstacles([]);
    setScaleOverride(null);
    setEditingWallIdx(null);
  };

  const handleCloseLoop = () => {
    if (segments.length < 2) return;
    const first = segments[0].a;
    const last = segments[segments.length - 1].b;
    if (Math.hypot(first.x - last.x, first.y - last.y) < 150) return;
    pushHistory();
    setSegments((prev) => snapAndMergeSegments(prev, [{ a: last, b: first }], 300));
    setScaleOverride(null);
  };

  const handleOpenWallEdit = (idx: number) => {
    if (finalVertices.length < 3) return;
    const a = finalVertices[idx];
    const b = finalVertices[(idx + 1) % finalVertices.length];
    const lenM = Math.hypot(b.x - a.x, b.y - a.y) / 1000;
    setEditingWallIdx(idx);
    setEditingWallMeters(lenM.toFixed(2));
  };

  const handleConfirmWallLength = () => {
    if (editingWallIdx === null || finalVertices.length < 3) return;
    const meters = Number(editingWallMeters.replace(',', '.'));
    if (!Number.isFinite(meters) || meters < 0.3 || meters > 40) return;
    const a = finalVertices[editingWallIdx];
    const b = finalVertices[(editingWallIdx + 1) % finalVertices.length];
    const curLen = Math.hypot(b.x - a.x, b.y - a.y);
    const nextVerts = rescalePolygonByWall(finalVertices, editingWallIdx, meters * 1000, 10);
    const factor = curLen > 50 ? (meters * 1000) / curLen : 1;
    setScaleOverride((prev) => ({
      factor: (prev?.factor ?? 1) * factor,
      vertices: nextVerts,
    }));
    setEditingWallIdx(null);
  };

  const handleApplyRoom = () => {
    if (finalVertices.length < 3) return;
    const ceilMm = Math.max(1800, Math.min(5000, Math.round((Number(ceilingM.replace(',', '.')) || 2.4) * 1000)));
    const extraModels = sketchObstaclesToCustomModels(
      obstacles,
      extracted.originOffsetX,
      extracted.originOffsetY,
      scaleOverride?.factor ?? 1
    );
    onApply({
      name: spaceName.trim() || 'Plano dibujado',
      vertices: finalVertices,
      ceilingHeightMm: ceilMm,
      extraModels: extraModels.length > 0 ? extraModels : undefined,
    });
  };

  const gridSizeMm = 7200;
  const gridStepMm = 500;

  return (
    <div className="card sketcher-card">
      <div className="card-header between">
        <div>
          <h2 className="panel-title">Modo Dibujo a Mano</h2>
          <span className="muted-text">
            Traza paredes irregulares (L, U, nichos). Se enderezan y unen solas.
          </span>
        </div>
        <button type="button" className="measure-icon-btn small" onClick={onCancel} aria-label="Volver">
          <X size={16} />
        </button>
      </div>

      <div className="sketcher-toolbar">
        <button
          type="button"
          className={`chip-btn ${tool === 'wall' ? 'active-chip' : ''}`}
          onClick={() => setTool('wall')}
        >
          <Pencil size={13} /> Paredes
        </button>
        <button
          type="button"
          className={`chip-btn ${tool === 'pillar' ? 'active-chip' : ''}`}
          onClick={() => setTool('pillar')}
        >
          <Box size={13} /> Pilar
        </button>
        <button
          type="button"
          className={`chip-btn ${tool === 'builtin' ? 'active-chip' : ''}`}
          onClick={() => setTool('builtin')}
        >
          <Box size={13} /> Mueble fijo
        </button>
        <button
          type="button"
          className={`chip-btn ${autoStraighten ? 'active-chip' : ''}`}
          onClick={() => setAutoStraighten((v) => !v)}
        >
          <Sparkles size={13} /> Auto-derecho
        </button>
      </div>

      <div className="sketcher-canvas-wrap">
        <svg
          ref={svgRef}
          className="sketcher-svg"
          viewBox={`0 0 ${gridSizeMm} ${gridSizeMm}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          {/* Grilla arquitectónica cada 0.5 m */}
          {Array.from({ length: gridSizeMm / gridStepMm + 1 }, (_, i) => {
            const p = i * gridStepMm;
            const major = i % 2 === 0;
            return (
              <g key={i}>
                <line
                  x1={p}
                  y1={0}
                  x2={p}
                  y2={gridSizeMm}
                  stroke={major ? 'rgba(56,189,248,0.18)' : 'rgba(56,189,248,0.08)'}
                  strokeWidth={major ? 14 : 8}
                />
                <line
                  x1={0}
                  y1={p}
                  x2={gridSizeMm}
                  y2={p}
                  stroke={major ? 'rgba(56,189,248,0.18)' : 'rgba(56,189,248,0.08)'}
                  strokeWidth={major ? 14 : 8}
                />
              </g>
            );
          })}

          {/* Polígono cerrado detectado */}
          {extracted.closed && (
            <polygon
              points={extracted.vertices
                .map((p) => `${p.x + extracted.originOffsetX},${p.y + extracted.originOffsetY}`)
                .join(' ')}
              fill="rgba(56, 189, 248, 0.14)"
              stroke="none"
            />
          )}

          {/* Pilares / muebles fijos que no quitan perímetro exterior */}
          {obstacles.map((ob) => (
            <g key={ob.id}>
              <rect
                x={ob.xMm}
                y={ob.yMm}
                width={ob.widthMm}
                height={ob.depthMm}
                rx={40}
                fill={ob.kind === 'pillar' ? 'rgba(100,116,139,0.55)' : 'rgba(245,158,11,0.32)'}
                stroke={ob.kind === 'pillar' ? '#94a3b8' : '#f59e0b'}
                strokeWidth={36}
              />
              <text
                x={ob.xMm + ob.widthMm * 0.5}
                y={ob.yMm + ob.depthMm * 0.5}
                fill="#f8fafc"
                fontSize={190}
                fontWeight="700"
                textAnchor="middle"
                dominantBaseline="central"
              >
                {ob.label}
              </text>
            </g>
          ))}

          {/* Segmentos de pared ya enderezados */}
          {segments.map((s) => (
            <g key={s.id}>
              <line
                x1={s.a.x}
                y1={s.a.y}
                x2={s.b.x}
                y2={s.b.y}
                stroke="#38bdf8"
                strokeWidth={65}
                strokeLinecap="round"
              />
              <circle cx={s.a.x} cy={s.a.y} r={85} fill="#22c55e" stroke="#0f172a" strokeWidth={24} />
              <circle cx={s.b.x} cy={s.b.y} r={85} fill="#22c55e" stroke="#0f172a" strokeWidth={24} />
            </g>
          ))}

          {/* Etiquetas de largo tocables en cada muro del polígono cerrado */}
          {extracted.closed &&
            extracted.vertices.map((a, idx) => {
              const b = extracted.vertices[(idx + 1) % extracted.vertices.length];
              const va = finalVertices[idx] ?? a;
              const vb = finalVertices[(idx + 1) % finalVertices.length] ?? b;
              const mx = (a.x + b.x) * 0.5 + extracted.originOffsetX;
              const my = (a.y + b.y) * 0.5 + extracted.originOffsetY;
              const lenM = Math.hypot(vb.x - va.x, vb.y - va.y) / 1000;
              return (
                <g
                  key={`lbl-${idx}`}
                  data-wall-label="1"
                  onClick={() => handleOpenWallEdit(idx)}
                  style={{ cursor: 'pointer' }}
                >
                  <rect
                    data-wall-label="1"
                    x={mx - 470}
                    y={my - 170}
                    width={940}
                    height={340}
                    rx={170}
                    fill={editingWallIdx === idx ? '#16a34a' : 'rgba(15,23,42,0.92)'}
                    stroke="#38bdf8"
                    strokeWidth={24}
                  />
                  <text
                    data-wall-label="1"
                    x={mx}
                    y={my}
                    fill="#f8fafc"
                    fontSize={205}
                    fontWeight="700"
                    textAnchor="middle"
                    dominantBaseline="central"
                  >
                    {lenM.toFixed(2)} m
                  </text>
                </g>
              );
            })}

          {/* Trazo libre activo */}
          {activeStroke.length >= 2 && (
            <polyline
              points={activeStroke.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="none"
              stroke="#fbbf24"
              strokeWidth={55}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray="140 90"
            />
          )}

          {/* Rectángulo activo de pilar/mueble */}
          {activeObstacleBox && (
            <rect
              x={Math.min(activeObstacleBox.x1, activeObstacleBox.x2)}
              y={Math.min(activeObstacleBox.y1, activeObstacleBox.y2)}
              width={Math.abs(activeObstacleBox.x2 - activeObstacleBox.x1)}
              height={Math.abs(activeObstacleBox.y2 - activeObstacleBox.y1)}
              fill="rgba(245,158,11,0.22)"
              stroke="#f59e0b"
              strokeWidth={36}
              strokeDasharray="110 70"
            />
          )}
        </svg>
      </div>

      {editingWallIdx !== null && (
        <div className="sketcher-inline-edit">
          <span>Largo real muro {editingWallIdx + 1} (m):</span>
          <input
            type="number"
            min={0.3}
            max={40}
            step={0.05}
            value={editingWallMeters}
            onChange={(e) => setEditingWallMeters(e.target.value)}
          />
          <button type="button" className="btn-primary" onClick={handleConfirmWallLength}>
            Aplicar
          </button>
        </div>
      )}

      <div className="sketcher-actions-row">
        <button type="button" className="btn-secondary" onClick={handleUndo} disabled={history.length === 0}>
          <Undo2 size={14} /> Deshacer
        </button>
        <button type="button" className="btn-secondary" onClick={handleCloseLoop} disabled={segments.length < 2}>
          <RotateCcw size={14} /> Cerrar
        </button>
        <button type="button" className="btn-secondary" onClick={handleClear} disabled={segments.length === 0 && obstacles.length === 0}>
          <Eraser size={14} /> Limpiar
        </button>
      </div>

      <div className="grid-2">
        <label className="field">
          <span>Nombre del espacio</span>
          <input type="text" value={spaceName} onChange={(e) => setSpaceName(e.target.value)} />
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
          />
        </label>
      </div>

      <div className="sketcher-status-line">
        {extracted.closed ? (
          <span className="status-ok">
            <CheckCircle2 size={14} /> Plano cerrado: {finalVertices.length} muros · {finalAreaM2} m²
            {obstacles.length > 0 ? ` · ${obstacles.length} volumen(es) fijo(s)` : ''} (toca un largo para ajustar escala)
          </span>
        ) : (
          <span className="muted-text">
            Traza paredes hasta cerrar el contorno (o usa <strong>Cerrar</strong>). {segments.length} tramo(s).
          </span>
        )}
      </div>

      <button
        type="button"
        className="btn-finish-green full-width"
        disabled={!extracted.closed}
        onClick={handleApplyRoom}
      >
        Crear plano 3D ({finalAreaM2} m²)
      </button>
    </div>
  );
}
