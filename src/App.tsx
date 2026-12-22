import { useEffect, useState } from 'react';
import type * as THREE from 'three';
import { Box, Download, RotateCcw, ScanLine, Scissors } from 'lucide-react';
import { CapturePanel } from './components/CapturePanel';
import { CutListPanel } from './components/CutListPanel';
import { ExportPanel } from './components/ExportPanel';
import { InstallBanner } from './components/InstallBanner';
import { ModelBuilderPanel } from './components/ModelBuilderPanel';
import { Viewport3D } from './components/Viewport3D';
import { loadExternalScanFile } from './core/scanImporter';
import { disposeObject3D } from './core/sceneBuilder';
import {
  createInitialProjectState,
  type CustomModel,
  type ProjectState,
} from './core/types';

type TabId = 'capture' | 'model' | 'cutlist' | 'export';

const STORAGE_KEY = 'planocorte-3d-state-v1';

function loadInitialState(): ProjectState {
  if (typeof window === 'undefined') return createInitialProjectState();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createInitialProjectState();
    const parsed = JSON.parse(raw) as ProjectState;
    if (!parsed.room || !Array.isArray(parsed.models)) {
      return createInitialProjectState();
    }
    return parsed;
  } catch {
    return createInitialProjectState();
  }
}

export function App() {
  const [project, setProject] = useState<ProjectState>(loadInitialState);
  const [activeTab, setActiveTab] = useState<TabId>('capture');
  const [selectedModelId, setSelectedModelId] = useState<string | null>(
    () => project.models[0]?.id ?? null
  );
  const [explodeFactor, setExplodeFactor] = useState(0);
  const [showWalls, setShowWalls] = useState(true);
  const [externalScan, setExternalScan] = useState<THREE.Group | null>(null);
  const [externalScanName, setExternalScanName] = useState<string | null>(null);
  const [scanScale, setScanScale] = useState(1);

  useEffect(() => {
    return () => {
      if (externalScan) disposeObject3D(externalScan);
    };
  }, [externalScan]);

  const handleLoadExternalScan = async (file: File) => {
    const loaded = await loadExternalScanFile(file);
    setExternalScan((prev) => {
      if (prev) disposeObject3D(prev);
      return loaded;
    });
    setExternalScanName(file.name);
    setScanScale(1);
  };

  const handleClearExternalScan = () => {
    setExternalScan((prev) => {
      if (prev) disposeObject3D(prev);
      return null;
    });
    setExternalScanName(null);
  };

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
    } catch {
      // Ignorar si almacenamiento local no está disponible
    }
  }, [project]);

  const handleAddModel = (model: CustomModel) => {
    setProject((prev) => ({
      ...prev,
      models: [...prev.models, model],
    }));
    setSelectedModelId(model.id);
  };

  const handleUpdateModel = (updated: CustomModel) => {
    setProject((prev) => ({
      ...prev,
      models: prev.models.map((m) => (m.id === updated.id ? updated : m)),
    }));
  };

  const handleDeleteModel = (id: string) => {
    setProject((prev) => {
      const remaining = prev.models.filter((m) => m.id !== id);
      if (selectedModelId === id) {
        setSelectedModelId(remaining[0]?.id ?? null);
      }
      return { ...prev, models: remaining };
    });
  };

  const handleToggleCutDone = (key: string) => {
    setProject((prev) => ({
      ...prev,
      cutDoneMap: {
        ...prev.cutDoneMap,
        [key]: !prev.cutDoneMap[key],
      },
    }));
  };

  const handleResetDemo = () => {
    const fresh = createInitialProjectState();
    setProject(fresh);
    setSelectedModelId(fresh.models[0]?.id ?? null);
    setExplodeFactor(0);
    setShowWalls(true);
  };

  return (
    <div className="app-shell">
      <header className="app-header no-print">
        <div className="brand">
          <img src="./icon.svg" alt="PlanoCorte 3D" className="brand-icon" />
          <div>
            <h1>PlanoCorte 3D</h1>
            <span className="brand-sub">Open-source · Espacio → 3D → Despiece</span>
          </div>
        </div>
        <button
          type="button"
          className="hud-icon-btn"
          onClick={handleResetDemo}
          title="Restablecer ejemplo inicial"
        >
          <RotateCcw size={15} />
          <span className="hud-btn-label">Reiniciar</span>
        </button>
      </header>

      <InstallBanner />

      <main className="app-main">
        <section className="viewport-pane no-print" aria-label="Visor 3D interactivo">
          <Viewport3D
            room={project.room}
            models={project.models}
            explodeFactor={explodeFactor}
            onExplodeChange={setExplodeFactor}
            showWalls={showWalls}
            onToggleWalls={() => setShowWalls((v) => !v)}
            selectedModelId={selectedModelId}
            externalScan={externalScan}
            scanScale={scanScale}
          />
        </section>

        <aside className="side-pane">
          <nav className="desktop-tabs no-print" aria-label="Secciones principales">
            <button
              type="button"
              className={`tab-btn ${activeTab === 'capture' ? 'active' : ''}`}
              onClick={() => setActiveTab('capture')}
            >
              <ScanLine size={16} /> Espacio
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
                onChangeRoom={(room) => setProject((prev) => ({ ...prev, room }))}
                externalScanName={externalScanName}
                scanScale={scanScale}
                onLoadExternalScan={handleLoadExternalScan}
                onChangeScanScale={setScanScale}
                onClearExternalScan={handleClearExternalScan}
              />
            )}
            {activeTab === 'model' && (
              <ModelBuilderPanel
                models={project.models}
                selectedModelId={selectedModelId}
                onSelectModel={setSelectedModelId}
                onAddModel={handleAddModel}
                onUpdateModel={handleUpdateModel}
                onDeleteModel={handleDeleteModel}
              />
            )}
            {activeTab === 'cutlist' && (
              <CutListPanel
                models={project.models}
                activeSheetId={project.activeSheetId}
                customSheet={project.customSheet}
                allowRotation={project.allowRotation}
                cutDoneMap={project.cutDoneMap}
                onChangeActiveSheetId={(activeSheetId) =>
                  setProject((prev) => ({ ...prev, activeSheetId }))
                }
                onChangeCustomSheet={(customSheet) =>
                  setProject((prev) => ({ ...prev, customSheet }))
                }
                onChangeAllowRotation={(allowRotation) =>
                  setProject((prev) => ({ ...prev, allowRotation }))
                }
                onToggleCutDone={handleToggleCutDone}
              />
            )}
            {activeTab === 'export' && (
              <ExportPanel
                project={project}
                explodeFactor={explodeFactor}
                onImportProject={(imported) => {
                  setProject(imported);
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
          <ScanLine size={19} />
          <span>Espacio</span>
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
