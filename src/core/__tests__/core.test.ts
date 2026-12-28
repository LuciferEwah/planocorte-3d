import { beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  exportCutListToCSV,
  exportFloorplanToDXF,
  exportFloorplanToSVG,
  exportHardwareToCSV,
  exportSheetsToDXF,
  exportSheetToSVG,
} from '../exporters';
import {
  aggregateCutList,
  checkModelRoomWarnings,
  computeEdgeBandingMeters,
  estimateHardwareList,
  generateModelPieces,
} from '../modelGenerator';
import { optimizeSheetCuts } from '../sheetOptimizer';
import {
  deleteRecordedCapture,
  listRecordedCaptures,
  saveRecordedCapture,
} from '../captureStorage';
import {
  buildRoomVerticesFromCaptures,
  estimateCeilingHeightMm,
  estimateFloorDistanceMm,
  projectCornerPointMm,
} from '../roomRecorder';
import {
  analyzeScanProgress,
  detectVisualFeatures,
  estimateOpticalFlowDelta,
  projectWorldPointToScreen,
} from '../visualTracker';
import { mapCocoClassToSemantic } from '../semanticDetector';
import {
  analyzeFloorWallProfile,
  fitArchitecturalRoomPolygon,
  LiveRoomMapper,
  mappedFurnitureToCustomModels,
  scaleRectRoomDimensions,
  scaleVerticesByReferenceWall,
} from '../liveRoomMapper';
import {
  extractClosedRoomFromSketch,
  rescalePolygonByWall,
  sketchObstaclesToCustomModels,
  snapAndMergeSegments,
  strokeToStraightSegments,
} from '../freehandSketch';
import {
  calibrateVideoReportByWall,
  computeLaplacianSharpness,
  filterFlyingPixels,
  reconstructFromVideoFrames,
  selectSharpKeyframes,
} from '../videoTo3D';
import {
  computeExposureGains,
  extractDominantRoomColors,
  formatUncertaintyRange,
  runMonteCarloRoomUncertainty,
} from '../roomColorPalette';
import { parseAsciiPlyToGroup, setScanColorMode } from '../scanImporter';
import { buildRoomFromARCoreResult } from '../nativeARCore';
import { analyzeModelPhysics } from '../physicsEngine';
import {
  applyBatchedExplodeFactor,
  applyExplodeFactor,
  buildBatchedViewportGroup,
  buildProjectGroup,
  disposeObject3D,
  pickBatchedPieceByRay,
  syncModelTransforms,
  updateAutoCutawayWalls,
} from '../sceneBuilder';
import * as THREE from 'three';
import {
  buildBoxesBatchWasm,
  compareStandardSheets,
  computePolygonAreaWasm,
  convexHull2DWasm,
  initWasmFromBuffer,
  optimizeSheetCutsDeepAsync,
  optimizeSheetCutsWasm,
  pointsInPolygonWasm,
  simplifyPolygon2DWasm,
} from '../wasmBridge';
import {
  buildVerticesFromWallSegments,
  computeFloorAreaM2,
  computeWallLengthsMm,
  snapToGridMm,
} from '../webxr';
import { formatShoppingListWhatsApp, generateAssemblyGuide } from '../workshopUtils';
import {
  ALL_MODEL_TYPES,
  createInitialProjectState,
  createModelPreset,
  normalizeProjectState,
  ROOM_PRESETS,
  STANDARD_SHEETS,
  type CutPiece,
  type NestingResult,
  type SheetSpec,
} from '../types';

function assertValidNesting(
  result: NestingResult,
  sheet: SheetSpec,
  kerfMm: number,
  trimMm: number
) {
  expect(result.utilizationPct).toBeGreaterThanOrEqual(0);
  expect(result.utilizationPct).toBeLessThanOrEqual(100);

  for (const s of result.sheets) {
    expect(s.widthMm).toBe(sheet.widthMm);
    expect(s.heightMm).toBe(sheet.heightMm);
    for (let i = 0; i < s.placements.length; i++) {
      const a = s.placements[i];
      expect(a.x).toBeGreaterThanOrEqual(trimMm);
      expect(a.y).toBeGreaterThanOrEqual(trimMm);
      expect(a.x + a.w).toBeLessThanOrEqual(s.widthMm - trimMm);
      expect(a.y + a.h).toBeLessThanOrEqual(s.heightMm - trimMm);

      for (let j = i + 1; j < s.placements.length; j++) {
        const b = s.placements[j];
        const separatedWithKerf =
          a.x + a.w + kerfMm <= b.x ||
          b.x + b.w + kerfMm <= a.x ||
          a.y + a.h + kerfMm <= b.y ||
          b.y + b.h + kerfMm <= a.y;
        expect(separatedWithKerf).toBe(true);
      }
    }

    const offcuts = s.offcuts ?? [];
    for (let i = 0; i < offcuts.length; i++) {
      const o = offcuts[i];
      expect(o.w).toBeGreaterThanOrEqual(300);
      expect(o.h).toBeGreaterThanOrEqual(300);
      expect(o.x).toBeGreaterThanOrEqual(trimMm);
      expect(o.y).toBeGreaterThanOrEqual(trimMm);
      expect(o.x + o.w).toBeLessThanOrEqual(s.widthMm - trimMm);
      expect(o.y + o.h).toBeLessThanOrEqual(s.heightMm - trimMm);

      // No se debe traslapar con piezas colocadas
      for (const p of s.placements) {
        const disjoint =
          o.x + o.w <= p.x || p.x + p.w <= o.x || o.y + o.h <= p.y || p.y + p.h <= o.y;
        expect(disjoint).toBe(true);
      }
      // No se debe traslapar con otros retazos
      for (let j = i + 1; j < offcuts.length; j++) {
        const o2 = offcuts[j];
        const disjoint =
          o.x + o.w <= o2.x || o2.x + o2.w <= o.x || o.y + o.h <= o2.y || o2.y + o2.h <= o.y;
        expect(disjoint).toBe(true);
      }
    }
  }
}

beforeAll(async () => {
  const wasmPath = resolve(import.meta.dir, '../../../public/wasm/planocorte_wasm.wasm');
  const buf = readFileSync(wasmPath);
  const ok = await initWasmFromBuffer(buf);
  expect(ok).toBe(true);
});

describe('modelGenerator (9 modelos + carpintería)', () => {
  it('generates valid positive-dimension pieces for all 9 model types', () => {
    expect(ALL_MODEL_TYPES).toHaveLength(9);
    for (const type of ALL_MODEL_TYPES) {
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
      expect(s.size3D.x).toBe(960);
    }
  });

  it('builds complete drawer boxes with telescopic slide clearance in cajonera', () => {
    const model = createModelPreset('cajonera', 'caj');
    model.drawers = 4;
    model.widthMm = 800;
    model.thicknessMm = 18;
    const pieces = generateModelPieces(model);
    const fronts = pieces.filter((p) => p.label.toLowerCase().includes('frente cajón') || p.label.toLowerCase().includes('frente cajon'));
    expect(fronts.length).toBeGreaterThanOrEqual(4);
    expect(pieces.length).toBeGreaterThanOrEqual(24);
  });

  it('builds 3 sliding doors for wide closet_corredero and keeps mueble_aereo elevated', () => {
    const closet = createModelPreset('closet_corredero', 'cc');
    closet.widthMm = 2000;
    closet.hasDoors = true;
    const closetPieces = generateModelPieces(closet);
    const slidingDoors = closetPieces.filter((p) => p.label.toLowerCase().includes('corredera') || p.label.toLowerCase().includes('puerta'));
    expect(slidingDoors.length).toBeGreaterThanOrEqual(3);

    const aereo = createModelPreset('mueble_aereo', 'ma');
    expect(aereo.elevationMm).toBeGreaterThanOrEqual(1200);
  });

  it('computes studs every ~400 mm for tabique', () => {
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

  it('aggregates identical pieces, edge banding meters, hardware and room warnings', () => {
    const shelf = createModelPreset('estanteria', 'agg');
    shelf.dividers = 0;
    shelf.shelves = 3;
    const pieces = generateModelPieces(shelf);
    const agg = aggregateCutList(pieces);
    expect(agg.reduce((acc, item) => acc + item.quantity, 0)).toBe(pieces.length);

    const banding = computeEdgeBandingMeters(pieces);
    expect(banding.totalMeters).toBeGreaterThan(0);

    const closet = createModelPreset('closet_corredero', 'hw');
    const aereo = createModelPreset('mueble_aereo', 'hw2');
    const hw = estimateHardwareList([shelf, closet, aereo]);
    expect(hw.length).toBeGreaterThan(0);

    const tall = createModelPreset('closet', 'warn');
    tall.heightMm = 2600;
    tall.posXMm = -500;
    const warnings = checkModelRoomWarnings(ROOM_PRESETS.rectangular.room, [tall]);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });
});

describe('sheetOptimizer (JS MaxRects & Guillotine)', () => {
  it('packs with MaxRects respecting kerf, trim, and non-overlapping offcuts', () => {
    const model = createModelPreset('closet_corredero', 'pack');
    const pieces = generateModelPieces(model);
    const sheet = STANDARD_SHEETS[0];
    const result = optimizeSheetCuts(pieces, sheet, {
      allowRotation: true,
      algorithm: 'maxrects',
      respectGrain: true,
      trimMm: 10,
    });
    expect(result.oversizedPieces).toHaveLength(0);
    expect(result.totalSheets).toBeGreaterThan(0);
    expect(result.algorithm).toBe('maxrects');
    assertValidNesting(result, sheet, sheet.kerfMm, 10);

    for (const s of result.sheets) {
      for (const p of s.placements) {
        if (p.grainLocked) {
          expect(p.rotated).toBe(false);
        }
      }
    }
  });

  it('packs with Guillotine and produces cutLines', () => {
    const model = createModelPreset('estanteria', 'guil');
    const pieces = generateModelPieces(model);
    const sheet = STANDARD_SHEETS[0];
    const result = optimizeSheetCuts(pieces, sheet, {
      allowRotation: true,
      algorithm: 'guillotine',
      respectGrain: false,
      trimMm: 5,
    });
    expect(result.algorithm).toBe('guillotine');
    assertValidNesting(result, sheet, sheet.kerfMm, 5);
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

describe('Rust/WASM native engine', () => {
  it('optimizes complex multi-model sets with strict kerf, trim, and grain rules', () => {
    const models = [
      createModelPreset('estanteria', 'w1'),
      createModelPreset('cajonera', 'w2'),
      createModelPreset('mueble_aereo', 'w3'),
    ];
    const pieces = models.flatMap((m) => generateModelPieces(m));
    const sheet = STANDARD_SHEETS[0];

    const run = optimizeSheetCutsWasm(pieces, sheet, {
      allowRotation: true,
      algorithm: 'maxrects',
      respectGrain: true,
      trimMm: 10,
      deepIterations: 150,
    });

    expect(run.engine).toBe('rust-wasm');
    expect(run.result.oversizedPieces).toHaveLength(0);
    expect(run.result.totalSheets).toBeGreaterThan(0);
    assertValidNesting(run.result, sheet, sheet.kerfMm, 10);

    for (const s of run.result.sheets) {
      for (const p of s.placements) {
        if (p.grainLocked) {
          expect(p.rotated).toBe(false);
        }
      }
    }
  });

  it('compares standard sheets and recommends one', () => {
    const pieces = generateModelPieces(createModelPreset('estanteria', 'cmp'));
    const rows = compareStandardSheets(pieces, STANDARD_SHEETS, {
      allowRotation: true,
      respectGrain: false,
      trimMm: 0,
      sheetPrice: 35000,
    });
    expect(rows).toHaveLength(STANDARD_SHEETS.length);
    expect(rows.filter((r) => r.isRecommended)).toHaveLength(1);
  });

  it('computes 2D convex hull natively in Rust/WASM', () => {
    const pts = new Float32Array([
      0, 0,
      4, 0,
      4, 3,
      0, 3,
      2, 1.5, // punto interior
      1, 1,
    ]);
    const hull = convexHull2DWasm(pts);
    expect(hull).not.toBeNull();
    expect(hull!.length).toBe(4);
  });

  it('packs with Guillotine natively in Rust/WASM and emits cutLines', () => {
    const models = [
      createModelPreset('estanteria', 'wg1'),
      createModelPreset('cajonera', 'wg2'),
    ];
    const pieces = models.flatMap((m) => generateModelPieces(m));
    const sheet = STANDARD_SHEETS[0];

    const run = optimizeSheetCutsWasm(pieces, sheet, {
      allowRotation: true,
      algorithm: 'guillotine',
      respectGrain: true,
      trimMm: 10,
      deepIterations: 120,
    });

    expect(run.engine).toBe('rust-wasm');
    expect(run.result.algorithm).toBe('guillotine');
    expect(run.result.oversizedPieces).toHaveLength(0);
    assertValidNesting(run.result, sheet, sheet.kerfMm, 10);
    const totalCutLines = run.result.sheets.reduce((acc, s) => acc + (s.cutLines?.length ?? 0), 0);
    expect(totalCutLines).toBeGreaterThan(0);
    for (const s of run.result.sheets) {
      for (const p of s.placements) {
        if (p.grainLocked) {
          expect(p.rotated).toBe(false);
        }
      }
    }
  });

  it('runs simplify_polygon_2d, area, and batch point-in-polygon in Rust/WASM', () => {
    const denseRect = [
      { x: 0, y: 0 },
      { x: 1000, y: 5 },
      { x: 2000, y: 0 },
      { x: 4000, y: 0 },
      { x: 4000, y: 1500 },
      { x: 4000, y: 3000 },
      { x: 2000, y: 3005 },
      { x: 0, y: 3000 },
    ];
    const simplified = simplifyPolygon2DWasm(denseRect, 50);
    expect(simplified).not.toBeNull();
    expect(simplified!.length).toBe(4);

    const rect = ROOM_PRESETS.rectangular.room.vertices; // 4000x3200 = 12.8 m2
    expect(computePolygonAreaWasm(rect)).toBe(12.8);

    const inside = pointsInPolygonWasm(rect, [
      { x: 2000, y: 1600 },
      { x: -100, y: 500 },
      { x: 5000, y: 500 },
    ]);
    expect(inside).toEqual([true, false, false]);
  });

  it('supports optimizeSheetCutsDeepAsync and zero-rebuild applyExplodeFactor', async () => {
    const model = createModelPreset('estanteria', 'async');
    const pieces = generateModelPieces(model);
    const asyncRun = await optimizeSheetCutsDeepAsync(pieces, STANDARD_SHEETS[0], {
      algorithm: 'maxrects',
      deepIterations: 100,
    });
    expect(asyncRun.result.totalSheets).toBeGreaterThan(0);

    const group = buildProjectGroup(ROOM_PRESETS.rectangular.room, [model], 0, false);
    let movedCount = 0;
    const before = new Map<string, number>();
    group.traverse((c) => {
      if (c.userData?.pieceId) {
        before.set(c.userData.pieceId, c.position.x + c.position.y + c.position.z);
      }
    });
    applyExplodeFactor(group, 1);
    group.traverse((c) => {
      if (c.userData?.pieceId) {
        const prev = before.get(c.userData.pieceId) ?? 0;
        const curr = c.position.x + c.position.y + c.position.z;
        if (Math.abs(curr - prev) > 0.01) movedCount += 1;
      }
    });
    disposeObject3D(group);
    expect(movedCount).toBeGreaterThan(0);
  });
});

describe('exporters & workshop utilities', () => {
  it('starts with an empty room and no default models', () => {
    const project = createInitialProjectState();
    expect(project.room.vertices).toEqual([]);
    expect(project.models).toEqual([]);
    const norm = normalizeProjectState(project);
    expect(norm.room.vertices).toEqual([]);
    expect(norm.models).toEqual([]);
  });

  it('exports valid SVG, DXF (floorplan + CNC sheets), cutlist CSV, and hardware CSV', () => {
    const project = createInitialProjectState();
    const room = structuredClone(ROOM_PRESETS.rectangular.room);
    const model = createModelPreset('mueble_base', 'exp');
    const pieces = generateModelPieces(model);
    const nesting = optimizeSheetCutsWasm(pieces, STANDARD_SHEETS[0], { trimMm: 0 }).result;
    const hw = estimateHardwareList([model]);

    const svg = exportFloorplanToSVG(room, [model]);
    expect(svg).toContain('<svg');
    expect(svg).toContain(model.name);

    const dxf = exportFloorplanToDXF(room, [model]);
    expect(dxf).toContain('MUROS');
    expect(dxf).toContain('ABERTURAS');
    expect(dxf).toContain('MODELOS');
    expect(dxf).toContain('EOF');

    const sheetsDxf = exportSheetsToDXF(nesting);
    expect(sheetsDxf).toContain('PLANCHAS');
    expect(sheetsDxf).toContain('PIEZAS');

    if (nesting.sheets[0]) {
      const sheetSvg = exportSheetToSVG(nesting.sheets[0]);
      expect(sheetSvg).toContain('<svg');
    }

    const csv = exportCutListToCSV(pieces);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('Tapacanto (m)');

    const hwCsv = exportHardwareToCSV(hw);
    expect(hwCsv.startsWith('\uFEFF')).toBe(true);
    expect(hwCsv).toContain('Herraje / Insumo');

    const whatsapp = formatShoppingListWhatsApp(project, pieces, nesting, hw, 12.5);
    expect(whatsapp).toContain('Lista de Compras');
    const guide = generateAssemblyGuide([model]);
    expect(guide).toHaveLength(1);
    expect(guide[0].steps.length).toBeGreaterThanOrEqual(2);
  });
});

describe('geometry helpers & schema normalization', () => {
  it('snaps coordinates, computes wall lengths/area, and builds polygon from segments', () => {
    expect(snapToGridMm(123, 50)).toBe(100);
    expect(snapToGridMm(126, 50)).toBe(150);
    const rect = ROOM_PRESETS.rectangular.room.vertices;
    expect(computeWallLengthsMm(rect)).toEqual([4000, 3200, 4000, 3200]);
    expect(computeFloorAreaM2(rect)).toBe(12.8);

    const built = buildVerticesFromWallSegments([
      { lengthMm: 4000, turnDeg: 90 },
      { lengthMm: 3000, turnDeg: 90 },
      { lengthMm: 4000, turnDeg: 90 },
    ]);
    expect(built.length).toBe(4);
    expect(computeFloorAreaM2(built)).toBe(12);
  });

  it('normalizes legacy v1 project JSON safely to v2', () => {
    const legacy = {
      version: 1,
      room: {
        name: 'Sala Antigua',
        vertices: [
          { x: 0, y: 0 },
          { x: 3000, y: 0 },
          { x: 3000, y: 3000 },
          { x: 0, y: 3000 },
        ],
        ceilingHeightMm: 2400,
        wallThicknessMm: 120,
      },
      models: [
        {
          id: 'old-1',
          name: 'Vieja',
          type: 'estanteria',
          material: 'Melamina',
          widthMm: 900,
          heightMm: 1800,
          depthMm: 300,
          thicknessMm: 18,
          shelves: 3,
          dividers: 0,
          hasBackPanel: true,
          hasDoors: false,
          posXMm: 500,
          posZMm: 200,
          rotationDeg: 0,
          color: '#d4a373',
        },
      ],
      activeSheetId: STANDARD_SHEETS[0].id,
      customSheet: STANDARD_SHEETS[0],
      allowRotation: true,
      cutDoneMap: {},
    };
    const norm = normalizeProjectState(legacy);
    expect(norm.version).toBe(2);
    expect(norm.room.openings).toEqual([]);
    expect(norm.optimizerAlgorithm).toBe('maxrects');
    expect(norm.models[0].grainDirection).toBe('none');
  });
});

describe('physicsEngine (peso, centro de gravedad y anclajes)', () => {
  it('computes positive weights and valid CoM for all 9 model types', () => {
    for (const type of ALL_MODEL_TYPES) {
      const report = analyzeModelPhysics(createModelPreset(type, 'phys'));
      expect(report.selfWeightKg).toBeGreaterThan(0);
      expect(report.totalWeightKg).toBeGreaterThanOrEqual(report.selfWeightKg);
      expect(Number.isFinite(report.tipSafetyFactor)).toBe(true);
      expect(report.leftPct + report.rightPct).toBeCloseTo(100, 1);
      expect(report.backPct + report.frontPct).toBeCloseTo(100, 1);
    }
  });

  it('rates low wide rack_tv more stable than tall narrow estanteria', () => {
    const rack = createModelPreset('rack_tv', 'r');
    const tall = createModelPreset('estanteria', 't');
    tall.widthMm = 600;
    tall.heightMm = 2100;
    tall.depthMm = 280;

    const rPhys = analyzeModelPhysics(rack);
    const tPhys = analyzeModelPhysics(tall);
    expect(rPhys.tipSafetyFactor).toBeGreaterThan(tPhys.tipSafetyFactor);
    expect(rPhys.standsOnOwn).toBe(true);
  });

  it('orders wall capacities concrete > masonry > stud > drywall and flags drywall overload', () => {
    const aereo = createModelPreset('mueble_aereo', 'air');
    aereo.extraLoadKg = 25;
    aereo.anchorCount = 2;
    const report = analyzeModelPhysics(aereo);

    expect(report.standsOnOwn).toBe(false);
    expect(report.stabilityStatus).toBe('requires_wall_mount');

    const byId = Object.fromEntries(report.wallComparisons.map((w) => [w.substrate.id, w]));
    expect(byId.concreto.maxHungWeightKg).toBeGreaterThan(byId.albanileria.maxHungWeightKg);
    expect(byId.albanileria.maxHungWeightKg).toBeGreaterThan(byId.tabique_montante.maxHungWeightKg);
    expect(byId.tabique_montante.maxHungWeightKg).toBeGreaterThan(byId.tabique_falso.maxHungWeightKg);
    expect(byId.concreto.status).toBe('safe');
    expect(byId.tabique_falso.status).toBe('overloaded');
  });

  it('detects shelf deflection warning on wide thin shelf under heavy load', () => {
    const shelf = createModelPreset('estanteria', 'sag');
    shelf.widthMm = 1400;
    shelf.dividers = 0;
    shelf.shelves = 1;
    shelf.thicknessMm = 15;
    shelf.extraLoadKg = 80;
    const report = analyzeModelPhysics(shelf);
    expect(report.shelfSagWarning).not.toBeNull();
  });

  it('syncs model transforms in place without rebuilding geometries', () => {
    const m = createModelPreset('estanteria', 'sync');
    const group = buildProjectGroup(ROOM_PRESETS.rectangular.room, [m], 0, false);
    const moved = { ...m, posXMm: 2200, posZMm: 1400, elevationMm: 250, rotationDeg: 90 };
    expect(syncModelTransforms(group, [moved])).toBe(true);
    const modelsObj = group.getObjectByName('Modelos');
    const mGroup = modelsObj?.children[0];
    expect(mGroup?.position.x).toBeCloseTo(2.2, 4);
    expect(mGroup?.position.y).toBeCloseTo(0.25, 4);
    expect(mGroup?.position.z).toBeCloseTo(1.4, 4);
    expect(mGroup?.rotation.y).toBeCloseTo(Math.PI / 2, 4);
    disposeObject3D(group);
  });
});

describe('roomRecorder & captureStorage', () => {
  it('estimates floor distance, ceiling height, and polar projections accurately', () => {
    expect(estimateFloorDistanceMm(1500, 45)).toBeCloseTo(1500, -1);
    expect(estimateFloorDistanceMm(1500, 1)).toBeLessThanOrEqual(12000);
    expect(estimateFloorDistanceMm(1500, 89)).toBeGreaterThanOrEqual(500);

    expect(projectCornerPointMm(2000, 0)).toEqual({ x: 2000, y: 0 });
    expect(projectCornerPointMm(2000, 90)).toEqual({ x: 0, y: 2000 });
    expect(projectCornerPointMm(2000, 180)).toEqual({ x: -2000, y: 0 });

    expect(estimateCeilingHeightMm(1500, 2000, 45)).toBeCloseTo(3500, -1);
    expect(estimateCeilingHeightMm(1500, 2000, 80)).toBeLessThanOrEqual(5000);
  });

  it('builds normalized room polygon from captured corners and deduplicates close points', () => {
    const corners = [
      { id: 'c1', label: 'P1', pointMm: { x: 0, y: 0 }, distanceMm: 2000, headingDeg: 0, tiltDownDeg: 35 },
      { id: 'c1b', label: 'P1b', pointMm: { x: 30, y: 20 }, distanceMm: 2000, headingDeg: 1, tiltDownDeg: 35 },
      { id: 'c2', label: 'P2', pointMm: { x: 4000, y: 0 }, distanceMm: 4000, headingDeg: 0, tiltDownDeg: 20 },
      { id: 'c3', label: 'P3', pointMm: { x: 4000, y: 3000 }, distanceMm: 5000, headingDeg: 37, tiltDownDeg: 16 },
      { id: 'c4', label: 'P4', pointMm: { x: 0, y: 3000 }, distanceMm: 3000, headingDeg: 90, tiltDownDeg: 26 },
    ];
    const verts = buildRoomVerticesFromCaptures(corners, 50);
    expect(verts).toHaveLength(4);
    expect(Math.min(...verts.map((v) => v.x))).toBe(0);
    expect(Math.min(...verts.map((v) => v.y))).toBe(0);
    expect(computeFloorAreaM2(verts)).toBe(12);
  });

  it('persists, lists newest-first, and deletes captures in fallback memory store', async () => {
    await saveRecordedCapture({
      id: 'cap-old',
      name: 'Pieza Antigua',
      createdAt: 1000,
      durationSec: 12,
      mimeType: 'video/webm',
      keyframes: [],
      vertices: ROOM_PRESETS.rectangular.room.vertices,
      ceilingHeightMm: 2400,
      areaM2: 12.8,
    });
    await saveRecordedCapture({
      id: 'cap-new',
      name: 'Cocina Nueva',
      createdAt: 2000,
      durationSec: 18,
      mimeType: 'video/mp4',
      keyframes: [],
      vertices: ROOM_PRESETS.cocina.room.vertices,
      ceilingHeightMm: 2400,
      areaM2: 8.64,
    });

    const list = await listRecordedCaptures();
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(list[0].id).toBe('cap-new');

    await deleteRecordedCapture('cap-new');
    await deleteRecordedCapture('cap-old');
    const after = await listRecordedCaptures();
    expect(after.find((c) => c.id === 'cap-new')).toBeUndefined();
  });
});

describe('visualTracker (Measure-3D projection, CV features & 360° progress)', () => {
  it('projects 3D floor points accurately onto screen center and right', () => {
    const pose = {
      camXMm: 0,
      camYMm: 0,
      camZMm: 1500,
      yawDeg: 0,
      pitchDownDeg: 45,
    };
    const center = projectWorldPointToScreen({ x: 1500, y: 0, z: 0 }, pose, 800, 600);
    expect(center.visible).toBe(true);
    expect(center.x).toBeCloseTo(400, 0);
    expect(center.y).toBeCloseTo(300, 0);

    const right = projectWorldPointToScreen({ x: 1500, y: 400, z: 0 }, pose, 800, 600);
    expect(right.visible).toBe(true);
    expect(right.x).toBeGreaterThan(400);

    const behind = projectWorldPointToScreen({ x: -1000, y: 0, z: 0 }, pose, 800, 600);
    expect(behind.visible).toBe(false);
  });

  it('detects checkerboard corners and ignores flat uniform frames', () => {
    const w = 96;
    const h = 72;
    const flat = new Uint8Array(w * h).fill(120);
    expect(detectVisualFeatures(flat, w, h, 40)).toEqual([]);

    const checker = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        checker[y * w + x] = ((x >> 4) + (y >> 4)) % 2 === 0 ? 30 : 220;
      }
    }
    const feats = detectVisualFeatures(checker, w, h, 40);
    expect(feats.length).toBeGreaterThan(0);
    for (const f of feats) {
      expect(f.nx).toBeGreaterThanOrEqual(0);
      expect(f.nx).toBeLessThanOrEqual(1);
      expect(f.ny).toBeGreaterThanOrEqual(0);
      expect(f.ny).toBeLessThanOrEqual(1);
    }

    // Flujo óptico en imagen desplazada a la izquierda (paneo a la derecha)
    const shifted = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sx = Math.min(w - 1, x + 4);
        shifted[y * w + x] = checker[y * w + sx];
      }
    }
    const flow = estimateOpticalFlowDelta(checker, shifted, w, h);
    expect(flow.deltaYawDeg).toBeGreaterThan(0);
  });

  it('tracks 360° sector coverage, missing hints, and P1 loop-closure snap', () => {
    const c1 = { id: '1', label: 'P1', pointMm: { x: 2000, y: 0 }, distanceMm: 2000, headingDeg: 0, tiltDownDeg: 30 };
    const c2 = { id: '2', label: 'P2', pointMm: { x: 2000, y: 2000 }, distanceMm: 2828, headingDeg: 45, tiltDownDeg: 25 };
    const c3 = { id: '3', label: 'P3', pointMm: { x: 0, y: 2000 }, distanceMm: 2000, headingDeg: 90, tiltDownDeg: 30 };

    const partial = analyzeScanProgress([0, 30, 60, 90], [c1, c2, c3], { x: 0, y: 2500 }, false);
    expect(partial.coveragePct).toBe(33);
    expect(partial.canCloseLoop).toBe(false);
    expect(partial.isReadyToBuild).toBe(true);
    expect(partial.missingHint).toContain('Falta recorrer');

    const snapping = analyzeScanProgress([0, 30, 60, 90], [c1, c2, c3], { x: 2150, y: 100 }, false);
    expect(snapping.canCloseLoop).toBe(true);
    expect(snapping.missingHint).toContain('P1');

    const fullYaws = Array.from({ length: 12 }, (_, i) => i * 30);
    const complete = analyzeScanProgress(fullYaws, [c1, c2, c3], { x: 0, y: 2500 }, true);
    expect(complete.coveragePct).toBe(100);
    expect(complete.missingHint).toContain('completo');
  });
});

describe('v0.4.1 batched WASM 3D engine (low draw calls, cutaway & ray-AABB pick)', () => {
  it('compiles oriented 3D box batches natively in Rust/WASM with exact buffer lengths and explode offset', () => {
    const boxes = [
      { cx: 0, cy: 0.5, cz: 0, sx: 1, sy: 1, sz: 0.4, rotY: 0, r: 0.8, g: 0.6, b: 0.4, ex: 0.25, ey: 0, ez: 0 },
      { cx: 1.2, cy: 0.5, cz: 0, sx: 0.6, sy: 1, sz: 0.4, rotY: Math.PI / 4, r: 0.5, g: 0.5, b: 0.5, ex: 0, ey: 0.3, ez: 0 },
    ];
    const rest = buildBoxesBatchWasm(boxes, 0);
    expect(rest.engine).toBe('rust-wasm');
    expect(rest.positions.length).toBe(boxes.length * 72);
    expect(rest.normals.length).toBe(boxes.length * 72);
    expect(rest.colors.length).toBe(boxes.length * 72);
    expect(rest.indices.length).toBe(boxes.length * 36);
    expect(rest.edgePositions.length).toBe(boxes.length * 72);
    for (let i = 0; i < rest.positions.length; i++) {
      expect(Number.isFinite(rest.positions[i])).toBe(true);
      expect(Number.isFinite(rest.normals[i])).toBe(true);
      expect(rest.colors[i]).toBeGreaterThanOrEqual(0);
      expect(rest.colors[i]).toBeLessThanOrEqual(1);
    }

    const exploded = buildBoxesBatchWasm(boxes, 1);
    expect(exploded.positions[0] - rest.positions[0]).toBeCloseTo(0.25, 4);
    expect(exploded.positions[72 + 1] - rest.positions[72 + 1]).toBeCloseTo(0.3, 4);
  });

  it('batches a room + closet_corredero + estanteria into <= 16 total mesh/line objects', () => {
    const closet = createModelPreset('closet_corredero', 'b1');
    const shelf = createModelPreset('estanteria', 'b2');
    const group = buildBatchedViewportGroup(
      ROOM_PRESETS.rectangular.room,
      [closet, shelf],
      0,
      true,
      shelf.id,
      null,
      false
    );

    let drawObjects = 0;
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments || obj instanceof THREE.Line) {
        drawObjects += 1;
      }
    });
    // 1 floor + 4 walls (mesh+edge) + 1 glass + 2 models (mesh+edge) = 14 (vs 100+ unbatched)
    expect(drawObjects).toBeLessThanOrEqual(16);

    applyBatchedExplodeFactor(group, 1);
    disposeObject3D(group);
  });

  it('auto-hides front-facing walls in cutaway mode and keeps back walls visible', () => {
    const group = buildBatchedViewportGroup(
      ROOM_PRESETS.rectangular.room,
      [],
      0,
      true,
      null,
      null,
      false
    );
    // Camera sitting outside front-right corner (+X, +Z) of 4x3.2m room
    updateAutoCutawayWalls(group, new THREE.Vector3(7, 4, 6), 'cutaway');
    const roomObj = group.getObjectByName('Habitacion')!;
    const w1 = roomObj.getObjectByName('Muro_1')!; // z=0 (back)
    const w2 = roomObj.getObjectByName('Muro_2')!; // x=4 (right/front)
    const w3 = roomObj.getObjectByName('Muro_3')!; // z=3.2 (front)
    const w4 = roomObj.getObjectByName('Muro_4')!; // x=0 (left/back)
    expect(w1.visible).toBe(true);
    expect(w4.visible).toBe(true);
    expect(w2.visible).toBe(false);
    expect(w3.visible).toBe(false);

    updateAutoCutawayWalls(group, new THREE.Vector3(7, 4, 6), 'all');
    expect(w2.visible).toBe(true);
    expect(w3.visible).toBe(true);

    updateAutoCutawayWalls(group, new THREE.Vector3(7, 4, 6), 'hidden');
    expect(w1.visible).toBe(false);
    disposeObject3D(group);
  });

  it('picks a batched piece accurately using local ray-vs-AABB intersection', () => {
    const shelf = createModelPreset('estanteria', 'pick');
    shelf.posXMm = 2000;
    shelf.posZMm = 1500;
    shelf.rotationDeg = 0;
    const group = buildBatchedViewportGroup(
      ROOM_PRESETS.rectangular.room,
      [shelf],
      0,
      false,
      shelf.id,
      null,
      false
    );
    // Ray aimed straight at center of shelf at y=0.95m
    const ray = new THREE.Ray(
      new THREE.Vector3(2.0, 0.95, 5.0),
      new THREE.Vector3(0, 0, -1)
    );
    const hit = pickBatchedPieceByRay(group, ray, 0);
    expect(hit).not.toBeNull();
    expect(hit?.modelId).toBe(shelf.id);

    const missRay = new THREE.Ray(
      new THREE.Vector3(8.0, 4.0, 8.0),
      new THREE.Vector3(0, 1, 0)
    );
    expect(pickBatchedPieceByRay(group, missRay, 0)).toBeNull();
    disposeObject3D(group);
  });
});

describe('v0.5.0 live semantic mapper (Edge AI + floor-wall profiler + auto-polygon)', () => {
  it('maps indoor COCO furniture classes to Spanish metadata and ignores non-furniture', () => {
    const sofa = mapCocoClassToSemantic('couch');
    expect(sofa?.labelEs).toBe('Sofá');
    expect(sofa?.category).toBe('furniture');
    expect(sofa?.suggestedPreset).not.toBeNull();

    const fridge = mapCocoClassToSemantic('refrigerator');
    expect(fridge?.labelEs).toBe('Refrigerador');
    expect(fridge?.category).toBe('appliance');

    expect(mapCocoClassToSemantic('person')).toBeNull();
    expect(mapCocoClassToSemantic('car')).toBeNull();
    expect(mapCocoClassToSemantic('dog')).toBeNull();
  });

  it('detects floor-vs-wall boundary and masks out columns covered by furniture boxes', () => {
    const w = 160;
    const h = 120;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const horizonY = Math.floor(h * 0.62);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (y >= horizonY) {
          // Piso madera cálida
          rgba[o] = 160;
          rgba[o + 1] = 120;
          rgba[o + 2] = 85;
          rgba[o + 3] = 255;
        } else {
          // Pared blanca clara
          rgba[o] = 235;
          rgba[o + 1] = 238;
          rgba[o + 2] = 242;
          rgba[o + 3] = 255;
        }
      }
    }

    const furniture = [
      {
        id: 'f1',
        rawClass: 'couch',
        labelEs: 'Sofá',
        category: 'furniture' as const,
        score: 0.88,
        nx: 0.35,
        ny: 0.38,
        nw: 0.3,
        nh: 0.38,
        suggestedPreset: 'rack_tv' as const,
        approxSizeMm: { w: 1900, h: 820, d: 880 },
      },
    ];

    const cols = analyzeFloorWallProfile(
      rgba,
      w,
      h,
      furniture,
      1500,
      { yawDeg: 0, pitchDownDeg: 28 },
      20
    );

    expect(cols).toHaveLength(20);
    const wallCols = cols.filter((c) => c.kind === 'wall' || c.kind === 'wall_behind_furniture');
    const furnCols = cols.filter((c) => c.kind === 'furniture_occluded' || c.kind === 'wall_behind_furniture');
    expect(wallCols.length).toBeGreaterThanOrEqual(10);
    expect(furnCols.length).toBeGreaterThanOrEqual(4);
    expect(furnCols[0].furnitureLabel).toBe('Sofá');
    for (const wc of cols.filter((c) => c.kind === 'wall')) {
      expect(wc.boundaryNy).toBeGreaterThan(0.5);
      expect(wc.boundaryNy).toBeLessThan(0.75);
      expect(wc.distanceMm).toBeGreaterThan(700);
    }
  });

  it('detects walls behind furniture using the ceiling-wall junction', () => {
    const w = 160;
    const h = 120;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const ceilLineY = Math.floor(h * 0.22); // Cielo en el 22% superior

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (y < ceilLineY) {
          // Cielo gris claro
          rgba[o] = 242; rgba[o + 1] = 244; rgba[o + 2] = 246; rgba[o + 3] = 255;
        } else {
          // Pared beige clara
          rgba[o] = 175; rgba[o + 1] = 185; rgba[o + 2] = 195; rgba[o + 3] = 255;
        }
      }
    }

    // Un escritorio + silla tapan por completo la parte inferior del cuadro
    const blockingFurniture = [
      {
        id: 'desk',
        rawClass: 'chair',
        labelEs: 'Silla',
        category: 'furniture' as const,
        score: 0.9,
        nx: 0.2,
        ny: 0.42,
        nw: 0.6,
        nh: 0.56,
        suggestedPreset: null,
        approxSizeMm: { w: 600, h: 900, d: 600 },
      },
    ];

    const cols = analyzeFloorWallProfile(
      rgba,
      w,
      h,
      blockingFurniture,
      1400,
      { yawDeg: 0, pitchDownDeg: 4, ceilingHeightMm: 2400 },
      20
    );

    const behind = cols.filter((c) => c.kind === 'wall_behind_furniture');
    expect(behind.length).toBeGreaterThanOrEqual(8);
    for (const c of behind) {
      expect(c.source).toBe('ceiling');
      expect(c.distanceMm).toBeGreaterThan(700);
      expect(typeof c.ceilingNy).toBe('number');
    }
  });

  it('fits noisy 360° wall rays with extreme spikes into a clean orthogonal rectangle', () => {
    const halfW = 2000;
    const halfD = 1500;
    const pts: Array<{ x: number; y: number }> = [];
    for (let deg = 0; deg < 360; deg += 10) {
      const rad = (deg * Math.PI) / 180;
      const cx = Math.cos(rad);
      const sy = Math.sin(rad);
      const rx = Math.abs(cx) > 1e-4 ? halfW / Math.abs(cx) : Infinity;
      const ry = Math.abs(sy) > 1e-4 ? halfD / Math.abs(sy) : Infinity;
      let r = Math.min(rx, ry);
      // Introducir picos extremos falsos (muebles/espejos)
      if (deg === 40) r = 800;
      if (deg === 190) r = 7500;
      pts.push({ x: Math.round(cx * r), y: Math.round(sy * r) });
    }

    const fit = fitArchitecturalRoomPolygon(pts, 50);
    expect(fit.shapeKind).toBe('rect');
    expect(fit.normalizedPolygon).toHaveLength(4);

    const area = Math.abs(
      (fit.normalizedPolygon[1].x - fit.normalizedPolygon[0].x) *
        (fit.normalizedPolygon[2].y - fit.normalizedPolygon[1].y)
    ) / 1_000_000;
    expect(area).toBeGreaterThan(9);
    expect(area).toBeLessThan(15);

    const scaled = scaleRectRoomDimensions(fit.normalizedPolygon, 4200, 3100);
    expect(scaled).toEqual([
      { x: 0, y: 0 },
      { x: 4200, y: 0 },
      { x: 4200, y: 3100 },
      { x: 0, y: 3100 },
    ]);
  });

  it('automatically builds a room polygon from 360° frames, clusters furniture & scales Wall 1', () => {
    const mapper = new LiveRoomMapper();
    const box = {
      id: 'b1',
      rawClass: 'dining table',
      labelEs: 'Mesa',
      category: 'furniture' as const,
      score: 0.85,
      nx: 0.4,
      ny: 0.45,
      nw: 0.22,
      nh: 0.32,
      suggestedPreset: 'escritorio' as const,
      approxSizeMm: { w: 1400, h: 750, d: 800 },
    };

    for (let yaw = 0; yaw < 360; yaw += 15) {
      const rad = (yaw * Math.PI) / 180;
      const dist = 2400;
      const sample = {
        nx: 0.5,
        boundaryNy: 0.62,
        kind: 'wall' as const,
        distanceMm: dist,
        worldXMm: Math.round(Math.cos(rad) * dist),
        worldYMm: Math.round(Math.sin(rad) * dist),
        confidence: 0.9,
      };
      // La mesa aparece dos veces en el mismo sector (se confirma)
      const frameFurn = yaw === 0 || yaw === 15 ? [box] : [];
      mapper.ingestFrame([sample], frameFurn, 1500, { yawDeg: yaw, pitchDownDeg: 28 }, yaw * 100);
    }

    // Ruido de un solo frame que debe descartarse (< 2 observaciones)
    const noise = { ...box, id: 'noise', labelEs: 'Silla', rawClass: 'chair', suggestedPreset: null };
    mapper.ingestFrame([], [noise], 1500, { yawDeg: 180, pitchDownDeg: 28 }, 9999);

    const snap = mapper.buildSnapshot(50);
    expect(snap.isReadyToBuild).toBe(true);
    expect(snap.autoPolygonNormalized.length).toBeGreaterThanOrEqual(3);
    expect(snap.areaM2).toBeGreaterThan(5);
    expect(snap.furniture).toHaveLength(1);
    expect(snap.furniture[0].labelEs).toBe('Mesa');

    const scaled = scaleVerticesByReferenceWall(snap.autoPolygonNormalized, 0, 4000);
    const w0Len = Math.hypot(
      scaled.vertices[1].x - scaled.vertices[0].x,
      scaled.vertices[1].y - scaled.vertices[0].y
    );
    expect(w0Len).toBeCloseTo(4000, -2);

    const models = mappedFurnitureToCustomModels(
      snap.furniture,
      scaled.vertices,
      snap.worldOffsetX,
      snap.worldOffsetY,
      scaled.scaleFactor
    );
    expect(models).toHaveLength(1);
    expect(models[0].name).toContain('Mesa');
  });
});

describe('v0.6.0 native Google ARCore Depth result builder', () => {
  it('builds exact normalized millimeter room vertices from 6DoF ceiling corners', () => {
    const built = buildRoomFromARCoreResult(
      {
        ok: true,
        depthUsed: true,
        ceilingHeightMm: 2550,
        source: 'corners',
        cornersMm: [
          { x: -1200, y: -800, z: 2400 },
          { x: 2800, y: -800, z: 2410 },
          { x: 2800, y: 2400, z: 2405 },
          { x: -1200, y: 2400, z: 2398 },
        ],
      },
      10
    );

    expect(built).not.toBeNull();
    expect(built!.source).toBe('corners');
    expect(built!.depthUsed).toBe(true);
    expect(built!.ceilingHeightMm).toBe(2550);
    expect(built!.areaM2).toBe(12.8);
    expect(built!.vertices).toEqual([
      { x: 0, y: 0 },
      { x: 4000, y: 0 },
      { x: 4000, y: 3200 },
      { x: 0, y: 3200 },
    ]);
  });

  it('clusters coplanar vertical ARCore wall planes and intersects them into exact 4 corners', () => {
    const built = buildRoomFromARCoreResult(
      {
        ok: true,
        depthUsed: true,
        ceilingHeightMm: 2400,
        source: 'planes',
        wallPlanes: [
          // Muro norte (z=0), 2 parches coplanares
          { cxMm: 1000, czMm: 0, nx: 0, nz: 1, extentXMm: 1800, extentZMm: 2200 },
          { cxMm: 3000, czMm: 25, nx: 0.02, nz: 0.999, extentXMm: 1600, extentZMm: 2200 },
          // Muro este (x=4000)
          { cxMm: 4000, czMm: 1500, nx: -1, nz: 0, extentXMm: 2500, extentZMm: 2200 },
          // Muro sur (z=3000)
          { cxMm: 2000, czMm: 3000, nx: 0, nz: -1, extentXMm: 3200, extentZMm: 2200 },
          // Muro oeste (x=0), normal invertida
          { cxMm: 0, czMm: 1400, nx: -1, nz: 0, extentXMm: 2400, extentZMm: 2200 },
        ],
      },
      10
    );

    expect(built).not.toBeNull();
    expect(built!.source).toBe('planes');
    expect(built!.vertices).toHaveLength(4);
    expect(built!.areaM2).toBeCloseTo(12, 0);
  });

  it('builds room from Rust ARM64 voxelWallCornersMm and preserves exported OBJ mesh', () => {
    const sampleObj = 'o ARCore_Voxel_Scan\nv 0 0 0\nv 4 0 0\nv 4 2.4 0\nf 1 2 3\n';
    const built = buildRoomFromARCoreResult(
      {
        ok: true,
        depthUsed: true,
        ceilingHeightMm: 2450,
        voxelCount: 1840,
        meshObjText: sampleObj,
        source: 'voxels',
        cornersMm: [],
        voxelWallCornersMm: [
          { x: -100, y: -200 },
          { x: 3900, y: -200 },
          { x: 3900, y: 2800 },
          { x: -100, y: 2800 },
        ],
      },
      10
    );

    expect(built).not.toBeNull();
    expect(built!.source).toBe('voxels');
    expect(built!.voxelCount).toBe(1840);
    expect(built!.areaM2).toBe(12);
    expect(built!.meshObjText).toBe(sampleObj);
    expect(built!.vertices).toEqual([
      { x: 0, y: 0 },
      { x: 4000, y: 0 },
      { x: 4000, y: 3000 },
      { x: 0, y: 3000 },
    ]);
  });

  it('converts auto-detected VR door & window openings and filters invalid ones', () => {
    const built = buildRoomFromARCoreResult(
      {
        ok: true,
        depthUsed: true,
        ceilingHeightMm: 2400,
        voxelCount: 2500,
        source: 'voxels',
        voxelWallCornersMm: [
          { x: 0, y: 0 },
          { x: 6000, y: 0 },
          { x: 6000, y: 4000 },
          { x: 0, y: 4000 },
        ],
        detectedOpenings: [
          { wallIndex: 0, kind: 'door', offsetMm: 1000, widthMm: 900, heightMm: 2100, sillHeightMm: 0 },
          { wallIndex: 0, kind: 'window', offsetMm: 3500, widthMm: 1200, heightMm: 1200, sillHeightMm: 900 },
          // Fuera de rango -> debe filtrarse
          { wallIndex: 9, kind: 'door', offsetMm: 0, widthMm: 900, heightMm: 2100, sillHeightMm: 0 },
          { wallIndex: 1, kind: 'window', offsetMm: 500, widthMm: 1200, heightMm: 2000, sillHeightMm: 900 },
        ],
      },
      10
    );

    expect(built).not.toBeNull();
    expect(built!.openings).toHaveLength(2);
    expect(built!.openings[0].kind).toBe('door');
    expect(built!.openings[0].widthMm).toBe(900);
    expect(built!.openings[1].kind).toBe('window');
    expect(built!.openings[1].sillHeightMm).toBe(900);
  });
});

describe('v0.10.0 freehand sketch, irregular rooms & local Video-to-3D', () => {
  it('straightens crooked strokes, welds corners, closes U-shape & rescales by wall', () => {
    // Trazo levemente chueco de 4000 mm -> debe enderezarse exactamente a horizontal (y=0)
    const crooked = [
      { x: 0, y: 0 },
      { x: 1000, y: 80 },
      { x: 2500, y: 120 },
      { x: 4000, y: 180 },
    ];
    const segs = strokeToStraightSegments(crooked, {
      autoStraighten: true,
      snapGridMm: 50,
      allow45Deg: true,
    });
    expect(segs.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(segs[segs.length - 1].b.y - segs[0].a.y)).toBeLessThanOrEqual(50);

    // Planta en L dibujada a mano con extremos levemente separados -> debe soldar y cerrar 6 vértices
    const rawWallPairs = [
      { a: { x: 0, y: 0 }, b: { x: 4000, y: 0 } },
      { a: { x: 3920, y: 50 }, b: { x: 4000, y: 2000 } },
      { a: { x: 4000, y: 2050 }, b: { x: 2000, y: 2000 } },
      { a: { x: 1950, y: 2000 }, b: { x: 2000, y: 3500 } },
      { a: { x: 2000, y: 3550 }, b: { x: 0, y: 3500 } },
      { a: { x: 40, y: 3500 }, b: { x: 0, y: 60 } },
    ];
    const merged = snapAndMergeSegments([], rawWallPairs, 300);
    const room = extractClosedRoomFromSketch(merged, 10);
    expect(room.closed).toBe(true);
    expect(room.vertices.length).toBe(6);
    expect(room.areaM2).toBeGreaterThan(10);

    // Re-escalar muro 0 a exactamente 6.00 m
    const rescaled = rescalePolygonByWall(room.vertices, 0, 6000, 10);
    const len0 = Math.hypot(rescaled[1].x - rescaled[0].x, rescaled[1].y - rescaled[0].y);
    expect(Math.abs(len0 - 6000)).toBeLessThanOrEqual(30);

    // Pilares/muebles fijos se convierten en modelos 3D sin romper el perímetro
    const models = sketchObstaclesToCustomModels(
      [
        { id: 'p1', xMm: 1200, yMm: 800, widthMm: 300, depthMm: 300, heightMm: 2400, kind: 'pillar', label: 'Pilar 1' },
      ],
      room.originOffsetX,
      room.originOffsetY,
      1
    );
    expect(models).toHaveLength(1);
    expect(models[0].name).toBe('Pilar 1');
  });

  it('ranks sharp keyframes, filters flying pixels, fuses 3D OBJ & reports honest ranges', () => {
    const w = 32;
    const h = 24;
    const flat = new Uint8Array(w * h).fill(100);
    const sharpGray = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        sharpGray[y * w + x] = (x + y) % 2 === 0 ? 20 : 230;
      }
    }
    expect(computeLaplacianSharpness(sharpGray, w, h)).toBeGreaterThan(
      computeLaplacianSharpness(flat, w, h)
    );

    const picked = selectSharpKeyframes(
      [
        { timeSec: 0.1, sharpness: 10 },
        { timeSec: 0.4, sharpness: 250 },
        { timeSec: 2.0, sharpness: 30 },
        { timeSec: 2.3, sharpness: 400 },
      ],
      2
    );
    expect(picked).toHaveLength(2);
    expect(picked[0].sharpness).toBe(250);
    expect(picked[1].sharpness).toBe(400);

    const cleaned = filterFlyingPixels(
      [
        { nx: 0.1, boundaryNy: 0.5, kind: 'wall', distanceMm: 3000, worldXMm: 0, worldYMm: 0, confidence: 1 },
        { nx: 0.2, boundaryNy: 0.5, kind: 'wall', distanceMm: 850, worldXMm: 0, worldYMm: 0, confidence: 1 },
        { nx: 0.3, boundaryNy: 0.5, kind: 'wall', distanceMm: 3050, worldXMm: 0, worldYMm: 0, confidence: 1 },
      ],
      650
    );
    expect(cleaned).toHaveLength(2);

    const frameRgba = new Uint8ClampedArray(64 * 48 * 4);
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 64; x++) {
        const o = (y * 64 + x) * 4;
        const isCeil = y < 12;
        const isFloor = y > 34;
        const v = isCeil ? 225 : isFloor ? 90 : ((x >> 3) % 2 === 0 ? 155 : 135);
        frameRgba[o] = v;
        frameRgba[o + 1] = v;
        frameRgba[o + 2] = v;
        frameRgba[o + 3] = 255;
      }
    }
    const frames = Array.from({ length: 6 }, (_, i) => ({
      rgba: frameRgba,
      width: 64,
      height: 48,
      timeSec: i * 1.0,
      sharpness: 160,
    }));

    const report = reconstructFromVideoFrames(frames, {
      cameraHeightMm: 1500,
      ceilingHeightMm: 2400,
      durationSec: 6,
    });
    expect(report.vertices.length).toBeGreaterThanOrEqual(3);
    expect(report.confidenceScore).toBeGreaterThanOrEqual(5);
    expect(report.confidenceScore).toBeLessThanOrEqual(95);
    expect(report.widthRangeM[0]).toBeLessThanOrEqual(report.widthM);
    if (report.widthRangeM[1] === null) {
      expect(report.lowerBoundOnly).toBe(true);
    } else {
      expect(report.widthRangeM[1]).toBeGreaterThanOrEqual(report.widthM);
    }
    expect(report.meshObjText).toContain('o Video3D_Walls');

    const calibrated = calibrateVideoReportByWall(report, 0, 4.2);
    expect(calibrated.confidenceScore).toBeGreaterThanOrEqual(report.confidenceScore);
    const calWall0 = Math.hypot(
      calibrated.vertices[1].x - calibrated.vertices[0].x,
      calibrated.vertices[1].y - calibrated.vertices[0].y
    );
    expect(Math.abs(calWall0 - 4200)).toBeLessThanOrEqual(80);
  });

  it('fits irregular U-shaped rooms without flattening everything into a rectangle', () => {
    const pts: Array<{ x: number; y: number }> = [];
    const addLine = (x1: number, y1: number, x2: number, y2: number, steps: number) => {
      for (let i = 0; i < steps; i++) {
        const t = i / steps;
        pts.push({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t });
      }
    };
    addLine(-3000, -2000, -1000, -2000, 6);
    addLine(-1000, -2000, -1000, 0, 6);
    addLine(-1000, 0, 1000, 0, 6);
    addLine(1000, 0, 1000, -2000, 6);
    addLine(1000, -2000, 3000, -2000, 6);
    addLine(3000, -2000, 3000, 2000, 10);
    addLine(3000, 2000, -3000, 2000, 12);
    addLine(-3000, 2000, -3000, -2000, 10);

    const fit = fitArchitecturalRoomPolygon(pts, 50);
    expect(fit.normalizedPolygon.length).toBeGreaterThanOrEqual(6);
    expect(['l_shape', 'irregular']).toContain(fit.shapeKind);
  });
});

describe('v0.11.0 video-to-3d deep highlights (CIELAB palette, Monte Carlo, colored PLY & height map)', () => {
  it('computes gentle exposure gains and extracts dominant CIELAB room colors', () => {
    const gains = computeExposureGains([60, 120, 220]);
    expect(gains).toHaveLength(3);
    expect(gains[0]).toBeGreaterThan(1.0);
    expect(gains[2]).toBeLessThan(1.0);
    for (const g of gains) {
      expect(g).toBeGreaterThanOrEqual(0.75);
      expect(g).toBeLessThanOrEqual(1.35);
    }

    const rgb: number[] = [];
    for (let i = 0; i < 60; i++) rgb.push(240, 240, 235); // pared blanca cálida
    for (let i = 0; i < 30; i++) rgb.push(140, 95, 60); // piso madera
    for (let i = 0; i < 10; i++) rgb.push(40, 120, 200); // acento azul
    const palette = extractDominantRoomColors(rgb, 3);
    expect(palette.length).toBe(3);
    expect(palette[0].sharePct).toBeGreaterThanOrEqual(palette[1].sharePct);
    expect(palette[0].hex).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('computes Monte Carlo 90% uncertainty ranges with lower-bound mode on missing walls', () => {
    const wallPts = Array.from({ length: 24 }, (_, i) => {
      const ang = (i / 24) * Math.PI * 2;
      return { x: Math.cos(ang) * 2000, y: Math.sin(ang) * 1500 };
    });

    const full = runMonteCarloRoomUncertainty(wallPts, 4.0, 3.0, 12.0, {
      scaleSource: 'camera',
      coveragePct: 92,
      keyframesUsed: 24,
      fusedPointsCount: 200,
      avgSharpness: 150,
    });
    expect(full.lowerBoundOnly).toBe(false);
    expect(full.widthRangeM[1]).not.toBeNull();
    expect(full.widthRangeM[0]).toBeLessThanOrEqual(4.0);
    expect(full.widthRangeM[1]!).toBeGreaterThanOrEqual(4.0);

    const cal = runMonteCarloRoomUncertainty(wallPts, 4.0, 3.0, 12.0, {
      scaleSource: 'calibrated',
      coveragePct: 92,
      keyframesUsed: 24,
      fusedPointsCount: 200,
      avgSharpness: 150,
    });
    const fullSpread = full.areaRangeM2[1]! - full.areaRangeM2[0];
    const calSpread = cal.areaRangeM2[1]! - cal.areaRangeM2[0];
    expect(calSpread).toBeLessThanOrEqual(fullSpread);

    const partial = runMonteCarloRoomUncertainty(wallPts, 4.0, 3.0, 12.0, {
      scaleSource: 'camera',
      coveragePct: 40,
      keyframesUsed: 10,
      fusedPointsCount: 50,
      avgSharpness: 90,
    });
    expect(partial.lowerBoundOnly).toBe(true);
    expect(partial.widthRangeM[1]).toBeNull();
    expect(formatUncertaintyRange(partial.widthRangeM, 'm')).toContain('al menos');
  });

  it('parses colored ASCII .PLY clouds and toggles height heatmap losslessly', () => {
    const ply = [
      'ply',
      'format ascii 1.0',
      'element vertex 3',
      'property float x',
      'property float y',
      'property float z',
      'property uchar red',
      'property uchar green',
      'property uchar blue',
      'end_header',
      '0.0 0.0 0.0 255 0 0',
      '2.0 1.2 0.0 0 255 0',
      '4.0 2.4 0.0 0 0 255',
    ].join('\n');

    const group = parseAsciiPlyToGroup(ply);
    expect(group.children.length).toBe(1);
    const pts = group.children[0] as unknown as { geometry: { getAttribute(name: string): { array: Float32Array } } };
    expect(pts.geometry.getAttribute('position').array.length).toBe(9);
    expect(pts.geometry.getAttribute('color').array[0]).toBeCloseTo(1, 2);

    setScanColorMode(group, 'height');
    const heatR0 = pts.geometry.getAttribute('color').array[0];
    expect(heatR0).toBeLessThan(0.2);

    setScanColorMode(group, 'original');
    expect(pts.geometry.getAttribute('color').array[0]).toBeCloseTo(1, 2);
  });

  it('emits colored PLY, dominant palette & uncertainty fields from Video-to-3D', () => {
    const frameRgba = new Uint8ClampedArray(64 * 48 * 4);
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 64; x++) {
        const o = (y * 64 + x) * 4;
        const isCeil = y < 12;
        const isFloor = y > 34;
        const r = isCeil ? 235 : isFloor ? 120 : ((x >> 3) % 2 === 0 ? 190 : 165);
        const g = isCeil ? 235 : isFloor ? 95 : ((x >> 3) % 2 === 0 ? 185 : 160);
        const b = isCeil ? 240 : isFloor ? 70 : ((x >> 3) % 2 === 0 ? 180 : 155);
        frameRgba[o] = r;
        frameRgba[o + 1] = g;
        frameRgba[o + 2] = b;
        frameRgba[o + 3] = 255;
      }
    }
    const frames = Array.from({ length: 6 }, (_, i) => ({
      rgba: frameRgba,
      width: 64,
      height: 48,
      timeSec: i * 1.0,
      sharpness: 160,
    }));
    const report = reconstructFromVideoFrames(frames, {
      cameraHeightMm: 1500,
      ceilingHeightMm: 2400,
      durationSec: 6,
    });
    expect(report.plyText).toContain('format ascii 1.0');
    expect(report.plyText).toContain('property uchar red');
    expect(Array.isArray(report.palette)).toBe(true);
    expect(typeof report.lowerBoundOnly).toBe('boolean');
  });
});

describe('v0.12.0 performance & UX helpers', () => {
  it('computes room bounds cleanly in roomBounds module and matches sceneBuilder re-export', async () => {
    const { getRoomBounds: pureBounds } = await import('../roomBounds');
    const { getRoomBounds: sceneBounds } = await import('../sceneBuilder');
    const emptyRoom = {
      name: 'Vacío',
      vertices: [],
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [],
    };
    expect(pureBounds(emptyRoom)).toEqual(sceneBounds(emptyRoom));
    expect(pureBounds(emptyRoom).widthMm).toBe(4000);

    const lRoom = {
      name: 'L',
      vertices: [
        { x: 0, y: 0 },
        { x: 4000, y: 0 },
        { x: 4000, y: 2000 },
        { x: 2000, y: 2000 },
        { x: 2000, y: 3500 },
        { x: 0, y: 3500 },
      ],
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [],
    };
    expect(pureBounds(lRoom)).toEqual({
      minX: 0,
      maxX: 4000,
      minY: 0,
      maxY: 3500,
      widthMm: 4000,
      depthMm: 3500,
      centerX: 2000,
      centerY: 1750,
    });
    expect(pureBounds(lRoom)).toEqual(sceneBounds(lRoom));
  });

  it('projects sheetPrice cleanly onto cached compareStandardSheets rows', async () => {
    const { compareStandardSheets } = await import('../wasmBridge');
    const { STANDARD_SHEETS, createModelPreset } = await import('../types');
    const pieces = generateModelPieces(createModelPreset('estanteria'));
    const opts = {
      allowRotation: true,
      algorithm: 'maxrects' as const,
      respectGrain: true,
      trimMm: 10,
    };
    const base = compareStandardSheets(pieces, STANDARD_SHEETS, { ...opts, sheetPrice: 0 });
    const direct = compareStandardSheets(pieces, STANDARD_SHEETS, { ...opts, sheetPrice: 35000 });
    expect(base.length).toBe(direct.length);
    for (let i = 0; i < base.length; i++) {
      expect(base[i].totalSheets * 35000).toBe(direct[i].estimatedCost);
      expect(base[i].isRecommended).toBe(direct[i].isRecommended);
    }
  });
});

describe('v0.12.1 freehand sketcher 2D camera (pinch-zoom, pan & fit)', () => {
  it('zooms around cursor preserving world coordinate and clamps bounds', async () => {
    const {
      SKETCH_DEFAULT_VIEW_MM,
      SKETCH_MAX_VIEW_MM,
      SKETCH_MIN_VIEW_MM,
      fitSketchCameraToSegments,
      panSketchCamera,
      zoomSketchCameraAt,
    } = await import('../freehandSketch');

    const cam0 = { x: 0, y: 0, size: SKETCH_DEFAULT_VIEW_MM };
    const normX = 0.25;
    const normY = 0.75;
    const anchorX = cam0.x + normX * cam0.size;
    const anchorY = cam0.y + normY * cam0.size;

    const zoomedIn = zoomSketchCameraAt(cam0, 0.5, normX, normY);
    expect(zoomedIn.size).toBe(SKETCH_DEFAULT_VIEW_MM * 0.5);
    expect(zoomedIn.x + normX * zoomedIn.size).toBeCloseTo(anchorX, 4);
    expect(zoomedIn.y + normY * zoomedIn.size).toBeCloseTo(anchorY, 4);

    const tooClose = zoomSketchCameraAt(cam0, 0.01, 0.5, 0.5);
    expect(tooClose.size).toBe(SKETCH_MIN_VIEW_MM);

    const tooFar = zoomSketchCameraAt(cam0, 10, 0.5, 0.5);
    expect(tooFar.size).toBe(SKETCH_MAX_VIEW_MM);

    const panned = panSketchCamera(cam0, 0.1, -0.05);
    expect(panned.x).toBeCloseTo(-720, 4);
    expect(panned.y).toBeCloseTo(360, 4);

    const fit = fitSketchCameraToSegments([
      { id: 's1', a: { x: 1000, y: 1000 }, b: { x: 3550, y: 1000 } },
      { id: 's2', a: { x: 3550, y: 1000 }, b: { x: 3550, y: 4950 } },
    ]);
    expect(fit.x).toBeLessThan(1000);
    expect(fit.y).toBeLessThan(1000);
    expect(fit.x + fit.size).toBeGreaterThan(3550);
    expect(fit.y + fit.size).toBeGreaterThan(4950);
  });

  it('resizes walls orthogonally, removes collinear points & scales proportionally', async () => {
    const {
      removeCollinearRoomVertices,
      resizeRoomWallLength,
      scaleRoomVerticesProportional,
    } = await import('../roomBounds');

    const rect = [
      { x: 0, y: 0 },
      { x: 3000, y: 0 },
      { x: 3000, y: 2000 },
      { x: 0, y: 2000 },
    ];
    const widened = resizeRoomWallLength(rect, 0, 4200, 10);
    expect(widened[1].x - widened[0].x).toBe(4200);
    expect(widened[2].x - widened[3].x).toBe(4200); // mantiene ángulo de 90°
    expect(widened[2].y - widened[1].y).toBe(2000);

    const withExtra = [
      { x: 0, y: 0 },
      { x: 2550, y: 0 },
      { x: 2550, y: 3950 },
      { x: 1050, y: 3950 },
      { x: 1050, y: 2600 },
      { x: 0, y: 2600 },
      { x: 0, y: 1950 }, // punto extra colineal
      { x: 0, y: 1350 }, // punto extra colineal
    ];
    const cleaned = removeCollinearRoomVertices(withExtra);
    expect(cleaned.length).toBe(6);

    const scaled = scaleRoomVerticesProportional(rect, 0, 6000, 10);
    expect(scaled[1].x).toBe(6000);
    expect(scaled[2].y).toBe(4000);
  });
});

describe('v0.12.2 sketcher atomic undo/redo history', () => {
  it('undoes/redoes segments, doors, obstacles & scale without ghost entries', async () => {
    const {
      commitSketchSnapshot,
      createEmptySketchHistory,
      redoSketchHistory,
      undoSketchHistory,
    } = await import('../freehandSketch');

    let h = createEmptySketchHistory();
    expect(h.past.length).toBe(0);
    expect(h.future.length).toBe(0);

    // Commit idéntico no crea entrada fantasma
    h = commitSketchSnapshot(h, { ...h.present });
    expect(h.past.length).toBe(0);

    // Trazo 1
    h = commitSketchSnapshot(h, {
      ...h.present,
      segments: [{ id: 's1', a: { x: 0, y: 0 }, b: { x: 3000, y: 0 } }],
    });
    expect(h.past.length).toBe(1);

    // Obstáculo + puerta
    h = commitSketchSnapshot(h, {
      ...h.present,
      obstacles: [
        { id: 'o1', xMm: 200, yMm: 200, widthMm: 500, depthMm: 500, heightMm: 2400, kind: 'pillar', label: 'P1' },
      ],
      stampedDoors: [0],
    });
    expect(h.past.length).toBe(2);
    expect(h.present.obstacles.length).toBe(1);
    expect(h.present.stampedDoors).toEqual([0]);

    // Deshacer 1 paso
    h = undoSketchHistory(h);
    expect(h.present.obstacles.length).toBe(0);
    expect(h.present.stampedDoors).toEqual([]);
    expect(h.present.segments.length).toBe(1);
    expect(h.future.length).toBe(1);

    // Rehacer restaura obstáculo y puerta
    h = redoSketchHistory(h);
    expect(h.present.obstacles.length).toBe(1);
    expect(h.present.stampedDoors).toEqual([0]);

    // Deshacer todo y hacer un nuevo cambio limpia future
    h = undoSketchHistory(h);
    h = commitSketchSnapshot(h, {
      ...h.present,
      scaleOverride: { factor: 1.5, vertices: [{ x: 0, y: 0 }, { x: 4500, y: 0 }, { x: 4500, y: 3000 }] },
    });
    expect(h.future.length).toBe(0);
    expect(h.present.scaleOverride?.factor).toBe(1.5);
  });
});

describe('v0.12.3 exact mouse-to-world projection on wide PC viewports', () => {
  it('maps wide rectangular container coordinates matching preserveAspectRatio xMidYMid meet', async () => {
    const { clientPointToSketchWorld, SKETCH_DEFAULT_VIEW_MM } = await import('../freehandSketch');
    const rect = { left: 0, top: 0, width: 680, height: 440 };
    const cam = { x: 0, y: 0, size: SKETCH_DEFAULT_VIEW_MM };

    const center = clientPointToSketchWorld(340, 220, rect, cam);
    expect(center.x).toBeCloseTo(SKETCH_DEFAULT_VIEW_MM * 0.5, 4);
    expect(center.y).toBeCloseTo(SKETCH_DEFAULT_VIEW_MM * 0.5, 4);

    // En 680×440, el cuadrado centrado de 440×440 empieza en x=120 y termina en x=560
    const innerTopLeft = clientPointToSketchWorld(120, 0, rect, cam);
    expect(innerTopLeft.x).toBeCloseTo(0, 4);
    expect(innerTopLeft.y).toBeCloseTo(0, 4);

    const innerBottomRight = clientPointToSketchWorld(560, 440, rect, cam);
    expect(innerBottomRight.x).toBeCloseTo(SKETCH_DEFAULT_VIEW_MM, 4);
    expect(innerBottomRight.y).toBeCloseTo(SKETCH_DEFAULT_VIEW_MM, 4);
  });
});

describe('v0.12.4 inner-notch wall resize preserves outer room walls', () => {
  it('moves the concave inner corner instead of shrinking the top outer wall', async () => {
    const { resizeRoomWallLength } = await import('../roomBounds');
    // Habitación en L de 1.54 × 2.90 m con nicho inferior-izquierdo de 0.59 × 1.41 m
    const lRoom = [
      { x: 0, y: 0 },       // P0 top-left (outer)
      { x: 1540, y: 0 },    // P1 top-right (outer)
      { x: 1540, y: 2900 }, // P2 bottom-right (outer)
      { x: 590, y: 2900 },  // P3 bottom-inner (outer Y)
      { x: 590, y: 1490 },  // P4 concave inner corner
      { x: 0, y: 1490 },    // P5 left-outer
    ];

    // Editar muro P4 -> P5 (0.59 m -> 0.48 m)
    const resized = resizeRoomWallLength(lRoom, 4, 480, 10);
    const wallLen = (i: number) => {
      const a = resized[i];
      const b = resized[(i + 1) % resized.length];
      return Math.round(Math.hypot(b.x - a.x, b.y - a.y));
    };

    expect(wallLen(0)).toBe(1540); // Muro superior intacto (no se achica)
    expect(wallLen(1)).toBe(2900); // Muro derecho intacto
    expect(wallLen(4)).toBe(480);  // Muro del nicho actualizado a 0.48 m
    expect(wallLen(2)).toBe(1060); // Tramo inferior complementario (480 + 1060 = 1540)
  });
});

describe('v0.12.5 measure unit formatting and comma parsing (m / cm)', () => {
  it('formats and parses meters with comma and centimeters accurately', async () => {
    const { formatMeasureInput, formatWallLength, parseMeasureInputToMm } = await import('../roomBounds');

    expect(formatWallLength(2900, 'm')).toBe('2,90 m');
    expect(formatWallLength(490, 'm')).toBe('0,49 m');
    expect(formatWallLength(2900, 'cm')).toBe('290 cm');
    expect(formatWallLength(495, 'cm')).toBe('49,5 cm');

    expect(formatMeasureInput(2900, 'm')).toBe('2,90');
    expect(formatMeasureInput(2900, 'cm')).toBe('290');

    expect(parseMeasureInputToMm('2,90', 'm')).toBe(2900);
    expect(parseMeasureInputToMm('0,49', 'm')).toBe(490);
    expect(parseMeasureInputToMm('2.9', 'm')).toBe(2900);
    expect(parseMeasureInputToMm('49', 'cm')).toBe(490);
    expect(parseMeasureInputToMm('49,5', 'cm')).toBe(495);
    expect(parseMeasureInputToMm('154 cm', 'm')).toBe(1540);
    expect(parseMeasureInputToMm('abc', 'm')).toBeNull();
  });
});

describe('v0.12.6 wall resize modes: Cuadrar paredes (90° chain) vs Solo este muro', () => {
  it('squares slightly skewed adjacent walls back to 90° and supports single-wall resize', async () => {
    const { resizeRoomWallLength, resizeSingleWallOnly } = await import('../roomBounds');
    // Geometría en L con leve desfase de 60 mm en la pared vertical inferior
    const skewedL = [
      { x: 0, y: 0 },
      { x: 2240, y: 0 },
      { x: 2240, y: 4130 },
      { x: 650, y: 4130 }, // desfasado +60 mm respecto a x=590
      { x: 590, y: 1940 },
      { x: 0, y: 1940 },
    ];

    const squared = resizeRoomWallLength(skewedL, 4, 480, 10);
    // El muro vertical interior (P4 -> P3) queda exactamente a 90° (mismo X)
    expect(squared[4].x).toBe(squared[3].x);
    expect(squared[4].x).toBe(480);
    expect(squared[1].x - squared[0].x).toBe(2240); // borde superior intacto

    const single = resizeSingleWallOnly(skewedL, 4, 480, 10);
    expect(single[4].x).toBe(480);
    expect(single[3].x).toBe(650); // no movió la otra esquina
  });
});

describe('v0.12.7 T-junction split, dangling tail trim & 90° magnetic corner drag', () => {
  it('splits T-junctions, trims dangling tails & snaps dragged corners to 90°', async () => {
    const {
      moveSketchCornerWithSnap,
      removeDanglingSketchSegments,
      snapAndMergeSegments,
    } = await import('../freehandSketch');

    // Pared vertical larga con cola superior + 3 lados de rectángulo
    let segs = snapAndMergeSegments(
      [
        { id: 'v1', a: { x: 0, y: 0 }, b: { x: 0, y: 3000 } },
        { id: 'b1', a: { x: 0, y: 3000 }, b: { x: 2000, y: 3000 } },
        { id: 'v2', a: { x: 2000, y: 3000 }, b: { x: 2000, y: 1000 } },
      ],
      [{ a: { x: 2000, y: 1000 }, b: { x: 0, y: 1000 } }],
      200
    );
    // La pared vertical (0,0)->(0,3000) se dividió en (0,1000): ahora hay 5 tramos
    expect(segs.length).toBe(5);

    // Recortar sobrantes deja solo el rectángulo cerrado de 4 muros
    const trimmed = removeDanglingSketchSegments(segs);
    expect(trimmed.length).toBe(4);

    // Arrastrar esquina cercana a x=2000 imanta exactamente a 2000 con guía verde
    const moved = moveSketchCornerWithSnap(
      trimmed,
      { x: 2000, y: 1000 },
      { x: 2045, y: 980 },
      100
    );
    expect(moved.guideX).toBe(2000);
    expect(moved.guideY).toBe(1000);
    expect(moved.snappedPt).toEqual({ x: 2000, y: 1000 });
  });
});

describe('v0.12.8 locked walls constraint solver (measurements stay immovable)', () => {
  it('absorbs changes into unmeasured walls in both directions and rejects conflicts', async () => {
    const { resizeRoomWallWithLocks } = await import('../roomBounds');
    const { remapWallIndices } = await import('../freehandSketch');

    // L-shape del usuario: 295×267 cm, escalón inferior 189 / 59 / 106 / 208 cm
    const lRoom = [
      { x: 0, y: 0 },       // P0
      { x: 2950, y: 0 },    // P1  (muro 0: 295 cm)
      { x: 2950, y: 2670 }, // P2  (muro 1: 267 cm)
      { x: 1890, y: 2670 }, // P3  (muro 2: 106 cm)
      { x: 1890, y: 2080 }, // P4  (muro 3: 59 cm)
      { x: 0, y: 2080 },    // P5  (muro 4: 189 cm, muro 5: 208 cm)
    ];
    const lenOf = (verts: { x: number; y: number }[], i: number) => {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      return Math.round(Math.hypot(b.x - a.x, b.y - a.y));
    };

    // 1) Bloquear 106 cm (muro 2) y 59 cm (muro 3), cambiar 189 → 210 cm (muro 4)
    const r1 = resizeRoomWallWithLocks(lRoom, 4, 2100, [2, 3], 10);
    expect(r1.applied).toBe(true);
    expect(r1.violatedLocks).toEqual([]);
    expect(lenOf(r1.vertices, 2)).toBe(1060);
    expect(lenOf(r1.vertices, 3)).toBe(590);
    expect(lenOf(r1.vertices, 4)).toBe(2100);
    expect(lenOf(r1.vertices, 0)).toBe(3160); // superior absorbe 295 → 316 cm

    // 2) También bloquear 210 cm (muro 4), cambiar 208 → 220 cm (muro 5)
    const r2 = resizeRoomWallWithLocks(r1.vertices, 5, 2200, [2, 3, 4], 10);
    expect(r2.applied).toBe(true);
    expect(r2.violatedLocks).toEqual([]);
    expect(lenOf(r2.vertices, 2)).toBe(1060);
    expect(lenOf(r2.vertices, 3)).toBe(590);
    expect(lenOf(r2.vertices, 4)).toBe(2100);
    expect(lenOf(r2.vertices, 5)).toBe(2200);
    expect(lenOf(r2.vertices, 1)).toBe(2790); // derecha absorbe 267 → 279 cm

    // 3) Intentar cambiar muro superior 316 → 350 cm cuando ambos muros inferiores están bloqueados
    const r3 = resizeRoomWallWithLocks(r2.vertices, 0, 3500, [2, 3, 4], 10);
    expect(r3.applied).toBe(false);
    expect(r3.violatedLocks.length).toBeGreaterThan(0);
    expect(r3.vertices).toEqual(r2.vertices);

    // Remapeo de índices tras rotación de vértice inicial
    const rotated = [...r2.vertices.slice(2), ...r2.vertices.slice(0, 2)];
    expect(remapWallIndices(r2.vertices, rotated, [2, 3, 4])).toEqual([0, 1, 2]);
  });
});

describe('v0.12.9 furniture clamping inside room perimeter', () => {
  it('clamps furniture flush inside outer walls, L-notches, rotations, and oversized fallback', async () => {
    const { clampModelPositionToRoom, isModelFootprintInsidePolygon } = await import('../roomBounds');
    const { checkModelRoomWarnings } = await import('../modelGenerator');
    const { createModelPreset } = await import('../types');

    // Habitación en L del usuario: 295×267 cm con recorte inferior-izquierdo 62×59 cm
    const lRoomVerts = [
      { x: 0, y: 0 },
      { x: 2950, y: 0 },
      { x: 2950, y: 2670 },
      { x: 620, y: 2670 },
      { x: 620, y: 2080 },
      { x: 0, y: 2080 },
    ];
    const room = {
      name: 'Pieza L',
      vertices: lRoomVerts,
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [],
    };

    const desk = createModelPreset('escritorio', 'd1');
    desk.widthMm = 1200;
    desk.depthMm = 600;
    desk.rotationDeg = 0;

    // 1) Arrastrar hacia esquina superior-derecha más allá de los muros -> al ras en (2350, 300)
    const c1 = clampModelPositionToRoom(lRoomVerts, desk, 2800, -150, { x: 1500, y: 800 });
    expect(c1.clamped).toBe(true);
    expect(c1.posXMm).toBe(2350);
    expect(c1.posZMm).toBe(300);
    expect(
      checkModelRoomWarnings(room, [{ ...desk, posXMm: c1.posXMm, posZMm: c1.posZMm }])
    ).toEqual([]);

    // 2) Arrastrar dentro del recorte inferior-izquierdo (62×59 cm) -> queda al ras sin entrar
    const c2 = clampModelPositionToRoom(lRoomVerts, desk, 600, 2370, { x: 1220, y: 1780 });
    expect(c2.clamped).toBe(true);
    expect(
      isModelFootprintInsidePolygon(lRoomVerts, desk.widthMm, desk.depthMm, 0, c2.posXMm, c2.posZMm)
    ).toBe(true);
    expect(
      checkModelRoomWarnings(room, [{ ...desk, posXMm: c2.posXMm, posZMm: c2.posZMm }])
    ).toEqual([]);

    // 3) Rotar 90° pegado al muro superior -> empuja hacia adentro para que quepan las 4 esquinas
    const rotatedDesk = { ...desk, rotationDeg: 90 };
    const c3 = clampModelPositionToRoom(lRoomVerts, rotatedDesk, c1.posXMm, c1.posZMm);
    expect(c3.clamped).toBe(true);
    expect(c3.posZMm).toBe(600);
    expect(
      checkModelRoomWarnings(room, [{ ...rotatedDesk, posXMm: c3.posXMm, posZMm: c3.posZMm }])
    ).toEqual([]);

    // 4) Mueble más grande que el cuarto no explota y devuelve posición acotada al centro
    const huge = { widthMm: 5000, depthMm: 5000, rotationDeg: 0 };
    const c4 = clampModelPositionToRoom(lRoomVerts, huge, 9000, -4000);
    expect(c4.clamped).toBe(true);
    expect(Number.isFinite(c4.posXMm)).toBe(true);
    expect(Number.isFinite(c4.posZMm)).toBe(true);
  });
});

describe('v0.12.10 whole-wall segment drag & 90° straighten', () => {
  it('moves both endpoints together with welded corners, axis-lock & straightens diagonals', async () => {
    const { moveSketchSegmentWithSnap, straightenSketchSegment } = await import('../freehandSketch');

    const segs = [
      { id: 'top', a: { x: 0, y: 0 }, b: { x: 2100, y: 0 } },
      { id: 'right', a: { x: 2100, y: 0 }, b: { x: 2100, y: 2670 } },
      { id: 'bot', a: { x: 2100, y: 2670 }, b: { x: 0, y: 2670 } },
      { id: 'left', a: { x: 0, y: 2670 }, b: { x: 0, y: 0 } },
    ];

    // Mover pared derecha +300 mm en X con leve temblor vertical (+40 mm -> se fija en 0)
    const moved = moveSketchSegmentWithSnap(
      segs,
      'right',
      { x: 2100, y: 0 },
      { x: 2100, y: 2670 },
      300,
      40,
      120
    );
    expect(moved.delta).toEqual({ x: 300, y: 0 });
    const rightAfter = moved.segments.find((s) => s.id === 'right')!;
    const topAfter = moved.segments.find((s) => s.id === 'top')!;
    const botAfter = moved.segments.find((s) => s.id === 'bot')!;
    expect(rightAfter.a).toEqual({ x: 2400, y: 0 });
    expect(rightAfter.b).toEqual({ x: 2400, y: 2670 });
    expect(topAfter.b).toEqual({ x: 2400, y: 0 }); // soldada
    expect(botAfter.a).toEqual({ x: 2400, y: 2670 }); // soldada

    // Imán contra esquina externa (ej. columna alineada en x=2900)
    const snapped = moveSketchSegmentWithSnap(
      [...segs, { id: 'ref', a: { x: 2900, y: 500 }, b: { x: 2900, y: 1200 } }],
      'right',
      { x: 2100, y: 0 },
      { x: 2100, y: 2670 },
      740,
      0,
      120
    );
    expect(snapped.guideX).toBe(2900);
    expect(snapped.segments.find((s) => s.id === 'right')!.a.x).toBe(2900);
    expect(snapped.segments.find((s) => s.id === 'right')!.b.x).toBe(2900);

    // Enderezar pared inclinada (~268,2 cm como en captura del usuario)
    const slanted = [
      { id: 'top', a: { x: 0, y: 0 }, b: { x: 2100, y: 0 } },
      { id: 'right', a: { x: 2100, y: 0 }, b: { x: 1850, y: 2670 } },
      { id: 'bot', a: { x: 1850, y: 2670 }, b: { x: 0, y: 2670 } },
    ];
    const straight = straightenSketchSegment(slanted, 'right');
    const sRight = straight.find((s) => s.id === 'right')!;
    expect(sRight.a.x).toBe(sRight.b.x);
    expect(straight.find((s) => s.id === 'top')!.b.x).toBe(sRight.a.x);
    expect(straight.find((s) => s.id === 'bot')!.a.x).toBe(sRight.b.x);
  });
});

describe('v0.13.0 mobile-only camera gate & neural metric depth-to-wall projection', () => {
  it('gates camera scanning to mobile devices and extracts wall depth behind foreground furniture', async () => {
    const {
      extractWallColumnsFromDepthMap,
      getCenterDepthMeters,
      isMobileDevice,
    } = await import('../neuralDepthWeb');
    const { reconstructFromVideoFrames } = await import('../videoTo3D');

    // Detección mobile vs escritorio
    expect(isMobileDevice('Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0', 0, false, false)).toBe(false);
    expect(isMobileDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/131.0', 0, false, false)).toBe(false);
    expect(isMobileDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130.0 Mobile', 5, true, false)).toBe(true);
    expect(isMobileDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', 5, true, false)).toBe(true);
    expect(isMobileDevice('Desktop Browser', 0, false, true)).toBe(true);

    // Mapa métrico sintético: pared a 3.0 m en todo el cuadro, escritorio a 1.1 m en la parte baja
    const w = 48;
    const h = 36;
    const data = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        data[y * w + x] = y >= Math.floor(h * 0.56) ? 1.1 : 3.0;
      }
    }
    const depthMap = {
      data,
      width: w,
      height: h,
      isMetric: true,
      backend: 'webgpu' as const,
      modelId: 'depth-anything-v2-metric-indoor-small',
      inferenceMs: 42,
    };

    expect(getCenterDepthMeters(depthMap)).toBe(3.0);

    const detections = [
      {
        id: 'desk-1',
        rawClass: 'dining table',
        labelEs: 'Escritorio',
        category: 'furniture' as const,
        score: 0.9,
        nx: 0.25,
        ny: 0.52,
        nw: 0.5,
        nh: 0.44,
        suggestedPreset: 'escritorio' as const,
        approxSizeMm: { w: 1200, h: 750, d: 600 },
      },
    ];

    const cols = extractWallColumnsFromDepthMap(
      depthMap,
      detections,
      1500,
      { yawDeg: 0, pitchDownDeg: 0, ceilingHeightMm: 2400 },
      12
    );
    expect(cols.length).toBe(12);
    // Columna central detecta pared a ~3000 mm detrás del escritorio
    const centerCol = cols[6];
    expect(centerCol.kind).toBe('wall_behind_furniture');
    expect(centerCol.distanceMm).toBeGreaterThan(2700);
    expect(centerCol.distanceMm).toBeLessThan(3200);

    // Reconstrucción de video acepta columnas neuronales directamente
    const rgba = new Uint8ClampedArray(16 * 12 * 4).fill(180);
    const frames = [0, 1, 2, 3].map((i) => ({
      rgba,
      width: 16,
      height: 12,
      timeSec: i * 1.0,
      sharpness: 90,
      neuralColumns: cols,
      usedNeuralDepth: true,
    }));
    const report = reconstructFromVideoFrames(frames, {
      cameraHeightMm: 1500,
      ceilingHeightMm: 2400,
      durationSec: 4,
    });
    expect(report.usedNeuralDepth).toBe(true);
    expect(report.vertices.length).toBeGreaterThanOrEqual(3);
    expect(report.plyText).toContain('ply');
  });
});

describe('v0.13.1 walls aligned to interior line (no inward clipping)', () => {
  it('places 3D walls strictly outside room.vertices with zero overlap against flush furniture', () => {
    const room = {
      name: 'Pieza 168x267',
      vertices: [
        { x: 0, y: 0 },
        { x: 1680, y: 0 },
        { x: 1680, y: 2670 },
        { x: 0, y: 2670 },
      ],
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [],
    };
    const desk = createModelPreset('escritorio', 'desk-flush');
    desk.widthMm = 1200;
    desk.depthMm = 600;
    desk.posXMm = 1080; // pegado al muro derecho x=1680 (1080 + 600)
    desk.posZMm = 300;  // pegado al muro superior z=0 (300 - 300)
    desk.rotationDeg = 0;

    // 1) buildProjectGroup (exportación/legacy)
    const g1 = buildProjectGroup(room, [desk], 0, true);
    g1.updateMatrixWorld(true);
    const w1Top = g1.getObjectByName('Muro_1')!;
    const w1Right = g1.getObjectByName('Muro_2')!;
    const box1Top = new THREE.Box3().setFromObject(w1Top);
    const box1Right = new THREE.Box3().setFromObject(w1Right);
    expect(box1Top.max.z).toBeLessThanOrEqual(0.002);
    expect(box1Right.min.x).toBeGreaterThanOrEqual(1.678);
    disposeObject3D(g1);

    // 2) buildBatchedViewportGroup (viewport 3D)
    const batched = buildBatchedViewportGroup(room, [desk], 0, true);
    batched.updateMatrixWorld(true);
    const w2Top = batched.getObjectByName('Muro_1')!;
    const w2Right = batched.getObjectByName('Muro_2')!;
    const box2Top = new THREE.Box3().setFromObject(w2Top);
    const box2Right = new THREE.Box3().setFromObject(w2Right);
    expect(box2Top.max.z).toBeLessThanOrEqual(0.002);
    expect(box2Right.min.x).toBeGreaterThanOrEqual(1.678);
    disposeObject3D(batched);
  });
});

describe('v0.13.2 free-space subdivision, 4-way clearances & cm/m/mm detail units', () => {
  it('computes 4-way clearances, non-overlapping free zones & formats/parses cm/m/mm', async () => {
    const {
      computeModelClearances,
      computeRoomFreeSpaceZones,
      formatDetailLength,
      parseDetailInputToMm,
    } = await import('../roomBounds');

    const room = {
      name: 'Pieza L 168x267',
      vertices: [
        { x: 0, y: 0 },
        { x: 1680, y: 0 },
        { x: 1680, y: 2670 },
        { x: 620, y: 2670 },
        { x: 620, y: 2080 },
        { x: 0, y: 2080 },
      ],
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [],
    };
    const desk = createModelPreset('escritorio', 'desk-z');
    desk.widthMm = 1200;
    desk.heightMm = 750;
    desk.depthMm = 600;
    desk.posXMm = 1080; // [480..1680]
    desk.posZMm = 300;  // [0..600]
    desk.rotationDeg = 0;

    const clr = computeModelClearances(room, [desk], desk.id)!;
    expect(clr.left.distanceMm).toBe(480);
    expect(clr.right.distanceMm).toBe(0);
    expect(clr.top.distanceMm).toBe(0);
    expect(clr.bottom.distanceMm).toBe(2070);
    expect(clr.ceilingGapMm).toBe(1650);

    const fs = computeRoomFreeSpaceZones(room, [desk]);
    expect(fs.freeAreaM2).toBeCloseTo(3.4, 1);
    expect(fs.freePct).toBeGreaterThan(80);
    // Incluye la franja libre completa de 48 cm de ancho a la izquierda del escritorio (hasta el recorte en y=2080)
    const sideZone = fs.zones.find((z) => z.xMm === 0 && z.yMm === 0);
    expect(sideZone).toBeDefined();
    expect(sideZone!.widthMm).toBe(480);
    expect(sideZone!.depthMm).toBe(2080);
    // Ninguna zona libre se mete dentro del escritorio [480..1680]×[0..600]
    for (const z of fs.zones) {
      const overlapsDesk =
        z.xMm < 1680 && z.xMm + z.widthMm > 480 && z.yMm < 600 && z.yMm + z.depthMm > 0;
      expect(overlapsDesk).toBe(false);
    }

    expect(formatDetailLength(1200, 'cm')).toBe('120 cm');
    expect(formatDetailLength(1200, 'm')).toBe('1,20 m');
    expect(formatDetailLength(1200, 'mm')).toBe('1200 mm');
    expect(parseDetailInputToMm('1,20', 'm')).toBe(1200);
    expect(parseDetailInputToMm('48,5', 'cm')).toBe(485);
    expect(parseDetailInputToMm('600', 'mm')).toBe(600);
    expect(parseDetailInputToMm('1,2 m', 'cm')).toBe(1200);
  });
});

describe('v0.13.4 shape-first Video-to-3D orthogonal cleanup & shape presets', () => {
  it('cleans noisy L-shape polygons to 90° and builds rect/L/U templates from video bounds', async () => {
    const { buildShapeFromDetectedBounds, cleanOrthogonalRoomShape } = await import('../videoTo3D');

    // Forma L levemente chueca + micro-escalón de ruido de 180 mm
    const messyL = [
      { x: 0, y: 0 },
      { x: 2950, y: 40 },
      { x: 2930, y: 2670 },
      { x: 1060, y: 2650 },
      { x: 1050, y: 2080 },
      { x: 0, y: 2090 },
    ];
    const cleaned = cleanOrthogonalRoomShape(messyL, 350, 10);
    expect(cleaned.shapeLabel).toBe('l_shape');
    expect(cleaned.vertices.length).toBe(6);
    // Verificar ortogonalidad exacta (cada arista es H o V)
    for (let i = 0; i < cleaned.vertices.length; i++) {
      const a = cleaned.vertices[i];
      const b = cleaned.vertices[(i + 1) % cleaned.vertices.length];
      expect(a.x === b.x || a.y === b.y).toBe(true);
    }

    expect(buildShapeFromDetectedBounds('rect', 3000, 2500).length).toBe(4);
    expect(buildShapeFromDetectedBounds('l_shape', 3000, 2500).length).toBe(6);
    expect(buildShapeFromDetectedBounds('u_shape', 4000, 3000).length).toBe(8);
  });
});

describe('v0.13.5 mixed neural/fallback frames resilience', () => {
  it('reconstructs cleanly when some keyframes have neuralColumns and later frames fall back', async () => {
    const { reconstructFromVideoFrames } = await import('../videoTo3D');
    const w = 32;
    const h = 24;
    const makeRgba = (seed: number) => {
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const luma = y < h * 0.55 ? 165 : 70;
          const grad = ((x * 7 + y * 5 + seed * 11) % 25) - 12;
          buf[i] = Math.max(0, Math.min(255, luma + grad));
          buf[i + 1] = Math.max(0, Math.min(255, luma + grad));
          buf[i + 2] = Math.max(0, Math.min(255, luma + grad));
          buf[i + 3] = 255;
        }
      }
      return buf;
    };

    const neuralCols = Array.from({ length: 8 }, (_, idx) => {
      const yawRad = ((idx - 3.5) * 8 * Math.PI) / 180;
      const dist = 2400;
      return {
        nx: (idx + 0.5) / 8,
        boundaryNy: 0.55,
        ceilingNy: 0.2,
        source: 'both' as const,
        kind: 'wall' as const,
        distanceMm: dist,
        worldXMm: Math.round(Math.cos(yawRad) * dist),
        worldYMm: Math.round(Math.sin(yawRad) * dist),
        confidence: 0.9,
      };
    });

    const frames = [
      { rgba: makeRgba(1), width: w, height: h, timeSec: 0, sharpness: 120, neuralColumns: neuralCols, usedNeuralDepth: true },
      { rgba: makeRgba(2), width: w, height: h, timeSec: 0.8, sharpness: 110, neuralColumns: neuralCols, usedNeuralDepth: true },
      // Simula timeout/fallback neuronal en los frames siguientes
      { rgba: makeRgba(3), width: w, height: h, timeSec: 1.6, sharpness: 95 },
      { rgba: makeRgba(4), width: w, height: h, timeSec: 2.4, sharpness: 105 },
    ];

    const report = reconstructFromVideoFrames(frames, {
      cameraHeightMm: 1500,
      ceilingHeightMm: 2400,
      durationSec: 3.2,
    });

    expect(report.vertices.length).toBeGreaterThanOrEqual(4);
    expect(report.areaM2).toBeGreaterThan(0);
    expect(report.usedNeuralDepth).toBe(true);
    expect(report.keyframesUsed).toBe(4);
  });
});
