import { generateModelPieces } from './modelGenerator';
import type { CustomModel, MountMode, Vec3, WallSubstrateType } from './types';

export interface WallSubstrateSpec {
  id: WallSubstrateType;
  label: string;
  shortLabel: string;
  description: string;
  maxShearKg: number;   // carga vertical admisible por anclaje (FS >= 3)
  maxTensionKg: number; // extracción admisible por anclaje (FS >= 3)
  fastener: string;
}

export const WALL_SUBSTRATES: Record<WallSubstrateType, WallSubstrateSpec> = {
  concreto: {
    id: 'concreto',
    label: 'Hormigón / Concreto armado',
    shortLabel: 'Concreto',
    description: 'Máxima capacidad estructural al corte y extracción.',
    maxShearKg: 60,
    maxTensionKg: 45,
    fastener: 'Perno expansión M8 o tarugo nylon Ø10×60 mm',
  },
  albanileria: {
    id: 'albanileria',
    label: 'Albañilería / Ladrillo',
    shortLabel: 'Ladrillo',
    description: 'Buena resistencia; evitar fijar en juntas o bordes.',
    maxShearKg: 35,
    maxTensionKg: 25,
    fastener: 'Tarugo nylon largo Ø10 o anclaje químico',
  },
  tabique_montante: {
    id: 'tabique_montante',
    label: 'Tabique fijado a montante (Madera/Metalcon)',
    shortLabel: 'Con montante',
    description: 'Requiere ubicar pies derechos cada 400–600 mm.',
    maxShearKg: 25,
    maxTensionKg: 20,
    fastener: 'Tirafondo Ø6×70 mm o tornillo estructural al montante',
  },
  tabique_falso: {
    id: 'tabique_falso',
    label: 'Tabiquería falsa (solo Volcanita / Yeso-cartón)',
    shortLabel: 'Falsa / Volcanita',
    description: 'Baja resistencia: no recomendada para muebles altos cargados.',
    maxShearKg: 10,
    maxTensionKg: 6,
    fastener: 'Tarugo mariposa / Molly metálico',
  },
};

export const WALL_SUBSTRATE_ORDER: WallSubstrateType[] = [
  'concreto',
  'albanileria',
  'tabique_montante',
  'tabique_falso',
];

export function getMaterialDensityKgM3(materialName: string): number {
  const mat = materialName.toLowerCase();
  if (mat.includes('durolac') || mat.includes('mdf')) return 750;
  if (mat.includes('melamina') || mat.includes('aglomerado') || mat.includes('mdp')) return 680;
  if (mat.includes('terciado') || mat.includes('contrachapado') || mat.includes('fenolico')) return 550;
  if (mat.includes('pino')) return 500;
  if (mat.includes('volcanita') || mat.includes('yeso') || mat.includes('osb')) return 700;
  return 650;
}

function getElasticModulusMPa(materialName: string): number {
  const mat = materialName.toLowerCase();
  if (mat.includes('terciado') || mat.includes('contrachapado') || mat.includes('pino')) return 6000;
  return 2800; // Melamina / MDF / aglomerado
}

export function getDefaultMountMode(model: CustomModel): MountMode {
  if (model.mountMode) return model.mountMode;
  if (model.type === 'mueble_aereo' || (model.elevationMm ?? 0) > 0) return 'wall_hung';
  if (model.type === 'closet' || model.type === 'closet_corredero') return 'wall_anchored';
  return 'floor';
}

export function getDefaultAnchorCount(widthMm: number): number {
  if (widthMm <= 1200) return 2;
  if (widthMm <= 2000) return 3;
  if (widthMm <= 2800) return 4;
  return 6;
}

export function getDefaultExtraLoadKg(model: CustomModel): number {
  if (typeof model.extraLoadKg === 'number' && Number.isFinite(model.extraLoadKg)) {
    return Math.max(0, model.extraLoadKg);
  }
  switch (model.type) {
    case 'closet':
    case 'closet_corredero':
      return 40;
    case 'estanteria':
    case 'cajonera':
    case 'mueble_aereo':
      return 25;
    case 'tabique':
      return 0;
    default:
      return 20;
  }
}

export type StabilityStatus = 'stable' | 'anchor_recommended' | 'requires_wall_mount';
export type AnchorStatus = 'safe' | 'caution' | 'overloaded';

export interface WallSubstrateResult {
  substrate: WallSubstrateSpec;
  anchorCount: number;
  shearPerAnchorKg: number;
  tensionPerAnchorKg: number;
  antiTipTensionPerAnchorKg: number;
  utilizationPct: number;
  /** Capacidad total máxima colgada al muro (incluye peso propio del mueble). */
  maxHungWeightKg: number;
  /** Carga útil extra máxima permitida cuando va colgado. */
  maxHungExtraLoadKg: number;
  status: AnchorStatus;
}

export interface ModelPhysicsReport {
  selfWeightKg: number;
  extraLoadKg: number;
  totalWeightKg: number;
  centerOfMassMm: Vec3;
  leftPct: number;
  rightPct: number;
  backPct: number;
  frontPct: number;
  heightToDepthRatio: number;
  frontMarginMm: number;
  tipSafetyFactor: number;
  standsOnOwn: boolean;
  mountMode: MountMode;
  stabilityStatus: StabilityStatus;
  stabilityMessage: string;
  shelfSagMm: number;
  shelfSpanMm: number;
  shelfSagWarning: string | null;
  anchorCount: number;
  selectedSubstrate: WallSubstrateType;
  wallComparisons: WallSubstrateResult[];
  selectedWallResult: WallSubstrateResult;
}

function round1(value: number): number {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Calcula peso propio, centro de gravedad 3D, estabilidad al volcamiento,
 * pandeo de repisas y capacidad de anclaje por tipo de muro.
 */
export function analyzeModelPhysics(model: CustomModel): ModelPhysicsReport {
  const pieces = generateModelPieces(model);
  const W = Math.max(100, model.widthMm);
  const H = Math.max(100, model.heightMm);
  const D = Math.max(40, model.depthMm);

  let selfWeightKg = 0;
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;

  let widestShelfSpanMm = 0;
  let widestShelfDepthMm = 0;
  let widestShelfThickMm = Math.max(9, model.thicknessMm);
  let widestShelfMat = model.material;
  let shelfCountForLoad = 0;

  for (const p of pieces) {
    const density = getMaterialDensityKgM3(p.material);
    const volM3 = (p.size3D.x * p.size3D.y * p.size3D.z) * 1e-9;
    const massKg = Math.max(0.01, volM3 * density);
    selfWeightKg += massKg;
    sumX += massKg * p.position3D.x;
    sumY += massKg * p.position3D.y;
    sumZ += massKg * p.position3D.z;

    const isHorizontalPanel =
      p.label.toLowerCase().includes('repisa') || p.label.toLowerCase().includes('cubierta');
    if (isHorizontalPanel) {
      shelfCountForLoad += 1;
      if (p.size3D.x > widestShelfSpanMm) {
        widestShelfSpanMm = p.size3D.x;
        widestShelfDepthMm = p.size3D.z;
        widestShelfThickMm = p.size3D.y;
        widestShelfMat = p.material;
      }
    }
  }

  const extraLoadKg = getDefaultExtraLoadKg(model);
  // Carga útil modelada distribuida ligeramente sobre la mitad superior interior
  const loadCenterY = H * 0.52;
  const loadCenterZ = 0;
  const totalWeightKg = Math.max(0.1, selfWeightKg + extraLoadKg);

  const cgX = (sumX + extraLoadKg * 0) / totalWeightKg;
  const cgY = (sumY + extraLoadKg * loadCenterY) / totalWeightKg;
  const cgZ = (sumZ + extraLoadKg * loadCenterZ) / totalWeightKg;

  // Porcentajes de distribución de peso (evitar divisiones por 0)
  const rightRatio = Math.max(0.05, Math.min(0.95, 0.5 + cgX / W));
  const frontRatio = Math.max(0.05, Math.min(0.95, 0.5 + cgZ / D));
  const rightPct = round1(rightRatio * 100);
  const leftPct = round1(100 - rightPct);
  const frontPct = round1(frontRatio * 100);
  const backPct = round1(100 - frontPct);

  const isWallHung = (model.elevationMm ?? 0) > 0 || model.mountMode === 'wall_hung';
  const mountMode: MountMode = isWallHung ? 'wall_hung' : getDefaultMountMode(model);
  const heightToDepthRatio = round2(H / D);
  const frontMarginMm = Math.max(1, D / 2 - cgZ);

  // Momento estabilizador vs momento de vuelco (pull horizontal + cajones abiertos)
  const g = 9.81;
  const stabilizingMomentNm = totalWeightKg * g * (frontMarginMm / 1000);
  const pullForceN = 50; // tirón frontal típico (~5 kgf)
  let overturningMomentNm = pullForceN * ((H * 0.8) / 1000);

  if ((model.drawers ?? 0) > 0 && !isWallHung) {
    const shiftedMassKg = extraLoadKg * 0.35 + selfWeightKg * 0.12;
    overturningMomentNm += shiftedMassKg * g * ((D * 0.6) / 1000);
  }

  const rawSafety = overturningMomentNm > 0 ? stabilizingMomentNm / overturningMomentNm : 99;
  const tipSafetyFactor = round2(Math.min(99, Math.max(0, rawSafety)));

  let stabilityStatus: StabilityStatus;
  let standsOnOwn: boolean;
  let stabilityMessage: string;

  if (isWallHung) {
    stabilityStatus = 'requires_wall_mount';
    standsOnOwn = false;
    stabilityMessage = 'Mueble suspendido: 100% del peso y torque recaen en el muro.';
  } else if (tipSafetyFactor >= 2.2 && heightToDepthRatio <= 3.5) {
    stabilityStatus = 'stable';
    standsOnOwn = true;
    stabilityMessage = 'Se afirma solo con buen margen de estabilidad al vuelco.';
  } else if (tipSafetyFactor >= 1.3) {
    stabilityStatus = 'anchor_recommended';
    standsOnOwn = true;
    stabilityMessage =
      'Se sostiene vacío/estático, pero por altura o cajones conviene apernarlo al muro (antivuelco).';
  } else {
    stabilityStatus = 'requires_wall_mount';
    standsOnOwn = false;
    stabilityMessage =
      'Alto riesgo de volcamiento hacia adelante. Obligatorio fijar al muro o aumentar profundidad.';
  }

  // Cálculo de pandeo (Euler-Bernoulli: δ = 5·q·L^4 / (384·E·I)) en la repisa más ancha
  let shelfSagMm = 0;
  let shelfSagWarning: string | null = null;
  if (widestShelfSpanMm >= 350 && widestShelfDepthMm >= 100 && extraLoadKg > 0) {
    const L = widestShelfSpanMm; // mm
    const b = widestShelfDepthMm; // mm
    const t = widestShelfThickMm; // mm
    const E = getElasticModulusMPa(widestShelfMat); // N/mm²
    const I = (b * t * t * t) / 12; // mm⁴
    const loadOnShelfKg = extraLoadKg / Math.max(1, shelfCountForLoad);
    const totalLoadN = loadOnShelfKg * g;
    const q = totalLoadN / L; // N/mm
    shelfSagMm = round2((5 * q * Math.pow(L, 4)) / (384 * E * I));
    const limitMm = L / 300;
    if (shelfSagMm > limitMm) {
      shelfSagWarning = `Posible pandeo de repisa (${widestShelfSpanMm} mm): flexión est. ${shelfSagMm.toFixed(1)} mm (límite ${limitMm.toFixed(1)} mm). Agrega 1 división vertical o sube espesor.`;
    }
  }

  // Análisis de anclaje al muro para los 4 sustratos
  const anchorCount = Math.max(
    2,
    Math.min(8, Math.floor(model.anchorCount ?? getDefaultAnchorCount(W)))
  );
  const dWallMm = Math.max(40, D / 2 + cgZ);
  const hArmMm = Math.max(120, H * 0.82);
  const leverRatio = dWallMm / hArmMm;

  const selectedSubstrate: WallSubstrateType = model.wallSubstrate ?? 'concreto';

  const wallComparisons: WallSubstrateResult[] = WALL_SUBSTRATE_ORDER.map((subId) => {
    const spec = WALL_SUBSTRATES[subId];
    const maxHungWeightKg = round1(
      anchorCount / (1 / spec.maxShearKg + leverRatio / spec.maxTensionKg)
    );
    const maxHungExtraLoadKg = round1(Math.max(0, maxHungWeightKg - selfWeightKg));

    const hungShear = totalWeightKg / anchorCount;
    const hungTension = (totalWeightKg * leverRatio) / anchorCount;
    const antiTipTension =
      overturningMomentNm > 0
        ? Math.max(0, (overturningMomentNm - stabilizingMomentNm * 0.45) / (hArmMm / 1000)) /
          g /
          anchorCount
        : 0;

    let shearPerAnchorKg: number;
    let tensionPerAnchorKg: number;
    let utilizationPct: number;

    if (mountMode === 'wall_hung') {
      shearPerAnchorKg = round1(hungShear);
      tensionPerAnchorKg = round1(hungTension);
      utilizationPct = round1(
        (hungShear / spec.maxShearKg + hungTension / spec.maxTensionKg) * 100
      );
    } else {
      // Apoyado en piso: el suelo carga el peso vertical; el muro solo frena el volcamiento
      shearPerAnchorKg = 0;
      tensionPerAnchorKg = round1(Math.max(0, antiTipTension));
      utilizationPct = round1((tensionPerAnchorKg / spec.maxTensionKg) * 100);
    }

    const status: AnchorStatus =
      utilizationPct <= 75 ? 'safe' : utilizationPct <= 100 ? 'caution' : 'overloaded';

    return {
      substrate: spec,
      anchorCount,
      shearPerAnchorKg,
      tensionPerAnchorKg,
      antiTipTensionPerAnchorKg: round1(Math.max(0, antiTipTension)),
      utilizationPct,
      maxHungWeightKg,
      maxHungExtraLoadKg,
      status,
    };
  });

  const selectedWallResult =
    wallComparisons.find((r) => r.substrate.id === selectedSubstrate) ?? wallComparisons[0];

  return {
    selfWeightKg: round1(selfWeightKg),
    extraLoadKg: round1(extraLoadKg),
    totalWeightKg: round1(totalWeightKg),
    centerOfMassMm: { x: Math.round(cgX), y: Math.round(cgY), z: Math.round(cgZ) },
    leftPct,
    rightPct,
    backPct,
    frontPct,
    heightToDepthRatio,
    frontMarginMm: Math.round(frontMarginMm),
    tipSafetyFactor,
    standsOnOwn,
    mountMode,
    stabilityStatus,
    stabilityMessage,
    shelfSagMm,
    shelfSpanMm: widestShelfSpanMm,
    shelfSagWarning,
    anchorCount,
    selectedSubstrate,
    wallComparisons,
    selectedWallResult,
  };
}
