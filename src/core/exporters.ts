import type * as THREE from 'three';
import { aggregateCutList } from './modelGenerator';
import { getRoomBounds } from './sceneBuilder';
import type {
  CustomModel,
  CutPiece,
  HardwareItem,
  NestingResult,
  PackedSheet,
  RoomConfig,
} from './types';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getModelFootprintCorners(model: CustomModel): Array<{ x: number; y: number }> {
  const hw = model.widthMm / 2;
  const hd = model.depthMm / 2;
  const rad = (-model.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const local = [
    { x: -hw, y: -hd },
    { x: hw, y: -hd },
    { x: hw, y: hd },
    { x: -hw, y: hd },
  ];
  return local.map((pt) => ({
    x: model.posXMm + pt.x * cos - pt.y * sin,
    y: model.posZMm + pt.x * sin + pt.y * cos,
  }));
}

function getOpeningEndpoints(room: RoomConfig, wallIndex: number, offsetMm: number, widthMm: number) {
  const a = room.vertices[wallIndex];
  const b = room.vertices[(wallIndex + 1) % room.vertices.length];
  if (!a || !b) return null;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 100) return null;
  const ux = dx / len;
  const uy = dy / len;
  const clampedW = Math.min(widthMm, len - 40);
  const startDist = Math.max(20, Math.min(offsetMm, len - clampedW - 20));
  const endDist = startDist + clampedW;
  return {
    x1: a.x + ux * startDist,
    y1: a.y + uy * startDist,
    x2: a.x + ux * endDist,
    y2: a.y + uy * endDist,
    ux,
    uy,
    nx: -uy,
    ny: ux,
    widthMm: clampedW,
  };
}

export async function exportSceneToOBJ(object: THREE.Object3D): Promise<string> {
  const { OBJExporter } = await import('three/examples/jsm/exporters/OBJExporter.js');
  const exporter = new OBJExporter();
  return exporter.parse(object);
}

export async function exportSceneToGLB(object: THREE.Object3D): Promise<ArrayBuffer> {
  const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js');
  const exporter = new GLTFExporter();
  return new Promise((resolve, reject) => {
    exporter.parse(
      object,
      (result) => {
        if (result instanceof ArrayBuffer) {
          resolve(result);
        } else {
          const encoder = new TextEncoder();
          resolve(encoder.encode(JSON.stringify(result)).buffer as ArrayBuffer);
        }
      },
      (error) => reject(error),
      { binary: true }
    );
  });
}

export function exportFloorplanToSVG(room: RoomConfig, models: CustomModel[]): string {
  const bounds = getRoomBounds(room);
  const pad = 650;
  const vbX = bounds.minX - pad;
  const vbY = bounds.minY - pad;
  const vbW = bounds.widthMm + pad * 2;
  const vbH = bounds.depthMm + pad * 2;

  const polygonPoints = room.vertices.map((v) => `${Math.round(v.x)},${Math.round(v.y)}`).join(' ');

  const openingsSvg = (room.openings ?? [])
    .map((op) => {
      const seg = getOpeningEndpoints(room, op.wallIndex, op.offsetMm, op.widthMm);
      if (!seg) return '';
      if (op.kind === 'window') {
        const w = Math.max(40, room.wallThicknessMm * 0.9);
        return `<line x1="${Math.round(seg.x1)}" y1="${Math.round(seg.y1)}" x2="${Math.round(
          seg.x2
        )}" y2="${Math.round(seg.y2)}" stroke="#38bdf8" stroke-width="${w}" stroke-linecap="butt" />`;
      }
      // Puerta con línea de hoja y arco de barrido
      const tipX = seg.x1 + seg.nx * seg.widthMm;
      const tipY = seg.y1 + seg.ny * seg.widthMm;
      return `
  <g>
    <line x1="${Math.round(seg.x1)}" y1="${Math.round(seg.y1)}" x2="${Math.round(
        seg.x2
      )}" y2="${Math.round(seg.y2)}" stroke="#f8fafc" stroke-width="${Math.max(
        50,
        room.wallThicknessMm + 20
      )}" />
    <line x1="${Math.round(seg.x1)}" y1="${Math.round(seg.y1)}" x2="${Math.round(
        tipX
      )}" y2="${Math.round(tipY)}" stroke="#b45309" stroke-width="26" />
    <path d="M ${Math.round(seg.x2)} ${Math.round(seg.y2)} A ${Math.round(
        seg.widthMm
      )} ${Math.round(seg.widthMm)} 0 0 1 ${Math.round(tipX)} ${Math.round(
        tipY
      )}" fill="none" stroke="#b45309" stroke-width="18" stroke-dasharray="45 35" />
  </g>`;
    })
    .join('\n');

  const dimensionsSvg = room.vertices
    .map((a, i) => {
      const b = room.vertices[(i + 1) % room.vertices.length];
      const lenMm = Math.round(Math.hypot(b.x - a.x, b.y - a.y));
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      return `<text x="${Math.round(mx)}" y="${Math.round(my)}" font-size="115" fill="#0f172a" text-anchor="middle" dominant-baseline="central" font-family="system-ui, sans-serif" font-weight="600">${(
        lenMm / 1000
      ).toFixed(2)} m</text>`;
    })
    .join('\n  ');

  const modelsSvg = models
    .map((m) => {
      const corners = getModelFootprintCorners(m);
      const pts = corners.map((c) => `${Math.round(c.x)},${Math.round(c.y)}`).join(' ');
      return `
  <g>
    <polygon points="${pts}" fill="${escapeXml(m.color)}" fill-opacity="0.45" stroke="#b45309" stroke-width="25" />
    <text x="${Math.round(m.posXMm)}" y="${Math.round(m.posZMm)}" font-size="95" fill="#1e293b" text-anchor="middle" dominant-baseline="central" font-family="system-ui, sans-serif">${escapeXml(m.name)}</text>
  </g>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="1200" height="900">
  <rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="#f8fafc" />
  <text x="${bounds.minX}" y="${bounds.minY - 260}" font-size="140" font-family="system-ui, sans-serif" font-weight="700" fill="#0f172a">${escapeXml(room.name)} — Plano 2D (Alto: ${(room.ceilingHeightMm / 1000).toFixed(2)} m)</text>
  <polygon points="${polygonPoints}" fill="#e2e8f0" stroke="#0f172a" stroke-width="${Math.max(40, room.wallThicknessMm)}" stroke-linejoin="round" />
  ${openingsSvg}
  ${modelsSvg}
  ${dimensionsSvg}
</svg>`;
}

/**
 * Exporta el plano 2D en formato DXF R12 ASCII en milímetros (compatible con LibreCAD y FreeCAD).
 */
export function exportFloorplanToDXF(room: RoomConfig, models: CustomModel[]): string {
  const lines: string[] = [
    '0',
    'SECTION',
    '2',
    'HEADER',
    '9',
    '$INSUNITS',
    '70',
    '4', // 4 = milímetros
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'TABLES',
    '0',
    'TABLE',
    '2',
    'LAYER',
    '70',
    '3',
    '0',
    'LAYER',
    '2',
    'MUROS',
    '70',
    '0',
    '62',
    '7',
    '6',
    'CONTINUOUS',
    '0',
    'LAYER',
    '2',
    'MODELOS',
    '70',
    '0',
    '62',
    '30',
    '6',
    'CONTINUOUS',
    '0',
    'LAYER',
    '2',
    'ABERTURAS',
    '70',
    '0',
    '62',
    '4',
    '6',
    'CONTINUOUS',
    '0',
    'ENDTAB',
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'ENTITIES',
  ];

  const pushLine = (layer: string, x1: number, y1: number, x2: number, y2: number) => {
    lines.push(
      '0',
      'LINE',
      '8',
      layer,
      '10',
      x1.toFixed(2),
      '20',
      (-y1).toFixed(2),
      '30',
      '0.0',
      '11',
      x2.toFixed(2),
      '21',
      (-y2).toFixed(2),
      '31',
      '0.0'
    );
  };

  for (let i = 0; i < room.vertices.length; i++) {
    const a = room.vertices[i];
    const b = room.vertices[(i + 1) % room.vertices.length];
    pushLine('MUROS', a.x, a.y, b.x, b.y);
  }

  for (const op of room.openings ?? []) {
    const seg = getOpeningEndpoints(room, op.wallIndex, op.offsetMm, op.widthMm);
    if (!seg) continue;
    pushLine('ABERTURAS', seg.x1, seg.y1, seg.x2, seg.y2);
    if (op.kind === 'door') {
      pushLine('ABERTURAS', seg.x1, seg.y1, seg.x1 + seg.nx * seg.widthMm, seg.y1 + seg.ny * seg.widthMm);
    }
  }

  for (const m of models) {
    const corners = getModelFootprintCorners(m);
    for (let i = 0; i < corners.length; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      pushLine('MODELOS', a.x, a.y, b.x, b.y);
    }
  }

  lines.push('0', 'ENDSEC', '0', 'EOF');
  return lines.join('\n');
}

/**
 * Exporta todas las planchas optimizadas en formato DXF (mm) listas para CNC / LibreCAD.
 */
export function exportSheetsToDXF(nesting: NestingResult): string {
  const lines: string[] = [
    '0',
    'SECTION',
    '2',
    'HEADER',
    '9',
    '$INSUNITS',
    '70',
    '4',
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'TABLES',
    '0',
    'TABLE',
    '2',
    'LAYER',
    '70',
    '3',
    '0',
    'LAYER',
    '2',
    'PLANCHAS',
    '70',
    '0',
    '62',
    '7',
    '6',
    'CONTINUOUS',
    '0',
    'LAYER',
    '2',
    'PIEZAS',
    '70',
    '0',
    '62',
    '30',
    '6',
    'CONTINUOUS',
    '0',
    'LAYER',
    '2',
    'RETAZOS',
    '70',
    '0',
    '62',
    '3',
    '6',
    'CONTINUOUS',
    '0',
    'ENDTAB',
    '0',
    'ENDSEC',
    '0',
    'SECTION',
    '2',
    'ENTITIES',
  ];

  const pushRect = (layer: string, x: number, y: number, w: number, h: number) => {
    const edges = [
      [x, y, x + w, y],
      [x + w, y, x + w, y + h],
      [x + w, y + h, x, y + h],
      [x, y + h, x, y],
    ];
    for (const [x1, y1, x2, y2] of edges) {
      lines.push(
        '0',
        'LINE',
        '8',
        layer,
        '10',
        x1.toFixed(2),
        '20',
        (-y1).toFixed(2),
        '30',
        '0.0',
        '11',
        x2.toFixed(2),
        '21',
        (-y2).toFixed(2),
        '31',
        '0.0'
      );
    }
  };

  let offsetX = 0;
  const gap = 300;
  for (const sheet of nesting.sheets) {
    pushRect('PLANCHAS', offsetX, 0, sheet.widthMm, sheet.heightMm);
    for (const p of sheet.placements) {
      pushRect('PIEZAS', offsetX + p.x, p.y, p.w, p.h);
    }
    for (const o of sheet.offcuts ?? []) {
      pushRect('RETAZOS', offsetX + o.x, o.y, o.w, o.h);
    }
    offsetX += sheet.widthMm + gap;
  }

  lines.push('0', 'ENDSEC', '0', 'EOF');
  return lines.join('\n');
}

/**
 * Exporta un diagrama SVG vectorial de una plancha optimizada (piezas, cotas, veta y retazos).
 */
export function exportSheetToSVG(sheet: PackedSheet): string {
  const pad = 120;
  const vbW = sheet.widthMm + pad * 2;
  const vbH = sheet.heightMm + pad * 2 + 120;

  const offcutsSvg = (sheet.offcuts ?? [])
    .map(
      (o) => `
  <g>
    <rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" fill="#052e16" fill-opacity="0.35" stroke="#22c55e" stroke-width="6" stroke-dasharray="28 18" />
    <text x="${o.x + o.w / 2}" y="${o.y + o.h / 2}" font-size="44" fill="#86efac" text-anchor="middle" dominant-baseline="central" font-family="system-ui, sans-serif">Retazo ${o.w}×${o.h}</text>
  </g>`
    )
    .join('\n');

  const piecesSvg = sheet.placements
    .map((p) => {
      const fontSize = Math.max(30, Math.min(72, Math.min(p.w, p.h) * 0.18));
      const grainArrow = p.grainLocked
        ? `<text x="${p.x + 22}" y="${p.y + 48}" font-size="38" fill="#0f172a" font-family="system-ui, sans-serif" font-weight="700">↔</text>`
        : '';
      const codeLabel = p.cutCode ? `${p.cutCode} · ` : '';
      return `
  <g>
    <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" fill="${escapeXml(p.color)}" fill-opacity="0.88" stroke="#0f172a" stroke-width="5" />
    ${grainArrow}
    ${
      p.w > 140 && p.h > 95
        ? `<text x="${p.x + p.w / 2}" y="${p.y + p.h / 2}" font-size="${fontSize}" fill="#0f172a" text-anchor="middle" dominant-baseline="central" font-family="system-ui, sans-serif" font-weight="700">${escapeXml(codeLabel)}${p.w}×${p.h}</text>`
        : ''
    }
  </g>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad - 120} ${vbW} ${vbH}" width="1200" height="860">
  <rect x="${-pad}" y="${-pad - 120}" width="${vbW}" height="${vbH}" fill="#0f172a" />
  <text x="0" y="${-60}" font-size="76" font-family="system-ui, sans-serif" font-weight="700" fill="#f8fafc">Plancha #${sheet.index} — ${escapeXml(sheet.material)} (${sheet.thicknessMm} mm) · ${sheet.utilizationPct}% aprovechamiento</text>
  <rect x="0" y="0" width="${sheet.widthMm}" height="${sheet.heightMm}" fill="#1e293b" stroke="#64748b" stroke-width="10" />
  ${offcutsSvg}
  ${piecesSvg}
</svg>`;
}

function csvCell(value: string | number): string {
  const s = String(value);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function estimateSinglePieceEdgeMeters(lengthMm: number, widthMm: number, code?: string): number {
  if (!code) return 0;
  const norm = code.trim().toUpperCase();
  if (norm === '1L') return lengthMm / 1000;
  if (norm === '2L') return (2 * lengthMm) / 1000;
  if (norm === '4L' || norm === '2L+2A') return (2 * (lengthMm + widthMm)) / 1000;
  if (norm === '1L+1A') return (lengthMm + widthMm) / 1000;
  if (norm === '1A') return widthMm / 1000;
  if (norm === '2A') return (2 * widthMm) / 1000;
  return 0;
}

export function exportCutListToCSV(pieces: CutPiece[]): string {
  const aggregated = aggregateCutList(pieces);
  const header = [
    'Pieza',
    'Modelo(s)',
    'Material',
    'Espesor (mm)',
    'Largo (mm)',
    'Ancho (mm)',
    'Cantidad',
    'Área Total (m2)',
    'Tapacanto',
    'Tapacanto (m)',
    'Veta',
  ];

  const rows = aggregated.map((item) => {
    const edgeM =
      estimateSinglePieceEdgeMeters(item.lengthMm, item.widthMm, item.edgeBanding) * item.quantity;
    return [
      csvCell(item.label),
      csvCell(item.modelNames.join(' / ')),
      csvCell(item.material),
      item.thicknessMm,
      item.lengthMm,
      item.widthMm,
      item.quantity,
      item.areaM2.toFixed(3),
      csvCell(item.edgeBanding ?? ''),
      edgeM.toFixed(2),
      item.grainLocked ? 'Sí' : 'No',
    ];
  });

  // BOM UTF-8 para que Excel abra acentos correctamente
  return `\uFEFF${[header.map(csvCell).join(','), ...rows.map((r) => r.join(','))].join('\n')}`;
}

export function exportHardwareToCSV(hardware: HardwareItem[]): string {
  const header = ['Herraje / Insumo', 'Cantidad', 'Unidad', 'Notas'];
  const rows = hardware.map((h) => [csvCell(h.name), h.quantity, csvCell(h.unit), csvCell(h.notes)]);
  return `\uFEFF${[header.map(csvCell).join(','), ...rows.map((r) => r.join(','))].join('\n')}`;
}

export function downloadBlob(
  content: BlobPart,
  filename: string,
  mimeType: string
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
