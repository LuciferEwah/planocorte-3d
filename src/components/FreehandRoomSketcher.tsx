import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  CheckCircle2,
  DoorOpen,
  Eraser,
  Hand,
  Lock,
  Maximize2,
  Minus,
  Pencil,
  Plus,
  Redo2,
  RotateCcw,
  Scissors,
  Sparkles,
  Trash2,
  Undo2,
  Unlock,
  X,
} from 'lucide-react';
import {
  clientPointToSketchWorld,
  commitSketchSnapshot,
  createEmptySketchHistory,
  extractClosedRoomFromSketch,
  fitSketchCameraToSegments,
  moveSketchCornerWithSnap,
  moveSketchSegmentWithSnap,
  panSketchCamera,
  redoSketchHistory,
  remapWallIndices,
  removeDanglingSketchSegments,
  SKETCH_DEFAULT_VIEW_MM,
  sketchObstaclesToCustomModels,
  snapAndMergeSegments,
  straightenSketchSegment,
  strokeToStraightSegments,
  undoSketchHistory,
  zoomSketchCameraAt,
  type SketchCamera,
  type SketchHistoryState,
  type SketchSegment,
  type SketchSnapshot,
} from '../core/freehandSketch';
import {
  formatMeasureInput,
  formatWallLength,
  parseMeasureInputToMm,
  resizeRoomWallWithLocks,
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

type SketchTool = 'pan' | 'wall' | 'erase' | 'pillar' | 'builtin' | 'door';

const SKETCH_DRAFT_KEY = 'planocorte-3d-sketch-draft-v1';

interface StoredSketchDraft {
  spaceName?: string;
  ceilingM?: string;
  present?: SketchSnapshot;
}

function loadSketchDraft(): StoredSketchDraft | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SKETCH_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSketchDraft;
    if (!parsed || typeof parsed !== 'object') return null;
    const p = parsed.present;
    if (!p || !Array.isArray(p.segments) || !Array.isArray(p.obstacles)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function FreehandRoomSketcher({
  initialCeilingHeightMm,
  onCancel,
  onRegisterHistory,
  measureUnit: propUnit,
  onChangeMeasureUnit,
  onApply,
}: FreehandRoomSketcherProps) {
  const [initialDraft] = useState<StoredSketchDraft | null>(loadSketchDraft);
  const [localUnit, setLocalUnit] = useState<MeasureUnit>('m');
  const unit: MeasureUnit = propUnit ?? localUnit;
  const [spaceName, setSpaceName] = useState(
    initialDraft?.spaceName?.trim() || 'Plano dibujado'
  );
  const [ceilingM, setCeilingM] = useState(
    initialDraft?.ceilingM || ((initialCeilingHeightMm || 2400) / 1000).toFixed(2).replace('.', ',')
  );
  const [tool, setTool] = useState<SketchTool>('pan');
  const [cam, setCam] = useState<SketchCamera>(() =>
    initialDraft?.present?.segments?.length
      ? fitSketchCameraToSegments(initialDraft.present.segments)
      : { x: 0, y: 0, size: SKETCH_DEFAULT_VIEW_MM }
  );
  const [autoStraighten, setAutoStraighten] = useState(true);
  const [sketchHist, setSketchHist] = useState<SketchHistoryState>(() => {
    const base = createEmptySketchHistory();
    if (initialDraft?.present) {
      return {
        ...base,
        present: {
          segments: initialDraft.present.segments,
          obstacles: initialDraft.present.obstacles,
          stampedDoors: Array.isArray(initialDraft.present.stampedDoors)
            ? initialDraft.present.stampedDoors
            : [],
          lockedWalls: Array.isArray(initialDraft.present.lockedWalls)
            ? initialDraft.present.lockedWalls
            : [],
          scaleOverride: initialDraft.present.scaleOverride ?? null,
        },
      };
    }
    return base;
  });
  const { segments, obstacles, stampedDoors, scaleOverride } = sketchHist.present;
  const lockedWalls = sketchHist.present.lockedWalls ?? [];
  const canUndo = sketchHist.past.length > 0;
  const canRedo = sketchHist.future.length > 0;
  const [activeStroke, setActiveStroke] = useState<Point2D[]>([]);
  const [liveCursorPt, setLiveCursorPt] = useState<Point2D | null>(null);
  const [selectedSegId, setSelectedSegId] = useState<string | null>(null);
  const [selectedObstacleId, setSelectedObstacleId] = useState<string | null>(null);
  const [dragCornerState, setDragCornerState] = useState<{
    previewSegments: SketchSegment[];
    guideX: number | null;
    guideY: number | null;
  } | null>(null);
  const [draftSaved, setDraftSaved] = useState(Boolean(initialDraft?.present?.segments?.length));
  const [activeObstacleBox, setActiveObstacleBox] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);
  const [editingWallIdx, setEditingWallIdx] = useState<number | null>(null);
  const [editingWallMeters, setEditingWallMeters] = useState('');
  const [lockConflict, setLockConflict] = useState<{
    message: string;
    wallIndices: number[];
  } | null>(null);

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
    setLockConflict(null);
  }, []);

  const handleRedo = useCallback(() => {
    setSketchHist((h) => redoSketchHistory(h));
    setEditingWallIdx(null);
    setLockConflict(null);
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
  const dragCornerRef = useRef<{ origin: Point2D; latestSegments: SketchSegment[] } | null>(null);
  const dragSegmentRef = useRef<{
    segId: string;
    origA: Point2D;
    origB: Point2D;
    startWorld: Point2D;
    startClient: { x: number; y: number };
    moved: boolean;
    latestSegments: SketchSegment[];
  } | null>(null);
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

  // Auto-guardado local del borrador para no perder lo dibujado al recargar o cambiar pestaña
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        if (segments.length === 0 && obstacles.length === 0) {
          window.localStorage.removeItem(SKETCH_DRAFT_KEY);
          setDraftSaved(false);
        } else {
          window.localStorage.setItem(
            SKETCH_DRAFT_KEY,
            JSON.stringify({ spaceName, ceilingM, present: sketchHist.present })
          );
          setDraftSaved(true);
        }
      } catch {
        // Ignorar si storage está lleno
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [spaceName, ceilingM, sketchHist.present, segments.length, obstacles.length]);

  useEffect(() => {
    if (selectedSegId && !segments.some((s) => s.id === selectedSegId)) {
      setSelectedSegId(null);
    }
    if (selectedObstacleId && !obstacles.some((o) => o.id === selectedObstacleId)) {
      setSelectedObstacleId(null);
    }
  }, [segments, obstacles, selectedSegId, selectedObstacleId]);

  const handleDeleteSegment = useCallback(
    (id: string) => {
      commitSketch((cur) => ({
        ...cur,
        segments: cur.segments.filter((s) => s.id !== id),
        stampedDoors: [],
        lockedWalls: [],
        scaleOverride: null,
      }));
      setSelectedSegId(null);
      setLockConflict(null);
    },
    [commitSketch]
  );

  const handleDeleteObstacle = useCallback(
    (id: string) => {
      commitSketch((cur) => ({
        ...cur,
        obstacles: cur.obstacles.filter((o) => o.id !== id),
      }));
      setSelectedObstacleId(null);
    },
    [commitSketch]
  );

  // Teclas Supr/Backspace borran la línea o volumen seleccionado; Esc deselecciona
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedSegId) {
          e.preventDefault();
          handleDeleteSegment(selectedSegId);
        } else if (selectedObstacleId) {
          e.preventDefault();
          handleDeleteObstacle(selectedObstacleId);
        }
      } else if (e.key === 'Escape') {
        setSelectedSegId(null);
        setSelectedObstacleId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedSegId, selectedObstacleId, handleDeleteSegment, handleDeleteObstacle]);

  const extracted = useMemo(() => extractClosedRoomFromSketch(segments, 10), [segments]);
  const cleanedDangles = useMemo(() => removeDanglingSketchSegments(segments), [segments]);
  const danglingCount = extracted.closed ? Math.max(0, segments.length - cleanedDangles.length) : 0;
  const finalVertices = scaleOverride?.vertices ?? extracted.vertices;
  const finalAreaM2 = finalVertices.length >= 3 ? computeFloorAreaM2(finalVertices) : 0;

  const toWorldMm = (clientX: number, clientY: number): Point2D => {
    const p = getWorldExact(clientX, clientY);
    return {
      x: Math.round(p.x / 25) * 25,
      y: Math.round(p.y / 25) * 25,
    };
  };

  const handleCornerPointerDown = (pt: Point2D, e: React.PointerEvent<SVGCircleElement>) => {
    if (tool !== 'pan') return;
    e.stopPropagation();
    svgRef.current?.setPointerCapture(e.pointerId);
    dragSegmentRef.current = null;
    dragCornerRef.current = { origin: { ...pt }, latestSegments: segments };
    setSelectedSegId(null);
    setSelectedObstacleId(null);
    setEditingWallIdx(null);
    setDragCornerState({ previewSegments: segments, guideX: null, guideY: null });
  };

  const handleSegmentPointerDown = (seg: SketchSegment, e: React.PointerEvent<SVGLineElement>) => {
    if (tool === 'erase') {
      e.stopPropagation();
      handleDeleteSegment(seg.id);
      return;
    }
    if (tool !== 'pan') return;
    e.stopPropagation();
    setSelectedSegId(seg.id);
    setSelectedObstacleId(null);
    setEditingWallIdx(null);
    svgRef.current?.setPointerCapture(e.pointerId);
    dragCornerRef.current = null;
    dragSegmentRef.current = {
      segId: seg.id,
      origA: { ...seg.a },
      origB: { ...seg.b },
      startWorld: toWorldMm(e.clientX, e.clientY),
      startClient: { x: e.clientX, y: e.clientY },
      moved: false,
      latestSegments: segments,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const target = e.target as HTMLElement | null;
    if (
      (target?.dataset?.wallLabel || target?.dataset?.sketchSeg || target?.dataset?.sketchOb) &&
      activePointersRef.current.size === 0
    ) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Si hay 2+ dedos: activar pinch-zoom/pan y cancelar cualquier trazo en curso
    if (activePointersRef.current.size >= 2) {
      wasMultiTouchRef.current = true;
      dragCornerRef.current = null;
      dragSegmentRef.current = null;
      setDragCornerState(null);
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

    if (tool === 'pan' || tool === 'door' || tool === 'erase') {
      if (tool === 'pan') {
        setSelectedSegId(null);
        setSelectedObstacleId(null);
      }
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

    // Arrastrando muro completo (ambos puntos juntos) con imán a 90°
    if (dragSegmentRef.current) {
      const ds = dragSegmentRef.current;
      const distPx = Math.hypot(e.clientX - ds.startClient.x, e.clientY - ds.startClient.y);
      if (!ds.moved && distPx < 6) return;
      ds.moved = true;
      const curWorld = toWorldMm(e.clientX, e.clientY);
      const snapMm = Math.max(90, camRef.current.size * 0.018);
      const res = moveSketchSegmentWithSnap(
        segments,
        ds.segId,
        ds.origA,
        ds.origB,
        curWorld.x - ds.startWorld.x,
        curWorld.y - ds.startWorld.y,
        snapMm
      );
      ds.latestSegments = res.segments;
      setDragCornerState({
        previewSegments: res.segments,
        guideX: res.guideX,
        guideY: res.guideY,
      });
      return;
    }

    // Arrastrando esquina verde con imán a 90°
    if (dragCornerRef.current) {
      const targetPt = toWorldMm(e.clientX, e.clientY);
      const snapMm = Math.max(90, camRef.current.size * 0.018);
      const moved = moveSketchCornerWithSnap(segments, dragCornerRef.current.origin, targetPt, snapMm);
      dragCornerRef.current.latestSegments = moved.segments;
      setDragCornerState({
        previewSegments: moved.segments,
        guideX: moved.guideX,
        guideY: moved.guideY,
      });
      return;
    }

    if ((tool === 'pan' || tool === 'door' || tool === 'erase') && panLastRef.current) {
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

    if (dragSegmentRef.current) {
      const ds = dragSegmentRef.current;
      dragSegmentRef.current = null;
      setDragCornerState(null);
      if (ds.moved) {
        commitSketch((cur) => ({
          ...cur,
          segments: ds.latestSegments,
          lockedWalls: [],
          scaleOverride: null,
        }));
        setLockConflict(null);
      }
      return;
    }

    if (dragCornerRef.current) {
      const finalSegs = dragCornerRef.current.latestSegments;
      dragCornerRef.current = null;
      setDragCornerState(null);
      commitSketch((cur) => ({ ...cur, segments: finalSegs, lockedWalls: [], scaleOverride: null }));
      setLockConflict(null);
      return;
    }

    if (tool === 'pan' || tool === 'door' || tool === 'erase') {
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
          lockedWalls: [],
          scaleOverride: null,
        }));
        setLockConflict(null);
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
      lockedWalls: [],
      scaleOverride: null,
    }));
    setEditingWallIdx(null);
    setLockConflict(null);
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
      lockedWalls: [],
      scaleOverride: null,
    }));
    setEditingWallIdx(null);
    setLockConflict(null);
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
    setLockConflict(null);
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
    let nextVerts: Point2D[];
    if (squareWalls) {
      const res = resizeRoomWallWithLocks(finalVertices, editingWallIdx, targetMm, lockedWalls, 10);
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
      nextVerts = resizeSingleWallOnly(finalVertices, editingWallIdx, targetMm, 10);
    }
    const ox = extracted.originOffsetX;
    const oy = extracted.originOffsetY;
    const shifted = nextVerts.map((v) => ({ x: v.x + ox, y: v.y + oy }));
    const pairs = shifted.map((pt, idx) => ({ a: pt, b: shifted[(idx + 1) % shifted.length] }));
    const nextSegs = snapAndMergeSegments([], pairs, 10);
    const rebuilt = extractClosedRoomFromSketch(nextSegs, 10);
    const rawLocks = Array.from(new Set([...lockedWalls, editingWallIdx]));
    const remappedLocks = rebuilt.closed
      ? remapWallIndices(nextVerts, rebuilt.vertices, rawLocks)
      : [];
    commitSketch((cur) => ({
      ...cur,
      segments: nextSegs,
      lockedWalls: remappedLocks,
      stampedDoors: rebuilt.closed
        ? remapWallIndices(nextVerts, rebuilt.vertices, cur.stampedDoors)
        : cur.stampedDoors,
      scaleOverride: null,
    }));
    setCam(fitSketchCameraToSegments(nextSegs));
    setEditingWallIdx(null);
    setLockConflict(null);
  };

  const handleToggleWallLock = (idx: number) => {
    commitSketch((cur) => {
      const curLocks = cur.lockedWalls ?? [];
      const nextLocks = curLocks.includes(idx)
        ? curLocks.filter((i) => i !== idx)
        : [...curLocks, idx].sort((a, b) => a - b);
      return { ...cur, lockedWalls: nextLocks };
    });
    setLockConflict(null);
  };

  const handleUnlockConflict = () => {
    if (!lockConflict) return;
    const drop = new Set(lockConflict.wallIndices);
    commitSketch((cur) => ({
      ...cur,
      lockedWalls: (cur.lockedWalls ?? []).filter((i) => !drop.has(i)),
    }));
    setLockConflict(null);
  };

  const handleUnlockAll = () => {
    if (lockedWalls.length === 0) return;
    commitSketch((cur) => ({ ...cur, lockedWalls: [] }));
    setLockConflict(null);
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
          <h2 className="panel-title">
            Modo Dibujo a Mano{' '}
            {draftSaved && <span className="sketcher-saved-badge">Guardado local ✓</span>}
          </h2>
          <span className="muted-text">
            Toca una línea para seleccionarla o borrarla. Arrastra esquinas verdes para cuadrar a 90°.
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
          className={`chip-btn ${tool === 'erase' ? 'active-chip danger-chip' : ''}`}
          onClick={() => setTool('erase')}
          title="Toca cualquier línea o volumen para borrarlo"
        >
          <Trash2 size={13} /> Borrar
        </button>
        {danglingCount > 0 && (
          <button
            type="button"
            className="chip-btn active-chip"
            onClick={() => {
              commitSketch((cur) => ({
                ...cur,
                segments: cleanedDangles,
                stampedDoors: [],
                lockedWalls: [],
                scaleOverride: null,
              }));
              setLockConflict(null);
            }}
            title="Recortar líneas sueltas que sobresalen del contorno"
          >
            <Scissors size={13} /> Recortar ({danglingCount})
          </button>
        )}
        {lockedWalls.length > 0 && (
          <button
            type="button"
            className="chip-btn active-chip"
            onClick={handleUnlockAll}
            title="Quitar candado a todas las medidas bloqueadas"
          >
            <Unlock size={13} /> Soltar ({lockedWalls.length})
          </button>
        )}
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
            <Pencil size={12} /> Toca línea/punto o dibuja
          </button>
        ) : (
          <span className="sketcher-mode-pill">
            {tool === 'wall'
              ? 'Dibujando · 2 dedos = Zoom'
              : tool === 'erase'
                ? 'Borrar · Toca una línea'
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
          {obstacles.map((ob) => {
            const isSelOb = selectedObstacleId === ob.id;
            return (
              <g
                key={ob.id}
                data-sketch-ob={ob.id}
                style={{ cursor: tool === 'erase' || tool === 'pan' ? 'pointer' : undefined }}
                onClick={(e) => {
                  if (tool === 'erase') {
                    e.stopPropagation();
                    handleDeleteObstacle(ob.id);
                  } else if (tool === 'pan') {
                    e.stopPropagation();
                    setSelectedObstacleId(ob.id);
                    setSelectedSegId(null);
                    setEditingWallIdx(null);
                  }
                }}
              >
                <rect
                  data-sketch-ob={ob.id}
                  x={ob.xMm}
                  y={ob.yMm}
                  width={ob.widthMm}
                  height={ob.depthMm}
                  rx={40}
                  fill={ob.kind === 'pillar' ? 'rgba(100,116,139,0.55)' : 'rgba(245,158,11,0.32)'}
                  stroke={
                    isSelOb || tool === 'erase'
                      ? '#ef4444'
                      : ob.kind === 'pillar'
                        ? '#94a3b8'
                        : '#f59e0b'
                  }
                  strokeWidth={isSelOb ? 58 : 36}
                />
                <text
                  data-sketch-ob={ob.id}
                  x={ob.xMm + ob.widthMm * 0.5}
                  y={ob.yMm + ob.depthMm * 0.5}
                  fill="#f8fafc"
                  fontSize={190}
                  fontWeight="700"
                  textAnchor="middle"
                  dominantBaseline="central"
                  pointerEvents="none"
                >
                  {ob.label}
                </text>
              </g>
            );
          })}

          {/* Guías verdes de alineación a 90° al arrastrar una esquina */}
          {dragCornerState?.guideX !== null && dragCornerState?.guideX !== undefined && (
            <line
              x1={dragCornerState.guideX}
              y1={startGridY}
              x2={dragCornerState.guideX}
              y2={endGridY}
              stroke="#22c55e"
              strokeWidth={18 * scaleK}
              strokeDasharray={`${90 * scaleK} ${65 * scaleK}`}
              pointerEvents="none"
            />
          )}
          {dragCornerState?.guideY !== null && dragCornerState?.guideY !== undefined && (
            <line
              x1={startGridX}
              y1={dragCornerState.guideY}
              x2={endGridX}
              y2={dragCornerState.guideY}
              stroke="#22c55e"
              strokeWidth={18 * scaleK}
              strokeDasharray={`${90 * scaleK} ${65 * scaleK}`}
              pointerEvents="none"
            />
          )}

          {/* Segmentos de pared (seleccionables, borrables y con esquinas arrastrables) */}
          {(dragCornerState?.previewSegments ?? segments).map((s) => {
            const isSel = selectedSegId === s.id;
            const segStroke =
              isSel ? '#f59e0b' : tool === 'erase' ? '#f87171' : '#38bdf8';
            return (
              <g key={s.id}>
                <line
                  x1={s.a.x}
                  y1={s.a.y}
                  x2={s.b.x}
                  y2={s.b.y}
                  stroke={segStroke}
                  strokeWidth={(isSel ? 88 : 65) * scaleK}
                  strokeLinecap="round"
                  pointerEvents="none"
                />
                {/* Área táctil ancha para seleccionar, arrastrar ambos puntos o borrar la línea */}
                {(tool === 'pan' || tool === 'erase') && (
                  <line
                    data-sketch-seg={s.id}
                    x1={s.a.x}
                    y1={s.a.y}
                    x2={s.b.x}
                    y2={s.b.y}
                    stroke="transparent"
                    strokeWidth={260 * scaleK}
                    strokeLinecap="round"
                    style={{ cursor: tool === 'pan' ? (isSel ? 'grabbing' : 'grab') : 'pointer' }}
                    onPointerDown={(e) => handleSegmentPointerDown(s, e)}
                  />
                )}
                <circle
                  cx={s.a.x}
                  cy={s.a.y}
                  r={(tool === 'pan' ? 98 : 85) * scaleK}
                  fill="#22c55e"
                  stroke={isSel ? '#f59e0b' : '#0f172a'}
                  strokeWidth={(isSel ? 34 : 24) * scaleK}
                  className={tool === 'pan' ? 'sketcher-corner-handle' : undefined}
                  onPointerDown={(e) => handleCornerPointerDown(s.a, e)}
                />
                <circle
                  cx={s.b.x}
                  cy={s.b.y}
                  r={(tool === 'pan' ? 98 : 85) * scaleK}
                  fill="#22c55e"
                  stroke={isSel ? '#f59e0b' : '#0f172a'}
                  strokeWidth={(isSel ? 34 : 24) * scaleK}
                  className={tool === 'pan' ? 'sketcher-corner-handle' : undefined}
                  onPointerDown={(e) => handleCornerPointerDown(s.b, e)}
                />
              </g>
            );
          })}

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
              const isLocked = lockedWalls.includes(idx);
              const hasDoor = stampedDoors.includes(idx);
              const pillHalfW = (isLocked && hasDoor ? 690 : isLocked || hasDoor ? 600 : 520) * scaleK;
              const pillText = `${hasDoor ? '🚪 ' : ''}${isLocked ? '🔒 ' : ''}${labelTxt}`;
              return (
                <g
                  key={`lbl-${idx}`}
                  data-wall-label="1"
                  onClick={() => handleOpenWallEdit(idx)}
                  style={{ cursor: 'pointer' }}
                >
                  <rect
                    data-wall-label="1"
                    x={mx - pillHalfW}
                    y={my - 170 * scaleK}
                    width={pillHalfW * 2}
                    height={340 * scaleK}
                    rx={170 * scaleK}
                    fill={
                      hasDoor
                        ? '#15803d'
                        : editingWallIdx === idx
                          ? '#16a34a'
                          : 'rgba(15,23,42,0.92)'
                    }
                    stroke={hasDoor ? '#4ade80' : isLocked ? '#22c55e' : '#38bdf8'}
                    strokeWidth={(isLocked ? 30 : 24) * scaleK}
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
                    {pillText}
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

      {(selectedSegId || selectedObstacleId) && (() => {
        const seg = selectedSegId ? segments.find((s) => s.id === selectedSegId) : null;
        const ob = selectedObstacleId ? obstacles.find((o) => o.id === selectedObstacleId) : null;
        if (!seg && !ob) return null;
        const isSlanted =
          seg != null &&
          Math.abs(seg.b.x - seg.a.x) > 15 &&
          Math.abs(seg.b.y - seg.a.y) > 15;
        return (
          <div className="sketcher-select-bar" role="status">
            <span>
              {seg
                ? `Línea (${formatWallLength(Math.hypot(seg.b.x - seg.a.x, seg.b.y - seg.a.y), unit)}) · Arrastra la línea para mover ambos puntos`
                : `Seleccionado: ${ob?.label}`}
            </span>
            <div className="row-actions">
              {seg && isSlanted && (
                <button
                  type="button"
                  className="chip-btn active-chip"
                  onClick={() => {
                    commitSketch((cur) => ({
                      ...cur,
                      segments: straightenSketchSegment(cur.segments, seg.id),
                      lockedWalls: [],
                      scaleOverride: null,
                    }));
                    setLockConflict(null);
                  }}
                >
                  <Sparkles size={12} /> Enderezar 90°
                </button>
              )}
              <button
                type="button"
                className="btn-danger-compact"
                onClick={() => {
                  if (seg) handleDeleteSegment(seg.id);
                  else if (ob) handleDeleteObstacle(ob.id);
                }}
              >
                <Trash2 size={13} /> {seg ? 'Eliminar línea' : 'Eliminar'}
              </button>
              <button
                type="button"
                className="banner-close"
                onClick={() => {
                  setSelectedSegId(null);
                  setSelectedObstacleId(null);
                }}
                aria-label="Deseleccionar"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        );
      })()}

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

      {lockConflict && (
        <div className="lock-conflict-note" role="alert">
          <span>🔒 {lockConflict.message}</span>
          <button type="button" className="btn-danger-compact" onClick={handleUnlockConflict}>
            <Unlock size={12} /> Desbloquear conflicto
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
