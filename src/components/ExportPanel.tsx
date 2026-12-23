import { useMemo, useRef, useState } from 'react';
import { Box, Download, FileCode, FileJson, FileSpreadsheet, Upload, Wrench } from 'lucide-react';
import {
  downloadBlob,
  exportCutListToCSV,
  exportFloorplanToDXF,
  exportFloorplanToSVG,
  exportHardwareToCSV,
  exportSceneToGLB,
  exportSceneToOBJ,
  exportSheetsToDXF,
} from '../core/exporters';
import { estimateHardwareList, generateAllPieces } from '../core/modelGenerator';
import { buildProjectGroup, disposeObject3D } from '../core/sceneBuilder';
import { optimizeSheetCuts } from '../core/sheetOptimizer';
import { normalizeProjectState, STANDARD_SHEETS, type ProjectState } from '../core/types';

interface ExportPanelProps {
  project: ProjectState;
  explodeFactor: number;
  onImportProject: (state: ProjectState) => void;
}

export function ExportPanel({ project, explodeFactor, onImportProject }: ExportPanelProps) {
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeSheet = useMemo(() => {
    if (project.activeSheetId === 'custom') return project.customSheet;
    return STANDARD_SHEETS.find((s) => s.id === project.activeSheetId) ?? STANDARD_SHEETS[0];
  }, [project.activeSheetId, project.customSheet]);

  const handleExportOBJ = async () => {
    const group = buildProjectGroup(project.room, project.models, explodeFactor, true);
    try {
      const obj = await exportSceneToOBJ(group);
      downloadBlob(obj, 'planocorte-3d.obj', 'text/plain;charset=utf-8');
      setStatusMsg('Archivo .OBJ descargado (escala 1:1 en metros para Blender/FreeCAD).');
    } catch {
      setStatusMsg('No se pudo exportar OBJ en este navegador.');
    } finally {
      disposeObject3D(group);
    }
  };

  const handleExportGLB = async () => {
    const group = buildProjectGroup(project.room, project.models, explodeFactor, true);
    try {
      const buffer = await exportSceneToGLB(group);
      downloadBlob(buffer, 'planocorte-3d.glb', 'model/gltf-binary');
      setStatusMsg('Archivo .GLB descargado (listo para Blender, visores web y AR).');
    } catch {
      setStatusMsg('No se pudo exportar GLB en este navegador.');
    } finally {
      disposeObject3D(group);
    }
  };

  const handleExportSVG = () => {
    const svg = exportFloorplanToSVG(project.room, project.models);
    downloadBlob(svg, 'planocorte-plano2d.svg', 'image/svg+xml;charset=utf-8');
    setStatusMsg('Plano 2D .SVG acotado descargado (con puertas y ventanas).');
  };

  const handleExportDXF = () => {
    const dxf = exportFloorplanToDXF(project.room, project.models);
    downloadBlob(dxf, 'planocorte-plano2d.dxf', 'application/dxf;charset=utf-8');
    setStatusMsg('Plano 2D .DXF descargado (en mm, capas MUROS, ABERTURAS y MODELOS).');
  };

  const handleExportSheetsDXF = () => {
    const pieces = generateAllPieces(project.models);
    const nesting = optimizeSheetCuts(pieces, activeSheet, {
      allowRotation: project.allowRotation,
      algorithm: project.optimizerAlgorithm ?? 'maxrects',
      respectGrain: project.respectGrain ?? true,
      trimMm: project.trimMm ?? 0,
    });
    const dxf = exportSheetsToDXF(nesting);
    downloadBlob(dxf, 'planocorte-planchas-cnc.dxf', 'application/dxf;charset=utf-8');
    setStatusMsg(`Planchas optimizadas CNC .DXF descargadas (${nesting.totalSheets} plancha(s)).`);
  };

  const handleExportCSV = () => {
    const pieces = generateAllPieces(project.models);
    const csv = exportCutListToCSV(pieces);
    downloadBlob(csv, 'planocorte-inventario.csv', 'text/csv;charset=utf-8');
    setStatusMsg('Inventario de cortes .CSV descargado (con veta y metros de tapacanto).');
  };

  const handleExportHardwareCSV = () => {
    const hw = estimateHardwareList(project.models);
    downloadBlob(exportHardwareToCSV(hw), 'planocorte-herrajes.csv', 'text/csv;charset=utf-8');
    setStatusMsg('Lista de herrajes estimados .CSV descargada.');
  };

  const handleExportJSON = () => {
    downloadBlob(
      JSON.stringify(project, null, 2),
      'planocorte-proyecto.json',
      'application/json;charset=utf-8'
    );
    setStatusMsg('Proyecto completo guardado en .JSON.');
  };

  const handleImportFile = async (file: File | null) => {
    if (!file) return;
    try {
      const text = await file.text();
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== 'object' || !raw.room || !Array.isArray(raw.models)) {
        throw new Error('Formato inválido');
      }
      const normalized = normalizeProjectState(raw);
      onImportProject(normalized);
      setStatusMsg(`Proyecto "${normalized.room.name}" cargado correctamente.`);
    } catch {
      setStatusMsg('No se pudo leer el archivo JSON. Verifica que sea un respaldo válido.');
    }
  };

  return (
    <div className="panel-section">
      <h2 className="panel-title">4. Exportar a 3D Gratuito</h2>
      <p className="panel-desc">
        Lleva tu habitación, muebles y diagramas CNC a software libre y gratuito (Blender,
        FreeCAD, LibreCAD o Sweet Home 3D) sin candados ni suscripciones.
      </p>

      <div className="export-grid">
        <button type="button" className="export-btn" onClick={handleExportOBJ}>
          <Box size={20} className="accent-sky" />
          <div>
            <strong>Descargar .OBJ (3D)</strong>
            <span>Blender, FreeCAD, Sweet Home 3D</span>
          </div>
          <Download size={16} />
        </button>

        <button type="button" className="export-btn" onClick={handleExportGLB}>
          <Box size={20} className="accent-amber" />
          <div>
            <strong>Descargar .GLB (glTF)</strong>
            <span>Blender, visores 3D web, Android</span>
          </div>
          <Download size={16} />
        </button>

        <button type="button" className="export-btn" onClick={handleExportDXF}>
          <FileCode size={20} className="accent-sky" />
          <div>
            <strong>Descargar .DXF (Plano 2D)</strong>
            <span>Capas MUROS, ABERTURAS y MODELOS (mm)</span>
          </div>
          <Download size={16} />
        </button>

        <button type="button" className="export-btn" onClick={handleExportSheetsDXF}>
          <FileCode size={20} className="accent-amber" />
          <div>
            <strong>Descargar .DXF (Planchas CNC)</strong>
            <span>Capas PLANCHAS, PIEZAS y RETAZOS (mm)</span>
          </div>
          <Download size={16} />
        </button>

        <button type="button" className="export-btn" onClick={handleExportSVG}>
          <FileCode size={20} className="accent-sky" />
          <div>
            <strong>Descargar .SVG (Plano 2D)</strong>
            <span>Vector con medidas, puertas y ventanas</span>
          </div>
          <Download size={16} />
        </button>

        <button type="button" className="export-btn" onClick={handleExportCSV}>
          <FileSpreadsheet size={20} className="accent-amber" />
          <div>
            <strong>Descargar .CSV (Cortes)</strong>
            <span>Despiece, tapacanto (m) y veta</span>
          </div>
          <Download size={16} />
        </button>

        <button type="button" className="export-btn" onClick={handleExportHardwareCSV}>
          <Wrench size={20} className="accent-sky" />
          <div>
            <strong>Descargar .CSV (Herrajes)</strong>
            <span>Bisagras, correderas, tiradores y tornillos</span>
          </div>
          <Download size={16} />
        </button>
      </div>

      <div className="card">
        <strong>Respaldo del proyecto (.JSON)</strong>
        <div className="grid-2">
          <button type="button" className="btn-secondary" onClick={handleExportJSON}>
            <FileJson size={16} /> Guardar proyecto
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={16} /> Cargar proyecto
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(e) => handleImportFile(e.target.files?.[0] ?? null)}
          />
        </div>
      </div>

      {statusMsg && <p className="info-note">{statusMsg}</p>}

      <div className="card">
        <strong>Cómo abrirlo gratis en Blender o FreeCAD</strong>
        <ol className="guide-list">
          <li>
            Descarga <strong>Blender</strong> (blender.org) o <strong>FreeCAD</strong>{' '}
            (freecad.org), ambos 100% gratuitos y open-source.
          </li>
          <li>
            En <strong>Blender</strong>: menú <em>File → Import → Wavefront (.obj)</em> o{' '}
            <em>glTF (.glb)</em>. Escala real 1:1 en metros.
          </li>
          <li>
            En <strong>FreeCAD / LibreCAD</strong>: abre <em>.DXF</em> en milímetros para acotar
            muros o preparar rutas de corte CNC.
          </li>
          <li>
            Con <strong>iPhone Pro / iPad Pro (LiDAR)</strong>: usa el starter nativo en{' '}
            <code>ios-roomplan-companion/</code> para exportar <code>.usdz</code> o <code>.json</code>.
          </li>
        </ol>
      </div>
    </div>
  );
}
