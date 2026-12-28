import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as THREE from 'three';
import {
  Box,
  Copy,
  Download,
  FolderOpen,
  Map as MapIcon,
  Plus,
  Redo2,
  RotateCcw,
  ScanLine,
  Scissors,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { CapturePanel } from './components/CapturePanel';
import type { SubHistoryController } from './components/FreehandRoomSketcher';
import { InstallBanner } from './components/InstallBanner';
import type { MeasureUnit } from './core/roomBounds';
import {
  createInitialProjectState,
  DEFAULT_SCAN_TRANSFORM,
  normalizeProjectState,
  ROOM_PRESETS,
  type CustomModel,
  type Point2D,
  type ProjectState,
  type ScanTransform,
} from './core/types';
import { computeFloorAreaM2 } from './core/webxr';

const Viewport3D = lazy(() =>
  import('./components/Viewport3D').then((m) => ({ default: m.Viewport3D }))
);
const ModelBuilderPanel = lazy(() =>
  import('./components/ModelBuilderPanel').then((m) => ({ default: m.ModelBuilderPanel }))
);
const CutListPanel = lazy(() =>
  import('./components/CutListPanel').then((m) => ({ default: m.CutListPanel }))
);
const ExportPanel = lazy(() =>
  import('./components/ExportPanel').then((m) => ({ default: m.ExportPanel }))
);
const Floorplan2DEditor = lazy(() =>
  import('./components/Floorplan2DEditor').then((m) => ({ default: m.Floorplan2DEditor }))
);

type TabId = 'record' | 'plan' | 'model' | 'cutlist' | 'export';
type PlanSubView = '3d' | '2d' | 'settings';
type ModelMobileView = 'edit' | '3d';

interface StoredProjectEntry {
  id: string;
  updatedAt: number;
  state: ProjectState;
}

interface ToastState {
  id: number;
  message: string;
  tone?: 'info' | 'success' | 'warn';
  canUndo?: boolean;
}

const LEGACY_STORAGE_KEY = 'planocorte-3d-state-v1';
const LIBRARY_STORAGE_KEY = 'planocorte-3d-library-v2';
const ACTIVE_ID_KEY = 'planocorte-3d-active-id-v2';
const UNIT_STORAGE_KEY = 'planocorte-3d-unit-v1';
const MAX_HISTORY = 40;

function loadLibrary(): { entries: StoredProjectEntry[]; activeId: string } {
  if (typeof window === 'undefined') {
    const fresh = createInitialProjectState();
    return { entries: [{ id: 'proj-default', updatedAt: Date.now(), state: fresh }], activeId: 'proj-default' };
  }
  try {
    const rawLib = window.localStorage.getItem(LIBRARY_STORAGE_KEY);
    if (rawLib) {
      const parsed = JSON.parse(rawLib);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const normalized: StoredProjectEntry[] = [];
        for (const e of parsed) {
          if (!e || typeof e !== 'object') continue;
          try {
            normalized.push({
              id: typeof e.id === 'string' && e.id ? e.id : `proj-${Date.now()}-${normalized.length}`,
              updatedAt: Number.isFinite(e.updatedAt) ? e.updatedAt : Date.now(),
              state: normalizeProjectState(e.state),
            });
          } catch {
            // Ignorar entrada corrupta
          }
        }
        if (normalized.length > 0) {
          const savedActive = window.localStorage.getItem(ACTIVE_ID_KEY);
          const activeId = normalized.some((e) => e.id === savedActive) ? savedActive! : normalized[0].id;
          return { entries: normalized, activeId };
        }
      }
    }

    const legacyRaw = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyRaw) {
      const migrated = normalizeProjectState(JSON.parse(legacyRaw));
      return {
        entries: [{ id: 'proj-migrated', updatedAt: Date.now(), state: migrated }],
        activeId: 'proj-migrated',
      };
    }
  } catch {
    // Fallback al proyecto demo
  }
  const fresh = createInitialProjectState();
  return { entries: [{ id: 'proj-default', updatedAt: Date.now(), state: fresh }], activeId: 'proj-default' };
}

interface HistoryState {
  project: ProjectState;
  past: ProjectState[];
  future: ProjectState[];
}

export function App() {
  const [initialLib] = useState(loadLibrary);
  const [library, setLibrary] = useState<StoredProjectEntry[]>(initialLib.entries);
  const [activeProjectId, setActiveProjectId] = useState<string>(initialLib.activeId);
  const [history, setHistory] = useState<HistoryState>(() => {
    const found = initialLib.entries.find((e) => e.id === initialLib.activeId);
    return {
      project: found ? found.state : createInitialProjectState(),
      past: [],
      future: [],
    };
  });
  const { project, past, future } = history;

  const [showProjectsMenu, setShowProjectsMenu] = useState(false);
  const [measureUnit, setMeasureUnit] = useState<MeasureUnit>(() => {
    try {
      return window.localStorage.getItem(UNIT_STORAGE_KEY) === 'cm' ? 'cm' : 'm';
    } catch {
      return 'm';
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(UNIT_STORAGE_KEY, measureUnit);
    } catch {
      // Ignorar
    }
  }, [measureUnit]);
  const [subHistory, setSubHistory] = useState<SubHistoryController | null>(null);
  const subHistoryRef = useRef<SubHistoryController | null>(null);
  const handleRegisterSubHistory = useCallback((ctrl: SubHistoryController | null) => {
    subHistoryRef.current = ctrl;
    setSubHistory(ctrl);
  }, []);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<number>(0);
  const disposeFnRef = useRef<((obj: THREE.Object3D) => void) | null>(null);

  const showToast = useCallback(
    (message: string, options?: { tone?: 'info' | 'success' | 'warn'; canUndo?: boolean }) => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      const id = Date.now();
      const canUndo = Boolean(options?.canUndo);
      setToast({ id, message, tone: options?.tone ?? 'info', canUndo });
      toastTimerRef.current = window.setTimeout(
        () => {
          toastTimerRef.current = 0;
          setToast((cur) => (cur && cur.id === id ? null : cur));
        },
        canUndo ? 4500 : 3200
      );
    },
    []
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Pantalla inicial limpia enfocada en Grabar el espacio
  const [activeTab, setActiveTab] = useState<TabId>('record');
  const [planSubView, setPlanSubView] = useState<PlanSubView>('3d');
  const [modelMobileView, setModelMobileView] = useState<ModelMobileView>('edit');
  const [snapStepMm, setSnapStepMm] = useState(50);

  const [selectedModelId, setSelectedModelId] = useState<string | null>(
    () => history.project.models[0]?.id ?? null
  );
  const [explodeFactor, setExplodeFactor] = useState(0);
  const [showWalls, setShowWalls] = useState(true);
  const [showPhysics, setShowPhysics] = useState(true);

  const [externalScan, setExternalScan] = useState<THREE.Group | null>(null);
  const [externalScanName, setExternalScanName] = useState<string | null>(null);
  const [externalScanMeta, setExternalScanMeta] = useState<{
    boundsMm: { widthMm: number; heightMm: number; depthMm: number };
    triangleCount: number;
  } | null>(null);
  const [scanFootprint2D, setScanFootprint2D] = useState<Point2D[]>([]);
  const [scanTransform, setScanTransform] = useState<ScanTransform>(DEFAULT_SCAN_TRANSFORM);

  const lastCommitAtRef = useRef<number>(0);

  const commitProject = useCallback(
    (updater: (prev: ProjectState) => ProjectState, options?: { coalesce?: boolean }) => {
      const now = Date.now();
      const shouldCoalesce = (options?.coalesce ?? true) && now - lastCommitAtRef.current < 350;
      lastCommitAtRef.current = now;
      setHistory((h) => {
        const next = updater(h.project);
        if (next === h.project) return h;
        if (shouldCoalesce && h.past.length > 0) {
          return {
            project: next,
            past: h.past,
            future: [],
          };
        }
        return {
          project: next,
          past: [...h.past.slice(-(MAX_HISTORY - 1)), h.project],
          future: [],
        };
      });
    },
    []
  );

  const handleUndo = useCallback(() => {
    let didUndo = false;
    setHistory((h) => {
      if (h.past.length === 0) return h;
      didUndo = true;
      const previous = h.past[h.past.length - 1];
      return {
        project: previous,
        past: h.past.slice(0, -1),
        future: [h.project, ...h.future.slice(0, MAX_HISTORY - 1)],
      };
    });
    if (didUndo) showToast('Cambio deshecho');
  }, [showToast]);

  const handleRedo = useCallback(() => {
    let didRedo = false;
    setHistory((h) => {
      if (h.future.length === 0) return h;
      didRedo = true;
      const next = h.future[0];
      return {
        project: next,
        past: [...h.past.slice(-(MAX_HISTORY - 1)), h.project],
        future: h.future.slice(1),
      };
    });
    if (didRedo) showToast('Cambio rehecho');
  }, [showToast]);

  useEffect(() => {
    if (selectedModelId && !project.models.some((m) => m.id === selectedModelId)) {
      setSelectedModelId(project.models[0]?.id ?? null);
    }
  }, [project.models, selectedModelId]);

  useEffect(() => {
    if (activeTab !== 'record' && subHistoryRef.current) {
      subHistoryRef.current = null;
      setSubHistory(null);
    }
  }, [activeTab]);

  const triggerUndo = useCallback(() => {
    const sub = subHistoryRef.current;
    if (sub) {
      if (sub.canUndo) {
        sub.undo();
        showToast('Trazo deshecho');
      }
      return;
    }
    handleUndo();
  }, [handleUndo, showToast]);

  const triggerRedo = useCallback(() => {
    const sub = subHistoryRef.current;
    if (sub) {
      if (sub.canRedo) {
        sub.redo();
        showToast('Trazo rehecho');
      }
      return;
    }
    handleRedo();
  }, [handleRedo, showToast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && showProjectsMenu) {
        setShowProjectsMenu(false);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) triggerRedo();
        else triggerUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        triggerRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [triggerUndo, triggerRedo, showProjectsMenu]);

  useEffect(() => {
    setLibrary((prev) => {
      const exists = prev.some((e) => e.id === activeProjectId);
      return exists
        ? prev.map((e) =>
            e.id === activeProjectId ? { ...e, state: project, updatedAt: Date.now() } : e
          )
        : [{ id: activeProjectId, updatedAt: Date.now(), state: project }, ...prev];
    });
  }, [project, activeProjectId]);

  const pendingPersistRef = useRef<{ library: StoredProjectEntry[]; activeId: string } | null>(null);

  useEffect(() => {
    pendingPersistRef.current = { library, activeId: activeProjectId };
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(library));
        window.localStorage.setItem(ACTIVE_ID_KEY, activeProjectId);
        pendingPersistRef.current = null;
      } catch {
        // Ignorar
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [library, activeProjectId]);

  useEffect(() => {
    const flush = () => {
      const pending = pendingPersistRef.current;
      if (!pending) return;
      try {
        window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(pending.library));
        window.localStorage.setItem(ACTIVE_ID_KEY, pending.activeId);
        pendingPersistRef.current = null;
      } catch {
        // Ignorar
      }
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
    return () => {
      flush();
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide', flush);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (externalScan && disposeFnRef.current) disposeFnRef.current(externalScan);
    };
  }, [externalScan]);

  const handleLoadExternalScan = async (file: File) => {
    const [{ loadExternalScanWithMeta }, { disposeObject3D }] = await Promise.all([
      import('./core/scanImporter'),
      import('./core/sceneBuilder'),
    ]);
    disposeFnRef.current = disposeObject3D;
    const result = await loadExternalScanWithMeta(file);
    setExternalScan((prev) => {
      if (prev) disposeObject3D(prev);
      return result.group;
    });
    setExternalScanName(file.name);
    setExternalScanMeta({
      boundsMm: result.boundsMm,
      triangleCount: result.triangleCount,
    });
    setScanFootprint2D(result.footprint2D);
    setScanTransform(DEFAULT_SCAN_TRANSFORM);
    showToast(`Escaneo cargado: ${file.name}`, { tone: 'success' });
  };

  const handleClearExternalScan = () => {
    setExternalScan((prev) => {
      if (prev && disposeFnRef.current) disposeFnRef.current(prev);
      return null;
    });
    setExternalScanName(null);
    setExternalScanMeta(null);
    setScanFootprint2D([]);
    setScanTransform(DEFAULT_SCAN_TRANSFORM);
    showToast('Escaneo de referencia quitado');
  };

  const handleSwitchProject = (id: string) => {
    const target = library.find((e) => e.id === id);
    if (!target) return;
    setActiveProjectId(id);
    setHistory({ project: target.state, past: [], future: [] });
    setSelectedModelId(target.state.models[0]?.id ?? null);
    setShowProjectsMenu(false);
    showToast(`Proyecto activo: ${target.state.room.name}`);
  };

  const handleCreateProject = () => {
    const fresh = createInitialProjectState();
    fresh.room.name = `Proyecto ${library.length + 1}`;
    const id = `proj-${Date.now()}`;
    setLibrary((prev) => [{ id, updatedAt: Date.now(), state: fresh }, ...prev]);
    setActiveProjectId(id);
    setHistory({ project: fresh, past: [], future: [] });
    setSelectedModelId(fresh.models[0]?.id ?? null);
    setShowProjectsMenu(false);
    showToast(`Creado: ${fresh.room.name}`, { tone: 'success' });
  };

  const handleDuplicateProject = (id: string) => {
    const source = library.find((e) => e.id === id);
    if (!source) return;
    const cloned = structuredClone(source.state);
    cloned.room.name = `${source.state.room.name} (copia)`;
    const newId = `proj-${Date.now()}`;
    setLibrary((prev) => [{ id: newId, updatedAt: Date.now(), state: cloned }, ...prev]);
    setActiveProjectId(newId);
    setHistory({ project: cloned, past: [], future: [] });
    setSelectedModelId(cloned.models[0]?.id ?? null);
    setShowProjectsMenu(false);
    showToast(`Duplicado: ${cloned.room.name}`, { tone: 'success' });
  };

  const handleDeleteProject = (id: string) => {
    if (library.length <= 1) return;
    const target = library.find((e) => e.id === id);
    const remaining = library.filter((e) => e.id !== id);
    setLibrary(remaining);
    if (id === activeProjectId) {
      setActiveProjectId(remaining[0].id);
      setHistory({ project: remaining[0].state, past: [], future: [] });
      setSelectedModelId(remaining[0].state.models[0]?.id ?? null);
    }
    if (target) showToast(`Proyecto eliminado: ${target.state.room.name}`, { tone: 'warn' });
  };

  const handleAddModel = (model: CustomModel) => {
    commitProject(
      (prev) => ({
        ...prev,
        models: [...prev.models, model],
      }),
      { coalesce: false }
    );
    setSelectedModelId(model.id);
  };

  const handleUpdateModel = (updated: CustomModel) => {
    commitProject((prev) => ({
      ...prev,
      models: prev.models.map((m) => (m.id === updated.id ? updated : m)),
    }));
  };

  const handleDeleteModel = (id: string) => {
    const target = project.models.find((m) => m.id === id);
    commitProject(
      (prev) => {
        const remaining = prev.models.filter((m) => m.id !== id);
        if (selectedModelId === id) {
          setSelectedModelId(remaining[0]?.id ?? null);
        }
        return { ...prev, models: remaining };
      },
      { coalesce: false }
    );
    showToast(target ? `Eliminado: ${target.name}` : 'Mueble eliminado', {
      tone: 'warn',
      canUndo: true,
    });
  };

  const handleToggleCutDone = (key: string) => {
    commitProject(
      (prev) => ({
        ...prev,
        cutDoneMap: {
          ...prev.cutDoneMap,
          [key]: !prev.cutDoneMap[key],
        },
      }),
      { coalesce: false }
    );
  };

  const handleResetDemo = () => {
    const fresh = createInitialProjectState();
    commitProject(() => fresh, { coalesce: false });
    setSelectedModelId(fresh.models[0]?.id ?? null);
    setExplodeFactor(0);
    setShowWalls(true);
    showToast('Espacio reiniciado', { tone: 'warn', canUndo: true });
  };

  const handleQuickDemoRoom = () => {
    const demo = structuredClone(ROOM_PRESETS.dormitorio.room);
    commitProject((prev) => ({ ...prev, room: demo }), { coalesce: false });
    setPlanSubView('3d');
    showToast('Habitación rápida cargada (4 × 3.2 m)', { tone: 'success', canUndo: true });
  };

  const handleToggleWalls = useCallback(() => setShowWalls((v) => !v), []);
  const handleTogglePhysics = useCallback(() => setShowPhysics((v) => !v), []);
  const handleOpenPlan3D = useCallback(() => {
    setActiveTab('plan');
    setPlanSubView('3d');
  }, []);

  const navItems: Array<{ id: TabId; label: string; icon: typeof ScanLine }> = [
    { id: 'record', label: 'Mapear', icon: ScanLine },
    { id: 'plan', label: 'Plano', icon: MapIcon },
    { id: 'model', label: 'Muebles', icon: Box },
    { id: 'cutlist', label: 'Cortes', icon: Scissors },
    { id: 'export', label: 'Exportar', icon: Download },
  ];

  const hasRoom = project.room.vertices.length >= 3;
  const roomAreaM2 = useMemo(
    () => (hasRoom ? computeFloorAreaM2(project.room.vertices) : 0),
    [hasRoom, project.room.vertices]
  );

  const renderEmptyRoomState = (contextLabel: string) => (
    <div className="empty-room-shell no-print">
      <div className="card empty-room-card">
        <ScanLine size={28} className="empty-room-icon" />
        <h2 className="panel-title">Aún no mapeas tu espacio</h2>
        <p className="panel-desc">
          Para usar <strong>{contextLabel}</strong> primero mapea la habitación en vivo con tu
          cámara. No cargamos un plano por defecto para que siempre trabajes con tus medidas reales.
        </p>
        <div className="empty-room-actions">
          <button
            type="button"
            className="btn-primary full-width"
            onClick={() => setActiveTab('record')}
          >
            <ScanLine size={16} /> Iniciar mapeo 3D / Dibujo
          </button>
          <button
            type="button"
            className="btn-secondary full-width"
            onClick={handleQuickDemoRoom}
          >
            <Sparkles size={15} /> Probar con habitación rápida (4 × 3.2 m)
          </button>
          <button
            type="button"
            className="btn-secondary full-width"
            onClick={() => {
              setActiveTab('plan');
              setPlanSubView('settings');
            }}
          >
            <MapIcon size={15} /> Ingresar medidas manuales
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="app-shell">
      <header className="app-header no-print">
        <div className="brand">
          <img src="./icon.svg" alt="PlanoCorte 3D" className="brand-icon" />
          <div>
            <h1>PlanoCorte 3D</h1>
            <span className="brand-sub">
              {project.room.name}
              {roomAreaM2 > 0 ? ` · ${roomAreaM2} m²` : ''} · v0.13.3
            </span>
          </div>
        </div>
        <div className="hud-actions">
          <div className="unit-toggle" role="group" aria-label="Unidad de medida">
            <button
              type="button"
              className={`unit-toggle-btn ${measureUnit === 'm' ? 'active' : ''}`}
              onClick={() => setMeasureUnit('m')}
              title="Mostrar medidas en metros con coma (ej: 2,90 m)"
            >
              m
            </button>
            <button
              type="button"
              className={`unit-toggle-btn ${measureUnit === 'cm' ? 'active' : ''}`}
              onClick={() => setMeasureUnit('cm')}
              title="Mostrar medidas en centímetros (ej: 290 cm)"
            >
              cm
            </button>
          </div>
          <button
            type="button"
            className="hud-icon-btn"
            onClick={triggerUndo}
            disabled={!(subHistory ? subHistory.canUndo : past.length > 0)}
            title="Deshacer (Ctrl+Z)"
            aria-label="Deshacer"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className="hud-icon-btn"
            onClick={triggerRedo}
            disabled={!(subHistory ? subHistory.canRedo : future.length > 0)}
            title="Rehacer (Ctrl+Y)"
            aria-label="Rehacer"
          >
            <Redo2 size={15} />
          </button>
          <button
            type="button"
            className="hud-icon-btn"
            onClick={() => setShowProjectsMenu((v) => !v)}
            title="Mis proyectos guardados"
            aria-label="Mis proyectos"
          >
            <FolderOpen size={15} />
            <span className="hud-btn-label">Proyectos</span>
          </button>
          <button
            type="button"
            className="hud-icon-btn"
            onClick={handleResetDemo}
            title="Nuevo espacio en blanco"
            aria-label="Reiniciar espacio"
          >
            <RotateCcw size={15} />
          </button>
        </div>
      </header>

      <nav className="desktop-tabs-bar no-print" aria-label="Modos principales">
        {navItems.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className={`tab-btn ${activeTab === id ? 'active' : ''}`}
            onClick={() => setActiveTab(id)}
          >
            <Icon size={16} /> {label}
            {id === 'plan' && hasRoom && <span className="nav-dot" aria-label="Plano listo" />}
            {id === 'model' && project.models.length > 0 && (
              <span className="nav-badge">{project.models.length}</span>
            )}
          </button>
        ))}
      </nav>

      {showProjectsMenu && (
        <>
          <div
            className="drawer-backdrop no-print"
            onClick={() => setShowProjectsMenu(false)}
            aria-hidden="true"
          />
          <div className="projects-drawer no-print" role="dialog" aria-label="Proyectos locales">
            <div className="card-header between">
              <strong>Proyectos locales ({library.length})</strong>
              <div className="row-actions">
                <button type="button" className="chip-btn" onClick={handleCreateProject}>
                  <Plus size={14} /> Nuevo proyecto
                </button>
                <button
                  type="button"
                  className="banner-close"
                  onClick={() => setShowProjectsMenu(false)}
                  aria-label="Cerrar proyectos"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="projects-list">
              {library.map((entry) => {
                const entryArea =
                  entry.state.room.vertices.length >= 3
                    ? computeFloorAreaM2(entry.state.room.vertices)
                    : 0;
                return (
                  <div
                    key={entry.id}
                    className={`project-row ${entry.id === activeProjectId ? 'active' : ''}`}
                  >
                    <button
                      type="button"
                      className="project-row-btn"
                      onClick={() => handleSwitchProject(entry.id)}
                    >
                      <strong>{entry.state.room.name}</strong>
                      <span className="muted-text">
                        {entryArea > 0 ? `${entryArea} m² · ` : ''}
                        {entry.state.models.length} modelo(s)
                      </span>
                    </button>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="icon-subtle-btn"
                        onClick={() => handleDuplicateProject(entry.id)}
                        title="Duplicar proyecto"
                        aria-label={`Duplicar ${entry.state.room.name}`}
                      >
                        <Copy size={14} />
                      </button>
                      <button
                        type="button"
                        className="icon-danger-btn"
                        disabled={library.length <= 1}
                        onClick={() => handleDeleteProject(entry.id)}
                        title="Eliminar proyecto"
                        aria-label={`Eliminar ${entry.state.room.name}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      <InstallBanner />

      <main className="mode-main">
        {/* MODO 1: GRABAR (pantalla inicial limpia, sin WebGL compitiendo) */}
        {activeTab === 'record' && (
          <div className="single-mode-scroll">
            <div className="single-mode-container">
              <CapturePanel
                section="record"
                room={project.room}
                onChangeRoom={(room, opts) => commitProject((prev) => ({ ...prev, room }), opts)}
                onRegisterHistory={handleRegisterSubHistory}
                measureUnit={measureUnit}
                onChangeMeasureUnit={setMeasureUnit}
                onAppendModels={(extra) =>
                  commitProject(
                    (prev) => ({ ...prev, models: [...prev.models, ...extra] }),
                    { coalesce: false }
                  )
                }
                onOpenPlan={handleOpenPlan3D}
                externalScanName={externalScanName}
                externalScanMeta={externalScanMeta}
                scanFootprint2D={scanFootprint2D}
                scanTransform={scanTransform}
                onLoadExternalScan={handleLoadExternalScan}
                onChangeScanTransform={setScanTransform}
                onClearExternalScan={handleClearExternalScan}
              />
            </div>
          </div>
        )}

        {/* MODO 2: VER EL PLANO (pantalla completa 3D, 2D o Ajustes) */}
        {activeTab === 'plan' && (
          <div className="plan-mode-shell">
            <div className="mode-subbar no-print">
              <button
                type="button"
                className={`subtab-btn ${planSubView === '3d' ? 'active' : ''}`}
                onClick={() => setPlanSubView('3d')}
              >
                Vista 3D
              </button>
              <button
                type="button"
                className={`subtab-btn ${planSubView === '2d' ? 'active' : ''}`}
                onClick={() => setPlanSubView('2d')}
              >
                Plano 2D
              </button>
              <button
                type="button"
                className={`subtab-btn ${planSubView === 'settings' ? 'active' : ''}`}
                onClick={() => setPlanSubView('settings')}
              >
                Muros y Aberturas
              </button>
            </div>

            {planSubView === '3d' &&
              (hasRoom ? (
                <div className="fullscreen-viewport no-print">
                  <Suspense fallback={<div className="panel-skeleton">Cargando visor 3D...</div>}>
                    <Viewport3D
                      room={project.room}
                      models={project.models}
                      explodeFactor={explodeFactor}
                      onExplodeChange={setExplodeFactor}
                      showWalls={showWalls}
                      onToggleWalls={handleToggleWalls}
                      showPhysics={showPhysics}
                      onTogglePhysics={handleTogglePhysics}
                      selectedModelId={selectedModelId}
                      onSelectModel={setSelectedModelId}
                      externalScan={externalScan}
                      scanTransform={scanTransform}
                    />
                  </Suspense>
                </div>
              ) : (
                renderEmptyRoomState('Vista 3D')
              ))}

            {planSubView === '2d' &&
              (hasRoom ? (
                <div className="single-mode-scroll">
                  <div className="single-mode-container wide">
                    <div className="card">
                      <div className="card-header between">
                        <strong>Editor táctil 2D del plano</strong>
                        <div className="row-actions">
                          {[50, 10].map((step) => (
                            <button
                              key={step}
                              type="button"
                              className={`chip-btn ${snapStepMm === step ? 'active-chip' : ''}`}
                              onClick={() => setSnapStepMm(step)}
                            >
                              {step}mm
                            </button>
                          ))}
                        </div>
                      </div>
                      <Suspense fallback={<div className="panel-skeleton">Cargando plano 2D...</div>}>
                        <Floorplan2DEditor
                          mode="room"
                          room={project.room}
                          models={project.models}
                          snapStepMm={snapStepMm}
                          scanFootprint2D={scanFootprint2D}
                          scanTransform={scanTransform}
                          measureUnit={measureUnit}
                          onChangeMeasureUnit={setMeasureUnit}
                          canUndo={past.length > 0}
                          canRedo={future.length > 0}
                          onUndo={handleUndo}
                          onRedo={handleRedo}
                          onChangeRoom={(room, opts) =>
                            commitProject((prev) => ({ ...prev, room }), opts)
                          }
                        />
                      </Suspense>
                    </div>
                  </div>
                </div>
              ) : (
                renderEmptyRoomState('Plano 2D')
              ))}

            {planSubView === 'settings' && (
              <div className="single-mode-scroll">
                <div className="single-mode-container">
                  <CapturePanel
                    section="settings"
                    room={project.room}
                    onChangeRoom={(room, opts) => commitProject((prev) => ({ ...prev, room }), opts)}
                    externalScanName={externalScanName}
                    externalScanMeta={externalScanMeta}
                    scanFootprint2D={scanFootprint2D}
                    scanTransform={scanTransform}
                    onLoadExternalScan={handleLoadExternalScan}
                    onChangeScanTransform={setScanTransform}
                    onClearExternalScan={handleClearExternalScan}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* MODO 3: MUEBLES (toggle limpio en móvil, split fluido en desktop) */}
        {activeTab === 'model' &&
          (hasRoom ? (
            <div className="model-mode-shell">
              <div className="mode-subbar mobile-only no-print">
                <button
                  type="button"
                  className={`subtab-btn ${modelMobileView === 'edit' ? 'active' : ''}`}
                  onClick={() => setModelMobileView('edit')}
                >
                  Diseñar muebles
                </button>
                <button
                  type="button"
                  className={`subtab-btn ${modelMobileView === '3d' ? 'active' : ''}`}
                  onClick={() => setModelMobileView('3d')}
                >
                  Ver 3D completo
                </button>
              </div>

              <div className={`model-split ${modelMobileView === '3d' ? 'show-3d' : 'show-edit'}`}>
                <section className="model-viewport-pane no-print" aria-label="Visor 3D de muebles">
                  <Suspense fallback={<div className="panel-skeleton">Cargando visor 3D...</div>}>
                    <Viewport3D
                      room={project.room}
                      models={project.models}
                      explodeFactor={explodeFactor}
                      onExplodeChange={setExplodeFactor}
                      showWalls={showWalls}
                      onToggleWalls={handleToggleWalls}
                      showPhysics={showPhysics}
                      onTogglePhysics={handleTogglePhysics}
                      selectedModelId={selectedModelId}
                      onSelectModel={setSelectedModelId}
                      externalScan={externalScan}
                      scanTransform={scanTransform}
                    />
                  </Suspense>
                </section>
                <aside className="model-side-pane">
                  <div className="panel-scroll">
                    <Suspense fallback={<div className="panel-skeleton">Cargando diseñador de muebles...</div>}>
                      <ModelBuilderPanel
                        room={project.room}
                        models={project.models}
                        selectedModelId={selectedModelId}
                        scanFootprint2D={scanFootprint2D}
                        scanTransform={scanTransform}
                        measureUnit={measureUnit}
                        onChangeMeasureUnit={setMeasureUnit}
                        onSelectModel={setSelectedModelId}
                        onAddModel={handleAddModel}
                        onUpdateModel={handleUpdateModel}
                        onDeleteModel={handleDeleteModel}
                      />
                    </Suspense>
                  </div>
                </aside>
              </div>
            </div>
          ) : (
            renderEmptyRoomState('Muebles')
          ))}

        {/* MODO 4: CORTES (pantalla completa enfocada) */}
        {activeTab === 'cutlist' && (
          <div className="single-mode-scroll">
            <div className="single-mode-container wide">
              <Suspense fallback={<div className="panel-skeleton">Cargando optimizador de cortes...</div>}>
                <CutListPanel
                  project={project}
                  models={project.models}
                  activeSheetId={project.activeSheetId}
                  customSheet={project.customSheet}
                  allowRotation={project.allowRotation}
                  optimizerAlgorithm={project.optimizerAlgorithm ?? 'maxrects'}
                  respectGrain={project.respectGrain ?? true}
                  trimMm={project.trimMm ?? 0}
                  sheetPrice={project.sheetPrice ?? 0}
                  currencySymbol={project.currencySymbol ?? '$'}
                  cutDoneMap={project.cutDoneMap}
                  onChangeActiveSheetId={(activeSheetId) =>
                    commitProject((prev) => ({ ...prev, activeSheetId }))
                  }
                  onChangeCustomSheet={(customSheet) =>
                    commitProject((prev) => ({ ...prev, customSheet }))
                  }
                  onChangeAllowRotation={(allowRotation) =>
                    commitProject((prev) => ({ ...prev, allowRotation }))
                  }
                  onChangeAlgorithm={(optimizerAlgorithm) =>
                    commitProject((prev) => ({ ...prev, optimizerAlgorithm }))
                  }
                  onChangeRespectGrain={(respectGrain) =>
                    commitProject((prev) => ({ ...prev, respectGrain }))
                  }
                  onChangeTrimMm={(trimMm) => commitProject((prev) => ({ ...prev, trimMm }))}
                  onChangeSheetPrice={(sheetPrice) =>
                    commitProject((prev) => ({ ...prev, sheetPrice }))
                  }
                  onToggleCutDone={handleToggleCutDone}
                />
              </Suspense>
            </div>
          </div>
        )}

        {/* MODO 5: EXPORTAR (pantalla completa enfocada) */}
        {activeTab === 'export' && (
          <div className="single-mode-scroll">
            <div className="single-mode-container">
              <Suspense fallback={<div className="panel-skeleton">Cargando exportador...</div>}>
                <ExportPanel
                  project={project}
                  explodeFactor={explodeFactor}
                  onImportProject={(imported) => {
                    commitProject(() => imported, { coalesce: false });
                    setSelectedModelId(imported.models[0]?.id ?? null);
                    showToast(`Importado: ${imported.room.name}`, { tone: 'success' });
                  }}
                />
              </Suspense>
            </div>
          </div>
        )}
      </main>

      {toast && (
        <div
          className={`app-toast tone-${toast.tone ?? 'info'} no-print`}
          role="status"
          aria-live="polite"
        >
          <span>{toast.message}</span>
          {toast.canUndo && past.length > 0 && (
            <button
              type="button"
              className="toast-undo-btn"
              onClick={() => {
                handleUndo();
                setToast(null);
              }}
            >
              Deshacer
            </button>
          )}
          <button
            type="button"
            className="banner-close"
            onClick={() => setToast(null)}
            aria-label="Cerrar notificación"
          >
            <X size={13} />
          </button>
        </div>
      )}

      <nav className="mobile-bottom-nav five no-print" aria-label="Navegación móvil">
        {navItems.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className={`mobile-nav-btn ${activeTab === id ? 'active' : ''}`}
            onClick={() => setActiveTab(id)}
          >
            <span className="mobile-nav-icon-wrap">
              <Icon size={18} />
              {id === 'plan' && hasRoom && <span className="nav-dot mobile" aria-hidden="true" />}
              {id === 'model' && project.models.length > 0 && (
                <span className="nav-badge mobile">{project.models.length}</span>
              )}
            </span>
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

export default App;
