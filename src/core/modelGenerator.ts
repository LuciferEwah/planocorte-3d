import { pointsInPolygonWasm } from './wasmBridge';
import type {
  AggregatedCutItem,
  CustomModel,
  CutPiece,
  HardwareItem,
  Point2D,
  RoomConfig,
  Vec3,
} from './types';

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, raw));
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function isModelGrainLocked(model: CustomModel): boolean {
  return (model.grainDirection ?? 'none') !== 'none';
}

function makePiece(
  model: CustomModel,
  key: string,
  label: string,
  size3D: Vec3,
  position3D: Vec3,
  explodeDir: Vec3,
  overrides?: {
    material?: string;
    thicknessMm?: number;
    color?: string;
    edgeBanding?: string;
    grainLocked?: boolean;
  }
): CutPiece {
  const sx = Math.max(1, Math.round(size3D.x));
  const sy = Math.max(1, Math.round(size3D.y));
  const sz = Math.max(1, Math.round(size3D.z));

  const thickness = overrides?.thicknessMm ?? Math.min(sx, sy, sz);
  const dims = [sx, sy, sz].sort((a, b) => b - a);
  const grainLocked = overrides?.grainLocked ?? isModelGrainLocked(model);

  return {
    id: `${model.id}::${key}`,
    modelId: model.id,
    modelName: model.name,
    label,
    material: overrides?.material ?? model.material,
    thicknessMm: Math.round(thickness),
    lengthMm: dims[0],
    widthMm: dims[1],
    quantity: 1,
    size3D: { x: sx, y: sy, z: sz },
    position3D,
    explodeDir,
    color: overrides?.color ?? model.color,
    edgeBanding: overrides?.edgeBanding,
    grainLocked,
  };
}

function standardDrawerDepthMm(availableDepthMm: number): number {
  const maxBoxD = Math.max(120, availableDepthMm - 20);
  const standards = [550, 500, 450, 400, 350, 300, 250, 200, 150];
  for (const s of standards) {
    if (s <= maxBoxD) return s;
  }
  return Math.max(120, Math.round(maxBoxD));
}

interface DrawerAssemblyOpts {
  key: string;
  label: string;
  centerX: number;
  centerY: number;
  frontW: number;
  frontH: number;
  cavityW: number;
  frontZ: number;
  boxD: number;
  explodeZ: number;
  internal?: boolean;
  frontColor?: string;
}

/**
 * Genera el despiece completo de un cajón con holgura real de 13 mm/lado para correderas telescópicas.
 */
function addDrawerAssembly(pieces: CutPiece[], m: CustomModel, opts: DrawerAssemblyOpts): void {
  const T = m.thicknessMm;
  const frontT = opts.internal ? 0 : T;
  const boxOuterW = Math.max(80, opts.cavityW - 26); // 13 mm por cada corredera telescópica
  const boxInnerW = Math.max(44, boxOuterW - 2 * T);
  const boxH = Math.max(60, Math.round(opts.frontH - 36));
  const sideColor = '#e9d8c4';

  const boxFrontZ = opts.frontZ - frontT / 2 - (opts.internal ? 0 : 1);
  const boxCenterZ = boxFrontZ - opts.boxD / 2;

  if (!opts.internal) {
    pieces.push(
      makePiece(
        m,
        `${opts.key}-frente`,
        `Frente cajón ${opts.label}`,
        { x: Math.max(50, opts.frontW), y: Math.max(50, opts.frontH), z: T },
        { x: opts.centerX, y: opts.centerY, z: opts.frontZ },
        { x: 0, y: 0, z: opts.explodeZ + 0.3 },
        { color: opts.frontColor ?? '#e6ccb2', edgeBanding: '4L' }
      )
    );
  }

  pieces.push(
    makePiece(
      m,
      `${opts.key}-lat-izq`,
      `Lateral izq. cajón ${opts.label}`,
      { x: T, y: boxH, z: opts.boxD },
      { x: opts.centerX - boxOuterW / 2 + T / 2, y: opts.centerY, z: boxCenterZ },
      { x: -0.25, y: 0, z: opts.explodeZ },
      { color: sideColor, edgeBanding: '1L' }
    ),
    makePiece(
      m,
      `${opts.key}-lat-der`,
      `Lateral der. cajón ${opts.label}`,
      { x: T, y: boxH, z: opts.boxD },
      { x: opts.centerX + boxOuterW / 2 - T / 2, y: opts.centerY, z: boxCenterZ },
      { x: 0.25, y: 0, z: opts.explodeZ },
      { color: sideColor, edgeBanding: '1L' }
    ),
    makePiece(
      m,
      `${opts.key}-contrafrente`,
      `Contrafrente cajón ${opts.label}`,
      { x: boxInnerW, y: boxH, z: T },
      { x: opts.centerX, y: opts.centerY, z: boxFrontZ - T / 2 },
      { x: 0, y: 0, z: opts.explodeZ + 0.12 },
      { color: sideColor, edgeBanding: '1L' }
    ),
    makePiece(
      m,
      `${opts.key}-trasera`,
      `Trasera cajón ${opts.label}`,
      { x: boxInnerW, y: boxH, z: T },
      { x: opts.centerX, y: opts.centerY, z: boxFrontZ - opts.boxD + T / 2 },
      { x: 0, y: 0, z: opts.explodeZ - 0.15 },
      { color: sideColor, edgeBanding: '1L' }
    ),
    makePiece(
      m,
      `${opts.key}-fondo`,
      `Fondo cajón 3 mm (${opts.label})`,
      { x: boxOuterW, y: 3, z: opts.boxD },
      { x: opts.centerX, y: opts.centerY - boxH / 2 + 1.5, z: boxCenterZ },
      { x: 0, y: -0.25, z: opts.explodeZ },
      {
        material: 'Durolac / MDF 3mm',
        thicknessMm: 3,
        color: '#e2e8f0',
        grainLocked: false,
      }
    )
  );
}

function generateEstanteria(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const backT = m.hasBackPanel ? 3 : 0;
  const innerW = Math.max(50, W - 2 * T);
  const innerH = Math.max(50, H - 2 * T);
  const innerD = Math.max(50, D - backT);

  pieces.push(
    makePiece(
      m,
      'lat-izq',
      'Lateral izquierdo',
      { x: T, y: H, z: D },
      { x: -W / 2 + T / 2, y: H / 2, z: 0 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'lat-der',
      'Lateral derecho',
      { x: T, y: H, z: D },
      { x: W / 2 - T / 2, y: H / 2, z: 0 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'base',
      'Base inferior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: T / 2, z: backT / 2 },
      { x: 0, y: -0.9, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'tapa',
      'Tapa superior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: H - T / 2, z: backT / 2 },
      { x: 0, y: 0.9, z: 0 },
      { edgeBanding: '1L' }
    )
  );

  const divCount = clampInt(m.dividers, 0, 4, 0);
  const bayCount = divCount + 1;
  const bayW = Math.max(40, (innerW - divCount * T) / bayCount);

  for (let d = 0; d < divCount; d++) {
    const xPos = -innerW / 2 + bayW * (d + 1) + T * d + T / 2;
    pieces.push(
      makePiece(
        m,
        `div-${d + 1}`,
        `División vertical ${d + 1}`,
        { x: T, y: innerH, z: innerD },
        { x: xPos, y: T + innerH / 2, z: backT / 2 },
        { x: 0, y: 0, z: 0.45 },
        { edgeBanding: '1L' }
      )
    );
  }

  const shelfCount = clampInt(m.shelves, 0, 10, 0);
  if (shelfCount > 0) {
    const stepY = innerH / (shelfCount + 1);
    for (let s = 0; s < shelfCount; s++) {
      const yPos = T + stepY * (s + 1);
      for (let b = 0; b < bayCount; b++) {
        const bayCenterX = -innerW / 2 + b * (bayW + T) + bayW / 2;
        pieces.push(
          makePiece(
            m,
            `rep-${s + 1}-b${b + 1}`,
            bayCount > 1 ? `Repisa ${s + 1} (cuerpo ${b + 1})` : `Repisa ${s + 1}`,
            { x: bayW, y: T, z: innerD },
            { x: bayCenterX, y: yPos, z: backT / 2 },
            { x: (b - (bayCount - 1) / 2) * 0.25, y: 0, z: 0.9 },
            { edgeBanding: '1L' }
          )
        );
      }
    }
  }

  if (m.hasBackPanel) {
    pieces.push(
      makePiece(
        m,
        'fondo',
        'Fondo MDF/Durolac 3 mm',
        { x: W, y: H, z: 3 },
        { x: 0, y: H / 2, z: -D / 2 + 1.5 },
        { x: 0, y: 0, z: -1.1 },
        {
          material: 'Durolac / MDF 3mm',
          thicknessMm: 3,
          color: '#e2e8f0',
          grainLocked: false,
        }
      )
    );
  }

  return pieces;
}

function generateMuebleBase(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const plinthH = Math.min(100, Math.round(H * 0.15));
  const bodyH = Math.max(120, H - plinthH);
  const backT = m.hasBackPanel ? 3 : 0;
  const drawerCount = clampInt(m.drawers, 0, 4, 0);
  const hasFront = m.hasDoors || drawerCount > 0;
  const frontT = hasFront ? T : 0;
  const innerW = Math.max(80, W - 2 * T);
  const innerD = Math.max(120, D - backT - frontT);

  pieces.push(
    makePiece(
      m,
      'lat-izq',
      'Lateral izquierdo',
      { x: T, y: bodyH, z: innerD + backT },
      { x: -W / 2 + T / 2, y: plinthH + bodyH / 2, z: -frontT / 2 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'lat-der',
      'Lateral derecho',
      { x: T, y: bodyH, z: innerD + backT },
      { x: W / 2 - T / 2, y: plinthH + bodyH / 2, z: -frontT / 2 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'base',
      'Base inferior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: plinthH + T / 2, z: backT / 2 - frontT / 2 },
      { x: 0, y: -0.7, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'zocalo-f',
      'Zócalo frontal',
      { x: W, y: plinthH, z: T },
      { x: 0, y: plinthH / 2, z: D / 2 - frontT - T / 2 - 40 },
      { x: 0, y: -1.1, z: 0.4 },
      { edgeBanding: '1L' }
    )
  );

  const railW = Math.min(100, innerD / 3);
  pieces.push(
    makePiece(
      m,
      'amarre-front',
      'Amarre superior frontal',
      { x: innerW, y: T, z: railW },
      { x: 0, y: H - T / 2, z: D / 2 - frontT - railW / 2 },
      { x: 0, y: 0.9, z: 0.3 }
    ),
    makePiece(
      m,
      'amarre-back',
      'Amarre superior trasero',
      { x: innerW, y: T, z: railW },
      { x: 0, y: H - T / 2, z: -D / 2 + backT + railW / 2 },
      { x: 0, y: 0.9, z: -0.3 }
    )
  );

  // Repisas internas (solo si hay zona de puertas/abierta)
  const shelfCount = m.hasDoors || drawerCount === 0 ? clampInt(m.shelves, 0, 6, 0) : 0;
  const topDrawerReserve = m.hasDoors && drawerCount > 0 ? Math.min(170, Math.round(bodyH * 0.28)) : 0;
  const doorZoneH = Math.max(80, bodyH - topDrawerReserve);
  const innerDoorH = Math.max(50, doorZoneH - 2 * T);

  for (let s = 0; s < shelfCount; s++) {
    const yPos = plinthH + T + (innerDoorH / (shelfCount + 1)) * (s + 1);
    pieces.push(
      makePiece(
        m,
        `rep-${s + 1}`,
        `Repisa interna ${s + 1}`,
        { x: innerW, y: T, z: Math.max(50, innerD - 20) },
        { x: 0, y: yPos, z: backT / 2 - frontT / 2 - 10 },
        { x: 0, y: 0, z: 0.7 },
        { edgeBanding: '1L' }
      )
    );
  }

  if (m.hasBackPanel) {
    // Si el fondo excede el ancho estándar de plancha (1800 mm), dividir en 2 hojas verticales (carpintería real)
    if (W > 1800 && bodyH > 1800) {
      const halfW = W / 2;
      pieces.push(
        makePiece(
          m,
          'fondo-1',
          'Fondo MDF/Durolac 3 mm (izq.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: -halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: -0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        ),
        makePiece(
          m,
          'fondo-2',
          'Fondo MDF/Durolac 3 mm (der.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    } else {
      pieces.push(
        makePiece(
          m,
          'fondo',
          'Fondo MDF/Durolac 3 mm',
          { x: W, y: bodyH, z: 3 },
          { x: 0, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    }
  }

  const gap = 3;
  const boxD = standardDrawerDepthMm(innerD);

  // Cajones
  if (drawerCount > 0 && m.hasDoors) {
    // Fila superior de cajón(es) + puertas inferiores
    const rowFrontH = topDrawerReserve - gap * 2;
    const rowCenterY = H - topDrawerReserve / 2;
    const rowCols = drawerCount;
    const colFrontW = (W - gap * (rowCols + 1)) / rowCols;
    const colCavityW = Math.max(100, (innerW - (rowCols - 1) * T) / rowCols);

    for (let i = 0; i < rowCols; i++) {
      const fx = -W / 2 + gap + colFrontW / 2 + i * (colFrontW + gap);
      const cx = -innerW / 2 + colCavityW / 2 + i * (colCavityW + T);
      addDrawerAssembly(pieces, m, {
        key: `cajon-${i + 1}`,
        label: `${i + 1}`,
        centerX: cx,
        centerY: rowCenterY,
        frontW: colFrontW,
        frontH: rowFrontH,
        cavityW: colCavityW,
        frontZ: D / 2 - T / 2,
        boxD,
        explodeZ: 0.75 + i * 0.15,
      });
      if (i < rowCols - 1) {
        pieces.push(
          makePiece(
            m,
            `div-cajon-${i + 1}`,
            `Separador cajones ${i + 1}`,
            { x: T, y: Math.max(50, topDrawerReserve - T), z: innerD },
            { x: -innerW / 2 + colCavityW * (i + 1) + T * i + T / 2, y: rowCenterY - T / 2, z: backT / 2 - frontT / 2 },
            { x: 0, y: 0.4, z: 0.3 }
          )
        );
      }
      // Evitar warning de variable no usada
      void fx;
    }
  } else if (drawerCount > 0 && !m.hasDoors) {
    // Columna completa de cajones
    const frontW = W - gap * 2;
    const frontH = (bodyH - gap * (drawerCount + 1)) / drawerCount;
    for (let i = 0; i < drawerCount; i++) {
      const centerY = plinthH + gap + frontH / 2 + i * (frontH + gap);
      addDrawerAssembly(pieces, m, {
        key: `cajon-${i + 1}`,
        label: `${i + 1}`,
        centerX: 0,
        centerY,
        frontW,
        frontH,
        cavityW: innerW,
        frontZ: D / 2 - T / 2,
        boxD,
        explodeZ: 0.55 + i * 0.25,
      });
    }
  }

  // Puertas inferiores o completas
  if (m.hasDoors) {
    const doorCount = W >= 600 ? 2 : 1;
    const doorW = Math.max(50, (W - 2 * (doorCount + 1)) / doorCount);
    const doorH = Math.max(50, doorZoneH - 4);
    for (let i = 0; i < doorCount; i++) {
      const xPos = -W / 2 + 2 + doorW / 2 + i * (doorW + 2);
      pieces.push(
        makePiece(
          m,
          `puerta-${i + 1}`,
          `Puerta ${i + 1}`,
          { x: doorW, y: doorH, z: T },
          { x: xPos, y: plinthH + doorZoneH / 2, z: D / 2 - T / 2 },
          { x: doorCount === 2 ? (i === 0 ? -0.45 : 0.45) : 0, y: 0, z: 1.35 },
          { color: '#e6ccb2', edgeBanding: '4L' }
        )
      );
    }
  }

  return pieces;
}

function generateCajonera(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const plinthH = 80;
  const bodyH = Math.max(200, H - plinthH);
  const backT = m.hasBackPanel ? 3 : 0;
  const innerW = Math.max(120, W - 2 * T);
  const innerD = Math.max(150, D - backT - T);

  pieces.push(
    makePiece(
      m,
      'lat-izq',
      'Lateral izquierdo',
      { x: T, y: bodyH, z: D - T },
      { x: -W / 2 + T / 2, y: plinthH + bodyH / 2, z: -T / 2 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'lat-der',
      'Lateral derecho',
      { x: T, y: bodyH, z: D - T },
      { x: W / 2 - T / 2, y: plinthH + bodyH / 2, z: -T / 2 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'base',
      'Base inferior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: plinthH + T / 2, z: backT / 2 - T / 2 },
      { x: 0, y: -0.7, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'tapa',
      'Tapa superior',
      { x: W, y: T, z: D },
      { x: 0, y: H - T / 2, z: 0 },
      { x: 0, y: 0.9, z: 0 },
      { edgeBanding: '4L' }
    ),
    makePiece(
      m,
      'zocalo',
      'Zócalo inferior',
      { x: W, y: plinthH, z: T },
      { x: 0, y: plinthH / 2, z: D / 2 - T - 35 },
      { x: 0, y: -1.1, z: 0.3 },
      { edgeBanding: '1L' }
    )
  );

  if (m.hasBackPanel) {
    // Si el fondo excede el ancho estándar de plancha (1800 mm), dividir en 2 hojas verticales (carpintería real)
    if (W > 1800 && bodyH > 1800) {
      const halfW = W / 2;
      pieces.push(
        makePiece(
          m,
          'fondo-1',
          'Fondo MDF/Durolac 3 mm (izq.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: -halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: -0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        ),
        makePiece(
          m,
          'fondo-2',
          'Fondo MDF/Durolac 3 mm (der.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    } else {
      pieces.push(
        makePiece(
          m,
          'fondo',
          'Fondo MDF/Durolac 3 mm',
          { x: W, y: bodyH, z: 3 },
          { x: 0, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    }
  }

  const drawerCount = clampInt(m.drawers, 1, 8, 4);
  const gap = 3;
  const frontAreaH = Math.max(120, bodyH - T);
  const frontW = W - gap * 2;
  const frontH = (frontAreaH - gap * (drawerCount + 1)) / drawerCount;
  const boxD = standardDrawerDepthMm(innerD);

  for (let i = 0; i < drawerCount; i++) {
    const centerY = plinthH + gap + frontH / 2 + i * (frontH + gap);
    addDrawerAssembly(pieces, m, {
      key: `cajon-${i + 1}`,
      label: `${i + 1}`,
      centerX: 0,
      centerY,
      frontW,
      frontH,
      cavityW: innerW,
      frontZ: D / 2 - T / 2,
      boxD,
      explodeZ: 0.5 + i * 0.25,
      frontColor: m.color,
    });
  }

  return pieces;
}

function generateCloset(m: CustomModel): CutPiece[] {
  const plinthH = 80;
  const pieces = generateEstanteria({
    ...m,
    heightMm: Math.max(400, m.heightMm - plinthH),
    depthMm: m.hasDoors ? Math.max(150, m.depthMm - m.thicknessMm) : m.depthMm,
  });

  for (const p of pieces) {
    p.position3D.y += plinthH;
    if (m.hasDoors) {
      p.position3D.z -= m.thicknessMm / 2;
    }
  }

  pieces.push(
    makePiece(
      m,
      'zocalo',
      'Zócalo inferior',
      { x: m.widthMm, y: plinthH, z: m.thicknessMm },
      { x: 0, y: plinthH / 2, z: m.depthMm / 2 - m.thicknessMm - 35 },
      { x: 0, y: -1.1, z: 0.3 },
      { edgeBanding: '1L' }
    )
  );

  if (m.hasDoors) {
    const bodyH = m.heightMm - plinthH;
    const doorCount = m.widthMm >= 900 ? 2 : 1;
    const gap = 3;
    const doorW = (m.widthMm - gap * (doorCount + 1)) / doorCount;
    const doorH = bodyH - gap * 2;
    for (let i = 0; i < doorCount; i++) {
      const xPos = -m.widthMm / 2 + gap + doorW / 2 + i * (doorW + gap);
      pieces.push(
        makePiece(
          m,
          `puerta-${i + 1}`,
          `Puerta closet ${i + 1}`,
          { x: doorW, y: doorH, z: m.thicknessMm },
          { x: xPos, y: plinthH + bodyH / 2, z: m.depthMm / 2 - m.thicknessMm / 2 },
          { x: doorCount === 2 ? (i === 0 ? -0.5 : 0.5) : 0, y: 0, z: 1.4 },
          { color: '#ddbea9', edgeBanding: '4L' }
        )
      );
    }
  }

  return pieces;
}

function generateClosetCorredero(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const plinthH = 80;
  const railRecess = 75; // espacio para rieles y puertas correderas
  const bodyH = Math.max(400, H - plinthH);
  const backT = m.hasBackPanel ? 3 : 0;
  const innerW = Math.max(200, W - 2 * T);
  const innerH = Math.max(200, bodyH - 2 * T);
  const innerD = Math.max(120, D - backT - railRecess);
  const interiorZ = -D / 2 + backT + innerD / 2;

  pieces.push(
    makePiece(
      m,
      'lat-izq',
      'Lateral izquierdo',
      { x: T, y: bodyH, z: D },
      { x: -W / 2 + T / 2, y: plinthH + bodyH / 2, z: 0 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'lat-der',
      'Lateral derecho',
      { x: T, y: bodyH, z: D },
      { x: W / 2 - T / 2, y: plinthH + bodyH / 2, z: 0 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'base',
      'Base inferior',
      { x: innerW, y: T, z: D - backT },
      { x: 0, y: plinthH + T / 2, z: backT / 2 },
      { x: 0, y: -0.7, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'tapa',
      'Tapa superior',
      { x: innerW, y: T, z: D - backT },
      { x: 0, y: H - T / 2, z: backT / 2 },
      { x: 0, y: 0.9, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'zocalo',
      'Zócalo inferior',
      { x: W, y: plinthH, z: T },
      { x: 0, y: plinthH / 2, z: D / 2 - T - 45 },
      { x: 0, y: -1.1, z: 0.3 },
      { edgeBanding: '1L' }
    )
  );

  // Divisiones y repisas retraídas 75 mm para paso de rieles
  const divCount = clampInt(m.dividers, 0, 4, 1);
  const bayCount = divCount + 1;
  const bayW = Math.max(120, (innerW - divCount * T) / bayCount);

  for (let d = 0; d < divCount; d++) {
    const xPos = -innerW / 2 + bayW * (d + 1) + T * d + T / 2;
    pieces.push(
      makePiece(
        m,
        `div-${d + 1}`,
        `División vertical ${d + 1}`,
        { x: T, y: innerH, z: innerD },
        { x: xPos, y: plinthH + T + innerH / 2, z: interiorZ },
        { x: 0, y: 0, z: 0.35 },
        { edgeBanding: '1L' }
      )
    );
  }

  const shelfCount = clampInt(m.shelves, 0, 10, 4);
  if (shelfCount > 0) {
    const stepY = innerH / (shelfCount + 1);
    for (let s = 0; s < shelfCount; s++) {
      const yPos = plinthH + T + stepY * (s + 1);
      for (let b = 0; b < bayCount; b++) {
        const bayCenterX = -innerW / 2 + b * (bayW + T) + bayW / 2;
        pieces.push(
          makePiece(
            m,
            `rep-${s + 1}-b${b + 1}`,
            bayCount > 1 ? `Repisa ${s + 1} (cuerpo ${b + 1})` : `Repisa ${s + 1}`,
            { x: bayW, y: T, z: innerD },
            { x: bayCenterX, y: yPos, z: interiorZ },
            { x: (b - (bayCount - 1) / 2) * 0.2, y: 0, z: 0.65 },
            { edgeBanding: '1L' }
          )
        );
      }
    }
  }

  // Cajonera interior opcional en el cuerpo 1
  const internalDrawers = clampInt(m.drawers, 0, 4, 0);
  if (internalDrawers > 0) {
    const bay1X = -innerW / 2 + bayW / 2;
    const boxD = standardDrawerDepthMm(innerD);
    const drwH = 165;
    for (let i = 0; i < internalDrawers; i++) {
      addDrawerAssembly(pieces, m, {
        key: `cajon-int-${i + 1}`,
        label: `int. ${i + 1}`,
        centerX: bay1X,
        centerY: plinthH + T + drwH / 2 + i * (drwH + 10) + 12,
        frontW: bayW - 6,
        frontH: drwH,
        cavityW: bayW,
        frontZ: -D / 2 + backT + innerD,
        boxD,
        explodeZ: 0.8 + i * 0.18,
        internal: true,
      });
    }
  }

  if (m.hasBackPanel) {
    // Si el fondo excede el ancho estándar de plancha (1800 mm), dividir en 2 hojas verticales (carpintería real)
    if (W > 1800 && bodyH > 1800) {
      const halfW = W / 2;
      pieces.push(
        makePiece(
          m,
          'fondo-1',
          'Fondo MDF/Durolac 3 mm (izq.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: -halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: -0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        ),
        makePiece(
          m,
          'fondo-2',
          'Fondo MDF/Durolac 3 mm (der.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    } else {
      pieces.push(
        makePiece(
          m,
          'fondo',
          'Fondo MDF/Durolac 3 mm',
          { x: W, y: bodyH, z: 3 },
          { x: 0, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    }
  }

  // Puertas correderas traslapadas (3 si ancho >= 1800 mm, 2 si es menor)
  if (m.hasDoors) {
    const doorCount = W >= 1800 ? 3 : 2;
    const overlap = 25;
    const doorW = Math.max(200, (W - 2 * T + overlap * (doorCount - 1)) / doorCount);
    const doorH = Math.max(200, bodyH - 45); // descuento de riel superior/inferior
    const backTrackZ = D / 2 - railRecess / 2 - T / 2 - 4;
    const frontTrackZ = D / 2 - T / 2 - 6;

    for (let i = 0; i < doorCount; i++) {
      const startX = -W / 2 + T + i * (doorW - overlap);
      const centerX = startX + doorW / 2;
      const isFront = i % 2 === 1;
      pieces.push(
        makePiece(
          m,
          `corredera-${i + 1}`,
          `Puerta corredera ${i + 1}`,
          { x: doorW, y: doorH, z: T },
          { x: centerX, y: plinthH + 22 + doorH / 2, z: isFront ? frontTrackZ : backTrackZ },
          { x: (i - (doorCount - 1) / 2) * 0.45, y: 0, z: isFront ? 1.55 : 1.15 },
          { color: isFront ? '#e6ccb2' : '#d5bdaf', edgeBanding: '4L' }
        )
      );
    }
  }

  return pieces;
}

function generateMuebleAereo(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const backT = m.hasBackPanel ? 3 : 0;
  const doorT = m.hasDoors ? T : 0;
  const innerW = Math.max(60, W - 2 * T);
  const innerH = Math.max(60, H - 2 * T);
  const innerD = Math.max(60, D - backT - doorT);

  pieces.push(
    makePiece(
      m,
      'lat-izq',
      'Lateral izquierdo',
      { x: T, y: H, z: D - doorT },
      { x: -W / 2 + T / 2, y: H / 2, z: -doorT / 2 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'lat-der',
      'Lateral derecho',
      { x: T, y: H, z: D - doorT },
      { x: W / 2 - T / 2, y: H / 2, z: -doorT / 2 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'base',
      'Base inferior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: T / 2, z: backT / 2 - doorT / 2 },
      { x: 0, y: -0.9, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'tapa',
      'Tapa superior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: H - T / 2, z: backT / 2 - doorT / 2 },
      { x: 0, y: 0.9, z: 0 },
      { edgeBanding: '1L' }
    )
  );

  const divCount = clampInt(m.dividers, 0, 4, 0);
  const bayCount = divCount + 1;
  const bayW = Math.max(40, (innerW - divCount * T) / bayCount);

  for (let d = 0; d < divCount; d++) {
    const xPos = -innerW / 2 + bayW * (d + 1) + T * d + T / 2;
    pieces.push(
      makePiece(
        m,
        `div-${d + 1}`,
        `División vertical ${d + 1}`,
        { x: T, y: innerH, z: innerD },
        { x: xPos, y: H / 2, z: backT / 2 - doorT / 2 },
        { x: 0, y: 0, z: 0.45 },
        { edgeBanding: '1L' }
      )
    );
  }

  const shelfCount = clampInt(m.shelves, 0, 6, 1);
  if (shelfCount > 0) {
    const stepY = innerH / (shelfCount + 1);
    for (let s = 0; s < shelfCount; s++) {
      const yPos = T + stepY * (s + 1);
      for (let b = 0; b < bayCount; b++) {
        const bayCenterX = -innerW / 2 + b * (bayW + T) + bayW / 2;
        pieces.push(
          makePiece(
            m,
            `rep-${s + 1}-b${b + 1}`,
            bayCount > 1 ? `Repisa ${s + 1} (cuerpo ${b + 1})` : `Repisa ${s + 1}`,
            { x: bayW, y: T, z: Math.max(50, innerD - 15) },
            { x: bayCenterX, y: yPos, z: backT / 2 - doorT / 2 - 7 },
            { x: 0, y: 0, z: 0.75 },
            { edgeBanding: '1L' }
          )
        );
      }
    }
  }

  if (m.hasBackPanel) {
    pieces.push(
      makePiece(
        m,
        'fondo',
        'Fondo MDF/Durolac 3 mm',
        { x: W, y: H, z: 3 },
        { x: 0, y: H / 2, z: -D / 2 + 1.5 },
        { x: 0, y: 0, z: -1.1 },
        {
          material: 'Durolac / MDF 3mm',
          thicknessMm: 3,
          color: '#e2e8f0',
          grainLocked: false,
        }
      )
    );
  }

  if (m.hasDoors) {
    const doorCount = W >= 600 ? 2 : 1;
    const gap = 2;
    const doorW = Math.max(50, (W - gap * (doorCount + 1)) / doorCount);
    const doorH = Math.max(50, H - gap * 2);
    for (let i = 0; i < doorCount; i++) {
      const xPos = -W / 2 + gap + doorW / 2 + i * (doorW + gap);
      pieces.push(
        makePiece(
          m,
          `puerta-${i + 1}`,
          `Puerta aérea ${i + 1}`,
          { x: doorW, y: doorH, z: T },
          { x: xPos, y: H / 2, z: D / 2 - T / 2 },
          { x: doorCount === 2 ? (i === 0 ? -0.45 : 0.45) : 0, y: 0, z: 1.35 },
          { color: '#f1f5f9', edgeBanding: '4L' }
        )
      );
    }
  }

  return pieces;
}

function generateRackTV(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const plinthH = 100;
  const bodyH = Math.max(180, H - plinthH);
  const backT = m.hasBackPanel ? 3 : 0;
  const drawerCount = clampInt(m.drawers, 0, 4, 0);
  const hasFront = m.hasDoors || drawerCount > 0;
  const frontT = hasFront ? T : 0;
  const innerW = Math.max(180, W - 2 * T);
  const innerH = Math.max(120, bodyH - 2 * T);
  const innerD = Math.max(120, D - backT - frontT);

  pieces.push(
    makePiece(
      m,
      'lat-izq',
      'Lateral izquierdo',
      { x: T, y: bodyH, z: D - frontT },
      { x: -W / 2 + T / 2, y: plinthH + bodyH / 2, z: -frontT / 2 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'lat-der',
      'Lateral derecho',
      { x: T, y: bodyH, z: D - frontT },
      { x: W / 2 - T / 2, y: plinthH + bodyH / 2, z: -frontT / 2 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'base',
      'Base inferior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: plinthH + T / 2, z: backT / 2 - frontT / 2 },
      { x: 0, y: -0.7, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'tapa',
      'Cubierta superior TV',
      { x: W, y: T, z: D },
      { x: 0, y: H - T / 2, z: 0 },
      { x: 0, y: 0.9, z: 0 },
      { edgeBanding: '4L' }
    ),
    makePiece(
      m,
      'zocalo',
      'Zócalo / patas frontales',
      { x: W - 60, y: plinthH, z: T },
      { x: 0, y: plinthH / 2, z: D / 2 - frontT - 40 },
      { x: 0, y: -1.1, z: 0.3 },
      { edgeBanding: '1L' }
    )
  );

  // 3 vanos por defecto (2 divisiones)
  const divCount = clampInt(m.dividers, 1, 4, 2);
  const bayCount = divCount + 1;
  const bayW = Math.max(80, (innerW - divCount * T) / bayCount);

  for (let d = 0; d < divCount; d++) {
    const xPos = -innerW / 2 + bayW * (d + 1) + T * d + T / 2;
    pieces.push(
      makePiece(
        m,
        `div-${d + 1}`,
        `División vertical ${d + 1}`,
        { x: T, y: innerH, z: innerD },
        { x: xPos, y: plinthH + T + innerH / 2, z: backT / 2 - frontT / 2 },
        { x: 0, y: 0, z: 0.4 },
        { edgeBanding: '1L' }
      )
    );
  }

  // Repisa(s) central(es)
  const shelfCount = clampInt(m.shelves, 0, 4, 1);
  const centerBayIdx = Math.floor(bayCount / 2);
  const centerBayX = -innerW / 2 + centerBayIdx * (bayW + T) + bayW / 2;
  for (let s = 0; s < shelfCount; s++) {
    const yPos = plinthH + T + (innerH / (shelfCount + 1)) * (s + 1);
    pieces.push(
      makePiece(
        m,
        `rep-central-${s + 1}`,
        `Repisa vano central ${s + 1}`,
        { x: bayW, y: T, z: Math.max(60, innerD - 15) },
        { x: centerBayX, y: yPos, z: backT / 2 - frontT / 2 - 7 },
        { x: 0, y: 0, z: 0.7 },
        { edgeBanding: '1L' }
      )
    );
  }

  if (m.hasBackPanel) {
    // Si el fondo excede el ancho estándar de plancha (1800 mm), dividir en 2 hojas verticales (carpintería real)
    if (W > 1800 && bodyH > 1800) {
      const halfW = W / 2;
      pieces.push(
        makePiece(
          m,
          'fondo-1',
          'Fondo MDF/Durolac 3 mm (izq.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: -halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: -0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        ),
        makePiece(
          m,
          'fondo-2',
          'Fondo MDF/Durolac 3 mm (der.)',
          { x: halfW, y: bodyH, z: 3 },
          { x: halfW / 2, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0.25, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    } else {
      pieces.push(
        makePiece(
          m,
          'fondo',
          'Fondo MDF/Durolac 3 mm',
          { x: W, y: bodyH, z: 3 },
          { x: 0, y: plinthH + bodyH / 2, z: -D / 2 + 1.5 },
          { x: 0, y: 0, z: -1.1 },
          {
            material: 'Durolac / MDF 3mm',
            thicknessMm: 3,
            color: '#e2e8f0',
            grainLocked: false,
          }
        )
      );
    }
  }

  // Puertas laterales dejando el vano central abierto para equipos
  if (m.hasDoors && bayCount >= 2) {
    const doorBays = [0, bayCount - 1];
    doorBays.forEach((bIdx, i) => {
      const bayCenterX = -innerW / 2 + bIdx * (bayW + T) + bayW / 2;
      pieces.push(
        makePiece(
          m,
          `puerta-lat-${i + 1}`,
          `Puerta lateral ${i === 0 ? 'izq.' : 'der.'}`,
          { x: Math.max(50, bayW + T - 4), y: Math.max(50, bodyH - T - 4), z: T },
          { x: bayCenterX, y: plinthH + (bodyH - T) / 2, z: D / 2 - T / 2 },
          { x: i === 0 ? -0.55 : 0.55, y: 0, z: 1.3 },
          { color: m.color, edgeBanding: '4L' }
        )
      );
    });
  } else if (drawerCount > 0) {
    const boxD = standardDrawerDepthMm(innerD);
    const frontW = Math.max(80, bayW - 4);
    const frontH = Math.max(60, (bodyH - T - 6) / Math.max(1, Math.ceil(drawerCount / 2)));
    for (let i = 0; i < drawerCount; i++) {
      const bIdx = i % 2 === 0 ? 0 : bayCount - 1;
      const row = Math.floor(i / 2);
      const bayCenterX = -innerW / 2 + bIdx * (bayW + T) + bayW / 2;
      const centerY = plinthH + 3 + frontH / 2 + row * (frontH + 3);
      addDrawerAssembly(pieces, m, {
        key: `cajon-rack-${i + 1}`,
        label: `rack ${i + 1}`,
        centerX: bayCenterX,
        centerY,
        frontW,
        frontH: frontH - 3,
        cavityW: bayW,
        frontZ: D / 2 - T / 2,
        boxD,
        explodeZ: 0.65 + i * 0.18,
      });
    }
  }

  return pieces;
}

function generateEscritorio(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const legH = Math.max(100, H - T);
  const innerW = Math.max(100, W - 2 * T);

  pieces.push(
    makePiece(
      m,
      'cubierta',
      'Cubierta superior',
      { x: W, y: T, z: D },
      { x: 0, y: H - T / 2, z: 0 },
      { x: 0, y: 1.1, z: 0 },
      { edgeBanding: '4L' }
    ),
    makePiece(
      m,
      'pata-izq',
      'Pata lateral izquierda',
      { x: T, y: legH, z: D - 40 },
      { x: -W / 2 + T / 2, y: legH / 2, z: 0 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '2L' }
    ),
    makePiece(
      m,
      'pata-der',
      'Pata lateral derecha',
      { x: T, y: legH, z: D - 40 },
      { x: W / 2 - T / 2, y: legH / 2, z: 0 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '2L' }
    ),
    makePiece(
      m,
      'faldon',
      'Faldón trasero',
      { x: innerW, y: Math.min(350, legH * 0.5), z: T },
      { x: 0, y: legH - Math.min(350, legH * 0.5) / 2, z: -D / 2 + 50 },
      { x: 0, y: 0, z: -1 },
      { edgeBanding: '1L' }
    )
  );

  if (m.shelves > 0) {
    pieces.push(
      makePiece(
        m,
        'rep-inf',
        'Repisa inferior',
        { x: innerW, y: T, z: Math.min(240, D * 0.45) },
        { x: 0, y: Math.round(legH * 0.25), z: -D / 2 + Math.min(240, D * 0.45) / 2 + 40 },
        { x: 0, y: -0.6, z: 0.4 },
        { edgeBanding: '1L' }
      )
    );
  }

  return pieces;
}

function generateTabique(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const studDepth = Math.max(45, m.depthMm - (m.hasBackPanel ? 20 : 0));
  const studWidth = Math.max(30, m.thicknessMm);
  const studHeight = Math.max(100, H - 2 * studWidth);

  pieces.push(
    makePiece(
      m,
      'solera-inf',
      'Solera inferior',
      { x: W, y: studWidth, z: studDepth },
      { x: 0, y: studWidth / 2, z: 0 },
      { x: 0, y: -0.9, z: 0 },
      { material: 'Pino 2x3" Cepillado', thicknessMm: studWidth, color: '#eab308', grainLocked: false }
    ),
    makePiece(
      m,
      'solera-sup',
      'Solera superior',
      { x: W, y: studWidth, z: studDepth },
      { x: 0, y: H - studWidth / 2, z: 0 },
      { x: 0, y: 0.9, z: 0 },
      { material: 'Pino 2x3" Cepillado', thicknessMm: studWidth, color: '#eab308', grainLocked: false }
    )
  );

  const spacing = 400;
  const innerSpan = Math.max(0, W - studWidth);
  const intervals = Math.max(1, Math.ceil(innerSpan / spacing));
  const realStep = innerSpan / intervals;

  for (let i = 0; i <= intervals; i++) {
    const xPos = -W / 2 + studWidth / 2 + i * realStep;
    const isEnd = i === 0 || i === intervals;
    pieces.push(
      makePiece(
        m,
        `pie-${i + 1}`,
        isEnd ? `Pie derecho extremo ${i === 0 ? 'izq.' : 'der.'}` : `Pie derecho ${i}`,
        { x: studWidth, y: studHeight, z: studDepth },
        { x: xPos, y: studWidth + studHeight / 2, z: 0 },
        { x: (i - intervals / 2) * 0.25, y: 0, z: 0 },
        { material: 'Pino 2x3" Cepillado', thicknessMm: studWidth, color: '#facc15', grainLocked: false }
      )
    );
  }

  if (m.hasBackPanel) {
    const sheetThick = 10;
    pieces.push(
      makePiece(
        m,
        'placa-a',
        'Revestimiento cara A (10 mm)',
        { x: W, y: H, z: sheetThick },
        { x: 0, y: H / 2, z: studDepth / 2 + sheetThick / 2 },
        { x: 0, y: 0, z: 1.3 },
        { material: 'Yeso-Cartón / OSB 10mm', thicknessMm: sheetThick, color: '#cbd5e1', grainLocked: false }
      ),
      makePiece(
        m,
        'placa-b',
        'Revestimiento cara B (10 mm)',
        { x: W, y: H, z: sheetThick },
        { x: 0, y: H / 2, z: -studDepth / 2 - sheetThick / 2 },
        { x: 0, y: 0, z: -1.3 },
        { material: 'Yeso-Cartón / OSB 10mm', thicknessMm: sheetThick, color: '#cbd5e1', grainLocked: false }
      )
    );
  }

  return pieces;
}

export function generateModelPieces(model: CustomModel): CutPiece[] {
  switch (model.type) {
    case 'estanteria':
      return generateEstanteria(model);
    case 'mueble_base':
      return generateMuebleBase(model);
    case 'closet':
      return generateCloset(model);
    case 'closet_corredero':
      return generateClosetCorredero(model);
    case 'cajonera':
      return generateCajonera(model);
    case 'mueble_aereo':
      return generateMuebleAereo(model);
    case 'rack_tv':
      return generateRackTV(model);
    case 'escritorio':
      return generateEscritorio(model);
    case 'tabique':
      return generateTabique(model);
  }
}

export function generateAllPieces(models: CustomModel[]): CutPiece[] {
  return models.flatMap((m) => generateModelPieces(m));
}

export function aggregateCutList(pieces: CutPiece[]): AggregatedCutItem[] {
  const map = new Map<string, AggregatedCutItem>();

  for (const p of pieces) {
    const key = `${p.material}__${p.thicknessMm}__${p.lengthMm}__${p.widthMm}__${p.label}__${p.edgeBanding ?? ''}__${p.grainLocked ? '1' : '0'}`;
    const existing = map.get(key);
    const singleAreaM2 = (p.lengthMm * p.widthMm) / 1_000_000;

    if (existing) {
      existing.quantity += p.quantity;
      existing.areaM2 += singleAreaM2 * p.quantity;
      existing.grainLocked = Boolean(existing.grainLocked || p.grainLocked);
      if (!existing.modelNames.includes(p.modelName)) {
        existing.modelNames.push(p.modelName);
      }
    } else {
      map.set(key, {
        key,
        label: p.label,
        modelNames: [p.modelName],
        material: p.material,
        thicknessMm: p.thicknessMm,
        lengthMm: p.lengthMm,
        widthMm: p.widthMm,
        quantity: p.quantity,
        areaM2: singleAreaM2 * p.quantity,
        edgeBanding: p.edgeBanding,
        grainLocked: Boolean(p.grainLocked),
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.material !== b.material) return a.material.localeCompare(b.material);
    if (a.thicknessMm !== b.thicknessMm) return b.thicknessMm - a.thicknessMm;
    return b.lengthMm * b.widthMm - a.lengthMm * a.widthMm;
  });
}

function edgeCodeLengthMm(lengthMm: number, widthMm: number, code?: string): number {
  if (!code) return 0;
  switch (code.trim().toUpperCase()) {
    case '1L':
      return lengthMm;
    case '2L':
      return 2 * lengthMm;
    case '4L':
    case '2L+2A':
      return 2 * (lengthMm + widthMm);
    case '1L+1A':
      return lengthMm + widthMm;
    case '1A':
      return widthMm;
    case '2A':
      return 2 * widthMm;
    default:
      return 0;
  }
}

export function computeEdgeBandingMeters(pieces: CutPiece[]): {
  totalMeters: number;
  byMaterial: Record<string, number>;
} {
  let totalRaw = 0;
  const rawByMat: Record<string, number> = {};

  for (const p of pieces) {
    const mm = edgeCodeLengthMm(p.lengthMm, p.widthMm, p.edgeBanding) * Math.max(1, p.quantity);
    if (mm <= 0) continue;
    const m = mm / 1000;
    totalRaw += m;
    rawByMat[p.material] = (rawByMat[p.material] ?? 0) + m;
  }

  const byMaterial: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawByMat)) {
    byMaterial[k] = round2(v);
  }

  return {
    totalMeters: round2(totalRaw),
    byMaterial,
  };
}

export function estimateHardwareList(models: CustomModel[]): HardwareItem[] {
  let hinges = 0;
  let slidingKits = 0;
  let handles = 0;
  let wallBrackets = 0;
  let screws = 0;
  const slideLengths = new Map<number, number>();

  for (const model of models) {
    const pieces = generateModelPieces(model);
    screws += Math.max(8, Math.round(pieces.length * 4));

    if (model.type === 'closet_corredero' && model.hasDoors) {
      slidingKits += 1;
    }

    if (model.type === 'mueble_aereo') {
      wallBrackets += model.widthMm <= 1200 ? 2 : 3;
    }

    for (const p of pieces) {
      if (p.id.includes('puerta') && !p.id.includes('corredera')) {
        const h = p.size3D.y;
        hinges += h < 1000 ? 2 : h < 1800 ? 3 : 4;
        handles += 1;
      }
      if (p.id.includes('::cajon-') && p.id.endsWith('-lat-izq')) {
        const stdLen = standardDrawerDepthMm(p.size3D.z + 20);
        slideLengths.set(stdLen, (slideLengths.get(stdLen) ?? 0) + 1);
        if (!p.label.includes('int.')) {
          handles += 1;
        }
      }
    }
  }

  const items: HardwareItem[] = [];
  if (hinges > 0) {
    items.push({
      id: 'bisagras-35',
      name: 'Bisagras cazoleta 35 mm (cierre suave)',
      quantity: hinges,
      unit: 'un.',
      notes: '2 a 4 por puerta según altura',
    });
  }
  for (const [len, qty] of Array.from(slideLengths.entries()).sort((a, b) => a[0] - b[0])) {
    items.push({
      id: `corredera-${len}`,
      name: `Correderas telescópicas ${len} mm`,
      quantity: qty,
      unit: 'pares',
      notes: 'Descuento lateral 13 mm/lado',
    });
  }
  if (slidingKits > 0) {
    items.push({
      id: 'kit-corredero',
      name: 'Kit riel + ruedas puertas correderas',
      quantity: slidingKits,
      unit: 'kit',
      notes: 'Riel superior + guía inferior aluminio',
    });
  }
  if (handles > 0) {
    items.push({
      id: 'tiradores',
      name: 'Tiradores / manillas',
      quantity: handles,
      unit: 'un.',
      notes: '1 por puerta abatible o cajón exterior',
    });
  }
  if (wallBrackets > 0) {
    items.push({
      id: 'soportes-aereo',
      name: 'Soportes colgantes / listón francés',
      quantity: wallBrackets,
      unit: 'un.',
      notes: 'Fijación mural según tipo de muro',
    });
  }
  if (screws > 0) {
    items.push({
      id: 'tornillos-est',
      name: 'Tornillos estructurales (soberbio / confirmat)',
      quantity: screws,
      unit: 'un.',
      notes: 'Estimado ~4 por pieza + holgura',
    });
  }

  return items;
}

function pointToSegmentDistMm(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function isPointInsideRoomWithTolerance(point: Point2D, polygon: Point2D[], toleranceMm = 20): boolean {
  if (polygon.length < 3) return true;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersect =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  if (inside) return true;

  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    if (pointToSegmentDistMm(point, a, b) <= toleranceMm) {
      return true;
    }
  }
  return false;
}

export function checkModelRoomWarnings(
  room: RoomConfig,
  models: CustomModel[]
): Array<{ modelId: string; modelName: string; message: string }> {
  const warnings: Array<{ modelId: string; modelName: string; message: string }> = [];
  const allCorners: Point2D[] = [];

  for (const model of models) {
    const topMm = (model.elevationMm ?? 0) + model.heightMm;
    if (topMm > room.ceilingHeightMm) {
      warnings.push({
        modelId: model.id,
        modelName: model.name,
        message: `Supera la altura del cielo (${topMm} mm > ${room.ceilingHeightMm} mm).`,
      });
    }

    const hw = model.widthMm / 2;
    const hd = model.depthMm / 2;
    const rad = (-model.rotationDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const corners: Point2D[] = [
      { x: -hw, y: -hd },
      { x: hw, y: -hd },
      { x: hw, y: hd },
      { x: -hw, y: hd },
    ].map((pt) => ({
      x: model.posXMm + pt.x * cos - pt.y * sin,
      y: model.posZMm + pt.x * sin + pt.y * cos,
    }));
    allCorners.push(...corners);
  }

  // Verificación en lote en Rust/WASM para puntos interiores; tolerancia de borde en TS solo para los que salgan fuera
  const wasmInside = pointsInPolygonWasm(room.vertices, allCorners);
  models.forEach((model, mIdx) => {
    let outOfBounds = false;
    for (let cIdx = 0; cIdx < 4; cIdx++) {
      const idx = mIdx * 4 + cIdx;
      const corner = allCorners[idx];
      if (wasmInside?.[idx]) continue;
      if (!isPointInsideRoomWithTolerance(corner, room.vertices, 20)) {
        outOfBounds = true;
        break;
      }
    }
    if (outOfBounds) {
      warnings.push({
        modelId: model.id,
        modelName: model.name,
        message: 'Sobresale fuera de los muros del espacio.',
      });
    }
  });

  return warnings;
}
