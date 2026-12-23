import type {
  CutLine,
  CutPiece,
  NestingResult,
  OffcutRect,
  OptimizerAlgorithm,
  PackedSheet,
  PlacedPiece,
  SheetSpec,
} from './types';

export interface OptimizeOptions {
  allowRotation?: boolean;
  algorithm?: OptimizerAlgorithm;
  respectGrain?: boolean;
  trimMm?: number;
}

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
  cutCode: string;
  order: number;
}

interface PieceGroup {
  material: string;
  thicknessMm: number;
  items: ExpandItem[];
  cutCodes: Map<string, string>;
}

interface WorkingSheet {
  freeRects: FreeRect[];
  placements: PlacedPiece[];
  usedAreaMm2: number;
  cutLines: CutLine[];
}

type MaxRectsHeuristic = 'BSSF' | 'BAF' | 'BLSF';
type SortOrder = 'area' | 'maxSide';

interface RectFit {
  w: number;
  h: number;
  rotated: boolean;
  primary: number;
  secondary: number;
  tertiary: number;
}

interface PlacementFit {
  sheetIndex: number;
  rectIndex: number;
  fit: RectFit;
}

const MIN_USABLE_MM = 100;
const MIN_OFFCUT_MM = 300;

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function compareFit(a: RectFit, b: RectFit): number {
  return a.primary - b.primary || a.secondary - b.secondary || a.tertiary - b.tertiary;
}

function scoreFit(
  rect: FreeRect,
  w: number,
  h: number,
  rotated: boolean,
  heuristic: MaxRectsHeuristic
): RectFit {
  const leftoverW = rect.w - w;
  const leftoverH = rect.h - h;
  const shortSide = Math.min(leftoverW, leftoverH);
  const longSide = Math.max(leftoverW, leftoverH);
  const areaWaste = rect.w * rect.h - w * h;

  if (heuristic === 'BAF') {
    return { w, h, rotated, primary: areaWaste, secondary: shortSide, tertiary: longSide };
  }
  if (heuristic === 'BLSF') {
    return { w, h, rotated, primary: longSide, secondary: shortSide, tertiary: areaWaste };
  }
  return { w, h, rotated, primary: shortSide, secondary: longSide, tertiary: areaWaste };
}

function fitInRect(
  itemW: number,
  itemH: number,
  rect: FreeRect,
  canRotate: boolean,
  heuristic: MaxRectsHeuristic
): RectFit | null {
  let best: RectFit | null = null;

  if (itemW <= rect.w && itemH <= rect.h) {
    best = scoreFit(rect, itemW, itemH, false, heuristic);
  }

  if (canRotate && itemW !== itemH && itemH <= rect.w && itemW <= rect.h) {
    const rotated = scoreFit(rect, itemH, itemW, true, heuristic);
    if (!best || compareFit(rotated, best) < 0) best = rotated;
  }

  return best;
}

function createWorkingSheet(trim: number, usableW: number, usableH: number): WorkingSheet {
  return {
    freeRects: [{ x: trim, y: trim, w: usableW, h: usableH }],
    placements: [],
    usedAreaMm2: 0,
    cutLines: [],
  };
}

function findBestFit(
  sheets: WorkingSheet[],
  item: ExpandItem,
  canRotate: (item: ExpandItem) => boolean,
  heuristic: MaxRectsHeuristic
): PlacementFit | null {
  let best: PlacementFit | null = null;

  for (let sheetIndex = 0; sheetIndex < sheets.length; sheetIndex++) {
    const freeRects = sheets[sheetIndex].freeRects;
    for (let rectIndex = 0; rectIndex < freeRects.length; rectIndex++) {
      const fit = fitInRect(
        item.w,
        item.h,
        freeRects[rectIndex],
        canRotate(item),
        heuristic
      );
      if (fit && (!best || compareFit(fit, best.fit) < 0)) {
        best = { sheetIndex, rectIndex, fit };
      }
    }
  }

  return best;
}

function makePlacedPiece(item: ExpandItem, rect: FreeRect, fit: RectFit): PlacedPiece {
  return {
    pieceId: item.piece.id,
    label: item.piece.label,
    modelName: item.piece.modelName,
    x: rect.x,
    y: rect.y,
    w: fit.w,
    h: fit.h,
    rotated: fit.rotated,
    color: item.piece.color,
    grainLocked: item.piece.grainLocked,
    edgeBanding: item.piece.edgeBanding,
    cutCode: item.cutCode,
  };
}

function rectsOverlap(a: FreeRect, b: FreeRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function containsRect(outer: FreeRect, inner: FreeRect): boolean {
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.w >= inner.x + inner.w &&
    outer.y + outer.h >= inner.y + inner.h
  );
}

function sameRect(a: FreeRect, b: FreeRect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function pruneFreeRects(rects: FreeRect[]): FreeRect[] {
  return rects.filter((rect, index) => {
    for (let otherIndex = 0; otherIndex < rects.length; otherIndex++) {
      if (index === otherIndex) continue;
      const other = rects[otherIndex];
      if (
        containsRect(other, rect) &&
        (!sameRect(other, rect) || otherIndex < index)
      ) {
        return false;
      }
    }
    return true;
  });
}

function splitMaxRects(
  freeRects: FreeRect[],
  placed: FreeRect,
  kerf: number,
  trim: number,
  usableW: number,
  usableH: number
): FreeRect[] {
  const ox1 = Math.max(trim, placed.x - kerf);
  const oy1 = Math.max(trim, placed.y - kerf);
  const ox2 = Math.min(trim + usableW, placed.x + placed.w + kerf);
  const oy2 = Math.min(trim + usableH, placed.y + placed.h + kerf);
  const obstacle: FreeRect = { x: ox1, y: oy1, w: ox2 - ox1, h: oy2 - oy1 };
  const split: FreeRect[] = [];

  for (const rect of freeRects) {
    if (!rectsOverlap(rect, obstacle)) {
      split.push(rect);
      continue;
    }

    const right = rect.x + rect.w;
    const bottom = rect.y + rect.h;
    if (ox1 > rect.x) split.push({ x: rect.x, y: rect.y, w: ox1 - rect.x, h: rect.h });
    if (ox2 < right) split.push({ x: ox2, y: rect.y, w: right - ox2, h: rect.h });
    if (oy1 > rect.y) split.push({ x: rect.x, y: rect.y, w: rect.w, h: oy1 - rect.y });
    if (oy2 < bottom) split.push({ x: rect.x, y: oy2, w: rect.w, h: bottom - oy2 });
  }

  return pruneFreeRects(split.filter((rect) => rect.w > 0 && rect.h > 0));
}

function itemComparator(order: SortOrder): (a: ExpandItem, b: ExpandItem) => number {
  return (a, b) => {
    const areaDiff = b.w * b.h - a.w * a.h;
    const maxSideDiff = Math.max(b.w, b.h) - Math.max(a.w, a.h);
    const minSideDiff = Math.min(b.w, b.h) - Math.min(a.w, a.h);
    return order === 'area'
      ? areaDiff || maxSideDiff || minSideDiff || a.order - b.order
      : maxSideDiff || areaDiff || minSideDiff || a.order - b.order;
  };
}

function runMaxRects(
  items: ExpandItem[],
  trim: number,
  usableW: number,
  usableH: number,
  kerf: number,
  canRotate: (item: ExpandItem) => boolean,
  heuristic: MaxRectsHeuristic,
  sortOrder: SortOrder
): WorkingSheet[] {
  const sheets: WorkingSheet[] = [];
  const sortedItems = [...items].sort(itemComparator(sortOrder));

  for (const item of sortedItems) {
    let placement = findBestFit(sheets, item, canRotate, heuristic);
    if (!placement) {
      const newSheet = createWorkingSheet(trim, usableW, usableH);
      const fit = fitInRect(
        item.w,
        item.h,
        newSheet.freeRects[0],
        canRotate(item),
        heuristic
      )!;
      sheets.push(newSheet);
      placement = { sheetIndex: sheets.length - 1, rectIndex: 0, fit };
    }

    const target = sheets[placement.sheetIndex];
    const rect = target.freeRects[placement.rectIndex];
    const placed: FreeRect = {
      x: rect.x,
      y: rect.y,
      w: placement.fit.w,
      h: placement.fit.h,
    };
    target.placements.push(makePlacedPiece(item, rect, placement.fit));
    target.usedAreaMm2 += placed.w * placed.h;
    target.freeRects = splitMaxRects(
      target.freeRects,
      placed,
      kerf,
      trim,
      usableW,
      usableH
    );
  }

  return sheets;
}

function bestMaxRects(
  items: ExpandItem[],
  trim: number,
  usableW: number,
  usableH: number,
  kerf: number,
  canRotate: (item: ExpandItem) => boolean,
  sheetAreaMm2: number
): WorkingSheet[] {
  const heuristics: MaxRectsHeuristic[] = ['BSSF', 'BAF', 'BLSF'];
  const sortOrders: SortOrder[] = ['area', 'maxSide'];
  let best: WorkingSheet[] | null = null;
  let bestUtilization = -1;

  for (const heuristic of heuristics) {
    for (const sortOrder of sortOrders) {
      const candidate = runMaxRects(
        items,
        trim,
        usableW,
        usableH,
        kerf,
        canRotate,
        heuristic,
        sortOrder
      );
      const usedArea = candidate.reduce((sum, sheet) => sum + sheet.usedAreaMm2, 0);
      const utilization = candidate.length > 0 ? usedArea / (candidate.length * sheetAreaMm2) : 0;
      if (
        !best ||
        candidate.length < best.length ||
        (candidate.length === best.length && utilization > bestUtilization)
      ) {
        best = candidate;
        bestUtilization = utilization;
      }
    }
  }

  return best ?? [];
}

function splitGuillotine(
  rect: FreeRect,
  usedW: number,
  usedH: number,
  kerf: number
): { freeRects: FreeRect[]; cutLines: CutLine[] } {
  const freeRects: FreeRect[] = [];
  const cutLines: CutLine[] = [];
  const rightW = rect.w - usedW - kerf;
  const bottomH = rect.h - usedH - kerf;
  const cutX = rect.x + usedW + kerf / 2;
  const cutY = rect.y + usedH + kerf / 2;

  if (rightW >= bottomH) {
    if (rightW > 0) {
      freeRects.push({ x: rect.x + usedW + kerf, y: rect.y, w: rightW, h: rect.h });
      cutLines.push({ x1: cutX, y1: rect.y, x2: cutX, y2: rect.y + rect.h });
    }
    if (bottomH > 0) {
      freeRects.push({ x: rect.x, y: rect.y + usedH + kerf, w: usedW, h: bottomH });
      cutLines.push({ x1: rect.x, y1: cutY, x2: rect.x + usedW, y2: cutY });
    }
  } else {
    if (bottomH > 0) {
      freeRects.push({ x: rect.x, y: rect.y + usedH + kerf, w: rect.w, h: bottomH });
      cutLines.push({ x1: rect.x, y1: cutY, x2: rect.x + rect.w, y2: cutY });
    }
    if (rightW > 0) {
      freeRects.push({ x: rect.x + usedW + kerf, y: rect.y, w: rightW, h: usedH });
      cutLines.push({ x1: cutX, y1: rect.y, x2: cutX, y2: rect.y + usedH });
    }
  }

  return { freeRects, cutLines };
}

function runGuillotine(
  items: ExpandItem[],
  trim: number,
  usableW: number,
  usableH: number,
  kerf: number,
  canRotate: (item: ExpandItem) => boolean
): WorkingSheet[] {
  const sheets: WorkingSheet[] = [];
  const sortedItems = [...items].sort(itemComparator('area'));

  for (const item of sortedItems) {
    let placement = findBestFit(sheets, item, canRotate, 'BAF');
    if (!placement) {
      const newSheet = createWorkingSheet(trim, usableW, usableH);
      const fit = fitInRect(
        item.w,
        item.h,
        newSheet.freeRects[0],
        canRotate(item),
        'BAF'
      )!;
      sheets.push(newSheet);
      placement = { sheetIndex: sheets.length - 1, rectIndex: 0, fit };
    }

    const target = sheets[placement.sheetIndex];
    const rect = target.freeRects[placement.rectIndex];
    target.placements.push(makePlacedPiece(item, rect, placement.fit));
    target.usedAreaMm2 += placement.fit.w * placement.fit.h;
    const split = splitGuillotine(rect, placement.fit.w, placement.fit.h, kerf);
    target.freeRects.splice(placement.rectIndex, 1, ...split.freeRects);
    target.cutLines.push(...split.cutLines);
  }

  return sheets;
}

function extractOffcuts(freeRects: FreeRect[]): { offcuts: OffcutRect[]; areaMm2: number } {
  const candidates = freeRects
    .filter((rect) => rect.w >= MIN_OFFCUT_MM && rect.h >= MIN_OFFCUT_MM)
    .map((rect) => ({ rect, areaMm2: rect.w * rect.h }))
    .sort(
      (a, b) =>
        b.areaMm2 - a.areaMm2 ||
        a.rect.y - b.rect.y ||
        a.rect.x - b.rect.x ||
        b.rect.w - a.rect.w
    );
  const offcuts: OffcutRect[] = [];
  let areaMm2 = 0;

  for (const candidate of candidates) {
    if (offcuts.some((selected) => rectsOverlap(candidate.rect, selected))) continue;
    offcuts.push({ ...candidate.rect, areaM2: roundTo(candidate.areaMm2 / 1_000_000, 2) });
    areaMm2 += candidate.areaMm2;
  }

  return { offcuts, areaMm2 };
}

export function optimizeSheetCuts(
  pieces: CutPiece[],
  sheet: SheetSpec,
  allowRotationOrOptions: boolean | OptimizeOptions = true
): NestingResult {
  const options: Required<OptimizeOptions> =
    typeof allowRotationOrOptions === 'boolean'
      ? {
          allowRotation: allowRotationOrOptions,
          algorithm: 'maxrects',
          respectGrain: false,
          trimMm: sheet.trimMm ?? 0,
        }
      : {
          allowRotation: allowRotationOrOptions.allowRotation ?? true,
          algorithm: allowRotationOrOptions.algorithm ?? 'maxrects',
          respectGrain: allowRotationOrOptions.respectGrain ?? true,
          trimMm: allowRotationOrOptions.trimMm ?? sheet.trimMm ?? 0,
        };
  const algorithm: OptimizerAlgorithm = options.algorithm === 'guillotine' ? 'guillotine' : 'maxrects';
  const sheetW = Number.isFinite(sheet.widthMm) ? Math.max(0, Math.round(sheet.widthMm)) : 0;
  const sheetH = Number.isFinite(sheet.heightMm) ? Math.max(0, Math.round(sheet.heightMm)) : 0;
  const kerf = Number.isFinite(sheet.kerfMm) ? Math.max(0, sheet.kerfMm) : 0;
  const requestedTrim = Number.isFinite(options.trimMm) ? Math.max(0, options.trimMm) : 0;
  const maxTrim = Math.min((sheetW - MIN_USABLE_MM) / 2, (sheetH - MIN_USABLE_MM) / 2);
  const validSheet = maxTrim >= 0;
  const trim = validSheet ? Math.min(requestedTrim, maxTrim) : 0;
  const usableW = validSheet ? sheetW - trim * 2 : 0;
  const usableH = validSheet ? sheetH - trim * 2 : 0;
  const sheetAreaMm2 = sheetW * sheetH;
  const oversizedPieces: CutPiece[] = [];
  const groups = new Map<string, PieceGroup>();

  for (const piece of pieces) {
    const canRotate =
      options.allowRotation && !(options.respectGrain && Boolean(piece.grainLocked));
    const validDimensions =
      Number.isFinite(piece.lengthMm) &&
      Number.isFinite(piece.widthMm) &&
      piece.lengthMm > 0 &&
      piece.widthMm > 0;
    const fitsNormal =
      validDimensions && piece.lengthMm <= usableW && piece.widthMm <= usableH;
    const fitsRotated =
      validDimensions && canRotate && piece.widthMm <= usableW && piece.lengthMm <= usableH;

    if (!fitsNormal && !fitsRotated) {
      oversizedPieces.push(piece);
      continue;
    }

    const groupKey = JSON.stringify([piece.material, piece.thicknessMm]);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        material: piece.material,
        thicknessMm: piece.thicknessMm,
        items: [],
        cutCodes: new Map<string, string>(),
      };
      groups.set(groupKey, group);
    }

    const codeKey = JSON.stringify([piece.label, piece.lengthMm, piece.widthMm]);
    let cutCode = group.cutCodes.get(codeKey);
    if (!cutCode) {
      cutCode = `P${group.cutCodes.size + 1}`;
      group.cutCodes.set(codeKey, cutCode);
    }

    const quantity = Number.isFinite(piece.quantity)
      ? Math.max(1, Math.floor(piece.quantity))
      : 1;
    for (let index = 0; index < quantity; index++) {
      group.items.push({
        piece,
        w: piece.lengthMm,
        h: piece.widthMm,
        cutCode,
        order: group.items.length,
      });
    }
  }

  const allSheets: PackedSheet[] = [];
  let totalPieceAreaMm2 = 0;
  let totalOffcutAreaMm2 = 0;

  for (const group of groups.values()) {
    const canRotate = (item: ExpandItem) =>
      options.allowRotation && !(options.respectGrain && Boolean(item.piece.grainLocked));
    const workingSheets =
      algorithm === 'maxrects'
        ? bestMaxRects(
            group.items,
            trim,
            usableW,
            usableH,
            kerf,
            canRotate,
            sheetAreaMm2
          )
        : runGuillotine(group.items, trim, usableW, usableH, kerf, canRotate);

    for (const workingSheet of workingSheets) {
      const extracted = extractOffcuts(workingSheet.freeRects);
      totalPieceAreaMm2 += workingSheet.usedAreaMm2;
      totalOffcutAreaMm2 += extracted.areaMm2;
      allSheets.push({
        index: allSheets.length + 1,
        material: group.material,
        thicknessMm: group.thicknessMm,
        widthMm: sheetW,
        heightMm: sheetH,
        usedAreaMm2: workingSheet.usedAreaMm2,
        utilizationPct:
          sheetAreaMm2 > 0
            ? roundTo((workingSheet.usedAreaMm2 / sheetAreaMm2) * 100, 1)
            : 0,
        placements: workingSheet.placements,
        offcuts: extracted.offcuts,
        ...(algorithm === 'guillotine' ? { cutLines: workingSheet.cutLines } : {}),
      });
    }
  }

  const totalSheetAreaMm2 = allSheets.length * sheetAreaMm2;
  const utilizationPct =
    totalSheetAreaMm2 > 0 ? roundTo((totalPieceAreaMm2 / totalSheetAreaMm2) * 100, 1) : 0;

  return {
    sheets: allSheets,
    oversizedPieces,
    totalSheets: allSheets.length,
    totalPieceAreaM2: roundTo(totalPieceAreaMm2 / 1_000_000, 2),
    totalSheetAreaM2: roundTo(totalSheetAreaMm2 / 1_000_000, 2),
    utilizationPct,
    wastePct: allSheets.length > 0 ? roundTo(100 - utilizationPct, 1) : 0,
    algorithm,
    totalOffcutAreaM2: roundTo(totalOffcutAreaMm2 / 1_000_000, 2),
  };
}
