import { Copy, Plus, Trash2 } from 'lucide-react';
import {
  createModelPreset,
  MODEL_TYPE_META,
  type CustomModel,
  type ModelPresetType,
} from '../core/types';
import { generateModelPieces } from '../core/modelGenerator';

interface ModelBuilderPanelProps {
  models: CustomModel[];
  selectedModelId: string | null;
  onSelectModel: (id: string | null) => void;
  onAddModel: (model: CustomModel) => void;
  onUpdateModel: (model: CustomModel) => void;
  onDeleteModel: (id: string) => void;
}

const PRESET_TYPES: ModelPresetType[] = [
  'estanteria',
  'mueble_base',
  'closet',
  'escritorio',
  'tabique',
];

export function ModelBuilderPanel({
  models,
  selectedModelId,
  onSelectModel,
  onAddModel,
  onUpdateModel,
  onDeleteModel,
}: ModelBuilderPanelProps) {
  const selected = models.find((m) => m.id === selectedModelId) ?? models[0] ?? null;

  const updateField = <K extends keyof CustomModel>(field: K, value: CustomModel[K]) => {
    if (!selected) return;
    onUpdateModel({ ...selected, [field]: value });
  };

  const duplicateSelected = () => {
    if (!selected) return;
    const copy: CustomModel = {
      ...selected,
      id: `${selected.type}-${Date.now()}`,
      name: `${selected.name} (copia)`,
      posXMm: selected.posXMm + 400,
    };
    onAddModel(copy);
  };

  return (
    <div className="panel-section">
      <h2 className="panel-title">2. Modelo a Medida</h2>
      <p className="panel-desc">
        Agrega muebles o tabiques paramétricos. Al cambiar cualquier medida, se recalcula el 3D y
        la lista de cortes automáticamente.
      </p>

      <div className="card">
        <strong>Agregar nuevo modelo</strong>
        <div className="preset-grid">
          {PRESET_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              className="chip-btn"
              onClick={() => onAddModel(createModelPreset(type))}
            >
              <Plus size={14} /> {MODEL_TYPE_META[type].label}
            </button>
          ))}
        </div>
      </div>

      {models.length > 0 && (
        <div className="card">
          <strong>Modelos en el espacio ({models.length})</strong>
          <div className="model-list">
            {models.map((m) => {
              const count = generateModelPieces(m).length;
              const isSelected = selected?.id === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`model-item ${isSelected ? 'active' : ''}`}
                  onClick={() => onSelectModel(m.id)}
                >
                  <div>
                    <div className="model-item-title">{m.name}</div>
                    <div className="model-item-sub">
                      {MODEL_TYPE_META[m.type].label} · {m.widthMm}×{m.heightMm}×{m.depthMm} mm ·{' '}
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
                {PRESET_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {MODEL_TYPE_META[t].label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Material</span>
              <input
                type="text"
                value={selected.material}
                onChange={(e) => updateField('material', e.target.value)}
              />
            </label>
          </div>

          <div className="grid-2">
            <label className="field">
              <span>Ancho (mm)</span>
              <input
                type="number"
                min={200}
                max={5000}
                step={10}
                value={selected.widthMm}
                onChange={(e) => updateField('widthMm', Math.max(200, Number(e.target.value) || 200))}
              />
            </label>
            <label className="field">
              <span>Alto (mm)</span>
              <input
                type="number"
                min={200}
                max={4000}
                step={10}
                value={selected.heightMm}
                onChange={(e) =>
                  updateField('heightMm', Math.max(200, Number(e.target.value) || 200))
                }
              />
            </label>
            <label className="field">
              <span>Profundidad (mm)</span>
              <input
                type="number"
                min={60}
                max={2000}
                step={10}
                value={selected.depthMm}
                onChange={(e) => updateField('depthMm', Math.max(60, Number(e.target.value) || 60))}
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
            <div className="grid-2">
              <label className="field">
                <span>Repisas internas</span>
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
              {(selected.type === 'estanteria' || selected.type === 'closet') && (
                <label className="field">
                  <span>Divisiones verticales</span>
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

            {(selected.type === 'mueble_base' || selected.type === 'closet') && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={selected.hasDoors}
                  onChange={(e) => updateField('hasDoors', e.target.checked)}
                />
                <span>Incluir puertas frontales</span>
              </label>
            )}
          </div>

          <div className="divider" />
          <strong className="subhead">Ubicación dentro del cuarto</strong>
          <div className="grid-3">
            <label className="field">
              <span>Pos X (mm)</span>
              <input
                type="number"
                step={50}
                value={selected.posXMm}
                onChange={(e) => updateField('posXMm', Number(e.target.value) || 0)}
              />
            </label>
            <label className="field">
              <span>Pos Z (mm)</span>
              <input
                type="number"
                step={50}
                value={selected.posZMm}
                onChange={(e) => updateField('posZMm', Number(e.target.value) || 0)}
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
          </div>
        </div>
      )}
    </div>
  );
}
