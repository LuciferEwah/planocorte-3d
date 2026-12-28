import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  Download,
  FileCode,
  Printer,
  Wrench,
  Zap,
} from 'lucide-react';
import {
  downloadBlob,
  exportCutListToCSV,
  exportHardwareToCSV,
  exportSheetsToDXF,
  exportSheetToSVG,
} from '../core/exporters';
import {
  aggregateCutList,
  computeEdgeBandingMeters,
  estimateHardwareList,
  generateAllPieces,
} from '../core/modelGenerator';
import {
  compareStandardSheets,
  initWasmEngine,
  isWasmReady,
  optimizeSheetCutsDeepAsync,
  optimizeSheetCutsWasm,
  type WasmOptimizeResult,
} from '../core/wasmBridge';
import { formatShoppingListWhatsApp, generateAssemblyGuide } from '../core/workshopUtils';
import {
  STANDARD_SHEETS,
  type CustomModel,
  type OptimizerAlgorithm,
  type PlacedPiece,
  type ProjectState,
  type SheetSpec,
} from '../core/types';

interface CutListPanelProps {
  project: ProjectState;
  models: CustomModel[];
  activeSheetId: string;
  customSheet: SheetSpec;
  allowRotation: boolean;
  optimizerAlgorithm: OptimizerAlgorithm;
  respectGrain: boolean;
  trimMm: number;
  sheetPrice: number;
  currencySymbol: string;
  cutDoneMap: Record<string, boolean>;
  onChangeActiveSheetId: (id: string) => void;
  onChangeCustomSheet: (sheet: SheetSpec) => void;
  onChangeAllowRotation: (allow: boolean) => void;
  onChangeAlgorithm: (alg: OptimizerAlgorithm) => void;
  onChangeRespectGrain: (respect: boolean) => void;
  onChangeTrimMm: (trim: number) => void;
  onChangeSheetPrice: (price: number) => void;
  onToggleCutDone: (key: string) => void;
}

export function CutListPanel({
  project,
  models,
  activeSheetId,
  customSheet,
  allowRotation,
  optimizerAlgorithm,
  respectGrain,
  trimMm,
  sheetPrice,
  currencySymbol,
  cutDoneMap,
  onChangeActiveSheetId,
  onChangeCustomSheet,
  onChangeAllowRotation,
  onChangeAlgorithm,
  onChangeRespectGrain,
  onChangeTrimMm,
  onChangeSheetPrice,
  onToggleCutDone,
}: CutListPanelProps) {
  const [selectedPlacement, setSelectedPlacement] = useState<PlacedPiece | null>(null);
  const [wasmReady, setWasmReady] = useState<boolean>(isWasmReady);
  const [deepRun, setDeepRun] = useState<WasmOptimizeResult | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  const [deepNote, setDeepNote] = useState<string | null>(null);
  const [copiedMsg, setCopiedMsg] = useState(false);
  const [showGuide, setShowGuide] = useState(false);

  useEffect(() => {
    let active = true;
    initWasmEngine().then((ok) => {
      if (active) setWasmReady(ok);
    });
    return () => {
      active = false;
    };
  }, []);

  const activeSheet = useMemo(() => {
    if (activeSheetId === 'custom') return customSheet;
    return STANDARD_SHEETS.find((s) => s.id === activeSheetId) ?? STANDARD_SHEETS[0];
  }, [activeSheetId, customSheet]);

  const pieces = useMemo(() => generateAllPieces(models), [models]);
  const aggregated = useMemo(() => aggregateCutList(pieces), [pieces]);
  const edgeBanding = useMemo(() => computeEdgeBandingMeters(pieces), [pieces]);
  const hardware = useMemo(() => estimateHardwareList(models), [models]);
  const assemblyGuide = useMemo(() => generateAssemblyGuide(models), [models]);

  const baseOptRun = useMemo(
    () =>
      optimizeSheetCutsWasm(pieces, activeSheet, {
        allowRotation,
        algorithm: optimizerAlgorithm,
        respectGrain,
        trimMm,
        deepIterations: 60,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pieces, activeSheet, allowRotation, optimizerAlgorithm, respectGrain, trimMm, wasmReady]
  );

  const optRun = deepRun ?? baseOptRun;
  const nesting = optRun.result;

  const baseSheetComparison = useMemo(
    () =>
      compareStandardSheets(pieces, STANDARD_SHEETS, {
        allowRotation,
        algorithm: optimizerAlgorithm,
        respectGrain,
        trimMm,
        sheetPrice: 0,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pieces, allowRotation, optimizerAlgorithm, respectGrain, trimMm, wasmReady]
  );

  const sheetComparison = useMemo(
    () =>
      baseSheetComparison.map((row) => ({
        ...row,
        estimatedCost: sheetPrice > 0 ? row.totalSheets * sheetPrice : 0,
      })),
    [baseSheetComparison, sheetPrice]
  );

  const totalUnits = aggregated.reduce((acc, item) => acc + item.quantity, 0);
  const estimatedCost = sheetPrice > 0 ? nesting.totalSheets * sheetPrice : 0;

  const handleDeepOptimize = async () => {
    if (optimizing) return;
    setOptimizing(true);
    setDeepNote('Ejecutando 2.000 permutaciones en segundo plano...');
    const before = nesting;
    try {
      const res = await optimizeSheetCutsDeepAsync(pieces, activeSheet, {
        allowRotation,
        algorithm: optimizerAlgorithm,
        respectGrain,
        trimMm,
        deepIterations: 2000,
      });
      setDeepRun(res);
      const diffSheets = before.totalSheets - res.result.totalSheets;
      const diffUtil = Math.round((res.result.utilizationPct - before.utilizationPct) * 10) / 10;
      const engineLabel =
        res.engine === 'rust-wasm'
          ? res.worker
            ? 'Rust/WASM Worker · 2000×'
            : 'Rust/WASM · 2000×'
          : 'JS MaxRects';
      if (diffSheets > 0) {
        setDeepNote(
          `-${diffSheets} plancha(s) en ${res.elapsedMs.toFixed(1)} ms (${engineLabel}).`
        );
      } else if (diffUtil > 0) {
        setDeepNote(
          `+${diffUtil}% de aprovechamiento en ${res.elapsedMs.toFixed(1)} ms (${engineLabel}).`
        );
      } else {
        setDeepNote(
          `Sin mejora adicional en ${res.elapsedMs.toFixed(1)} ms (${engineLabel}).`
        );
      }
    } finally {
      setOptimizing(false);
    }
  };

  useEffect(() => {
    setSelectedPlacement(null);
    setDeepNote(null);
    setDeepRun(null);
  }, [pieces, activeSheetId, customSheet, allowRotation, optimizerAlgorithm, respectGrain, trimMm]);

  const handleCopyWhatsApp = async () => {
    const text = formatShoppingListWhatsApp(
      project,
      pieces,
      nesting,
      hardware,
      edgeBanding.totalMeters
    );
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsg(true);
      setTimeout(() => setCopiedMsg(false), 2200);
    } catch {
      downloadBlob(text, 'planocorte-lista-compras.txt', 'text/plain;charset=utf-8');
    }
  };

  const handleDownloadCSV = () => {
    downloadBlob(exportCutListToCSV(pieces), 'planocorte-inventario.csv', 'text/csv;charset=utf-8');
  };

  const handleDownloadHardwareCSV = () => {
    downloadBlob(
      exportHardwareToCSV(hardware),
      'planocorte-herrajes.csv',
      'text/csv;charset=utf-8'
    );
  };

  const handleDownloadDXF = () => {
    downloadBlob(
      exportSheetsToDXF(nesting),
      'planocorte-planchas-cnc.dxf',
      'application/dxf;charset=utf-8'
    );
  };

  return (
    <div className="panel-section print-area">
      <div className="card-header between">
        <div className="title-with-badge">
          <h2 className="panel-title">3. Inventario de Cortes</h2>
          <span className={`engine-badge ${optRun.engine === 'rust-wasm' ? 'wasm' : ''}`}>
            <Zap size={11} />
            {optRun.engine === 'rust-wasm'
              ? optRun.worker
                ? 'WASM Worker'
                : 'Rust/WASM'
              : 'JS'}{' '}
            · {optRun.elapsedMs.toFixed(1)}ms
          </span>
        </div>
        <div className="row-actions no-print">
          <button type="button" className="chip-btn" onClick={handleCopyWhatsApp} title="Copiar lista para WhatsApp">
            {copiedMsg ? <Check size={14} /> : <Copy size={14} />} {copiedMsg ? 'Copiado' : 'Lista'}
          </button>
          <button type="button" className="chip-btn" onClick={handleDownloadCSV}>
            <Download size={14} /> CSV
          </button>
          <button type="button" className="chip-btn" onClick={handleDownloadDXF}>
            <FileCode size={14} /> DXF
          </button>
          <button type="button" className="chip-btn" onClick={() => window.print()}>
            <Printer size={14} /> PDF
          </button>
        </div>
      </div>

      <div className="stats-grid">
        <div className="stat-card">
          <span className="stat-label">Piezas / Tapacanto</span>
          <strong className="stat-value">
            {totalUnits} · {edgeBanding.totalMeters.toFixed(1)} m
          </strong>
        </div>
        <div className="stat-card">
          <span className="stat-label">Superficie neta</span>
          <strong className="stat-value">{nesting.totalPieceAreaM2.toFixed(2)} m²</strong>
        </div>
        <div className="stat-card">
          <span className="stat-label">Planchas</span>
          <strong className="stat-value">
            {nesting.totalSheets}
            {estimatedCost > 0 ? ` (${currencySymbol}${estimatedCost.toLocaleString()})` : ''}
          </strong>
        </div>
        <div className="stat-card">
          <span className="stat-label">Aprovechamiento</span>
          <strong className="stat-value">{nesting.utilizationPct}%</strong>
        </div>
      </div>

      <div className="card no-print">
        <div className="card-header between">
          <strong>Configuración del optimizador</strong>
          <button
            type="button"
            className="banner-btn primary"
            onClick={handleDeepOptimize}
            disabled={optimizing}
          >
            <Zap size={13} /> {optimizing ? 'Optimizando...' : 'Deep Optimize 2000×'}
          </button>
        </div>
        {deepNote && <p className="info-note">{deepNote}</p>}

        <div className="preset-row">
          <button
            type="button"
            className={`chip-btn ${optimizerAlgorithm === 'maxrects' ? 'active-chip' : ''}`}
            onClick={() => onChangeAlgorithm('maxrects')}
          >
            MaxRects (Rust/WASM)
          </button>
          <button
            type="button"
            className={`chip-btn ${optimizerAlgorithm === 'guillotine' ? 'active-chip' : ''}`}
            onClick={() => onChangeAlgorithm('guillotine')}
          >
            Guillotine (Rust/WASM)
          </button>
        </div>

        <label className="field">
          <span>Tamaño de plancha</span>
          <select value={activeSheetId} onChange={(e) => onChangeActiveSheetId(e.target.value)}>
            {STANDARD_SHEETS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
            <option value="custom">Personalizada...</option>
          </select>
        </label>

        {activeSheetId === 'custom' && (
          <div className="grid-3">
            <label className="field">
              <span>Largo (mm)</span>
              <input
                type="number"
                min={300}
                value={customSheet.widthMm}
                onChange={(e) =>
                  onChangeCustomSheet({
                    ...customSheet,
                    widthMm: Math.max(300, Number(e.target.value) || 2440),
                  })
                }
              />
            </label>
            <label className="field">
              <span>Ancho (mm)</span>
              <input
                type="number"
                min={300}
                value={customSheet.heightMm}
                onChange={(e) =>
                  onChangeCustomSheet({
                    ...customSheet,
                    heightMm: Math.max(300, Number(e.target.value) || 1220),
                  })
                }
              />
            </label>
            <label className="field">
              <span>Sierra / kerf</span>
              <input
                type="number"
                min={0}
                max={15}
                value={customSheet.kerfMm}
                onChange={(e) =>
                  onChangeCustomSheet({
                    ...customSheet,
                    kerfMm: Math.max(0, Number(e.target.value) || 0),
                  })
                }
              />
            </label>
          </div>
        )}

        <div className="grid-2">
          <label className="field">
            <span>Refilado perimetral (mm)</span>
            <input
              type="number"
              min={0}
              max={40}
              step={1}
              value={trimMm}
              onChange={(e) => onChangeTrimMm(Math.max(0, Number(e.target.value) || 0))}
            />
          </label>
          <label className="field">
            <span>Precio/plancha ({currencySymbol}, opc.)</span>
            <input
              type="number"
              min={0}
              step={1000}
              value={sheetPrice || ''}
              placeholder="Ej: 35000"
              onChange={(e) => onChangeSheetPrice(Math.max(0, Number(e.target.value) || 0))}
            />
          </label>
        </div>

        <div className="toggle-row">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={allowRotation}
              onChange={(e) => onChangeAllowRotation(e.target.checked)}
            />
            <span>Permitir rotar piezas 90°</span>
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={respectGrain}
              onChange={(e) => onChangeRespectGrain(e.target.checked)}
            />
            <span>Respetar dirección de veta de madera</span>
          </label>
        </div>
      </div>

      {/* Comparador automático de planchas */}
      {sheetComparison.length > 0 && pieces.length > 0 && (
        <div className="card no-print">
          <strong>Comparador automático de formatos</strong>
          <div className="compare-list">
            {sheetComparison.map((row) => (
              <div
                key={row.sheet.id}
                className={`compare-row ${row.isRecommended ? 'recommended' : ''}`}
              >
                <div>
                  <div className="piece-name">
                    {row.sheet.widthMm}×{row.sheet.heightMm} mm{' '}
                    {row.isRecommended && <span className="pill-rec">Recomendada</span>}
                  </div>
                  <div className="piece-meta">
                    {row.totalSheets} plancha(s) · {row.utilizationPct}% uso · {row.wastePct}%
                    merma
                    {row.estimatedCost > 0
                      ? ` · ${currencySymbol}${row.estimatedCost.toLocaleString()}`
                      : ''}
                    {row.oversizedCount > 0 ? ` · ${row.oversizedCount} exceden` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  className={`chip-btn ${activeSheetId === row.sheet.id ? 'active-chip' : ''}`}
                  onClick={() => onChangeActiveSheetId(row.sheet.id)}
                >
                  {activeSheetId === row.sheet.id ? 'Activa' : 'Usar'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {nesting.oversizedPieces.length > 0 && (
        <div className="warning-box">
          <AlertTriangle size={16} />
          <div>
            <strong>{nesting.oversizedPieces.length} pieza(s) exceden la plancha</strong>
            <div className="muted-text">
              {nesting.oversizedPieces
                .map((p) => `${p.label} (${p.lengthMm}×${p.widthMm} mm)`)
                .join(', ')}
            </div>
          </div>
        </div>
      )}

      <div className="card">
        <strong>Lista de despiece (en mm)</strong>
        <div className="table-wrap">
          <table className="cut-table">
            <thead>
              <tr>
                <th className="no-print">✓</th>
                <th>Pieza</th>
                <th>Material</th>
                <th>Largo×Ancho</th>
                <th>Cant.</th>
                <th>m²</th>
              </tr>
            </thead>
            <tbody>
              {aggregated.map((item) => {
                const done = Boolean(cutDoneMap[item.key]);
                return (
                  <tr key={item.key} className={done ? 'row-done' : ''}>
                    <td className="no-print">
                      <input
                        type="checkbox"
                        checked={done}
                        onChange={() => onToggleCutDone(item.key)}
                        aria-label={`Marcar ${item.label} como cortada`}
                      />
                    </td>
                    <td>
                      <div className="piece-name">
                        {item.label} {item.grainLocked ? '↔' : ''}
                      </div>
                      <div className="piece-meta">
                        {item.modelNames.join(', ')}
                        {item.edgeBanding ? ` · Canto: ${item.edgeBanding}` : ''}
                      </div>
                    </td>
                    <td>
                      {item.material}
                      <div className="piece-meta">{item.thicknessMm} mm</div>
                    </td>
                    <td className="mono">
                      {item.lengthMm} × {item.widthMm}
                    </td>
                    <td className="center bold">{item.quantity}</td>
                    <td className="mono">{item.areaM2.toFixed(2)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Herrajes estimados */}
      {hardware.length > 0 && (
        <div className="card">
          <div className="card-header between">
            <div className="card-header">
              <Wrench size={16} className="accent-amber" />
              <strong>Herrajes e insumos estimados</strong>
            </div>
            <button
              type="button"
              className="chip-btn no-print"
              onClick={handleDownloadHardwareCSV}
            >
              <Download size={13} /> CSV
            </button>
          </div>
          <div className="table-wrap">
            <table className="cut-table">
              <thead>
                <tr>
                  <th>Insumo</th>
                  <th>Cant.</th>
                  <th>Notas</th>
                </tr>
              </thead>
              <tbody>
                {hardware.map((h) => (
                  <tr key={h.id}>
                    <td>
                      <div className="piece-name">{h.name}</div>
                    </td>
                    <td className="mono bold">
                      {h.quantity} {h.unit}
                    </td>
                    <td className="piece-meta">{h.notes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Guía paso a paso de armado */}
      {assemblyGuide.length > 0 && (
        <div className="card">
          <button
            type="button"
            className="guide-toggle-btn"
            onClick={() => setShowGuide((v) => !v)}
          >
            <span className="card-header">
              <BookOpen size={16} className="accent-sky" />
              <strong>Guía paso a paso de armado ({assemblyGuide.length})</strong>
            </span>
            <span className="muted-text">{showGuide ? 'Ocultar' : 'Ver'}</span>
          </button>
          {showGuide && (
            <div className="assembly-sections">
              {assemblyGuide.map((sec) => (
                <div key={sec.modelId} className="assembly-block">
                  <strong>{sec.modelName}</strong>
                  <ol className="guide-list">
                    {sec.steps.map((step, i) => (
                      <li key={i}>{step}</li>
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="card">
        <strong>Diagrama optimizado de cortes ({nesting.algorithm ?? optimizerAlgorithm})</strong>
        <p className="muted-text">
          Desperdicio: {nesting.wastePct}% · Retazos aprovechables:{' '}
          {(nesting.totalOffcutAreaM2 ?? 0).toFixed(2)} m² · Sierra: {activeSheet.kerfMm} mm
          {trimMm > 0 ? ` · Refilado: ${trimMm} mm` : ''}
        </p>

        {selectedPlacement && (
          <div className="info-note">
            <strong>
              {selectedPlacement.cutCode ? `[${selectedPlacement.cutCode}] ` : ''}
              {selectedPlacement.label}
            </strong>{' '}
            — {selectedPlacement.modelName} ·{' '}
            <span className="mono">
              {selectedPlacement.w}×{selectedPlacement.h} mm
            </span>{' '}
            {selectedPlacement.rotated ? '· Rotada 90°' : ''}
            {selectedPlacement.grainLocked ? ' · ↔ Veta fija' : ''}
            {selectedPlacement.edgeBanding ? ` · Canto: ${selectedPlacement.edgeBanding}` : ''}
          </div>
        )}

        <div className="sheets-stack">
          {nesting.sheets.map((s) => (
            <div key={`${s.material}-${s.thicknessMm}-${s.index}`} className="sheet-block">
              <div className="sheet-header">
                <span>
                  Plancha #{s.index} — <strong>{s.material}</strong> ({s.thicknessMm} mm)
                </span>
                <div className="row-actions">
                  <span className="pill">{s.utilizationPct}% usado</span>
                  <button
                    type="button"
                    className="chip-btn no-print"
                    onClick={() =>
                      downloadBlob(
                        exportSheetToSVG(s),
                        `planocorte-plancha-${s.index}.svg`,
                        'image/svg+xml;charset=utf-8'
                      )
                    }
                  >
                    SVG
                  </button>
                </div>
              </div>
              <svg
                viewBox={`0 0 ${s.widthMm} ${s.heightMm}`}
                className="sheet-svg"
                role="img"
                aria-label={`Diagrama de corte plancha ${s.index}`}
              >
                <rect
                  x={0}
                  y={0}
                  width={s.widthMm}
                  height={s.heightMm}
                  fill="#1e293b"
                  stroke="#64748b"
                  strokeWidth={8}
                />
                {(s.offcuts ?? []).map((o, idx) => (
                  <g key={`off-${idx}`}>
                    <rect
                      x={o.x}
                      y={o.y}
                      width={o.w}
                      height={o.h}
                      fill="#052e16"
                      fillOpacity={0.35}
                      stroke="#22c55e"
                      strokeWidth={5}
                      strokeDasharray="24 16"
                    />
                    {o.w >= 380 && o.h >= 240 && (
                      <text
                        x={o.x + o.w / 2}
                        y={o.y + o.h / 2}
                        fontSize={Math.max(36, Math.min(60, Math.min(o.w, o.h) * 0.14))}
                        fill="#86efac"
                        textAnchor="middle"
                        dominantBaseline="central"
                      >
                        Retazo {o.w}×{o.h}
                      </text>
                    )}
                  </g>
                ))}
                {s.placements.map((p, idx) => {
                  const fontSize = Math.max(32, Math.min(76, Math.min(p.w, p.h) * 0.19));
                  const isSel =
                    selectedPlacement?.pieceId === p.pieceId &&
                    selectedPlacement?.x === p.x &&
                    selectedPlacement?.y === p.y;
                  return (
                    <g
                      key={`${p.pieceId}-${idx}`}
                      className="sheet-piece"
                      onClick={() => setSelectedPlacement(p)}
                    >
                      <rect
                        x={p.x}
                        y={p.y}
                        width={p.w}
                        height={p.h}
                        fill={p.color}
                        fillOpacity={isSel ? 1 : 0.85}
                        stroke={isSel ? '#38bdf8' : '#0f172a'}
                        strokeWidth={isSel ? 14 : 6}
                      />
                      {p.edgeBanding &&
                        (() => {
                          const code = p.edgeBanding.trim().toUpperCase();
                          const longEdges = code === '4L' || code === '2L+2A' || code === '2L' ? 2 : code === '1L' || code === '1L+1A' ? 1 : 0;
                          const shortEdges = code === '4L' || code === '2L+2A' || code === '2A' ? 2 : code === '1A' || code === '1L+1A' ? 1 : 0;
                          const topBottomCount = p.rotated ? shortEdges : longEdges;
                          const leftRightCount = p.rotated ? longEdges : shortEdges;
                          const inset = 8;
                          return (
                            <>
                              {topBottomCount >= 1 && (
                                <line x1={p.x + inset} y1={p.y + inset} x2={p.x + p.w - inset} y2={p.y + inset} stroke="#f59e0b" strokeWidth={10} />
                              )}
                              {topBottomCount >= 2 && (
                                <line x1={p.x + inset} y1={p.y + p.h - inset} x2={p.x + p.w - inset} y2={p.y + p.h - inset} stroke="#f59e0b" strokeWidth={10} />
                              )}
                              {leftRightCount >= 1 && (
                                <line x1={p.x + inset} y1={p.y + inset} x2={p.x + inset} y2={p.y + p.h - inset} stroke="#f59e0b" strokeWidth={10} />
                              )}
                              {leftRightCount >= 2 && (
                                <line x1={p.x + p.w - inset} y1={p.y + inset} x2={p.x + p.w - inset} y2={p.y + p.h - inset} stroke="#f59e0b" strokeWidth={10} />
                              )}
                            </>
                          );
                        })()}
                      {p.grainLocked && p.w > 120 && p.h > 80 && (
                        <text
                          x={p.x + 22}
                          y={p.y + 42}
                          fontSize={36}
                          fill="#0f172a"
                          fontWeight="700"
                        >
                          {p.rotated ? '↕' : '↔'}
                        </text>
                      )}
                      {p.w > 160 && p.h > 110 && (
                        <text
                          x={p.x + p.w / 2}
                          y={p.y + p.h / 2}
                          fontSize={fontSize}
                          fill="#0f172a"
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontWeight="700"
                        >
                          {p.cutCode ? `${p.cutCode} ` : ''}
                          {p.w}×{p.h}
                        </text>
                      )}
                    </g>
                  );
                })}
                {(s.cutLines ?? []).map((cl, idx) => (
                  <line
                    key={`cl-${idx}`}
                    x1={cl.x1}
                    y1={cl.y1}
                    x2={cl.x2}
                    y2={cl.y2}
                    stroke="#f8fafc"
                    strokeOpacity={0.35}
                    strokeWidth={3}
                    strokeDasharray="16 12"
                    pointerEvents="none"
                  />
                ))}
              </svg>
              {s.offcuts && s.offcuts.length > 0 && (
                <div className="muted-text">
                  Retazos: {s.offcuts.map((o) => `${o.w}×${o.h}mm`).join(' · ')}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
