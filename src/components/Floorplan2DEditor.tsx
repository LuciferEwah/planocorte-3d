import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Lock, Plus, Redo2, Ruler, Sparkles, Trash2, Undo2, Unlock, X } from 'lucide-react';
import {
  clampModelPositionToRoom,
  computeModelClearances,
  computeRoomFreeSpaceZones,
  formatDetailLength,
  formatMeasureInput,
  formatWallLength,
  getModelFootprintCorners,
  getRoomBounds,
  parseMeasureInputToMm,
  removeCollinearRoomVertices,
  resizeRoomWallWithLocks,
  resizeSingleWallOnly,
  type DetailMeasureUnit,
  type FreeSpaceZone,
  type MeasureUnit,
} from '../core/roomBounds';
import { computeFloorAreaM2, computeWallLengthsMm, snapToGridMm } from '../core/webxr';
import type { CustomModel, Point2D, RoomConfig, ScanTransform } from '../core/types';

type RoomEditTool = 'measure' | 'add_point' | 'remove_point';

interface Floorplan2DEditorProps {
  mode: 'room' | 'models';
  room: RoomConfig;
  models?: CustomModel[];
  selectedModelId?: string | null;
  warningModelIds?: Set<string>;
  snapStepMm?: number;
  scanFootprint2D?: Point2D[];
  scanTransform?: ScanTransform;
  measureUnit?: MeasureUnit;
  onChangeMeasureUnit?: (unit: MeasureUnit) => void;
  spaceOverlayMode?: 'zones' | 'total';
  selectedZoneId?: string | null;
  onSelectZone?: (zone: FreeSpaceZone | null) => void;
  detailUnit?: DetailMeasureUnit;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onChangeRoom?: (room: RoomConfig, options?: { coalesce?: boolean }) => void;
  onSelectModel?: (id: string | null) => void;
  onMoveModel?: (id: string, posXMm: number, posZMm: number) => void;
  onRotateModel90?: (id: string) => void;
}

interface ViewBoxMetrics {
  vbX: number;
  vbY: number;
  vbW: number;
  vbH: number;
  handleRadius: number;
  labelSize: number;
  maxSpan: number;
}

function getFootprintCorners(model: CustomModel): Point2D[] {
  return getModelFootprintCorners(
    model.widthMm,
    model.depthMm,
    model.rotationDeg,
    model.posXMm,
    model.posZMm
  );
}

function transformScanPoint(
  pt: Point2D,
  centerX: number,
  centerY: number,
  transform?: ScanTransform
): Point2D {
  const scale = transform?.scale ?? 1;
  const rotRad = ((transform?.rotationDeg ?? 0) * Math.PI) / 180;
  const sx = pt.x * scale;
  const sy = pt.y * scale;
  const cos = Math.cos(rotRad);
  const sin = Math.sin(rotRad);
  return {
    x: centerX + sx * cos - sy * sin + (transform?.offsetXMm ?? 0),
    y: centerY + sx * sin + sy * cos + (transform?.offsetZMm ?? 0),
  };
}

export function Floorplan2DEditor({
  mode,
  room,
  models = [],
  selectedModelId = null,
  warningModelIds,
  snapStepMm = 50,
  scanFootprint2D = [],
  scanTransform,
  measureUnit: propUnit,
  onChangeMeasureUnit,
  spaceOverlayMode = 'zones',
  selectedZoneId = null,
  onSelectZone,
  detailUnit,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onChangeRoom,
  onSelectModel,
  onMoveModel,
  onRotateModel90,
}: Floorplan2DEditorProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [localUnit, setLocalUnit] = useState<MeasureUnit>('m');
  const unit: MeasureUnit = propUnit ?? localUnit;
  const [roomTool, setRoomTool] = useState<RoomEditTool>('measure');
  const [editingWallIdx, setEditingWallIdx] = useState<number | null>(null);
  const [editingWallMeters, setEditingWallMeters] = useState('');
  const [lockedWalls, setLockedWalls] = useState<number[]>([]);
  const [lockConflict, setLockConflict] = useState<{
    message: string;
    wallIndices: number[];
  } | null>(null);
  const [draggingVertexIdx, setDraggingVertexIdx] = useState<number | null>(null);
  const [draggingModelId, setDraggingModelId] = useState<string | null>(null);
  const dragOffsetRef = useRef<Point2D>({ x: 0, y: 0 });
  const lockedViewBoxRef = useRef<ViewBoxMetrics | null>(null);
  const pendingMoveRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  const bounds = useMemo(() => getRoomBounds(room), [room]);
  const wallLengths = useMemo(() => computeWallLengthsMm(room.vertices), [room.vertices]);
  const areaM2 = useMemo(() => computeFloorAreaM2(room.vertices), [room.vertices]);
  const activeDetailUnit: DetailMeasureUnit = detailUnit ?? unit;
  const freeSpaceReport = useMemo(
    () => (mode === 'models' ? computeRoomFreeSpaceZones(room, models) : null),
    [mode, room, models]
  );
  const selectedClearances = useMemo(
    () =>
      mode === 'models' && selectedModelId
        ? computeModelClearances(room, models, selectedModelId)
        : null,
    [mode, room, models, selectedModelId]
  );
  const collinearVertices = useMemo(
    () => removeCollinearRoomVertices(room.vertices),
    [room.vertices]
  );
  const collinearCount = room.vertices.length - collinearVertices.length;

  useEffect(() => {
    if (editingWallIdx !== null && editingWallIdx >= room.vertices.length) {
      setEditingWallIdx(null);
      setLockConflict(null);
    }
    setLockedWalls((prev) => {
      const pruned = prev.filter((i) => i >= 0 && i < room.vertices.length);
      return pruned.length === prev.length ? prev : pruned;
    });
  }, [editingWallIdx, room.vertices.length]);

  const liveMetrics = useMemo<ViewBoxMetrics>(() => {
    const maxSpan = Math.max(bounds.widthMm, bounds.depthMm, 1200);
    const pad = Math.max(600, Math.round(maxSpan * 0.18));
    return {
      vbX: bounds.minX - pad,
      vbY: bounds.minY - pad,
      vbW: bounds.widthMm + pad * 2,
      vbH: bounds.depthMm + pad * 2,
      handleRadius: Math.max(95, Math.min(185, maxSpan * 0.032)),
      labelSize: Math.max(115, Math.min(220, maxSpan * 0.042)),
      maxSpan,
    };
  }, [bounds]);

  // Congelar viewBox mientras se arrastra un vértice para evitar oscilación cursor ↔ escala
  const metrics = draggingVertexIdx !== null && lockedViewBoxRef.current ? lockedViewBoxRef.current : liveMetrics;
  const { vbX, vbY, vbW, vbH, handleRadius, labelSize, maxSpan } = metrics;

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const clientToWorld = (clientX: number, clientY: number): Point2D | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const res = pt.matrixTransform(ctm.inverse());
    return { x: res.x, y: res.y };
  };

  const handleVertexPointerDown = (index: number, e: ReactPointerEvent<SVGCircleElement>) => {
    if (mode !== 'room' || !onChangeRoom) return;
    e.stopPropagation();
    if (roomTool === 'remove_point') {
      handleRemoveVertex(index);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    lockedViewBoxRef.current = liveMetrics;
    setDraggingVertexIdx(index);
  };

  const handleRemoveVertex = (index: number) => {
    if (!onChangeRoom || room.vertices.length <= 3) return;
    const next = room.vertices.filter((_, i) => i !== index);
    const nextOpenings = (room.openings ?? []).filter((o) => o.wallIndex < next.length);
    setEditingWallIdx(null);
    setLockedWalls([]);
    setLockConflict(null);
    onChangeRoom({ ...room, vertices: next, openings: nextOpenings }, { coalesce: false });
    if (next.length <= 3 && roomTool === 'remove_point') {
      setRoomTool('measure');
    }
  };

  const handleOpenWallEdit = (wallIndex: number) => {
    if (mode !== 'room' || !onChangeRoom) return;
    setEditingWallIdx(wallIndex);
    setEditingWallMeters(formatMeasureInput(wallLengths[wallIndex] ?? 0, unit));
    setLockConflict(null);
  };

  const handleSelectUnit = (next: MeasureUnit) => {
    if (next === unit) return;
    if (editingWallIdx !== null) {
      const parsedMm = parseMeasureInputToMm(editingWallMeters, unit);
      if (parsedMm !== null) {
        setEditingWallMeters(formatMeasureInput(parsedMm, next));
      } else {
        setEditingWallMeters(formatMeasureInput(wallLengths[editingWallIdx] ?? 0, next));
      }
    }
    if (onChangeMeasureUnit) onChangeMeasureUnit(next);
    else setLocalUnit(next);
  };

  const handleApplyWallMeasure = (squareWalls: boolean) => {
    if (editingWallIdx === null || !onChangeRoom) return;
    const targetMm = parseMeasureInputToMm(editingWallMeters, unit);
    if (targetMm === null) return;
    let nextVerts: Point2D[];
    if (squareWalls) {
      const res = resizeRoomWallWithLocks(
        room.vertices,
        editingWallIdx,
        targetMm,
        lockedWalls,
        snapStepMm
      );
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
      nextVerts = resizeSingleWallOnly(room.vertices, editingWallIdx, targetMm, snapStepMm);
    }
    setLockedWalls((prev) =>
      prev.includes(editingWallIdx) ? prev : [...prev, editingWallIdx].sort((a, b) => a - b)
    );
    setLockConflict(null);
    onChangeRoom({ ...room, vertices: nextVerts }, { coalesce: false });
    setEditingWallIdx(null);
  };

  const handleToggleWallLock = (idx: number) => {
    setLockedWalls((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx].sort((a, b) => a - b)
    );
    setLockConflict(null);
  };

  const handleUnlockConflict = () => {
    if (!lockConflict) return;
    const drop = new Set(lockConflict.wallIndices);
    setLockedWalls((prev) => prev.filter((i) => !drop.has(i)));
    setLockConflict(null);
  };

  const handleCleanCollinear = () => {
    if (!onChangeRoom || collinearCount <= 0) return;
    const nextOpenings = (room.openings ?? []).filter((o) => o.wallIndex < collinearVertices.length);
    setEditingWallIdx(null);
    setLockedWalls([]);
    setLockConflict(null);
    onChangeRoom(
      { ...room, vertices: collinearVertices, openings: nextOpenings },
      { coalesce: false }
    );
  };

  const handleModelPointerDown = (model: CustomModel, e: ReactPointerEvent<SVGGElement>) => {
    if (mode !== 'models') return;
    e.stopPropagation();
    onSelectModel?.(model.id);
    const pt = clientToWorld(e.clientX, e.clientY);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraggingModelId(model.id);
    dragOffsetRef.current = { x: model.posXMm - pt.x, y: model.posZMm - pt.y };
  };

  const flushPointerMove = () => {
    rafRef.current = null;
    const move = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (!move) return;

    if (draggingVertexIdx !== null && onChangeRoom) {
      const pt = clientToWorld(move.clientX, move.clientY);
      if (!pt) return;
      const snapped = {
        x: snapToGridMm(pt.x, snapStepMm),
        y: snapToGridMm(pt.y, snapStepMm),
      };
      const prev = room.vertices[draggingVertexIdx];
      if (prev && prev.x === snapped.x && prev.y === snapped.y) return;
      const next = room.vertices.map((v, i) => (i === draggingVertexIdx ? snapped : v));
      onChangeRoom({ ...room, vertices: next });
      return;
    }

    if (draggingModelId && onMoveModel) {
      const pt = clientToWorld(move.clientX, move.clientY);
      if (!pt) return;
      const snappedX = snapToGridMm(pt.x + dragOffsetRef.current.x, snapStepMm);
      const snappedZ = snapToGridMm(pt.y + dragOffsetRef.current.y, snapStepMm);
      const current = models.find((m) => m.id === draggingModelId);
      if (!current) return;
      const clamped = clampModelPositionToRoom(room.vertices, current, snappedX, snappedZ, {
        x: current.posXMm,
        y: current.posZMm,
      });
      if (current.posXMm === clamped.posXMm && current.posZMm === clamped.posZMm) return;
      onMoveModel(draggingModelId, clamped.posXMm, clamped.posZMm);
    }
  };

  const handleSvgPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (draggingVertexIdx === null && draggingModelId === null) return;
    pendingMoveRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(flushPointerMove);
    }
  };

  const handleSvgPointerUp = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingMoveRef.current = null;
    lockedViewBoxRef.current = null;
    setDraggingVertexIdx(null);
    setDraggingModelId(null);
  };

  const handleInsertVertex = (wallIndex: number, e: ReactPointerEvent<SVGGElement>) => {
    if (!onChangeRoom) return;
    e.stopPropagation();
    const a = room.vertices[wallIndex];
    const b = room.vertices[(wallIndex + 1) % room.vertices.length];
    const mid = {
      x: snapToGridMm((a.x + b.x) / 2, snapStepMm),
      y: snapToGridMm((a.y + b.y) / 2, snapStepMm),
    };
    const next = [...room.vertices];
    next.splice(wallIndex + 1, 0, mid);
    setLockedWalls([]);
    setLockConflict(null);
    onChangeRoom({ ...room, vertices: next }, { coalesce: false });
  };

  const gridLines = useMemo(() => {
    const out: Array<{ x1: number; y1: number; x2: number; y2: number; major: boolean }> = [];
    const step = maxSpan > 8000 ? 1000 : 500;
    const startX = Math.floor(vbX / step) * step;
    const startY = Math.floor(vbY / step) * step;
    for (let x = startX; x <= vbX + vbW; x += step) {
      out.push({ x1: x, y1: vbY, x2: x, y2: vbY + vbH, major: x % 1000 === 0 });
    }
    for (let y = startY; y <= vbY + vbH; y += step) {
      out.push({ x1: vbX, y1: y, x2: vbX + vbW, y2: y, major: y % 1000 === 0 });
    }
    return out;
  }, [vbX, vbY, vbW, vbH, maxSpan]);

  const transformedScan = useMemo(
    () =>
      scanFootprint2D.length >= 3
        ? scanFootprint2D.map((p) => transformScanPoint(p, bounds.centerX, bounds.centerY, scanTransform))
        : [],
    [scanFootprint2D, bounds.centerX, bounds.centerY, scanTransform]
  );

  return (
    <div className="floorplan-wrap">
      {mode === 'room' && onChangeRoom && (
        <div className="floorplan-tools-bar" role="toolbar" aria-label="Herramientas del plano 2D">
          <button
            type="button"
            className={`chip-btn ${roomTool === 'measure' ? 'active-chip' : ''}`}
            onClick={() => setRoomTool('measure')}
          >
            <Ruler size={13} /> Editar medida
          </button>
          <button
            type="button"
            className={`chip-btn ${roomTool === 'add_point' ? 'active-chip' : ''}`}
            onClick={() => setRoomTool('add_point')}
          >
            <Plus size={13} /> Poner punto
          </button>
          <button
            type="button"
            className={`chip-btn ${roomTool === 'remove_point' ? 'active-chip danger-chip' : ''}`}
            disabled={room.vertices.length <= 3}
            onClick={() => setRoomTool('remove_point')}
          >
            <Trash2 size={13} /> Quitar punto
          </button>
          {onUndo && (
            <button
              type="button"
              className="chip-btn"
              disabled={!canUndo}
              onClick={onUndo}
              title="Deshacer última acción"
            >
              <Undo2 size={13} /> Deshacer
            </button>
          )}
          {onRedo && (
            <button
              type="button"
              className="chip-btn"
              disabled={!canRedo}
              onClick={onRedo}
              title="Rehacer acción"
              aria-label="Rehacer"
            >
              <Redo2 size={13} />
            </button>
          )}
          {collinearCount > 0 && (
            <button
              type="button"
              className="chip-btn"
              onClick={handleCleanCollinear}
              title="Eliminar puntos redundantes en líneas rectas"
            >
              <Sparkles size={13} /> Limpiar {collinearCount} extra
            </button>
          )}
          {lockedWalls.length > 0 && (
            <button
              type="button"
              className="chip-btn active-chip"
              onClick={() => {
                setLockedWalls([]);
                setLockConflict(null);
              }}
              title="Quitar candado a todas las medidas bloqueadas"
            >
              <Unlock size={13} /> Soltar ({lockedWalls.length})
            </button>
          )}
        </div>
      )}

      <div className="floorplan-toolbar">
        <span className="muted-text">
          {mode === 'room'
            ? roomTool === 'measure'
              ? `Toca una medida para editarla o arrastra P1..P${room.vertices.length} (${snapStepMm} mm).`
              : roomTool === 'add_point'
                ? 'Toca + en un muro para agregar una esquina intermedia.'
                : 'Toca un punto rojo (×) para quitarlo del contorno.'
            : 'Arrastra los muebles dentro del perímetro. Doble toque: rotar 90°.'}
        </span>
        <span className="pill">{areaM2} m²</span>
      </div>

      <svg
        ref={svgRef}
        viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
        className="mini-floorplan interactive-plan"
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
        onPointerCancel={handleSvgPointerUp}
        onPointerLeave={handleSvgPointerUp}
      >
        {gridLines.map((gl, idx) => (
          <line
            key={`g-${idx}`}
            x1={gl.x1}
            y1={gl.y1}
            x2={gl.x2}
            y2={gl.y2}
            stroke={gl.major ? '#1e293b' : '#162032'}
            strokeWidth={gl.major ? 14 : 8}
            pointerEvents="none"
          />
        ))}

        {transformedScan.length >= 3 && (
          <polygon
            points={transformedScan.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join(' ')}
            fill="#0284c7"
            fillOpacity={0.12}
            stroke="#38bdf8"
            strokeWidth={24}
            strokeDasharray="70 50"
            pointerEvents="none"
          />
        )}

        {/* Espesor de muro estrictamente hacia afuera de la línea interior */}
        <polygon
          points={room.vertices.map((v) => `${v.x},${v.y}`).join(' ')}
          fill="none"
          stroke="#38bdf8"
          strokeWidth={Math.max(40, room.wallThicknessMm * 0.72) * 2}
          strokeLinejoin="round"
        />
        <polygon
          points={room.vertices.map((v) => `${v.x},${v.y}`).join(' ')}
          fill="#1e293b"
          stroke="#7dd3fc"
          strokeWidth={16}
          strokeLinejoin="round"
        />

        {(room.openings ?? []).map((op) => {
          const a = room.vertices[op.wallIndex];
          const b = room.vertices[(op.wallIndex + 1) % room.vertices.length];
          if (!a || !b) return null;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy);
          if (len < 150) return null;
          const ux = dx / len;
          const uy = dy / len;
          const nx = -uy;
          const ny = ux;
          const w = Math.min(op.widthMm, len - 40);
          const s = Math.max(20, Math.min(op.offsetMm, len - w - 20));
          const x1 = a.x + ux * s;
          const y1 = a.y + uy * s;
          const x2 = x1 + ux * w;
          const y2 = y1 + uy * w;
          if (op.kind === 'window') {
            return (
              <line
                key={op.id}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke="#7dd3fc"
                strokeWidth={Math.max(60, room.wallThicknessMm * 0.95)}
                pointerEvents="none"
              />
            );
          }
          const tipX = x1 + nx * w;
          const tipY = y1 + ny * w;
          return (
            <g key={op.id} pointerEvents="none">
              <line
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke="#0f172a"
                strokeWidth={Math.max(65, room.wallThicknessMm * 1.1)}
              />
              <line x1={x1} y1={y1} x2={tipX} y2={tipY} stroke="#f59e0b" strokeWidth={24} />
              <path
                d={`M ${x2} ${y2} A ${w} ${w} 0 0 1 ${tipX} ${tipY}`}
                fill="none"
                stroke="#f59e0b"
                strokeWidth={16}
                strokeDasharray="40 30"
              />
            </g>
          );
        })}

        {/* Zonas libres subdivididas en modo muebles */}
        {mode === 'models' &&
          spaceOverlayMode !== 'total' &&
          freeSpaceReport?.zones.map((z) => {
            const isSelZone = selectedZoneId === z.id;
            const showLabel = z.widthMm >= 340 && z.depthMm >= 300;
            const dimLabel = `${formatDetailLength(z.widthMm, activeDetailUnit)}×${formatDetailLength(
              z.depthMm,
              activeDetailUnit
            )}`;
            return (
              <g
                key={z.id}
                style={{ cursor: onSelectZone ? 'pointer' : undefined }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => onSelectZone?.(isSelZone ? null : z)}
              >
                <rect
                  x={z.xMm + 12}
                  y={z.yMm + 12}
                  width={Math.max(40, z.widthMm - 24)}
                  height={Math.max(40, z.depthMm - 24)}
                  rx={36}
                  fill={isSelZone ? 'rgba(16, 185, 129, 0.24)' : 'rgba(16, 185, 129, 0.09)'}
                  stroke={isSelZone ? '#34d399' : 'rgba(16, 185, 129, 0.65)'}
                  strokeWidth={isSelZone ? 26 : 16}
                  strokeDasharray="60 40"
                />
                {showLabel && (
                  <g pointerEvents="none">
                    <text
                      x={z.centerXMm}
                      y={z.depthMm >= 520 ? z.centerZMm - labelSize * 0.34 : z.centerZMm}
                      fill="#6ee7b7"
                      fontSize={Math.max(66, Math.round(labelSize * 0.56))}
                      fontWeight="700"
                      textAnchor="middle"
                      dominantBaseline="central"
                    >
                      {dimLabel}
                    </text>
                    {z.depthMm >= 520 && (
                      <text
                        x={z.centerXMm}
                        y={z.centerZMm + labelSize * 0.36}
                        fill="#a7f3d0"
                        fontSize={Math.max(58, Math.round(labelSize * 0.48))}
                        fontWeight="600"
                        textAnchor="middle"
                        dominantBaseline="central"
                      >
                        {`${z.areaM2.toFixed(2).replace('.', ',')} m²`}
                      </text>
                    )}
                  </g>
                )}
              </g>
            );
          })}

        {models.map((m) => {
          const corners = getFootprintCorners(m);
          const isSelected = selectedModelId === m.id;
          const hasWarn = warningModelIds?.has(m.id) ?? false;
          const stroke = hasWarn ? '#f87171' : isSelected ? '#f59e0b' : '#cbd5e1';
          return (
            <g
              key={m.id}
              className={mode === 'models' ? 'drag-model' : undefined}
              onPointerDown={(e) => handleModelPointerDown(m, e)}
              onDoubleClick={(e) => {
                if (mode === 'models' && onRotateModel90) {
                  e.stopPropagation();
                  onRotateModel90(m.id);
                }
              }}
            >
              <polygon
                points={corners.map((c) => `${Math.round(c.x)},${Math.round(c.y)}`).join(' ')}
                fill={m.color}
                fillOpacity={isSelected ? 0.78 : mode === 'models' ? 0.56 : 0.34}
                stroke={stroke}
                strokeWidth={isSelected || hasWarn ? 38 : 22}
                strokeLinejoin="round"
              />
              {mode === 'models' && (
                <text
                  x={m.posXMm}
                  y={m.posZMm}
                  fill="#0f172a"
                  fontSize={Math.max(82, Math.round(labelSize * 0.65))}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontWeight="700"
                  pointerEvents="none"
                >
                  {m.name.slice(0, 14)}
                </text>
              )}
            </g>
          );
        })}

        {/* Líneas de distancia libre (4 lados) desde el mueble seleccionado */}
        {mode === 'models' &&
          selectedClearances &&
          ([
            selectedClearances.left,
            selectedClearances.right,
            selectedClearances.top,
            selectedClearances.bottom,
          ] as const).map((ray, rIdx) => {
            if (ray.distanceMm < 25) return null;
            const tight = ray.distanceMm < 600;
            const stroke = tight ? '#f59e0b' : '#34d399';
            const mx = (ray.from.x + ray.to.x) * 0.5;
            const my = (ray.from.y + ray.to.y) * 0.5;
            const txt = formatDetailLength(ray.distanceMm, activeDetailUnit);
            const pW = Math.max(460, labelSize * 3.1);
            const pH = Math.max(150, labelSize * 0.98);
            return (
              <g key={`clr-${rIdx}`} pointerEvents="none">
                <line
                  x1={ray.from.x}
                  y1={ray.from.y}
                  x2={ray.to.x}
                  y2={ray.to.y}
                  stroke={stroke}
                  strokeWidth={20}
                  strokeDasharray="48 32"
                />
                <circle cx={ray.from.x} cy={ray.from.y} r={32} fill={stroke} />
                <circle cx={ray.to.x} cy={ray.to.y} r={32} fill={stroke} />
                <rect
                  x={mx - pW * 0.5}
                  y={my - pH * 0.5}
                  width={pW}
                  height={pH}
                  rx={pH * 0.5}
                  fill="rgba(2, 6, 23, 0.92)"
                  stroke={stroke}
                  strokeWidth={14}
                />
                <text
                  x={mx}
                  y={my}
                  fill={stroke}
                  fontSize={Math.max(66, Math.round(labelSize * 0.58))}
                  fontWeight="700"
                  textAnchor="middle"
                  dominantBaseline="central"
                >
                  {txt}
                </text>
              </g>
            );
          })}

        {room.vertices.map((a, i) => {
          const b = room.vertices[(i + 1) % room.vertices.length];
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          const isEditingThis = editingWallIdx === i;
          const isLocked = lockedWalls.includes(i);
          const pillW = Math.max(isLocked ? 860 : 760, labelSize * (isLocked ? 5.7 : 5.0));
          const pillH = Math.max(240, labelSize * 1.55);
          const wallLabel =
            mode === 'models'
              ? formatDetailLength(wallLengths[i], activeDetailUnit)
              : formatWallLength(wallLengths[i], unit);
          const pillText = isLocked ? `🔒 ${wallLabel}` : wallLabel;
          return (
            <g key={`lbl-${i}`}>
              {mode === 'room' && onChangeRoom ? (
                <g
                  className="floorplan-wall-pill"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                  }}
                  onClick={() => handleOpenWallEdit(i)}
                >
                  <rect
                    x={mx - pillW * 0.5}
                    y={my - pillH * 0.5}
                    width={pillW}
                    height={pillH}
                    rx={pillH * 0.5}
                    fill={isEditingThis ? '#15803d' : 'rgba(15, 23, 42, 0.92)'}
                    stroke={isEditingThis ? '#4ade80' : isLocked ? '#22c55e' : '#38bdf8'}
                    strokeWidth={Math.max(isLocked ? 22 : 16, labelSize * (isLocked ? 0.16 : 0.12))}
                  />
                  <text
                    x={mx}
                    y={my}
                    fill="#f8fafc"
                    fontSize={Math.round(labelSize * 0.88)}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontWeight="700"
                    pointerEvents="none"
                  >
                    {pillText}
                  </text>
                </g>
              ) : (
                <text
                  x={mx}
                  y={my}
                  fill="#f8fafc"
                  fontSize={labelSize}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontWeight="600"
                  pointerEvents="none"
                >
                  {wallLabel}
                </text>
              )}
              {mode === 'room' &&
                roomTool === 'add_point' &&
                onChangeRoom &&
                wallLengths[i] >= 900 && (
                  <g className="insert-vertex-btn" onPointerDown={(e) => handleInsertVertex(i, e)}>
                    <circle
                      cx={mx}
                      cy={my + pillH * 0.95}
                      r={handleRadius * 0.62}
                      fill="#0f172a"
                      stroke="#38bdf8"
                      strokeWidth={18}
                    />
                    <text
                      x={mx}
                      y={my + pillH * 0.95}
                      fill="#38bdf8"
                      fontSize={Math.round(labelSize * 0.78)}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontWeight="700"
                      pointerEvents="none"
                    >
                      +
                    </text>
                  </g>
                )}
            </g>
          );
        })}

        {mode === 'room' &&
          room.vertices.map((v, i) => {
            const isRemove = roomTool === 'remove_point';
            return (
              <g key={`pt-${i}`}>
                <circle
                  cx={v.x}
                  cy={v.y}
                  r={handleRadius}
                  fill={isRemove ? '#ef4444' : draggingVertexIdx === i ? '#f59e0b' : '#38bdf8'}
                  stroke="#0f172a"
                  strokeWidth={Math.max(20, handleRadius * 0.2)}
                  className={isRemove ? 'remove-vertex' : 'drag-vertex'}
                  onPointerDown={(e) => handleVertexPointerDown(i, e)}
                />
                {isRemove && (
                  <text
                    x={v.x}
                    y={v.y}
                    fill="#ffffff"
                    fontSize={Math.round(handleRadius * 1.15)}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontWeight="800"
                    pointerEvents="none"
                  >
                    ×
                  </text>
                )}
                <text
                  x={v.x}
                  y={v.y - handleRadius * 1.4}
                  fill={isRemove ? '#fca5a5' : '#38bdf8'}
                  fontSize={Math.round(labelSize * 0.85)}
                  textAnchor="middle"
                  fontWeight="700"
                  pointerEvents="none"
                >
                  P{i + 1}
                </text>
              </g>
            );
          })}
      </svg>

      {mode === 'room' && editingWallIdx !== null && (
        <div className="floorplan-inline-edit" role="region" aria-label="Editar largo de muro">
          <strong>
            Muro {editingWallIdx + 1} (P{editingWallIdx + 1}→P
            {((editingWallIdx + 1) % room.vertices.length) + 1}):
          </strong>
          <input
            type="text"
            inputMode="decimal"
            placeholder={unit === 'cm' ? 'Ej: 290' : 'Ej: 2,90'}
            value={editingWallMeters}
            onChange={(e) => setEditingWallMeters(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleApplyWallMeasure(true);
              if (e.key === 'Escape') setEditingWallIdx(null);
            }}
            aria-label={`Largo en ${unit === 'cm' ? 'centímetros' : 'metros'}`}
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
            onClick={() => handleApplyWallMeasure(true)}
            title="Ajusta las paredes conectadas para que calcen rectas a 90°"
          >
            Cuadrar paredes
          </button>
          <button
            type="button"
            className="btn-secondary compact"
            onClick={() => handleApplyWallMeasure(false)}
            title="Cambia solo esta línea sin mover las otras paredes"
          >
            Solo este muro
          </button>
          <button
            type="button"
            className={`chip-btn ${lockedWalls.includes(editingWallIdx) ? 'active-chip' : ''}`}
            onClick={() => handleToggleWallLock(editingWallIdx)}
            title={
              lockedWalls.includes(editingWallIdx)
                ? 'Medida bloqueada: no se moverá al cuadrar otras paredes'
                : 'Bloquear esta medida para que no cambie al cuadrar otras'
            }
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
            aria-label="Cerrar editor de muro"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {mode === 'room' && lockConflict && (
        <div className="lock-conflict-note" role="alert">
          <span>🔒 {lockConflict.message}</span>
          <button type="button" className="btn-danger-compact" onClick={handleUnlockConflict}>
            <Unlock size={12} /> Desbloquear conflicto
          </button>
        </div>
      )}
    </div>
  );
}
