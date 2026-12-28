import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  CheckCircle2,
  DoorOpen,
  Eraser,
  Hand,
  Maximize2,
  Minus,
  Pencil,
  Plus,
  Redo2,
  RotateCcw,
  Sparkles,
  Undo2,
  X,
} from 'lucide-react';
import {
  clientPointToSketchWorld,
  commitSketchSnapshot,
  createEmptySketchHistory,
  extractClosedRoomFromSketch,
  fitSketchCameraToSegments,
  panSketchCamera,
  redoSketchHistory,
  SKETCH_DEFAULT_VIEW_MM,
  sketchObstaclesToCustomModels,
  snapAndMergeSegments,
  strokeToStraightSegments,
  undoSketchHistory,
  zoomSketchCameraAt,
  type SketchCamera,
  type SketchHistoryState,
  type SketchSnapshot,
} from '../core/freehandSketch';
import {
  formatMeasureInput,
  formatWallLength,
  parseMeasureInputToMm,
  resizeRoomWallLength,
  resizeSingleWallOnly,
  type MeasureUnit,
} from '../core/roomBounds';
import type { CustomModel, Point2D, WallOpening } from '../core/types';
import { computeFloorAreaM2 } from '../core/webxr';

export interface SubHistoryController {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
}

interface FreehandRoomSketcherProps {
  initialCeilingHeightMm: number;
  onCancel: () => void;
  onRegisterHistory?: (ctrl: SubHistoryController | null) => void;
  measureUnit?: MeasureUnit;
  onChangeMeasureUnit?: (unit: MeasureUnit) => void;
  onApply: (payload: {
    name: string;
    vertices: Point2D[];
    ceilingHeightMm: number;
    openings?: WallOpening[];
    extraModels?: CustomModel[];
  }) => void;
}

type SketchTool = 'pan' | 'wall' | 'pillar' | 'builtin' | 'door';

export function FreehandRoomSketcher({
  initialCeilingHeightMm,
  onCancel,
  onRegisterHistory,
  measureUnit: propUnit,
  onChangeMeasureUnit,
  onApply,
}: FreehandRoomSketcherProps) {
  const [localUnit, setLocalUnit] = useState<MeasureUnit>('m');
  const unit: MeasureUnit = propUnit ?? localUnit;
  const [spaceName, setSpaceName] = useState('Plano dibujado');
  const [ceilingM, setCeilingM] = useState(
    ((initialCeilingHeightMm || 2400) / 1000).toFixed(2).replace('.', ',')
  );
  const [tool, setTool] = useState<SketchTool>('pan');
  const [cam, setCam] = useState<SketchCamera>({ x: 0, y: 0, size: SKETCH_DEFAULT_VIEW_MM });
  const [autoStraighten, setAutoStraighten] = useState(true);
  const [sketchHist, setSketchHist] = useState<SketchHistoryState>(createEmptySketchHistory);
  const { segments, obstacles, stampedDoors, scaleOverride } = sketchHist.present;
  const canUndo = sketchHist.past.length > 0;
  const canRedo = sketchHist.future.length > 0;
  const [activeStroke, setActiveStroke] = useState<Point2D[]>([]);
  const [liveCursorPt, setLiveCursorPt] = useState<Point2D | null>(null);
  const [activeObstacleBox, setActiveObstacleBox] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const [editingWallIdx, setEditingWallIdx] = useState<number | null>(null);
  const [editingWallMeters, setEditingWallMeters] = useState('');

  const commitSketch = useCallback(
    (updater: (cur: SketchSnapshot) => SketchSnapshot | null) => {
      setSketchHist((h) => {
        const next = updater(h.present);
        return next ? commitSketchSnapshot(h, next) : h;
      });
    },
    []
  );

  const handleUndo = useCallback(() => {
    setSketchHist((h) => undoSketchHistory(h));
    setEditingWallIdx(null);
  }, []);

  const handleRedo = useCallback(() => {
    setSketchHist((h) => redoSketchHistory(h));
    setEditingWallIdx(null);
  }, []);

  useEffect(() => {
    onRegisterHistory?.({
      canUndo,
      canRedo,
      undo: handleUndo,
      redo: handleRedo,
    });
  }, [onRegisterHistory, canUndo, canRedo, handleUndo, handleRedo]);

  useEffect(() => {
    return () => {
      onRegisterHistory?.(null);
    };
  }, [onRegisterHistory]);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const camRef = useRef<SketchCamera>(cam);
  camRef.current = cam;
  const activeStrokeRef = useRef<Point2D[]>([]);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<{ dist: number; midX: number; midY: number } | null>(null);
  const wasMultiTouchRef = useRef(false);
  const panLastRef = useRef<{ x: number; y: number } | null>(null);
  const obstacleRafRef = useRef<number | null>(null);
  const pendingObstaclePtRef = useRef<Point2D | null>(null);

  useEffect(() => {
    return () => {
      if (obstacleRafRef.current !== null) {
        cancelAnimationFrame(obstacleRafRef.current);
        obstacleRafRef.current = null;
      }
    };
  }, []);

  const getWorldExact = (clientX: number, clientY: number): Point2D => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const ctm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
    if (ctm && typeof svg.createSVGPoint === 'function') {
      const sp = svg.createSVGPoint();
      sp.x = clientX;
      sp.y = clientY;
      const res = sp.matrixTransform(ctm.inverse());
      return { x: res.x, y: res.y };
    }
    return clientPointToSketchWorld(clientX, clientY, svg.getBoundingClientRect(), camRef.current);
  };

  // Zoom con rueda del mouse en escritorio (centrado exacto en el cursor)
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const factor = Math.pow(1.0015, e.deltaY);
      setCam((c) => {
        const wPt = clientPointToSketchWorld(e.clientX, e.clientY, rect, c);
        const normX = (wPt.x - c.x) / c.size;
        const normY = (wPt.y - c.y) / c.size;
        return zoomSketchCameraAt(c, factor, normX, normY);
      });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, []);

  const extracted = useMemo(() => extractClosedRoomFromSketch(segments, 10), [segments]);
  const finalVertices = scaleOverride?.vertices ?? extracted.vertices;
  const finalAreaM2 = finalVertices.length >= 3 ? computeFloorAreaM2(finalVertices) : 0;

  const toWorldMm = (clientX: number, clientY: number): Point2D => {
    const p = getWorldExact(clientX, clientY);
    return {
      x: Math.round(p.x / 25) * 25,
      y: Math.round(p.y / 25) * 25,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if ((e.target as HTMLElement)?.dataset?.wallLabel && activePointersRef.current.size === 0) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Si hay 2+ dedos: activar pinch-zoom/pan y cancelar cualquier trazo en curso
    if (activePointersRef.current.size >= 2) {
      wasMultiTouchRef.current = true;
      activeStrokeRef.current = [];
      setActiveStroke([]);
      setLiveCursorPt(null);
      setActiveObstacleBox(null);
      panLastRef.current = null;
      const pts = Array.from(activePointersRef.current.values());
      pinchStateRef.current = {
        dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y),
        midX: (pts[0].x + pts[1].x) * 0.5,
        midY: (pts[0].y + pts[1].y) * 0.5,
      };
      return;
    }

    if (tool === 'pan' || tool === 'door') {
      panLastRef.current = { x: e.clientX, y: e.clientY };
      return;
    }

    const pt = toWorldMm(e.clientX, e.clientY);
    if (tool === 'wall') {
      activeStrokeRef.current = [pt];
      setActiveStroke([pt]);
      setLiveCursorPt(getWorldExact(e.clientX, e.clientY));
    } else {
      setActiveObstacleBox({ x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const tracked = activePointersRef.current.get(e.pointerId);
    if (tracked) {
      tracked.x = e.clientX;
      tracked.y = e.clientY;
    }

    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scalePx = Math.max(1, Math.min(rect.width, rect.height));

    // Gesto de 2 dedos: zoom centrado + desplazamiento simultáneo
    if (activePointersRef.current.size >= 2 && pinchStateRef.current) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      const prev = pinchStateRef.current;
      const dxNorm = (midX - prev.midX) / scalePx;
      const dyNorm = (midY - prev.midY) / scalePx;
      const factor = prev.dist > 10 && dist > 10 ? prev.dist / dist : 1;

      setCam((c) => {
        const panned = panSketchCamera(c, dxNorm, dyNorm);
        const wPt = clientPointToSketchWorld(midX, midY, rect, panned);
        const normX = (wPt.x - panned.x) / panned.size;
        const normY = (wPt.y - panned.y) / panned.size;
        return zoomSketchCameraAt(panned, factor, normX, normY);
      });
      pinchStateRef.current = { dist, midX, midY };
      return;
    }

    // No dibujar mientras quede 1 dedo apoyado después de pellizcar
    if (wasMultiTouchRef.current) return;

    if ((tool === 'pan' || tool === 'door') && panLastRef.current) {
      const dxNorm = (e.clientX - panLastRef.current.x) / scalePx;
      const dyNorm = (e.clientY - panLastRef.current.y) / scalePx;
      panLastRef.current = { x: e.clientX, y: e.clientY };
      setCam((c) => panSketchCamera(c, dxNorm, dyNorm));
      return;
    }

    if (tool === 'wall' && activeStrokeRef.current.length > 0) {
      const exact = getWorldExact(e.clientX, e.clientY);
      setLiveCursorPt(exact);
      const snapped = {
        x: Math.round(exact.x / 25) * 25,
        y: Math.round(exact.y / 25) * 25,
      };
      const last = activeStrokeRef.current[activeStrokeRef.current.length - 1];
      const minStep = Math.max(25, camRef.current.size * 0.004);
      if (Math.hypot(snapped.x - last.x, snapped.y - last.y) >= minStep) {
        const nextStroke = [...activeStrokeRef.current, snapped];
        activeStrokeRef.current = nextStroke;
        setActiveStroke(nextStroke);
      }
    } else if ((tool === 'pillar' || tool === 'builtin') && activeObstacleBox) {
      pendingObstaclePtRef.current = toWorldMm(e.clientX, e.clientY);
      if (obstacleRafRef.current === null) {
        obstacleRafRef.current = requestAnimationFrame(() => {
          obstacleRafRef.current = null;
          const pt = pendingObstaclePtRef.current;
          pendingObstaclePtRef.current = null;
          if (!pt) return;
          setActiveObstacleBox((prev) => (prev ? { ...prev, x2: pt.x, y2: pt.y } : null));
        });
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchStateRef.current = null;
    }
    if (wasMultiTouchRef.current) {
      if (activePointersRef.current.size === 0) {
        wasMultiTouchRef.current = false;
      }
      activeStrokeRef.current = [];
      setActiveStroke([]);
      setLiveCursorPt(null);
      setActiveObstacleBox(null);
      panLastRef.current = null;
      return;
    }

    if (obstacleRafRef.current !== null) {
      cancelAnimationFrame(obstacleRafRef.current);
      obstacleRafRef.current = null;
    }
    pendingObstaclePtRef.current = null;

    if (tool === 'pan' || tool === 'door') {
      panLastRef.current = null;
      return;
    }

    const strokePts = activeStrokeRef.current;
    if (tool === 'wall' && strokePts.length >= 2) {
      const incoming = strokeToStraightSegments(strokePts, {
        autoStraighten,
        snapGridMm: 50,
        allow45Deg: true,
        rdpEpsMm: 180,
      });
      if (incoming.length > 0) {
        commitSketch((cur) => ({
          ...cur,
          segments: snapAndMergeSegments(cur.segments, incoming, 340),
          scaleOverride: null,
        }));
      }
    } else if ((tool === 'pillar' || tool === 'builtin') && activeObstacleBox) {
      const x = Math.min(activeObstacleBox.x1, activeObstacleBox.x2);
      const y = Math.min(activeObstacleBox.y1, activeObstacleBox.y2);
      const w = Math.abs(activeObstacleBox.x2 - activeObstacleBox.x1);
      const d = Math.abs(activeObstacleBox.y2 - activeObstacleBox.y1);
      if (w >= 180 && d >= 180) {
        const ceilMm = Math.round((Number(ceilingM.replace(',', '.')) || 2.4) * 1000);
        const kind = tool === 'pillar' ? 'pillar' : 'builtin';
        commitSketch((cur) => ({
          ...cur,
          obstacles: [
            ...cur.obstacles,
            {
              id: `ob-${Date.now()}`,
              xMm: x,
              yMm: y,
              widthMm: Math.max(200, w),
              depthMm: Math.max(200, d),
              heightMm: kind === 'pillar' ? ceilMm : 900,
              kind,
              label:
                kind === 'pillar'
                  ? `Pilar ${cur.obstacles.filter((p) => p.kind === 'pillar').length + 1}`
                  : `Mueble fijo ${cur.obstacles.filter((p) => p.kind === 'builtin').length + 1}`,
            },
          ],
        }));
      }
    }
    activeStrokeRef.current = [];
    setActiveStroke([]);
    setLiveCursorPt(null);
    setActiveObstacleBox(null);
  };

  const handleClear = () => {
    if (segments.length === 0 && obstacles.length === 0) return;
    commitSketch(() => ({
      segments: [],
      obstacles: [],
      stampedDoors: [],
      scaleOverride: null,
    }));
    setEditingWallIdx(null);
  };

  const handleCloseLoop = () => {
    if (segments.length < 2) return;
    const first = segments[0].a;
    const last = segments[segments.length - 1].b;
    if (Math.hypot(first.x - last.x, first.y - last.y) < 150) return;
    commitSketch((cur) => ({
      ...cur,
      segments: snapAndMergeSegments(cur.segments, [{ a: last, b: first }], 300),
      scaleOverride: null,
    }));
  };

  const applyTemplate = (kind: 'rect' | 'l' | 'u') => {
    let pts: Point2D[];
    if (kind === 'rect') {
      pts = [
        { x: 1600, y: 1800 },
        { x: 5600, y: 1800 },
        { x: 5600, y: 4800 },
        { x: 1600, y: 4800 },
      ];
    } else if (kind === 'l') {
      pts = [
        { x: 1400, y: 1400 },
        { x: 5600, y: 1400 },
        { x: 5600, y: 3400 },
        { x: 3600, y: 3400 },
        { x: 3600, y: 5400 },
        { x: 1400, y: 5400 },
      ];
    } else {
      pts = [
        { x: 1000, y: 1400 },
        { x: 2600, y: 1400 },
        { x: 2600, y: 3000 },
        { x: 4600, y: 3000 },
        { x: 4600, y: 1400 },
        { x: 6200, y: 1400 },
        { x: 6200, y: 5200 },
        { x: 1000, y: 5200 },
      ];
    }
    const pairs = pts.map((a, i) => ({ a, b: pts[(i + 1) % pts.length] }));
    const nextSegs = snapAndMergeSegments([], pairs, 100);
    commitSketch((cur) => ({
      ...cur,
      segments: nextSegs,
      stampedDoors: [],
      scaleOverride: null,
    }));
    setEditingWallIdx(null);
    setCam(fitSketchCameraToSegments(nextSegs));
    setTool('pan');
  };

  const handleOpenWallEdit = (idx: number) => {
    if (finalVertices.length < 3) return;
    if (tool === 'door') {
      commitSketch((cur) => ({
        ...cur,
        stampedDoors: cur.stampedDoors.includes(idx)
          ? cur.stampedDoors.filter((x) => x !== idx)
          : [...cur.stampedDoors, idx],
      }));
      return;
    }
    const a = finalVertices[idx];
    const b = finalVertices[(idx + 1) % finalVertices.length];
    const lenMm = Math.hypot(b.x - a.x, b.y - a.y);
    setEditingWallIdx(idx);
    setEditingWallMeters(formatMeasureInput(lenMm, unit));
  };

  const handleSelectUnit = (next: MeasureUnit) => {
    if (next === unit) return;
    if (editingWallIdx !== null && finalVertices[editingWallIdx]) {
      const parsedMm = parseMeasureInputToMm(editingWallMeters, unit);
      if (parsedMm !== null) {
        setEditingWallMeters(formatMeasureInput(parsedMm, next));
      } else {
        const a = finalVertices[editingWallIdx];
        const b = finalVertices[(editingWallIdx + 1) % finalVertices.length];
        setEditingWallMeters(formatMeasureInput(Math.hypot(b.x - a.x, b.y - a.y), next));
      }
    }
    if (onChangeMeasureUnit) onChangeMeasureUnit(next);
    else setLocalUnit(next);
  };

  const handleConfirmWallLength = (squareWalls: boolean) => {
    if (editingWallIdx === null || finalVertices.length < 3) return;
    const targetMm = parseMeasureInputToMm(editingWallMeters, unit);
    if (targetMm === null) return;
    const nextVerts = squareWalls
      ? resizeRoomWallLength(finalVertices, editingWallIdx, targetMm, 10)
      : resizeSingleWallOnly(finalVertices, editingWallIdx, targetMm, 10);
    const ox = extracted.originOffsetX;
    const oy = extracted.originOffsetY;
    const shifted = nextVerts.map((v) => ({ x: v.x + ox, y: v.y + oy }));
    const pairs = shifted.map((pt, idx) => ({ a: pt, b: shifted[(idx + 1) % shifted.length] }));
    const nextSegs = snapAndMergeSegments([], pairs, 10);
    commitSketch((cur) => ({
      ...cur,
      segments: nextSegs,
      scaleOverride: null,
    }));
    setCam(fitSketchCameraToSegments(nextSegs));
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
    const openings: WallOpening[] = [];
    for (const wi of stampedDoors) {
      if (wi < 0 || wi >= finalVertices.length) continue;
      const a = finalVertices[wi];
      const b = finalVertices[(wi + 1) % finalVertices.length];
      const lenMm = Math.hypot(b.x - a.x, b.y - a.y);
      if (lenMm < 950) continue;
      const widthMm = Math.min(900, Math.round(lenMm * 0.45));
      openings.push({
        id: `sk-door-${wi}-${Date.now()}`,
        wallIndex: wi,
        kind: 'door',
        offsetMm: Math.max(0, Math.round((lenMm - widthMm) * 0.5)),
        widthMm,
        heightMm: Math.min(2100, ceilMm - 150),
        sillHeightMm: 0,
      });
    }
    onApply({
      name: spaceName.trim() || 'Plano dibujado',
      vertices: finalVertices,
      ceilingHeightMm: ceilMm,
      openings: openings.length > 0 ? openings : undefined,
      extraModels: extraModels.length > 0 ? extraModels : undefined,
    });
  };

  const gridStepMm = cam.size > 11000 ? 1000 : 500;
  const scaleK = cam.size / SKETCH_DEFAULT_VIEW_MM;
  const zoomPct = Math.round((SKETCH_DEFAULT_VIEW_MM / cam.size) * 100);
  const extraMm = cam.size * 0.75;
  const startGridX = Math.floor((cam.x - extraMm) / gridStepMm) * gridStepMm;
  const endGridX = cam.x + cam.size + extraMm;
  const startGridY = Math.floor((cam.y - extraMm) / gridStepMm) * gridStepMm;
  const endGridY = cam.y + cam.size + extraMm;
  const gridXs: number[] = [];
  for (let gx = startGridX; gx <= endGridX; gx += gridStepMm) gridXs.push(gx);
  const gridYs: number[] = [];
  for (let gy = startGridY; gy <= endGridY; gy += gridStepMm) gridYs.push(gy);

  return (
    <div className="card sketcher-card">
      <div className="card-header between">
        <div>
          <h2 className="panel-title">Modo Dibujo a Mano</h2>
          <span className="muted-text">
            Usa 2 dedos para acercar/mover. Toca el pincel <strong>Paredes</strong> para dibujar.
          </span>
        </div>
        <button type="button" className="measure-icon-btn small" onClick={onCancel} aria-label="Volver">
          <X size={16} />
        </button>
      </div>

      <div className="sketcher-toolbar">
        <button
          type="button"
          className={`chip-btn ${tool === 'pan' ? 'active-chip' : ''}`}
          onClick={() => setTool('pan')}
          title="Mover y hacer zoom sin dibujar"
        >
          <Hand size={13} /> Mover
        </button>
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
          className={`chip-btn ${tool === 'door' ? 'active-chip' : ''}`}
          onClick={() => setTool('door')}
          disabled={!extracted.closed}
        >
          <DoorOpen size={13} /> Puerta
        </button>
        <button
          type="button"
          className={`chip-btn ${autoStraighten ? 'active-chip' : ''}`}
          onClick={() => setAutoStraighten((v) => !v)}
        >
          <Sparkles size={13} /> Auto-derecho
        </button>
      </div>

      <div className="sketcher-templates">
        <span className="muted-text">Plantillas:</span>
        <button type="button" className="chip-btn" onClick={() => applyTemplate('rect')}>Rectángulo</button>
        <button type="button" className="chip-btn" onClick={() => applyTemplate('l')}>Forma L</button>
        <button type="button" className="chip-btn" onClick={() => applyTemplate('u')}>Forma U</button>
      </div>

      <div className="sketcher-canvas-wrap">
        {tool === 'pan' ? (
          <button
            type="button"
            className="sketcher-mode-pill action"
            onClick={() => setTool('wall')}
          >
            <Pencil size={12} /> Toca para dibujar
          </button>
        ) : (
          <span className="sketcher-mode-pill">
            {tool === 'wall'
              ? 'Dibujando · 2 dedos = Zoom'
              : tool === 'door'
                ? 'Toca un muro · 2 dedos = Zoom'
                : 'Arrastra caja · 2 dedos = Zoom'}
          </span>
        )}

        <div className="sketcher-zoom-hud" aria-label="Controles de zoom">
          <button
            type="button"
            className="sketcher-zoom-btn"
            onClick={() => setCam((c) => zoomSketchCameraAt(c, 1.25, 0.5, 0.5))}
            aria-label="Alejar"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="sketcher-zoom-btn pct mono"
            onClick={() => setCam(fitSketchCameraToSegments(segments))}
            title="Encuadrar plano / 100%"
            aria-label="Restablecer zoom"
          >
            {zoomPct}%
          </button>
          <button
            type="button"
            className="sketcher-zoom-btn"
            onClick={() => setCam((c) => zoomSketchCameraAt(c, 0.8, 0.5, 0.5))}
            aria-label="Acercar"
          >
            <Plus size={14} />
          </button>
          {segments.length > 0 && (
            <button
              type="button"
              className="sketcher-zoom-btn"
              onClick={() => setCam(fitSketchCameraToSegments(segments))}
              title="Encuadrar todo el dibujo"
              aria-label="Encuadrar dibujo"
            >
              <Maximize2 size={13} />
            </button>
          )}
        </div>

        <svg
          ref={svgRef}
          className={`sketcher-svg ${tool === 'pan' ? 'tool-pan' : 'tool-draw'}`}
          viewBox={`${cam.x} ${cam.y} ${cam.size} ${cam.size}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          {/* Grilla arquitectónica dinámica cubriendo todo el ancho en PC */}
          {gridXs.map((gx) => {
            const major = gx % 1000 === 0;
            return (
              <line
                key={`gx-${gx}`}
                x1={gx}
                y1={startGridY}
                x2={gx}
                y2={endGridY}
                stroke={major ? 'rgba(56,189,248,0.18)' : 'rgba(56,189,248,0.08)'}
                strokeWidth={(major ? 14 : 8) * scaleK}
              />
            );
          })}
          {gridYs.map((gy) => {
            const major = gy % 1000 === 0;
            return (
              <line
                key={`gy-${gy}`}
                x1={startGridX}
                y1={gy}
                x2={endGridX}
                y2={gy}
                stroke={major ? 'rgba(56,189,248,0.18)' : 'rgba(56,189,248,0.08)'}
                strokeWidth={(major ? 14 : 8) * scaleK}
              />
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
                strokeWidth={65 * scaleK}
                strokeLinecap="round"
              />
              <circle cx={s.a.x} cy={s.a.y} r={85 * scaleK} fill="#22c55e" stroke="#0f172a" strokeWidth={24 * scaleK} />
              <circle cx={s.b.x} cy={s.b.y} r={85 * scaleK} fill="#22c55e" stroke="#0f172a" strokeWidth={24 * scaleK} />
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
              const lenMm = Math.hypot(vb.x - va.x, vb.y - va.y);
              const labelTxt = formatWallLength(lenMm, unit);
              return (
                <g
                  key={`lbl-${idx}`}
                  data-wall-label="1"
                  onClick={() => handleOpenWallEdit(idx)}
                  style={{ cursor: 'pointer' }}
                >
                  <rect
                    data-wall-label="1"
                    x={mx - 520 * scaleK}
                    y={my - 170 * scaleK}
                    width={1040 * scaleK}
                    height={340 * scaleK}
                    rx={170 * scaleK}
                    fill={
                      stampedDoors.includes(idx)
                        ? '#15803d'
                        : editingWallIdx === idx
                          ? '#16a34a'
                          : 'rgba(15,23,42,0.92)'
                    }
                    stroke={stampedDoors.includes(idx) ? '#4ade80' : '#38bdf8'}
                    strokeWidth={24 * scaleK}
                  />
                  <text
                    data-wall-label="1"
                    x={mx}
                    y={my}
                    fill="#f8fafc"
                    fontSize={200 * scaleK}
                    fontWeight="700"
                    textAnchor="middle"
                    dominantBaseline="central"
                  >
                    {stampedDoors.includes(idx) ? `🚪 ${labelTxt}` : labelTxt}
                  </text>
                </g>
              );
            })}

          {/* Trazo libre activo + punta pegada al puntero + lectura en vivo de largo y ángulo */}
          {activeStroke.length >= 1 && (() => {
            const renderPts = liveCursorPt ? [...activeStroke, liveCursorPt] : activeStroke;
            if (renderPts.length < 2) return null;
            const p0 = renderPts[0];
            const p1 = renderPts[renderPts.length - 1];
            const lenMm = Math.hypot(p1.x - p0.x, p1.y - p0.y);
            const deg = Math.round(((Math.atan2(p1.y - p0.y, p1.x - p0.x) * 180) / Math.PI + 360) % 180);
            const isOrtho = deg <= 14 || deg >= 166 || Math.abs(deg - 90) <= 14;
            return (
              <g>
                <polyline
                  points={renderPts.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="none"
                  stroke="#fbbf24"
                  strokeWidth={55 * scaleK}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeDasharray={`${140 * scaleK} ${90 * scaleK}`}
                />
                <rect
                  x={(p0.x + p1.x) * 0.5 - 660 * scaleK}
                  y={(p0.y + p1.y) * 0.5 - 420 * scaleK}
                  width={1320 * scaleK}
                  height={320 * scaleK}
                  rx={160 * scaleK}
                  fill="rgba(15,23,42,0.95)"
                  stroke={isOrtho && autoStraighten ? '#22c55e' : '#fbbf24'}
                  strokeWidth={24 * scaleK}
                />
                <text
                  x={(p0.x + p1.x) * 0.5}
                  y={(p0.y + p1.y) * 0.5 - 260 * scaleK}
                  fill="#f8fafc"
                  fontSize={190 * scaleK}
                  fontWeight="700"
                  textAnchor="middle"
                  dominantBaseline="central"
                >
                  {`${formatWallLength(lenMm, unit)} · ${deg}°${isOrtho && autoStraighten ? ' ✓' : ''}`}
                </text>
              </g>
            );
          })()}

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
          <span>Muro {editingWallIdx + 1}:</span>
          <input
            type="text"
            inputMode="decimal"
            placeholder={unit === 'cm' ? 'Ej: 290' : 'Ej: 2,90'}
            value={editingWallMeters}
            onChange={(e) => setEditingWallMeters(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleConfirmWallLength(true);
              if (e.key === 'Escape') setEditingWallIdx(null);
            }}
            aria-label={`Largo muro en ${unit === 'cm' ? 'centímetros' : 'metros'}`}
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
            onClick={() => handleConfirmWallLength(true)}
            title="Ajusta las paredes conectadas para que calcen rectas a 90°"
          >
            Cuadrar paredes
          </button>
          <button
            type="button"
            className="btn-secondary compact"
            onClick={() => handleConfirmWallLength(false)}
            title="Cambia solo esta línea sin mover las otras paredes"
          >
            Solo este muro
          </button>
          <button
            type="button"
            className="banner-close"
            onClick={() => setEditingWallIdx(null)}
            aria-label="Cerrar editor de muro"
          >
            <X size={15} />
          </button>
        </div>
      )}

      <div className="sketcher-actions-row">
        <button type="button" className="btn-secondary" onClick={handleUndo} disabled={!canUndo}>
          <Undo2 size={14} /> Deshacer
        </button>
        <button type="button" className="btn-secondary" onClick={handleRedo} disabled={!canRedo}>
          <Redo2 size={14} /> Rehacer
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
            type="text"
            inputMode="decimal"
            placeholder="Ej: 2,40"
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
