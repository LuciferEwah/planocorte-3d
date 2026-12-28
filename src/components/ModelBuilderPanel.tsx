import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Anchor, Copy, Maximize2, Plus, RotateCw, Scale, Trash2 } from 'lucide-react';
import { Floorplan2DEditor } from './Floorplan2DEditor';
import { checkModelRoomWarnings, generateModelPieces } from '../core/modelGenerator';
import { analyzeModelPhysics, WALL_SUBSTRATES, WALL_SUBSTRATE_ORDER } from '../core/physicsEngine';
import {
  clampModelPositionToRoom,
  computeModelClearances,
  computeRoomFreeSpaceZones,
  formatDetailInput,
  formatDetailLength,
  getRoomBounds,
  parseDetailInputToMm,
  type DetailMeasureUnit,
  type FreeSpaceZone,
  type MeasureUnit,
} from '../core/roomBounds';
import {
  ALL_MODEL_TYPES,
  createModelPreset,
  MATERIAL_PRESETS,
  MODEL_TYPE_META,
  type CustomModel,
  type GrainDirection,
  type ModelPresetType,
  type MountMode,
  type Point2D,
  type RoomConfig,
  type ScanTransform,
  type WallSubstrateType,
} from '../core/types';

interface ModelBuilderPanelProps {
  room: RoomConfig;
  models: CustomModel[];
  selectedModelId: string | null;
  scanFootprint2D?: Point2D[];
  scanTransform?: ScanTransform;
  measureUnit?: MeasureUnit;
  onChangeMeasureUnit?: (unit: MeasureUnit) => void;
  onSelectModel: (id: string | null) => void;
  onAddModel: (model: CustomModel) => void;
  onUpdateModel: (model: CustomModel) => void;
  onDeleteModel: (id: string) => void;
}

function UnitDimensionInput({
  valueMm,
  unit,
  minMm,
  maxMm,
  stepMm = 10,
  onCommitMm,
  ariaLabel,
}: {
  valueMm: number;
  unit: DetailMeasureUnit;
  minMm: number;
  maxMm: number;
  stepMm?: number;
  onCommitMm: (mm: number) => void;
  ariaLabel?: string;
}) {
  const [draft, setDraft] = useState(() => formatDetailInput(valueMm, unit));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(formatDetailInput(valueMm, unit));
  }, [valueMm, unit, focused]);

  const commit = (raw: string) => {
    const parsed = parseDetailInputToMm(raw, unit, minMm, maxMm);
    if (parsed !== null) {
      onCommitMm(parsed);
      setDraft(formatDetailInput(parsed, unit));
    } else {
      setDraft(formatDetailInput(valueMm, unit));
    }
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={ariaLabel}
      value={draft}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setFocused(false);
        commit(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const delta = e.key === 'ArrowUp' ? stepMm : -stepMm;
          const next = Math.max(minMm, Math.min(maxMm, Math.round(valueMm + delta)));
          onCommitMm(next);
          setDraft(formatDetailInput(next, unit));
        }
      }}
    />
  );
}

export function ModelBuilderPanel({
  room,
  models,
  selectedModelId,
  scanFootprint2D = [],
  scanTransform,
  measureUnit,
  onChangeMeasureUnit,
  onSelectModel,
  onAddModel,
  onUpdateModel,
  onDeleteModel,
}: ModelBuilderPanelProps) {
  const [useMmOverride, setUseMmOverride] = useState(false);
  const [spaceOverlayMode, setSpaceOverlayMode] = useState<'zones' | 'total'>('zones');
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const detailUnit: DetailMeasureUnit = useMmOverride ? 'mm' : (measureUnit ?? 'cm');

  const handleSetDetailUnit = (next: DetailMeasureUnit) => {
    if (next === 'mm') {
      setUseMmOverride(true);
    } else {
      setUseMmOverride(false);
      onChangeMeasureUnit?.(next);
    }
  };

  const selected = models.find((m) => m.id === selectedModelId) ?? models[0] ?? null;
  const warnings = useMemo(() => checkModelRoomWarnings(room, models), [room, models]);
  const warningModelIds = useMemo(() => new Set(warnings.map((w) => w.modelId)), [warnings]);
  const freeSpace = useMemo(() => computeRoomFreeSpaceZones(room, models), [room, models]);
  const selectedClearances = useMemo(
    () => (selected ? computeModelClearances(room, models, selected.id) : null),
    [room, models, selected]
  );
  const selectedZone: FreeSpaceZone | null = useMemo(
    () => (selectedZoneId ? freeSpace.zones.find((z) => z.id === selectedZoneId) ?? null : null),
    [freeSpace.zones, selectedZoneId]
  );
  const pieceCountById = useMemo(
    () => new Map(models.map((m) => [m.id, generateModelPieces(m).length])),
    [models]
  );
  const physics = useMemo(() => (selected ? analyzeModelPhysics(selected) : null), [selected]);

  const roomBounds = useMemo(() => getRoomBounds(room), [room]);
  const clampModel = (model: CustomModel, anchor?: Point2D): CustomModel => {
    const res = clampModelPositionToRoom(
      room.vertices,
      model,
      model.posXMm,
      model.posZMm,
      anchor
    );
    if (!res.clamped && res.posXMm === model.posXMm && res.posZMm === model.posZMm) return model;
    return { ...model, posXMm: res.posXMm, posZMm: res.posZMm };
  };

  const selectedBoundsExtents = useMemo(() => {
    if (!selected) return null;
    const rad = (-selected.rotationDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const halfW = Math.round(selected.widthMm * 0.5 * cos + selected.depthMm * 0.5 * sin);
    const halfD = Math.round(selected.widthMm * 0.5 * sin + selected.depthMm * 0.5 * cos);
    return {
      minX: Math.round(roomBounds.minX + halfW),
      maxX: Math.round(roomBounds.maxX - halfW),
      minZ: Math.round(roomBounds.minY + halfD),
      maxZ: Math.round(roomBounds.maxY - halfD),
    };
  }, [selected, roomBounds]);

  const updateField = <K extends keyof CustomModel>(field: K, value: CustomModel[K]) => {
    if (!selected) return;
    const next: CustomModel = { ...selected, [field]: value };
    if (field === 'widthMm' || field === 'depthMm' || field === 'rotationDeg') {
      onUpdateModel(clampModel(next, { x: selected.posXMm, y: selected.posZMm }));
      return;
    }
    if (field === 'posXMm' || field === 'posZMm') {
      const prevVal = Number(selected[field]);
      const nextVal = Number(value);
      if (Number.isFinite(prevVal) && Number.isFinite(nextVal) && Math.abs(nextVal - prevVal) <= 100) {
        onUpdateModel(clampModel(next, { x: selected.posXMm, y: selected.posZMm }));
        return;
      }
    }
    onUpdateModel(next);
  };

  const duplicateSelected = () => {
    if (!selected) return;
    const offsetX = selected.posXMm + 400 + selected.widthMm * 0.5 <= roomBounds.maxX ? 400 : -400;
    const copy: CustomModel = clampModel({
      ...selected,
      id: `${selected.type}-${Date.now()}`,
      name: `${selected.name} (copia)`,
      posXMm: selected.posXMm + offsetX,
    });
    onAddModel(copy);
  };

  const handleMoveModel = (id: string, posXMm: number, posZMm: number) => {
    const target = models.find((m) => m.id === id);
    if (!target) return;
    onUpdateModel(
      clampModel({ ...target, posXMm, posZMm }, { x: target.posXMm, y: target.posZMm })
    );
  };

  const handleRotateModel90 = (id: string) => {
    const target = models.find((m) => m.id === id);
    if (!target) return;
    onUpdateModel(clampModel({ ...target, rotationDeg: (target.rotationDeg + 90) % 360 }));
  };

  const supportsDrawers =
    selected &&
    (selected.type === 'cajonera' ||
      selected.type === 'mueble_base' ||
      selected.type === 'closet_corredero' ||
      selected.type === 'rack_tv');

  const supportsDoors =
    selected &&
    (selected.type === 'mueble_base' ||
      selected.type === 'closet' ||
      selected.type === 'closet_corredero' ||
      selected.type === 'mueble_aereo' ||
      selected.type === 'rack_tv');

  const supportsDividers =
    selected &&
    (selected.type === 'estanteria' ||
      selected.type === 'closet' ||
      selected.type === 'closet_corredero' ||
      selected.type === 'mueble_aereo' ||
      selected.type === 'rack_tv');

  return (
    <div className="panel-section">
      <h2 className="panel-title">2. Modelo a Medida</h2>
      <p className="panel-desc">
        9 módulos paramétricos con holguras reales de carpintería. Cada cambio actualiza 3D,
        despiece y herrajes al instante.
      </p>

      <div className="card">
        <strong>Agregar nuevo modelo</strong>
        <div className="preset-grid">
          {ALL_MODEL_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              className="chip-btn"
              title={MODEL_TYPE_META[type].description}
              onClick={() => {
                const preset = createModelPreset(type);
                onAddModel(
                  clampModel({
                    ...preset,
                    posXMm: Math.round(roomBounds.centerX),
                    posZMm: Math.round(roomBounds.centerY),
                  })
                );
              }}
            >
              <Plus size={13} /> {MODEL_TYPE_META[type].label}
            </button>
          ))}
        </div>
      </div>

      {warnings.length > 0 && (
        <div className="warning-box">
          <AlertTriangle size={16} />
          <div>
            <strong>{warnings.length} alerta(s) de espacio / altura</strong>
            {warnings.slice(0, 4).map((w, idx) => (
              <div key={idx} className="muted-text">
                {w.modelName}: {w.message}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header between">
          <strong>Distribución en planta</strong>
          <div className="unit-toggle" role="group" aria-label="Vista de espacio libre">
            <button
              type="button"
              className={`unit-toggle-btn ${spaceOverlayMode === 'zones' ? 'active' : ''}`}
              onClick={() => setSpaceOverlayMode('zones')}
            >
              Subdividir zonas
            </button>
            <button
              type="button"
              className={`unit-toggle-btn ${spaceOverlayMode === 'total' ? 'active' : ''}`}
              onClick={() => {
                setSpaceOverlayMode('total');
                setSelectedZoneId(null);
              }}
            >
              Zona total
            </button>
          </div>
        </div>

        <div className="space-stats-bar">
          <span>
            <strong>Total:</strong> {freeSpace.roomAreaM2.toFixed(2).replace('.', ',')} m²
          </span>
          <span>
            <strong>Muebles:</strong> {freeSpace.occupiedAreaM2.toFixed(2).replace('.', ',')} m²
          </span>
          <span>
            <strong>Libre:</strong> {freeSpace.freeAreaM2.toFixed(2).replace('.', ',')} m² ({freeSpace.freePct}%)
          </span>
        </div>

        {selected && selectedClearances && (
          <div className="clearance-chips-row">
            <span className={`clearance-chip ${selectedClearances.left.distanceMm < 600 ? 'tight' : ''}`}>
              ← {formatDetailLength(selectedClearances.left.distanceMm, detailUnit)}
            </span>
            <span className={`clearance-chip ${selectedClearances.right.distanceMm < 600 ? 'tight' : ''}`}>
              → {formatDetailLength(selectedClearances.right.distanceMm, detailUnit)}
            </span>
            <span className={`clearance-chip ${selectedClearances.top.distanceMm < 600 ? 'tight' : ''}`}>
              ↑ {formatDetailLength(selectedClearances.top.distanceMm, detailUnit)}
            </span>
            <span className={`clearance-chip ${selectedClearances.bottom.distanceMm < 600 ? 'tight' : ''}`}>
              ↓ {formatDetailLength(selectedClearances.bottom.distanceMm, detailUnit)}
            </span>
            <span className="clearance-chip">
              Cielo: {formatDetailLength(selectedClearances.ceilingGapMm, detailUnit)}
            </span>
            {(selectedClearances.left.distanceMm + selectedClearances.right.distanceMm >= 50 ||
              selectedClearances.top.distanceMm + selectedClearances.bottom.distanceMm >= 50) && (
              <button
                type="button"
                className="chip-btn"
                onClick={() => {
                  const rot = ((selected.rotationDeg % 180) + 180) % 180;
                  const isRot90 = Math.abs(rot - 90) <= 25;
                  if (!isRot90) {
                    const addX = selectedClearances.left.distanceMm + selectedClearances.right.distanceMm;
                    if (addX < 20) return;
                    const newW = Math.min(5000, selected.widthMm + addX);
                    const shiftX = (selectedClearances.right.distanceMm - selectedClearances.left.distanceMm) * 0.5;
                    onUpdateModel(clampModel({ ...selected, widthMm: newW, posXMm: Math.round(selected.posXMm + shiftX) }));
                  } else {
                    const addZ = selectedClearances.top.distanceMm + selectedClearances.bottom.distanceMm;
                    if (addZ < 20) return;
                    const newW = Math.min(5000, selected.widthMm + addZ);
                    const shiftZ = (selectedClearances.bottom.distanceMm - selectedClearances.top.distanceMm) * 0.5;
                    onUpdateModel(clampModel({ ...selected, widthMm: newW, posZMm: Math.round(selected.posZMm + shiftZ) }));
                  }
                }}
              >
                <Maximize2 size={12} /> Llenar ancho libre
              </button>
            )}
          </div>
        )}

        <Floorplan2DEditor
          mode="models"
          room={room}
          models={models}
          selectedModelId={selected?.id ?? null}
          warningModelIds={warningModelIds}
          scanFootprint2D={scanFootprint2D}
          scanTransform={scanTransform}
          spaceOverlayMode={spaceOverlayMode}
          selectedZoneId={selectedZoneId}
          onSelectZone={(z) => setSelectedZoneId(z?.id ?? null)}
          detailUnit={detailUnit}
          onSelectModel={onSelectModel}
          onMoveModel={handleMoveModel}
          onRotateModel90={handleRotateModel90}
        />

        {selected && selectedZone && (
          <div className="zone-action-bar">
            <span>
              <strong>Zona libre:</strong> {formatDetailLength(selectedZone.widthMm, detailUnit)} ×{' '}
              {formatDetailLength(selectedZone.depthMm, detailUnit)} ({selectedZone.areaM2.toFixed(2).replace('.', ',')} m²)
            </span>
            <div className="row-actions">
              <button
                type="button"
                className="btn-secondary compact"
                onClick={() => {
                  onUpdateModel(
                    clampModel({
                      ...selected,
                      posXMm: selectedZone.centerXMm,
                      posZMm: selectedZone.centerZMm,
                    })
                  );
                }}
              >
                Mover aquí
              </button>
              <button
                type="button"
                className="btn-primary compact"
                onClick={() => {
                  const rot = ((selected.rotationDeg % 180) + 180) % 180;
                  const isRot90 = Math.abs(rot - 90) <= 25;
                  const nextW = Math.max(200, Math.min(5000, isRot90 ? selectedZone.depthMm : selectedZone.widthMm));
                  const nextD = Math.max(60, Math.min(2000, isRot90 ? selectedZone.widthMm : selectedZone.depthMm));
                  onUpdateModel(
                    clampModel({
                      ...selected,
                      widthMm: nextW,
                      depthMm: nextD,
                      posXMm: selectedZone.centerXMm,
                      posZMm: selectedZone.centerZMm,
                    })
                  );
                  setSelectedZoneId(null);
                }}
              >
                Ajustar a zona
              </button>
            </div>
          </div>
        )}
      </div>

      {models.length > 0 && (
        <div className="card">
          <strong>Modelos en el espacio ({models.length})</strong>
          <div className="model-list">
            {models.map((m) => {
              const count = pieceCountById.get(m.id) ?? 0;
              const isSelected = selected?.id === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`model-item ${isSelected ? 'active' : ''}`}
                  onClick={() => onSelectModel(m.id)}
                >
                  <div>
                    <div className="model-item-title">
                      {m.name} {warningModelIds.has(m.id) ? '⚠' : ''}
                    </div>
                    <div className="model-item-sub">
                      {MODEL_TYPE_META[m.type].label} · {formatDetailLength(m.widthMm, detailUnit)} ×{' '}
                      {formatDetailLength(m.heightMm, detailUnit)} × {formatDetailLength(m.depthMm, detailUnit)} ·{' '}
                      {count} piezas
                    </div>
                  </div>
                  <span
                    className="color-dot"
                    style={{ backgroundColor: m.color }}
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {selected && (
        <div className="card">
          <div className="card-header between">
            <strong>Editando: {selected.name}</strong>
            <div className="row-actions">
              <div className="unit-toggle" role="group" aria-label="Unidad del mueble">
                {(['cm', 'm', 'mm'] as const).map((u) => (
                  <button
                    key={u}
                    type="button"
                    className={`unit-toggle-btn ${detailUnit === u ? 'active' : ''}`}
                    onClick={() => handleSetDetailUnit(u)}
                  >
                    {u}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="icon-subtle-btn"
                onClick={() => handleRotateModel90(selected.id)}
                title="Rotar 90°"
              >
                <RotateCw size={15} />
              </button>
              <button
                type="button"
                className="icon-subtle-btn"
                onClick={duplicateSelected}
                title="Duplicar modelo"
              >
                <Copy size={15} />
              </button>
              <button
                type="button"
                className="icon-danger-btn"
                onClick={() => onDeleteModel(selected.id)}
                title="Eliminar modelo"
              >
                <Trash2 size={15} />
              </button>
            </div>
          </div>

          <label className="field">
            <span>Nombre</span>
            <input
              type="text"
              value={selected.name}
              onChange={(e) => updateField('name', e.target.value)}
            />
          </label>

          <div className="grid-2">
            <label className="field">
              <span>Tipo</span>
              <select
                value={selected.type}
                onChange={(e) => updateField('type', e.target.value as ModelPresetType)}
              >
                {ALL_MODEL_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {MODEL_TYPE_META[t].label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Veta del tablero</span>
              <select
                value={selected.grainDirection ?? 'none'}
                onChange={(e) => updateField('grainDirection', e.target.value as GrainDirection)}
              >
                <option value="none">Sin veta (rotación libre)</option>
                <option value="length">A lo largo (bloquea giro)</option>
                <option value="width">A lo ancho (bloquea giro)</option>
              </select>
            </label>
          </div>

          <div className="field">
            <span>Acabado / Material rápido</span>
            <div className="swatch-row">
              {MATERIAL_PRESETS.map((mat) => (
                <button
                  key={mat.id}
                  type="button"
                  className={`swatch-btn ${selected.material === mat.name ? 'active' : ''}`}
                  title={mat.name}
                  onClick={() =>
                    onUpdateModel({
                      ...selected,
                      material: mat.name,
                      color: mat.color,
                      thicknessMm: mat.thicknessMm,
                      grainDirection: mat.grainDirection,
                    })
                  }
                >
                  <span className="color-dot" style={{ backgroundColor: mat.color }} />
                  <span>{mat.name.replace('Melamina 18mm ', '').replace('Terciado 18mm ', '')}</span>
                </button>
              ))}
            </div>
          </div>

          <label className="field">
            <span>Nombre material (personalizable)</span>
            <input
              type="text"
              value={selected.material}
              onChange={(e) => updateField('material', e.target.value)}
            />
          </label>

          <div className="grid-2">
            <label className="field">
              <span>Ancho ({detailUnit})</span>
              <UnitDimensionInput
                valueMm={selected.widthMm}
                unit={detailUnit}
                minMm={200}
                maxMm={5000}
                stepMm={detailUnit === 'm' ? 50 : 10}
                onCommitMm={(mm) => updateField('widthMm', mm)}
                ariaLabel={`Ancho en ${detailUnit}`}
              />
            </label>
            <label className="field">
              <span>Alto ({detailUnit})</span>
              <UnitDimensionInput
                valueMm={selected.heightMm}
                unit={detailUnit}
                minMm={200}
                maxMm={4000}
                stepMm={detailUnit === 'm' ? 50 : 10}
                onCommitMm={(mm) => updateField('heightMm', mm)}
                ariaLabel={`Alto en ${detailUnit}`}
              />
            </label>
            <label className="field">
              <span>Profundidad ({detailUnit})</span>
              <UnitDimensionInput
                valueMm={selected.depthMm}
                unit={detailUnit}
                minMm={60}
                maxMm={2000}
                stepMm={detailUnit === 'm' ? 50 : 10}
                onCommitMm={(mm) => updateField('depthMm', mm)}
                ariaLabel={`Profundidad en ${detailUnit}`}
              />
            </label>
            <label className="field">
              <span>{selected.type === 'tabique' ? 'Ancho perfil (mm)' : 'Espesor (mm)'}</span>
              <input
                type="number"
                min={9}
                max={100}
                step={1}
                value={selected.thicknessMm}
                onChange={(e) =>
                  updateField('thicknessMm', Math.max(9, Number(e.target.value) || 18))
                }
              />
            </label>
          </div>

          {selected.type !== 'tabique' && (
            <div className="grid-3">
              <label className="field">
                <span>Repisas</span>
                <input
                  type="number"
                  min={0}
                  max={10}
                  value={selected.shelves}
                  onChange={(e) =>
                    updateField('shelves', Math.max(0, Math.min(10, Number(e.target.value) || 0)))
                  }
                />
              </label>
              {supportsDividers && (
                <label className="field">
                  <span>Divisiones</span>
                  <input
                    type="number"
                    min={0}
                    max={4}
                    value={selected.dividers}
                    onChange={(e) =>
                      updateField('dividers', Math.max(0, Math.min(4, Number(e.target.value) || 0)))
                    }
                  />
                </label>
              )}
              {supportsDrawers && (
                <label className="field">
                  <span>Cajones</span>
                  <input
                    type="number"
                    min={selected.type === 'cajonera' ? 1 : 0}
                    max={selected.type === 'cajonera' ? 8 : 4}
                    value={selected.drawers ?? (selected.type === 'cajonera' ? 4 : 0)}
                    onChange={(e) =>
                      updateField(
                        'drawers',
                        Math.max(
                          selected.type === 'cajonera' ? 1 : 0,
                          Math.min(selected.type === 'cajonera' ? 8 : 4, Number(e.target.value) || 0)
                        )
                      )
                    }
                  />
                </label>
              )}
            </div>
          )}

          <div className="toggle-row">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={selected.hasBackPanel}
                onChange={(e) => updateField('hasBackPanel', e.target.checked)}
              />
              <span>
                {selected.type === 'tabique' ? 'Incluir placas 2 caras' : 'Incluir fondo 3 mm'}
              </span>
            </label>

            {supportsDoors && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={selected.hasDoors}
                  onChange={(e) => updateField('hasDoors', e.target.checked)}
                />
                <span>
                  {selected.type === 'closet_corredero'
                    ? 'Incluir puertas correderas'
                    : 'Incluir puertas frontales'}
                </span>
              </label>
            )}
          </div>

          <div className="divider" />
          <strong className="subhead">Ubicación dentro del cuarto</strong>
          <div className="grid-2">
            <label className="field">
              <span>Pos X ({detailUnit})</span>
              <UnitDimensionInput
                valueMm={selected.posXMm}
                unit={detailUnit}
                minMm={
                  selectedBoundsExtents && selectedBoundsExtents.minX <= selectedBoundsExtents.maxX
                    ? selectedBoundsExtents.minX
                    : 0
                }
                maxMm={
                  selectedBoundsExtents && selectedBoundsExtents.minX <= selectedBoundsExtents.maxX
                    ? selectedBoundsExtents.maxX
                    : 40000
                }
                stepMm={50}
                onCommitMm={(mm) => onUpdateModel(clampModel({ ...selected, posXMm: mm }))}
                ariaLabel={`Posición X en ${detailUnit}`}
              />
            </label>
            <label className="field">
              <span>Pos Z ({detailUnit})</span>
              <UnitDimensionInput
                valueMm={selected.posZMm}
                unit={detailUnit}
                minMm={
                  selectedBoundsExtents && selectedBoundsExtents.minZ <= selectedBoundsExtents.maxZ
                    ? selectedBoundsExtents.minZ
                    : 0
                }
                maxMm={
                  selectedBoundsExtents && selectedBoundsExtents.minZ <= selectedBoundsExtents.maxZ
                    ? selectedBoundsExtents.maxZ
                    : 40000
                }
                stepMm={50}
                onCommitMm={(mm) => onUpdateModel(clampModel({ ...selected, posZMm: mm }))}
                ariaLabel={`Posición Z en ${detailUnit}`}
              />
            </label>
            <label className="field">
              <span>Giro (°)</span>
              <input
                type="number"
                step={15}
                value={selected.rotationDeg}
                onChange={(e) => updateField('rotationDeg', Number(e.target.value) || 0)}
              />
            </label>
            <label className="field">
              <span>Elevación piso ({detailUnit})</span>
              <UnitDimensionInput
                valueMm={selected.elevationMm ?? 0}
                unit={detailUnit}
                minMm={0}
                maxMm={3000}
                stepMm={50}
                onCommitMm={(mm) => updateField('elevationMm', Math.max(0, mm))}
                ariaLabel={`Elevación desde piso en ${detailUnit}`}
              />
            </label>
          </div>
        </div>
      )}

      {selected && physics && (
        <div className="card">
          <div className="card-header between">
            <div className="card-header">
              <Scale size={17} className="accent-sky" />
              <strong>Física, Peso y Anclaje al Muro</strong>
            </div>
            <span
              className={`physics-badge ${
                physics.stabilityStatus === 'stable'
                  ? 'safe'
                  : physics.stabilityStatus === 'anchor_recommended'
                    ? 'caution'
                    : 'danger'
              }`}
            >
              {physics.stabilityStatus === 'stable'
                ? 'Se afirma solo'
                : physics.stabilityStatus === 'anchor_recommended'
                  ? 'Recomendado apernar'
                  : physics.mountMode === 'wall_hung'
                    ? 'Colgado al muro'
                    : 'Requiere anclaje'}
            </span>
          </div>
          <p className="muted-text">{physics.stabilityMessage}</p>

          <div className="stats-grid">
            <div className="stat-card">
              <span className="stat-label">Peso vacío (tablero)</span>
              <strong className="stat-value">{physics.selfWeightKg.toFixed(1)} kg</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">Carga útil / Total</span>
              <strong className="stat-value">
                {physics.extraLoadKg} / {physics.totalWeightKg.toFixed(1)} kg
              </strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">Factor volcamiento</span>
              <strong className="stat-value">{physics.tipSafetyFactor.toFixed(2)}×</strong>
            </div>
            <div className="stat-card">
              <span className="stat-label">Relación alto / prof.</span>
              <strong className="stat-value">{physics.heightToDepthRatio.toFixed(1)}:1</strong>
            </div>
          </div>

          <div className="balance-group">
            <div className="balance-labels">
              <span>Izquierda {physics.leftPct}%</span>
              <span>Derecha {physics.rightPct}%</span>
            </div>
            <div className="balance-bar">
              <div className="balance-fill" style={{ width: `${physics.leftPct}%` }} />
            </div>
            <div className="balance-labels">
              <span>Fondo (muro) {physics.backPct}%</span>
              <span>Frente {physics.frontPct}%</span>
            </div>
            <div className="balance-bar">
              <div className="balance-fill front" style={{ width: `${physics.backPct}%` }} />
            </div>
            <span className="muted-text mono">
              CG local: X {physics.centerOfMassMm.x} · Y {physics.centerOfMassMm.y} · Z{' '}
              {physics.centerOfMassMm.z} mm
            </span>
          </div>

          {physics.shelfSagWarning && (
            <div className="warning-box">
              <AlertTriangle size={16} />
              <span>{physics.shelfSagWarning}</span>
            </div>
          )}

          <div className="divider" />
          <div className="card-header">
            <Anchor size={15} className="accent-amber" />
            <strong className="subhead">Simular carga y fijación al muro</strong>
          </div>

          <label className="field">
            <span>Carga útil estimada (libros, ropa, vajilla): {physics.extraLoadKg} kg</span>
            <input
              type="range"
              min={0}
              max={200}
              step={5}
              value={physics.extraLoadKg}
              onChange={(e) => updateField('extraLoadKg', Number(e.target.value))}
            />
          </label>

          <div className="grid-3">
            <label className="field">
              <span>Fijación</span>
              <select
                value={physics.mountMode}
                onChange={(e) => updateField('mountMode', e.target.value as MountMode)}
              >
                <option value="floor">Apoyado en piso</option>
                <option value="wall_anchored">Piso + apernado</option>
                <option value="wall_hung">Colgado / aéreo</option>
              </select>
            </label>
            <label className="field">
              <span>Tipo de muro</span>
              <select
                value={physics.selectedSubstrate}
                onChange={(e) =>
                  updateField('wallSubstrate', e.target.value as WallSubstrateType)
                }
              >
                {WALL_SUBSTRATE_ORDER.map((sub) => (
                  <option key={sub} value={sub}>
                    {WALL_SUBSTRATES[sub].shortLabel}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Anclajes</span>
              <input
                type="number"
                min={2}
                max={8}
                step={1}
                value={physics.anchorCount}
                onChange={(e) =>
                  updateField(
                    'anchorCount',
                    Math.max(2, Math.min(8, Math.floor(Number(e.target.value) || 2)))
                  )
                }
              />
            </label>
          </div>

          <div className="wall-compare-list">
            <strong className="subhead">
              Comparativa: Concreto vs Tabiquería Falsa ({physics.anchorCount} anclajes)
            </strong>
            {physics.wallComparisons.map((row) => {
              const isSelectedWall = row.substrate.id === physics.selectedSubstrate;
              const barPct = Math.min(100, row.utilizationPct);
              return (
                <button
                  key={row.substrate.id}
                  type="button"
                  className={`wall-row ${isSelectedWall ? 'active' : ''}`}
                  onClick={() => updateField('wallSubstrate', row.substrate.id)}
                >
                  <div className="wall-row-head">
                    <strong>{row.substrate.shortLabel}</strong>
                    <span className={`physics-badge ${row.status}`}>
                      {row.status === 'safe'
                        ? 'Seguro'
                        : row.status === 'caution'
                          ? 'Límite'
                          : 'Excedido'}
                    </span>
                  </div>
                  <div className="wall-row-meta">
                    <span>
                      Máx. colgado: <strong>{row.maxHungWeightKg} kg</strong> (útil{' '}
                      {row.maxHungExtraLoadKg} kg)
                    </span>
                    <span className="mono">{row.utilizationPct.toFixed(0)}%</span>
                  </div>
                  <div className="wall-meter">
                    <div
                      className={`wall-meter-fill ${row.status}`}
                      style={{ width: `${barPct}%` }}
                    />
                  </div>
                  <div className="piece-meta">{row.substrate.fastener}</div>
                </button>
              );
            })}
          </div>
          <p className="muted-text">
            Valores referenciales con factor de seguridad ≥ 3. En tabiquería verifica siempre la
            ubicación real de los pies derechos y usa fijaciones certificadas según el fabricante.
          </p>
        </div>
      )}
    </div>
  );
}
