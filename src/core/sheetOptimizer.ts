import type { CutPiece, NestingResult, PackedSheet, PlacedPiece, SheetSpec } from './types';

interface FreeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ExpandItem {
  piece: CutPiece;
  w: number;
  h: number;
}

function fitInRect(
  itemW: number,
  itemH: number,
  rect: FreeRect,
  allowRotation: boolean
): { w: number; h: number; rotated: boolean; waste: number } | null {
  const candidates: Array<{ w: number; h: number; rotated: boolean; waste: number }> = [];

  if (itemW <= rect.w && itemH <= rect.h) {
    candidates.push({
      w: itemW,
      h: itemH,
      rotated: false,
      waste: rect.w * rect.h - itemW * itemH,
    });
  }

  if (allowRotation && itemH <= rect.w && itemW <= rect.h && itemW !== itemH) {
    candidates.push({
      w: itemH,
      h: itemW,
      rotated: true,
      waste: rect.w * rect.h - itemW * itemH,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.waste - b.waste);
  return candidates[0];
}

function splitGuillotine(
  rect: FreeRect,
  usedW: number,
  usedH: number,
  kerf: number
): FreeRect[] {
  const out: FreeRect[] = [];
  const rightW = rect.w - usedW - kerf;
  const bottomH = rect.h - usedH - kerf;

  // Regla guillotine: cortar a lo largo de la dimensión que deje un remanente más aprovechable
  if (rightW >= bottomH) {
    if (rightW > 0) {
      out.push({
        x: rect.x + usedW + kerf,
        y: rect.y,
        w: rightW,
        h: rect.h,
      });
    }
    if (bottomH > 0) {
      out.push({
        x: rect.x,
        y: rect.y + usedH + kerf,
        w: usedW,
        h: bottomH,
      });
    }
  } else {
    if (bottomH > 0) {
      out.push({
        x: rect.x,
        y: rect.y + usedH + kerf,
        w: rect.w,
        h: bottomH,
      });
    }
    if (rightW > 0) {
      out.push({
        x: rect.x + usedW + kerf,
        y: rect.y,
        w: rightW,
        h: usedH,
      });
    }
  }

  return out;
}

/**
 * Empaquetador 2D de planchas (algoritmo Guillotine con holgura de corte kerfMm).
 * Agrupa las piezas por material y espesor.
 */
export function optimizeSheetCuts(
  pieces: CutPiece[],
  sheet: SheetSpec,
  allowRotation = true
): NestingResult {
  const sheetW = Math.max(100, Math.round(sheet.widthMm));
  const sheetH = Math.max(100, Math.round(sheet.heightMm));
  const kerf = Math.max(0, sheet.kerfMm);

  const oversizedPieces: CutPiece[] = [];
  const groups = new Map<string, { material: string; thicknessMm: number; items: ExpandItem[] }>();

  for (const piece of pieces) {
    const fitsNormal = piece.lengthMm <= sheetW && piece.widthMm <= sheetH;
    const fitsRotated = allowRotation && piece.widthMm <= sheetW && piece.lengthMm <= sheetH;

    if (!fitsNormal && !fitsRotated) {
      oversizedPieces.push(piece);
      continue;
    }

    const groupKey = `${piece.material}__${piece.thicknessMm}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { material: piece.material, thicknessMm: piece.thicknessMm, items: [] };
      groups.set(groupKey, group);
    }

    const qty = Math.max(1, Math.floor(piece.quantity));
    for (let i = 0; i < qty; i++) {
      group.items.push({ piece, w: piece.lengthMm, h: piece.widthMm });
    }
  }

  const allSheets: PackedSheet[] = [];
  let totalPieceAreaMm2 = 0;

  for (const group of groups.values()) {
    // Ordenar de mayor área a menor (First-Fit Decreasing)
    group.items.sort((a, b) => {
      const areaDiff = b.w * b.h - a.w * a.h;
      if (areaDiff !== 0) return areaDiff;
      return Math.max(b.w, b.h) - Math.max(a.w, a.h);
    });

    interface WorkingSheet {
      freeRects: FreeRect[];
      placements: PlacedPiece[];
      usedAreaMm2: number;
    }

    const workingSheets: WorkingSheet[] = [];

    for (const item of group.items) {
      let bestSheetIdx = -1;
      let bestRectIdx = -1;
      let bestFit: { w: number; h: number; rotated: boolean; waste: number } | null = null;

      for (let sIdx = 0; sIdx < workingSheets.length; sIdx++) {
        const ws = workingSheets[sIdx];
        for (let rIdx = 0; rIdx < ws.freeRects.length; rIdx++) {
          const rect = ws.freeRects[rIdx];
          const fit = fitInRect(item.w, item.h, rect, allowRotation);
          if (!fit) continue;
          if (!bestFit || fit.waste < bestFit.waste) {
            bestFit = fit;
            bestSheetIdx = sIdx;
            bestRectIdx = rIdx;
          }
        }
      }

      if (bestSheetIdx === -1) {
        const newSheet: WorkingSheet = {
          freeRects: [{ x: 0, y: 0, w: sheetW, h: sheetH }],
          placements: [],
          usedAreaMm2: 0,
        };
        const fit = fitInRect(item.w, item.h, newSheet.freeRects[0], allowRotation);
        if (!fit) {
          oversizedPieces.push(item.piece);
          continue;
        }
        workingSheets.push(newSheet);
        bestSheetIdx = workingSheets.length - 1;
        bestRectIdx = 0;
        bestFit = fit;
      }

      const targetSheet = workingSheets[bestSheetIdx];
      const targetRect = targetSheet.freeRects[bestRectIdx];

      targetSheet.placements.push({
        pieceId: item.piece.id,
        label: item.piece.label,
        modelName: item.piece.modelName,
        x: targetRect.x,
        y: targetRect.y,
        w: bestFit!.w,
        h: bestFit!.h,
        rotated: bestFit!.rotated,
        color: item.piece.color,
      });

      const area = bestFit!.w * bestFit!.h;
      targetSheet.usedAreaMm2 += area;
      totalPieceAreaMm2 += area;

      const splitRects = splitGuillotine(targetRect, bestFit!.w, bestFit!.h, kerf);
      targetSheet.freeRects.splice(bestRectIdx, 1, ...splitRects);
    }

    const sheetArea = sheetW * sheetH;
    workingSheets.forEach((ws, idx) => {
      allSheets.push({
        index: idx + 1,
        material: group.material,
        thicknessMm: group.thicknessMm,
        widthMm: sheetW,
        heightMm: sheetH,
        usedAreaMm2: ws.usedAreaMm2,
        utilizationPct: sheetArea > 0 ? Math.round((ws.usedAreaMm2 / sheetArea) * 1000) / 10 : 0,
        placements: ws.placements,
      });
    });
  }

  const totalSheetAreaMm2 = allSheets.length * sheetW * sheetH;
  const utilizationPct =
    totalSheetAreaMm2 > 0 ? Math.round((totalPieceAreaMm2 / totalSheetAreaMm2) * 1000) / 10 : 0;

  return {
    sheets: allSheets,
    oversizedPieces,
    totalSheets: allSheets.length,
    totalPieceAreaM2: Math.round((totalPieceAreaMm2 / 1_000_000) * 100) / 100,
    totalSheetAreaM2: Math.round((totalSheetAreaMm2 / 1_000_000) * 100) / 100,
    utilizationPct,
    wastePct: allSheets.length > 0 ? Math.round((100 - utilizationPct) * 10) / 10 : 0,
  };
}
