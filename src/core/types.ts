export interface Point2D {
  x: number; // mm
  y: number; // mm
}

export type OpeningKind = 'door' | 'window';

export interface WallOpening {
  id: string;
  wallIndex: number;
  kind: OpeningKind;
  offsetMm: number; // distancia desde el inicio del muro (mm)
  widthMm: number;
  heightMm: number;
  sillHeightMm: number; // 0 para puertas, ej. 900 para ventanas
}

export interface RoomConfig {
  name: string;
  vertices: Point2D[];
  ceilingHeightMm: number;
  wallThicknessMm: number;
  openings?: WallOpening[];
}

export type ModelPresetType =
  | 'estanteria'
  | 'mueble_base'
  | 'closet'
  | 'escritorio'
  | 'tabique'
  | 'cajonera'
  | 'closet_corredero'
  | 'mueble_aereo'
  | 'rack_tv';

export type GrainDirection = 'none' | 'length' | 'width';
export type DoorStyle = 'hinged' | 'sliding';
export type OptimizerAlgorithm = 'maxrects' | 'guillotine';
export type WallSubstrateType = 'concreto' | 'albanileria' | 'tabique_montante' | 'tabique_falso';
export type MountMode = 'floor' | 'wall_anchored' | 'wall_hung';

export interface CustomModel {
  id: string;
  name: string;
  type: ModelPresetType;
  material: string;
  widthMm: number;
  heightMm: number;
  depthMm: number;
  thicknessMm: number;
  shelves: number;
  dividers: number;
  hasBackPanel: boolean;
  hasDoors: boolean;
  posXMm: number;
  posZMm: number;
  rotationDeg: number;
  color: string;
  // Campos v2 opcionales (retrocompatibles con JSON/localStorage v1)
  drawers?: number;
  elevationMm?: number;
  doorStyle?: DoorStyle;
  grainDirection?: GrainDirection;
  // Campos física / anclaje al muro
  mountMode?: MountMode;
  wallSubstrate?: WallSubstrateType;
  anchorCount?: number;
  extraLoadKg?: number;
}

export interface MaterialPreset {
  id: string;
  name: string;
  thicknessMm: number;
  color: string;
  grainDirection: GrainDirection;
}

export const MATERIAL_PRESETS: MaterialPreset[] = [
  {
    id: 'melamina-roble',
    name: 'Melamina 18mm Roble Natural',
    thicknessMm: 18,
    color: '#d4a373',
    grainDirection: 'length',
  },
  {
    id: 'melamina-blanca',
    name: 'Melamina 18mm Blanca',
    thicknessMm: 18,
    color: '#e2e8f0',
    grainDirection: 'none',
  },
  {
    id: 'melamina-grafito',
    name: 'Melamina 18mm Gris Grafito',
    thicknessMm: 18,
    color: '#64748b',
    grainDirection: 'none',
  },
  {
    id: 'melamina-nogal',
    name: 'Melamina 18mm Nogal Oscuro',
    thicknessMm: 18,
    color: '#8d5b3e',
    grainDirection: 'length',
  },
  {
    id: 'terciado-pino',
    name: 'Terciado 18mm Pino',
    thicknessMm: 18,
    color: '#dda15e',
    grainDirection: 'length',
  },
  {
    id: 'mdf-crudo',
    name: 'MDF 18mm Crudo',
    thicknessMm: 18,
    color: '#c4b59d',
    grainDirection: 'none',
  },
  {
    id: 'pino-volcanita',
    name: 'Pino 2x3" + Volcanita',
    thicknessMm: 45,
    color: '#94a3b8',
    grainDirection: 'none',
  },
];

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface CutPiece {
  id: string;
  modelId: string;
  modelName: string;
  label: string;
  material: string;
  thicknessMm: number;
  lengthMm: number; // Siempre >= widthMm para optimización de planchas
  widthMm: number;
  quantity: number;
  /** Tamaño real en espacio local 3D (mm): x=ancho, y=alto, z=profundidad */
  size3D: Vec3;
  /** Posición central local en espacio 3D del modelo (mm), base en y=0 */
  position3D: Vec3;
  /** Vector normalizado de separación para la vista explotada */
  explodeDir: Vec3;
  color: string;
  edgeBanding?: string;
  grainLocked?: boolean;
}

export interface AggregatedCutItem {
  key: string;
  label: string;
  modelNames: string[];
  material: string;
  thicknessMm: number;
  lengthMm: number;
  widthMm: number;
  quantity: number;
  areaM2: number;
  edgeBanding?: string;
  grainLocked?: boolean;
}

export interface SheetSpec {
  id: string;
  name: string;
  widthMm: number;
  heightMm: number;
  kerfMm: number;
  trimMm?: number;
}

export interface PlacedPiece {
  pieceId: string;
  label: string;
  modelName: string;
  x: number; // mm
  y: number; // mm
  w: number; // mm
  h: number; // mm
  rotated: boolean;
  color: string;
  grainLocked?: boolean;
  edgeBanding?: string;
  cutCode?: string;
}

export interface OffcutRect {
  x: number; // mm
  y: number; // mm
  w: number; // mm
  h: number; // mm
  areaM2: number;
}

export interface CutLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PackedSheet {
  index: number;
  material: string;
  thicknessMm: number;
  widthMm: number;
  heightMm: number;
  usedAreaMm2: number;
  utilizationPct: number;
  placements: PlacedPiece[];
  offcuts?: OffcutRect[];
  cutLines?: CutLine[];
}

export interface NestingResult {
  sheets: PackedSheet[];
  oversizedPieces: CutPiece[];
  totalSheets: number;
  totalPieceAreaM2: number;
  totalSheetAreaM2: number;
  utilizationPct: number;
  wastePct: number;
  algorithm?: OptimizerAlgorithm;
  totalOffcutAreaM2?: number;
}

export interface HardwareItem {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  notes: string;
}

export interface ScanTransform {
  scale: number;
  offsetXMm: number;
  offsetZMm: number;
  rotationDeg: number;
  opacity: number;
}

export const DEFAULT_SCAN_TRANSFORM: ScanTransform = {
  scale: 1,
  offsetXMm: 0,
  offsetZMm: 0,
  rotationDeg: 0,
  opacity: 0.45,
};

export interface ProjectState {
  version: number;
  room: RoomConfig;
  models: CustomModel[];
  activeSheetId: string;
  customSheet: SheetSpec;
  allowRotation: boolean;
  cutDoneMap: Record<string, boolean>;
  // Campos v2 opcionales
  optimizerAlgorithm?: OptimizerAlgorithm;
  respectGrain?: boolean;
  trimMm?: number;
  sheetPrice?: number;
  currencySymbol?: string;
}

export const STANDARD_SHEETS: SheetSpec[] = [
  {
    id: 'melamina-1830x2500',
    name: 'Melamina 1830 × 2500 mm (Estándar CL)',
    widthMm: 2500,
    heightMm: 1830,
    kerfMm: 3,
    trimMm: 0,
  },
  {
    id: 'terciado-1220x2440',
    name: 'Terciado / OSB 1220 × 2440 mm',
    widthMm: 2440,
    heightMm: 1220,
    kerfMm: 3,
    trimMm: 0,
  },
  {
    id: 'mdf-1830x2440',
    name: 'MDF / Durolac 1830 × 2440 mm',
    widthMm: 2440,
    heightMm: 1830,
    kerfMm: 3,
    trimMm: 0,
  },
];

export const ROOM_PRESETS: Record<string, { label: string; room: RoomConfig }> = {
  rectangular: {
    label: 'Rectangular (4×3.2 m)',
    room: {
      name: 'Pieza Principal',
      vertices: [
        { x: 0, y: 0 },
        { x: 4000, y: 0 },
        { x: 4000, y: 3200 },
        { x: 0, y: 3200 },
      ],
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [
        {
          id: 'puerta-demo',
          wallIndex: 2,
          kind: 'door',
          offsetMm: 600,
          widthMm: 800,
          heightMm: 2050,
          sillHeightMm: 0,
        },
        {
          id: 'ventana-demo',
          wallIndex: 1,
          kind: 'window',
          offsetMm: 900,
          widthMm: 1400,
          heightMm: 1200,
          sillHeightMm: 900,
        },
      ],
    },
  },
  en_l: {
    label: 'En L',
    room: {
      name: 'Living en L',
      vertices: [
        { x: 0, y: 0 },
        { x: 4800, y: 0 },
        { x: 4800, y: 2400 },
        { x: 2600, y: 2400 },
        { x: 2600, y: 4200 },
        { x: 0, y: 4200 },
      ],
      ceilingHeightMm: 2500,
      wallThicknessMm: 120,
      openings: [],
    },
  },
  cocina: {
    label: 'Cocina (3.6×2.4 m)',
    room: {
      name: 'Cocina',
      vertices: [
        { x: 0, y: 0 },
        { x: 3600, y: 0 },
        { x: 3600, y: 2400 },
        { x: 0, y: 2400 },
      ],
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [
        {
          id: 'ventana-cocina',
          wallIndex: 0,
          kind: 'window',
          offsetMm: 1200,
          widthMm: 1200,
          heightMm: 1000,
          sillHeightMm: 1100,
        },
      ],
    },
  },
  dormitorio: {
    label: 'Dormitorio (3.2×3.0 m)',
    room: {
      name: 'Dormitorio',
      vertices: [
        { x: 0, y: 0 },
        { x: 3200, y: 0 },
        { x: 3200, y: 3000 },
        { x: 0, y: 3000 },
      ],
      ceilingHeightMm: 2400,
      wallThicknessMm: 120,
      openings: [
        {
          id: 'puerta-dorm',
          wallIndex: 2,
          kind: 'door',
          offsetMm: 400,
          widthMm: 800,
          heightMm: 2050,
          sillHeightMm: 0,
        },
      ],
    },
  },
};

export const MODEL_TYPE_META: Record<
  ModelPresetType,
  { label: string; description: string; defaultColor: string }
> = {
  estanteria: {
    label: 'Estantería',
    description: 'Laterales, tapa, base, repisas y divisiones',
    defaultColor: '#d4a373',
  },
  mueble_base: {
    label: 'Mueble Base',
    description: 'Ideal para cocina/taller con zócalo, cajones y puertas',
    defaultColor: '#b08968',
  },
  closet: {
    label: 'Clóset',
    description: 'Módulo alto con divisiones, repisas y puertas abatibles',
    defaultColor: '#cb997e',
  },
  closet_corredero: {
    label: 'Clóset Corredero',
    description: 'Puertas correderas traslapadas, rieles y cajonera interior',
    defaultColor: '#a68a64',
  },
  cajonera: {
    label: 'Cajonera',
    description: 'Módulo con cajones completos (frente, caja y fondo 3mm)',
    defaultColor: '#bc6c25',
  },
  mueble_aereo: {
    label: 'Mueble Aéreo',
    description: 'Gabinete colgante de muro para cocina o taller',
    defaultColor: '#cbd5e1',
  },
  rack_tv: {
    label: 'Rack TV',
    description: 'Mueble bajo de 3 vanos con repisa central y puertas/cajones',
    defaultColor: '#8d5b3e',
  },
  escritorio: {
    label: 'Escritorio',
    description: 'Cubierta, patas laterales y faldón estructural',
    defaultColor: '#dda15e',
  },
  tabique: {
    label: 'Tabique / Muro',
    description: 'Soleras, pies derechos cada 400 mm y planchas',
    defaultColor: '#94a3b8',
  },
};

export const ALL_MODEL_TYPES: ModelPresetType[] = [
  'estanteria',
  'mueble_base',
  'mueble_aereo',
  'cajonera',
  'closet',
  'closet_corredero',
  'rack_tv',
  'escritorio',
  'tabique',
];

export function createModelPreset(type: ModelPresetType, idSuffix = ''): CustomModel {
  const uid = `${type}-${Date.now()}${idSuffix ? `-${idSuffix}` : ''}`;
  switch (type) {
    case 'estanteria':
      return {
        id: uid,
        name: 'Estantería a medida',
        type,
        material: 'Melamina 18mm Roble Natural',
        widthMm: 1200,
        heightMm: 1900,
        depthMm: 350,
        thicknessMm: 18,
        shelves: 4,
        dividers: 1,
        hasBackPanel: true,
        hasDoors: false,
        posXMm: 1000,
        posZMm: 220,
        rotationDeg: 0,
        color: MODEL_TYPE_META.estanteria.defaultColor,
        drawers: 0,
        elevationMm: 0,
        doorStyle: 'hinged',
        grainDirection: 'length',
      };
    case 'mueble_base':
      return {
        id: uid,
        name: 'Mueble Base Cocina',
        type,
        material: 'Melamina 18mm Blanca',
        widthMm: 1000,
        heightMm: 850,
        depthMm: 600,
        thicknessMm: 18,
        shelves: 1,
        dividers: 0,
        hasBackPanel: true,
        hasDoors: true,
        posXMm: 2500,
        posZMm: 350,
        rotationDeg: 0,
        color: MODEL_TYPE_META.mueble_base.defaultColor,
        drawers: 1,
        elevationMm: 0,
        doorStyle: 'hinged',
        grainDirection: 'none',
      };
    case 'closet':
      return {
        id: uid,
        name: 'Closet 2 Cuerpos',
        type,
        material: 'Melamina 18mm Gris Grafito',
        widthMm: 1600,
        heightMm: 2200,
        depthMm: 550,
        thicknessMm: 18,
        shelves: 4,
        dividers: 1,
        hasBackPanel: true,
        hasDoors: true,
        posXMm: 1200,
        posZMm: 320,
        rotationDeg: 0,
        color: MODEL_TYPE_META.closet.defaultColor,
        drawers: 0,
        elevationMm: 0,
        doorStyle: 'hinged',
        grainDirection: 'none',
      };
    case 'closet_corredero':
      return {
        id: uid,
        name: 'Clóset Corredero',
        type,
        material: 'Melamina 18mm Roble Natural',
        widthMm: 2000,
        heightMm: 2250,
        depthMm: 600,
        thicknessMm: 18,
        shelves: 4,
        dividers: 1,
        hasBackPanel: true,
        hasDoors: true,
        posXMm: 2000,
        posZMm: 360,
        rotationDeg: 0,
        color: MODEL_TYPE_META.closet_corredero.defaultColor,
        drawers: 3,
        elevationMm: 0,
        doorStyle: 'sliding',
        grainDirection: 'length',
      };
    case 'cajonera':
      return {
        id: uid,
        name: 'Cajonera 4 Cajones',
        type,
        material: 'Melamina 18mm Roble Natural',
        widthMm: 800,
        heightMm: 920,
        depthMm: 480,
        thicknessMm: 18,
        shelves: 0,
        dividers: 0,
        hasBackPanel: true,
        hasDoors: false,
        posXMm: 1800,
        posZMm: 300,
        rotationDeg: 0,
        color: MODEL_TYPE_META.cajonera.defaultColor,
        drawers: 4,
        elevationMm: 0,
        doorStyle: 'hinged',
        grainDirection: 'length',
      };
    case 'mueble_aereo':
      return {
        id: uid,
        name: 'Mueble Aéreo Cocina',
        type,
        material: 'Melamina 18mm Blanca',
        widthMm: 1000,
        heightMm: 700,
        depthMm: 350,
        thicknessMm: 18,
        shelves: 1,
        dividers: 0,
        hasBackPanel: true,
        hasDoors: true,
        posXMm: 2500,
        posZMm: 220,
        rotationDeg: 0,
        color: MODEL_TYPE_META.mueble_aereo.defaultColor,
        drawers: 0,
        elevationMm: 1450,
        doorStyle: 'hinged',
        grainDirection: 'none',
        mountMode: 'wall_hung',
        wallSubstrate: 'concreto',
        anchorCount: 2,
        extraLoadKg: 25,
      };
    case 'rack_tv':
      return {
        id: uid,
        name: 'Rack TV 3 Vanos',
        type,
        material: 'Melamina 18mm Nogal Oscuro',
        widthMm: 1800,
        heightMm: 550,
        depthMm: 420,
        thicknessMm: 18,
        shelves: 1,
        dividers: 2,
        hasBackPanel: true,
        hasDoors: true,
        posXMm: 2000,
        posZMm: 280,
        rotationDeg: 0,
        color: MODEL_TYPE_META.rack_tv.defaultColor,
        drawers: 0,
        elevationMm: 0,
        doorStyle: 'hinged',
        grainDirection: 'length',
      };
    case 'escritorio':
      return {
        id: uid,
        name: 'Escritorio Simple',
        type,
        material: 'Terciado 18mm Pino',
        widthMm: 1400,
        heightMm: 750,
        depthMm: 600,
        thicknessMm: 18,
        shelves: 1,
        dividers: 0,
        hasBackPanel: false,
        hasDoors: false,
        posXMm: 2000,
        posZMm: 1600,
        rotationDeg: 0,
        color: MODEL_TYPE_META.escritorio.defaultColor,
        drawers: 0,
        elevationMm: 0,
        doorStyle: 'hinged',
        grainDirection: 'length',
      };
    case 'tabique':
      return {
        id: uid,
        name: 'Tabique Divisorio',
        type,
        material: 'Pino 2x3" + Volcanita',
        widthMm: 2000,
        heightMm: 2400,
        depthMm: 90,
        thicknessMm: 45,
        shelves: 0,
        dividers: 0,
        hasBackPanel: true,
        hasDoors: false,
        posXMm: 2600,
        posZMm: 1500,
        rotationDeg: 90,
        color: MODEL_TYPE_META.tabique.defaultColor,
        drawers: 0,
        elevationMm: 0,
        doorStyle: 'hinged',
        grainDirection: 'none',
      };
  }
}

export function createInitialProjectState(): ProjectState {
  const initialShelf = createModelPreset('estanteria', 'demo');
  initialShelf.id = 'estanteria-demo';
  initialShelf.posXMm = 900;
  initialShelf.posZMm = 260;

  return {
    version: 2,
    room: structuredClone(ROOM_PRESETS.rectangular.room),
    models: [initialShelf],
    activeSheetId: STANDARD_SHEETS[0].id,
    customSheet: {
      id: 'custom',
      name: 'Plancha Personalizada',
      widthMm: 2440,
      heightMm: 1220,
      kerfMm: 3,
      trimMm: 10,
    },
    allowRotation: true,
    cutDoneMap: {},
    optimizerAlgorithm: 'maxrects',
    respectGrain: true,
    trimMm: 0,
    sheetPrice: 0,
    currencySymbol: '$',
  };
}

/**
 * Normaliza un objeto JSON/localStorage v1 o v2 en un ProjectState válido con defaults.
 */
export function normalizeProjectState(raw: unknown): ProjectState {
  const fallback = createInitialProjectState();
  if (!raw || typeof raw !== 'object') return fallback;
  const src = raw as Partial<ProjectState>;
  if (!src.room || !Array.isArray(src.room.vertices) || !Array.isArray(src.models)) {
    return fallback;
  }

  const validTypes = new Set<string>(ALL_MODEL_TYPES);
  const models: CustomModel[] = src.models
    .filter((m): m is CustomModel => Boolean(m && typeof m === 'object' && m.id && m.type))
    .map((m) => {
      const safeType: ModelPresetType = validTypes.has(m.type) ? m.type : 'estanteria';
      return {
        ...createModelPreset(safeType, 'norm'),
        ...m,
        type: safeType,
        drawers: Number.isFinite(m.drawers) ? Math.max(0, Math.floor(m.drawers!)) : 0,
        elevationMm: Number.isFinite(m.elevationMm)
          ? Math.max(0, m.elevationMm!)
          : safeType === 'mueble_aereo'
            ? 1450
            : 0,
        doorStyle: m.doorStyle === 'sliding' || safeType === 'closet_corredero' ? 'sliding' : 'hinged',
        grainDirection:
          m.grainDirection === 'length' || m.grainDirection === 'width' || m.grainDirection === 'none'
            ? m.grainDirection
            : 'none',
        mountMode:
          m.mountMode === 'floor' || m.mountMode === 'wall_anchored' || m.mountMode === 'wall_hung'
            ? m.mountMode
            : safeType === 'mueble_aereo'
              ? 'wall_hung'
              : safeType === 'closet' || safeType === 'closet_corredero'
                ? 'wall_anchored'
                : 'floor',
        wallSubstrate:
          m.wallSubstrate === 'concreto' ||
          m.wallSubstrate === 'albanileria' ||
          m.wallSubstrate === 'tabique_montante' ||
          m.wallSubstrate === 'tabique_falso'
            ? m.wallSubstrate
            : 'concreto',
        anchorCount: Number.isFinite(m.anchorCount) ? Math.max(2, Math.min(8, Math.floor(m.anchorCount!))) : undefined,
        extraLoadKg: Number.isFinite(m.extraLoadKg) ? Math.max(0, m.extraLoadKg!) : undefined,
      };
    });

  const openings: WallOpening[] = Array.isArray(src.room.openings)
    ? src.room.openings.filter(
        (o): o is WallOpening =>
          Boolean(
            o &&
              typeof o === 'object' &&
              (o.kind === 'door' || o.kind === 'window') &&
              Number.isFinite(o.wallIndex) &&
              Number.isFinite(o.widthMm) &&
              Number.isFinite(o.heightMm)
          )
      )
    : [];

  return {
    version: 2,
    room: {
      name: typeof src.room.name === 'string' && src.room.name.trim() ? src.room.name : 'Espacio',
      vertices: src.room.vertices.map((v) => ({
        x: Number.isFinite(v.x) ? v.x : 0,
        y: Number.isFinite(v.y) ? v.y : 0,
      })),
      ceilingHeightMm: Math.max(1500, Number(src.room.ceilingHeightMm) || 2400),
      wallThicknessMm: Math.max(50, Number(src.room.wallThicknessMm) || 120),
      openings,
    },
    models,
    activeSheetId: typeof src.activeSheetId === 'string' ? src.activeSheetId : STANDARD_SHEETS[0].id,
    customSheet: {
      ...fallback.customSheet,
      ...(src.customSheet && typeof src.customSheet === 'object' ? src.customSheet : {}),
    },
    allowRotation: typeof src.allowRotation === 'boolean' ? src.allowRotation : true,
    cutDoneMap: src.cutDoneMap && typeof src.cutDoneMap === 'object' ? { ...src.cutDoneMap } : {},
    optimizerAlgorithm: src.optimizerAlgorithm === 'guillotine' ? 'guillotine' : 'maxrects',
    respectGrain: typeof src.respectGrain === 'boolean' ? src.respectGrain : true,
    trimMm: Number.isFinite(src.trimMm) ? Math.max(0, src.trimMm!) : 0,
    sheetPrice: Number.isFinite(src.sheetPrice) ? Math.max(0, src.sheetPrice!) : 0,
    currencySymbol:
      typeof src.currencySymbol === 'string' && src.currencySymbol.trim()
        ? src.currencySymbol.trim()
        : '$',
  };
}
