import type * as THREE from 'three';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { aggregateCutList } from './modelGenerator';
import { getRoomBounds } from './sceneBuilder';
import type { CustomModel, CutPiece, RoomConfig } from './types';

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

export function exportSceneToOBJ(object: THREE.Object3D): string {
  const exporter = new OBJExporter();
  return exporter.parse(object);
}

export function exportSceneToGLB(object: THREE.Object3D): Promise<ArrayBuffer> {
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
  const pad = 600;
  const vbX = bounds.minX - pad;
  const vbY = bounds.minY - pad;
  const vbW = bounds.widthMm + pad * 2;
  const vbH = bounds.depthMm + pad * 2;

  const polygonPoints = room.vertices.map((v) => `${Math.round(v.x)},${Math.round(v.y)}`).join(' ');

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
    '2',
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

function csvCell(value: string | number): string {
  const s = String(value);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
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
  ];

  const rows = aggregated.map((item) => [
    csvCell(item.label),
    csvCell(item.modelNames.join(' / ')),
    csvCell(item.material),
    item.thicknessMm,
    item.lengthMm,
    item.widthMm,
    item.quantity,
    item.areaM2.toFixed(3),
    csvCell(item.edgeBanding ?? ''),
  ]);

  // BOM UTF-8 para que Excel abra acentos correctamente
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
