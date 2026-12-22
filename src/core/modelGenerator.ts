import type { AggregatedCutItem, CustomModel, CutPiece, Vec3 } from './types';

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
  }
): CutPiece {
  const sx = Math.max(1, Math.round(size3D.x));
  const sy = Math.max(1, Math.round(size3D.y));
  const sz = Math.max(1, Math.round(size3D.z));

  const thickness = overrides?.thicknessMm ?? Math.min(sx, sy, sz);
  const dims = [sx, sy, sz].sort((a, b) => b - a);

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
  };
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

  // Laterales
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
    )
  );

  // Base y tapa
  pieces.push(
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

  // Divisiones verticales
  const divCount = Math.max(0, Math.min(4, Math.floor(m.dividers)));
  const bayCount = divCount + 1;
  const bayW = (innerW - divCount * T) / bayCount;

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

  // Repisas internas por vano
  const shelfCount = Math.max(0, Math.min(10, Math.floor(m.shelves)));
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

  // Fondo opcional 3 mm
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
  const bodyH = Math.max(100, H - plinthH);
  const backT = m.hasBackPanel ? 3 : 0;
  const doorT = m.hasDoors ? T : 0;
  const innerW = Math.max(50, W - 2 * T);
  const innerD = Math.max(50, D - backT - doorT);

  // Laterales
  pieces.push(
    makePiece(
      m,
      'lat-izq',
      'Lateral izquierdo',
      { x: T, y: bodyH, z: innerD + backT },
      { x: -W / 2 + T / 2, y: plinthH + bodyH / 2, z: -doorT / 2 },
      { x: -1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'lat-der',
      'Lateral derecho',
      { x: T, y: bodyH, z: innerD + backT },
      { x: W / 2 - T / 2, y: plinthH + bodyH / 2, z: -doorT / 2 },
      { x: 1, y: 0, z: 0 },
      { edgeBanding: '1L' }
    )
  );

  // Base inferior y zócalo frontal
  pieces.push(
    makePiece(
      m,
      'base',
      'Base inferior',
      { x: innerW, y: T, z: innerD },
      { x: 0, y: plinthH + T / 2, z: backT / 2 - doorT / 2 },
      { x: 0, y: -0.7, z: 0 },
      { edgeBanding: '1L' }
    ),
    makePiece(
      m,
      'zocalo-f',
      'Zócalo frontal',
      { x: W, y: plinthH, z: T },
      { x: 0, y: plinthH / 2, z: D / 2 - doorT - T / 2 - 40 },
      { x: 0, y: -1.1, z: 0.4 },
      { edgeBanding: '1L' }
    )
  );

  // 2 Amarres superiores (para fijar cubierta)
  const railW = Math.min(100, innerD / 3);
  pieces.push(
    makePiece(
      m,
      'amarre-front',
      'Amarre superior frontal',
      { x: innerW, y: T, z: railW },
      { x: 0, y: H - T / 2, z: D / 2 - doorT - railW / 2 },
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

  // Repisas internas
  const shelfCount = Math.max(0, Math.min(6, Math.floor(m.shelves)));
  const innerH = Math.max(50, bodyH - 2 * T);
  for (let s = 0; s < shelfCount; s++) {
    const yPos = plinthH + T + (innerH / (shelfCount + 1)) * (s + 1);
    pieces.push(
      makePiece(
        m,
        `rep-${s + 1}`,
        `Repisa interna ${s + 1}`,
        { x: innerW, y: T, z: Math.max(50, innerD - 20) },
        { x: 0, y: yPos, z: backT / 2 - doorT / 2 - 10 },
        { x: 0, y: 0, z: 0.7 },
        { edgeBanding: '1L' }
      )
    );
  }

  // Fondo opcional
  if (m.hasBackPanel) {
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
        }
      )
    );
  }

  // Puertas opcionales
  if (m.hasDoors) {
    const doorCount = W >= 600 ? 2 : 1;
    const gap = 2;
    const doorW = Math.max(50, (W - gap * (doorCount + 1)) / doorCount);
    const doorH = Math.max(50, bodyH - gap * 2);
    for (let i = 0; i < doorCount; i++) {
      const xPos = -W / 2 + gap + doorW / 2 + i * (doorW + gap);
      pieces.push(
        makePiece(
          m,
          `puerta-${i + 1}`,
          `Puerta ${i + 1}`,
          { x: doorW, y: doorH, z: T },
          { x: xPos, y: plinthH + bodyH / 2, z: D / 2 - T / 2 },
          { x: doorCount === 2 ? (i === 0 ? -0.45 : 0.45) : 0, y: 0, z: 1.35 },
          {
            color: '#e6ccb2',
            edgeBanding: '4L',
          }
        )
      );
    }
  }

  return pieces;
}

function generateCloset(m: CustomModel): CutPiece[] {
  const pieces = generateEstanteria({
    ...m,
    heightMm: Math.max(400, m.heightMm - 80),
    depthMm: m.hasDoors ? Math.max(150, m.depthMm - m.thicknessMm) : m.depthMm,
  });

  const plinthH = 80;
  // Subir cuerpo para dejar espacio al zócalo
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

function generateEscritorio(m: CustomModel): CutPiece[] {
  const pieces: CutPiece[] = [];
  const W = m.widthMm;
  const H = m.heightMm;
  const D = m.depthMm;
  const T = m.thicknessMm;
  const legH = Math.max(100, H - T);
  const innerW = Math.max(100, W - 2 * T);

  // Cubierta superior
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
    // Patas laterales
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
    // Faldón trasero estructural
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

  // Repisa inferior opcional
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
  const studDepth = Math.max(45, m.depthMm - (m.hasBackPanel ? 20 : 0)); // espesor perfil
  const studWidth = Math.max(30, m.thicknessMm); // ancho cara del pie derecho / solera
  const studHeight = Math.max(100, H - 2 * studWidth);

  // Soleras inferior y superior
  pieces.push(
    makePiece(
      m,
      'solera-inf',
      'Solera inferior',
      { x: W, y: studWidth, z: studDepth },
      { x: 0, y: studWidth / 2, z: 0 },
      { x: 0, y: -0.9, z: 0 },
      { material: 'Pino 2x3" Cepillado', thicknessMm: studWidth, color: '#eab308' }
    ),
    makePiece(
      m,
      'solera-sup',
      'Solera superior',
      { x: W, y: studWidth, z: studDepth },
      { x: 0, y: H - studWidth / 2, z: 0 },
      { x: 0, y: 0.9, z: 0 },
      { material: 'Pino 2x3" Cepillado', thicknessMm: studWidth, color: '#eab308' }
    )
  );

  // Pies derechos cada 400 mm (mínimo 2 en los extremos)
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
        { material: 'Pino 2x3" Cepillado', thicknessMm: studWidth, color: '#facc15' }
      )
    );
  }

  // Revestimiento opcional (2 caras)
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
        { material: 'Yeso-Cartón / OSB 10mm', thicknessMm: sheetThick, color: '#cbd5e1' }
      ),
      makePiece(
        m,
        'placa-b',
        'Revestimiento cara B (10 mm)',
        { x: W, y: H, z: sheetThick },
        { x: 0, y: H / 2, z: -studDepth / 2 - sheetThick / 2 },
        { x: 0, y: 0, z: -1.3 },
        { material: 'Yeso-Cartón / OSB 10mm', thicknessMm: sheetThick, color: '#cbd5e1' }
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
    const key = `${p.material}__${p.thicknessMm}__${p.lengthMm}__${p.widthMm}__${p.label}`;
    const existing = map.get(key);
    const singleAreaM2 = (p.lengthMm * p.widthMm) / 1_000_000;

    if (existing) {
      existing.quantity += p.quantity;
      existing.areaM2 += singleAreaM2 * p.quantity;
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
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.material !== b.material) return a.material.localeCompare(b.material);
    if (a.thicknessMm !== b.thicknessMm) return b.thicknessMm - a.thicknessMm;
    return b.lengthMm * b.widthMm - a.lengthMm * a.widthMm;
  });
}
