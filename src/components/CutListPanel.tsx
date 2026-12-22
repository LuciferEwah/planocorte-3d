import { useMemo } from 'react';
import { AlertTriangle, Download, Printer } from 'lucide-react';
import { downloadBlob, exportCutListToCSV } from '../core/exporters';
import { aggregateCutList, generateAllPieces } from '../core/modelGenerator';
import { optimizeSheetCuts } from '../core/sheetOptimizer';
import {
  STANDARD_SHEETS,
  type CustomModel,
  type SheetSpec,
} from '../core/types';

interface CutListPanelProps {
  models: CustomModel[];
  activeSheetId: string;
  customSheet: SheetSpec;
  allowRotation: boolean;
  cutDoneMap: Record<string, boolean>;
  onChangeActiveSheetId: (id: string) => void;
  onChangeCustomSheet: (sheet: SheetSpec) => void;
  onChangeAllowRotation: (allow: boolean) => void;
  onToggleCutDone: (key: string) => void;
}

export function CutListPanel({
  models,
  activeSheetId,
  customSheet,
  allowRotation,
  cutDoneMap,
  onChangeActiveSheetId,
  onChangeCustomSheet,
  onChangeAllowRotation,
  onToggleCutDone,
}: CutListPanelProps) {
  const activeSheet = useMemo(() => {
    if (activeSheetId === 'custom') return customSheet;
    return STANDARD_SHEETS.find((s) => s.id === activeSheetId) ?? STANDARD_SHEETS[0];
  }, [activeSheetId, customSheet]);

  const pieces = useMemo(() => generateAllPieces(models), [models]);
  const aggregated = useMemo(() => aggregateCutList(pieces), [pieces]);
  const nesting = useMemo(
    () => optimizeSheetCuts(pieces, activeSheet, allowRotation),
    [pieces, activeSheet, allowRotation]
  );

  const totalUnits = aggregated.reduce((acc, item) => acc + item.quantity, 0);

  const handleDownloadCSV = () => {
    const csv = exportCutListToCSV(pieces);
    downloadBlob(csv, 'planocorte-inventario.csv', 'text/csv;charset=utf-8');
  };

  return (
    <div className="panel-section print-area">
      <div className="card-header between">
        <h2 className="panel-title">3. Inventario de Cortes</h2>
        <div className="row-actions no-print">
          <button type="button" className="chip-btn" onClick={handleDownloadCSV}>
            <Download size={14} /> CSV
          </button>
          <button type="button" className="chip-btn" onClick={() => window.print()}>
            <Printer size={14} /> Imprimir
          </button>
        </div>
      </div>

      <div className="stats-grid">
        <div className="stat-card">
          <span className="stat-label">Piezas totales</span>
          <strong className="stat-value">{totalUnits}</strong>
        </div>
        <div className="stat-card">
          <span className="stat-label">Superficie neta</span>
          <strong className="stat-value">{nesting.totalPieceAreaM2.toFixed(2)} m²</strong>
        </div>
        <div className="stat-card">
          <span className="stat-label">Planchas</span>
          <strong className="stat-value">{nesting.totalSheets}</strong>
        </div>
        <div className="stat-card">
          <span className="stat-label">Aprovechamiento</span>
          <strong className="stat-value">{nesting.utilizationPct}%</strong>
        </div>
      </div>

      <div className="card no-print">
        <strong>Configuración de plancha</strong>
        <label className="field">
          <span>Tamaño de plancha</span>
          <select
            value={activeSheetId}
            onChange={(e) => onChangeActiveSheetId(e.target.value)}
          >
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

        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={allowRotation}
            onChange={(e) => onChangeAllowRotation(e.target.checked)}
          />
          <span>Permitir rotar piezas 90° (sin veta)</span>
        </label>
      </div>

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
                      <div className="piece-name">{item.label}</div>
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

      <div className="card">
        <strong>Diagrama optimizado de cortes por plancha</strong>
        <p className="muted-text">
          Desperdicio estimado: {nesting.wastePct}% (corte/sierra: {activeSheet.kerfMm} mm)
        </p>

        <div className="sheets-stack">
          {nesting.sheets.map((s) => (
            <div key={`${s.material}-${s.thicknessMm}-${s.index}`} className="sheet-block">
              <div className="sheet-header">
                <span>
                  Plancha #{s.index} — <strong>{s.material}</strong> ({s.thicknessMm} mm)
                </span>
                <span className="pill">{s.utilizationPct}% usado</span>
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
                {s.placements.map((p, idx) => {
                  const fontSize = Math.max(36, Math.min(82, Math.min(p.w, p.h) * 0.2));
                  return (
                    <g key={`${p.pieceId}-${idx}`}>
                      <rect
                        x={p.x}
                        y={p.y}
                        width={p.w}
                        height={p.h}
                        fill={p.color}
                        fillOpacity={0.82}
                        stroke="#0f172a"
                        strokeWidth={6}
                      />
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
                          {p.w}×{p.h}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
