import { describe, expect, it } from 'bun:test';
import {
  exportCutListToCSV,
  exportFloorplanToDXF,
  exportFloorplanToSVG,
} from '../exporters';
import { aggregateCutList, generateModelPieces } from '../modelGenerator';
import { optimizeSheetCuts } from '../sheetOptimizer';
import { computeFloorAreaM2, computeWallLengthsMm, snapToGridMm } from '../webxr';
import {
  createModelPreset,
  ROOM_PRESETS,
  STANDARD_SHEETS,
  type CutPiece,
  type ModelPresetType,
} from '../types';

describe('modelGenerator', () => {
  const types: ModelPresetType[] = [
    'estanteria',
    'mueble_base',
    'closet',
    'escritorio',
    'tabique',
  ];

  it('generates valid positive-dimension pieces for all 5 model types', () => {
    for (const type of types) {
      const model = createModelPreset(type, 'test');
      const pieces = generateModelPieces(model);
      expect(pieces.length).toBeGreaterThanOrEqual(4);
      for (const p of pieces) {
        expect(p.lengthMm).toBeGreaterThan(0);
        expect(p.widthMm).toBeGreaterThan(0);
        expect(p.thicknessMm).toBeGreaterThan(0);
        expect(p.lengthMm).toBeGreaterThanOrEqual(p.widthMm);
        expect(p.size3D.x).toBeGreaterThan(0);
        expect(p.size3D.y).toBeGreaterThan(0);
        expect(p.size3D.z).toBeGreaterThan(0);
      }
    }
  });

  it('discounts lateral thickness accurately for shelves inside estanteria', () => {
    const model = createModelPreset('estanteria', 'exact');
    model.widthMm = 1000;
    model.thicknessMm = 20;
    model.dividers = 0;
    model.shelves = 3;
    model.hasBackPanel = false;

    const pieces = generateModelPieces(model);
    const shelves = pieces.filter((p) => p.label.startsWith('Repisa'));
    expect(shelves).toHaveLength(3);
    for (const s of shelves) {
      // Ancho interior esperado = 1000 - 2*20 = 960 mm
      expect(s.size3D.x).toBe(960);
    }
  });

  it('calculates studs every ~400 mm for tabique', () => {
    const model = createModelPreset('tabique', 'stud');
    model.widthMm = 2000;
    model.thicknessMm = 45;
    model.hasBackPanel = true;

    const pieces = generateModelPieces(model);
    const studs = pieces.filter((p) => p.label.startsWith('Pie derecho'));
    expect(studs.length).toBeGreaterThanOrEqual(5);
    const plates = pieces.filter((p) => p.label.startsWith('Revestimiento'));
    expect(plates).toHaveLength(2);
  });

  it('aggregates identical pieces into cut list', () => {
    const model = createModelPreset('estanteria', 'agg');
    model.dividers = 0;
    model.shelves = 3;
    const pieces = generateModelPieces(model);
    const agg = aggregateCutList(pieces);
    const totalQty = agg.reduce((acc, item) => acc + item.quantity, 0);
    expect(totalQty).toBe(pieces.length);
  });
});

describe('sheetOptimizer', () => {
  it('packs pieces inside sheet bounds without overlaps', () => {
    const model = createModelPreset('estanteria', 'pack');
    const pieces = generateModelPieces(model);
    const sheet = STANDARD_SHEETS[0]; // 2500 x 1830, kerf 3
    const result = optimizeSheetCuts(pieces, sheet, true);

    expect(result.oversizedPieces).toHaveLength(0);
    expect(result.totalSheets).toBeGreaterThan(0);
    expect(result.utilizationPct).toBeGreaterThan(0);
    expect(result.utilizationPct).toBeLessThanOrEqual(100);

    for (const s of result.sheets) {
      for (let i = 0; i < s.placements.length; i++) {
        const a = s.placements[i];
        expect(a.x).toBeGreaterThanOrEqual(0);
        expect(a.y).toBeGreaterThanOrEqual(0);
        expect(a.x + a.w).toBeLessThanOrEqual(s.widthMm);
        expect(a.y + a.h).toBeLessThanOrEqual(s.heightMm);

        for (let j = i + 1; j < s.placements.length; j++) {
          const b = s.placements[j];
          const separated =
            a.x + a.w <= b.x ||
            b.x + b.w <= a.x ||
            a.y + a.h <= b.y ||
            b.y + b.h <= a.y;
          expect(separated).toBe(true);
        }
      }
    }
  });

  it('reports oversized pieces that do not fit in the sheet', () => {
    const huge: CutPiece = {
      id: 'huge-1',
      modelId: 'm1',
      modelName: 'Gigante',
      label: 'Tablero enorme',
      material: 'Melamina',
      thicknessMm: 18,
      lengthMm: 3500,
      widthMm: 2200,
      quantity: 1,
      size3D: { x: 3500, y: 2200, z: 18 },
      position3D: { x: 0, y: 0, z: 0 },
      explodeDir: { x: 0, y: 1, z: 0 },
      color: '#fff',
    };

    const result = optimizeSheetCuts([huge], STANDARD_SHEETS[0], true);
    expect(result.oversizedPieces).toHaveLength(1);
    expect(result.totalSheets).toBe(0);
  });
});

describe('exporters', () => {
  it('exports valid SVG, DXF and CSV content', () => {
    const room = ROOM_PRESETS.rectangular.room;
    const model = createModelPreset('mueble_base', 'exp');
    const pieces = generateModelPieces(model);

    const svg = exportFloorplanToSVG(room, [model]);
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
    expect(svg).toContain(model.name);

    const dxf = exportFloorplanToDXF(room, [model]);
    expect(dxf).toContain('SECTION');
    expect(dxf).toContain('MUROS');
    expect(dxf).toContain('MODELOS');
    expect(dxf).toContain('EOF');

    const csv = exportCutListToCSV(pieces);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('Pieza,Modelo(s),Material');
    expect(csv.split('\n').length).toBeGreaterThan(3);
  });
});

describe('geometry helpers (webxr)', () => {
  it('snaps coordinates to grid step in mm', () => {
    expect(snapToGridMm(123, 50)).toBe(100);
    expect(snapToGridMm(126, 50)).toBe(150);
    expect(snapToGridMm(0, 50)).toBe(0);
    expect(snapToGridMm(-74, 50)).toBe(-50);
  });

  it('computes wall lengths and floor area accurately for rectangular room', () => {
    const rect = ROOM_PRESETS.rectangular.room.vertices; // 4000 x 3200 mm
    expect(computeWallLengthsMm(rect)).toEqual([4000, 3200, 4000, 3200]);
    expect(computeFloorAreaM2(rect)).toBe(12.8);
  });
});
