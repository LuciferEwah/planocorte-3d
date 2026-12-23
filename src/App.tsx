import { useCallback, useEffect, useRef, useState } from 'react';
import type * as THREE from 'three';
import {
  Box,
  Download,
  FolderOpen,
  Plus,
  Redo2,
  RotateCcw,
  Scissors,
  Trash2,
  Undo2,
  Video,
} from 'lucide-react';
import { CapturePanel } from './components/CapturePanel';
import { CutListPanel } from './components/CutListPanel';
import { ExportPanel } from './components/ExportPanel';
import { InstallBanner } from './components/InstallBanner';
import { ModelBuilderPanel } from './components/ModelBuilderPanel';
import { Viewport3D } from './components/Viewport3D';
import { loadExternalScanWithMeta } from './core/scanImporter';
import { disposeObject3D } from './core/sceneBuilder';
import {
  createInitialProjectState,
  DEFAULT_SCAN_TRANSFORM,
  normalizeProjectState,
  type CustomModel,
  type Point2D,
  type ProjectState,
  type ScanTransform,
} from './core/types';

type TabId = 'capture' | 'model' | 'cutlist' | 'export';

interface StoredProjectEntry {
  id: string;
  updatedAt: number;
  state: ProjectState;
}

const LEGACY_STORAGE_KEY = 'planocorte-3d-state-v1';
const LIBRARY_STORAGE_KEY = 'planocorte-3d-library-v2';
const ACTIVE_ID_KEY = 'planocorte-3d-active-id-v2';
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
            // Ignorar entrada corrupta y conservar las válidas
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

  const [activeTab, setActiveTab] = useState<TabId>('capture');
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
    setHistory((h) => {
      if (h.past.length === 0) return h;
      const previous = h.past[h.past.length - 1];
      return {
        project: previous,
        past: h.past.slice(0, -1),
        future: [h.project, ...h.future.slice(0, MAX_HISTORY - 1)],
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h;
      const next = h.future[0];
      return {
        project: next,
        past: [...h.past.slice(-(MAX_HISTORY - 1)), h.project],
        future: h.future.slice(1),
      };
    });
  }, []);

  // Reconciliar selección tras undo/redo o cambios de proyecto
  useEffect(() => {
    if (selectedModelId && !project.models.some((m) => m.id === selectedModelId)) {
      setSelectedModelId(project.models[0]?.id ?? null);
    }
  }, [project.models, selectedModelId]);

  // Atajos de teclado Undo / Redo
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  // Sincronizar proyecto activo dentro de la librería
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

  // Persistir con debounce (350 ms) para evitar micro-tirones al arrastrar en 2D o sliders
  const pendingPersistRef = useRef<{ library: StoredProjectEntry[]; activeId: string } | null>(null);

  useEffect(() => {
    pendingPersistRef.current = { library, activeId: activeProjectId };
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(library));
        window.localStorage.setItem(ACTIVE_ID_KEY, activeProjectId);
        pendingPersistRef.current = null;
      } catch {
        // Ignorar si almacenamiento local no está disponible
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
      if (externalScan) disposeObject3D(externalScan);
    };
  }, [externalScan]);

  const handleLoadExternalScan = async (file: File) => {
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
  };

  const handleClearExternalScan = () => {
    setExternalScan((prev) => {
      if (prev) disposeObject3D(prev);
      return null;
    });
    setExternalScanName(null);
    setExternalScanMeta(null);
    setScanFootprint2D([]);
    setScanTransform(DEFAULT_SCAN_TRANSFORM);
  };

  const handleSwitchProject = (id: string) => {
    const target = library.find((e) => e.id === id);
    if (!target) return;
    setActiveProjectId(id);
    setHistory({ project: target.state, past: [], future: [] });
    setSelectedModelId(target.state.models[0]?.id ?? null);
    setShowProjectsMenu(false);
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
  };

  const handleDeleteProject = (id: string) => {
    if (library.length <= 1) return;
    const remaining = library.filter((e) => e.id !== id);
    setLibrary(remaining);
    if (id === activeProjectId) {
      setActiveProjectId(remaining[0].id);
      setHistory({ project: remaining[0].state, past: [], future: [] });
      setSelectedModelId(remaining[0].state.models[0]?.id ?? null);
    }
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
  };

  const handleToggleWalls = useCallback(() => setShowWalls((v) => !v), []);
  const handleTogglePhysics = useCallback(() => setShowPhysics((v) => !v), []);

  return (
    <div className="app-shell">
      <header className="app-header no-print">
        <div className="brand">
          <img src="./icon.svg" alt="PlanoCorte 3D" className="brand-icon" />
          <div>
            <h1>PlanoCorte 3D</h1>
            <span className="brand-sub">{project.room.name} · v0.3.0</span>
          </div>
        </div>
        <div className="hud-actions">
          <button
            type="button"
            className="hud-icon-btn"
            onClick={handleUndo}
            disabled={past.length === 0}
            title="Deshacer (Ctrl+Z)"
            aria-label="Deshacer"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className="hud-icon-btn"
            onClick={handleRedo}
            disabled={future.length === 0}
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
            title="Restablecer ejemplo inicial"
            aria-label="Reiniciar ejemplo"
          >
            <RotateCcw size={15} />
          </button>
        </div>
      </header>

      {showProjectsMenu && (
        <div className="projects-drawer no-print">
          <div className="card-header between">
            <strong>Proyectos locales ({library.length})</strong>
            <button type="button" className="chip-btn" onClick={handleCreateProject}>
              <Plus size={14} /> Nuevo proyecto
            </button>
          </div>
          <div className="projects-list">
            {library.map((entry) => (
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
                  <span className="muted-text">{entry.state.models.length} modelo(s)</span>
                </button>
                <button
                  type="button"
                  className="icon-danger-btn"
                  disabled={library.length <= 1}
                  onClick={() => handleDeleteProject(entry.id)}
                  title="Eliminar proyecto"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <InstallBanner />

      <main className="app-main">
        <section className="viewport-pane no-print" aria-label="Visor 3D interactivo">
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
        </section>

        <aside className="side-pane">
          <nav className="desktop-tabs no-print" aria-label="Secciones principales">
            <button
              type="button"
              className={`tab-btn ${activeTab === 'capture' ? 'active' : ''}`}
              onClick={() => setActiveTab('capture')}
            >
              <Video size={16} /> Grabar
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'model' ? 'active' : ''}`}
              onClick={() => setActiveTab('model')}
            >
              <Box size={16} /> Modelo
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'cutlist' ? 'active' : ''}`}
              onClick={() => setActiveTab('cutlist')}
            >
              <Scissors size={16} /> Cortes
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'export' ? 'active' : ''}`}
              onClick={() => setActiveTab('export')}
            >
              <Download size={16} /> Exportar
            </button>
          </nav>

          <div className="panel-scroll">
            {activeTab === 'capture' && (
              <CapturePanel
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
            )}
            {activeTab === 'model' && (
              <ModelBuilderPanel
                room={project.room}
                models={project.models}
                selectedModelId={selectedModelId}
                scanFootprint2D={scanFootprint2D}
                scanTransform={scanTransform}
                onSelectModel={setSelectedModelId}
                onAddModel={handleAddModel}
                onUpdateModel={handleUpdateModel}
                onDeleteModel={handleDeleteModel}
              />
            )}
            {activeTab === 'cutlist' && (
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
            )}
            {activeTab === 'export' && (
              <ExportPanel
                project={project}
                explodeFactor={explodeFactor}
                onImportProject={(imported) => {
                  commitProject(() => imported);
                  setSelectedModelId(imported.models[0]?.id ?? null);
                }}
              />
            )}
          </div>
        </aside>
      </main>

      <nav className="mobile-bottom-nav no-print" aria-label="Navegación móvil">
        <button
          type="button"
          className={`mobile-nav-btn ${activeTab === 'capture' ? 'active' : ''}`}
          onClick={() => setActiveTab('capture')}
        >
          <Video size={19} />
          <span>Grabar</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${activeTab === 'model' ? 'active' : ''}`}
          onClick={() => setActiveTab('model')}
        >
          <Box size={19} />
          <span>Modelo</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${activeTab === 'cutlist' ? 'active' : ''}`}
          onClick={() => setActiveTab('cutlist')}
        >
          <Scissors size={19} />
          <span>Cortes</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${activeTab === 'export' ? 'active' : ''}`}
          onClick={() => setActiveTab('export')}
        >
          <Download size={19} />
          <span>Exportar</span>
        </button>
      </nav>
    </div>
  );
}

export default App;
