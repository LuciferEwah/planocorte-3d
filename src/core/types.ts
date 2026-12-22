export interface Point2D {
  x: number; // mm
  y: number; // mm
}

export interface RoomConfig {
  name: string;
  vertices: Point2D[];
  ceilingHeightMm: number;
  wallThicknessMm: number;
}

export type ModelPresetType =
  | 'estanteria'
  | 'mueble_base'
  | 'closet'
  | 'escritorio'
  | 'tabique';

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
}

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
}

export interface SheetSpec {
  id: string;
  name: string;
  widthMm: number;
  heightMm: number;
  kerfMm: number;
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
}

export interface NestingResult {
  sheets: PackedSheet[];
  oversizedPieces: CutPiece[];
  totalSheets: number;
  totalPieceAreaM2: number;
  totalSheetAreaM2: number;
  utilizationPct: number;
  wastePct: number;
}

export interface ProjectState {
  version: number;
  room: RoomConfig;
  models: CustomModel[];
  activeSheetId: string;
  customSheet: SheetSpec;
  allowRotation: boolean;
  cutDoneMap: Record<string, boolean>;
}

export const STANDARD_SHEETS: SheetSpec[] = [
  {
    id: 'melamina-1830x2500',
    name: 'Melamina 1830 × 2500 mm (Estándar CL)',
    widthMm: 2500,
    heightMm: 1830,
    kerfMm: 3,
  },
  {
    id: 'terciado-1220x2440',
    name: 'Terciado / OSB 1220 × 2440 mm',
    widthMm: 2440,
    heightMm: 1220,
    kerfMm: 3,
  },
  {
    id: 'mdf-1830x2440',
    name: 'MDF / Durolac 1830 × 2440 mm',
    widthMm: 2440,
    heightMm: 1830,
    kerfMm: 3,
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
    description: 'Ideal para cocina/taller con zócalo y puertas',
    defaultColor: '#b08968',
  },
  closet: {
    label: 'Closet / Clóset',
    description: 'Módulo alto con divisiones, repisas y puertas',
    defaultColor: '#cb997e',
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

export function createModelPreset(type: ModelPresetType, idSuffix = ''): CustomModel {
  const uid = `${type}-${Date.now()}${idSuffix ? `-${idSuffix}` : ''}`;
  switch (type) {
    case 'estanteria':
      return {
        id: uid,
        name: 'Estantería a medida',
        type,
        material: 'Melamina 18mm Roble',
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
      };
    case 'closet':
      return {
        id: uid,
        name: 'Closet 2 Cuerpos',
        type,
        material: 'Melamina 18mm Gris',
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
      };
  }
}

export function createInitialProjectState(): ProjectState {
  const initialShelf = createModelPreset('estanteria', 'demo');
  initialShelf.id = 'estanteria-demo';
  initialShelf.posXMm = 900;
  initialShelf.posZMm = 260;

  return {
    version: 1,
    room: structuredClone(ROOM_PRESETS.rectangular.room),
    models: [initialShelf],
    activeSheetId: STANDARD_SHEETS[0].id,
    customSheet: {
      id: 'custom',
      name: 'Plancha Personalizada',
      widthMm: 2440,
      heightMm: 1220,
      kerfMm: 3,
    },
    allowRotation: true,
    cutDoneMap: {},
  };
}
