// Utilidades deterministas inspiradas en Srijjit-V/video-to-3d (MIT):
// - Normalización suave de exposición entre fotogramas
// - Paleta dominante del espacio vía k-means++ en espacio perceptual CIELAB
// - Rangos de incertidumbre 90% por Monte Carlo (con modo honesto "al menos X m")

import type { Point2D } from './types';

export interface RoomColorSwatch {
  hex: string;
  sharePct: number;
}

export type UncertaintyScaleSource = 'assumed' | 'camera' | 'ceiling' | 'calibrated';

export interface MonteCarloRoomUncertainty {
  widthRangeM: [number, number | null];
  depthRangeM: [number, number | null];
  areaRangeM2: [number, number | null];
  lowerBoundOnly: boolean;
  confidenceScore: number; // 0..100
  confidenceLabel: 'alta' | 'media' | 'baja';
  scaleSigmaRel: number;
}

const GAIN_MIN = 0.75;
const GAIN_MAX = 1.35;
const TARGET_LUMA_MIN = 90;
const TARGET_LUMA_MAX = 150;

const SCALE_SIGMA_MAP: Record<UncertaintyScaleSource, number> = {
  assumed: 0.08,
  camera: 0.04,
  ceiling: 0.025,
  calibrated: 0.015,
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function roundTo(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) * 0.5 : s[mid];
}

function percentileSorted(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = clamp(p * (sorted.length - 1), 0, sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/** PRNG determinista Mulberry32 (sin dependencias externas, reproducible en tests). */
class SeededRng {
  private s: number;
  constructor(seed = 42) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.s ^ (this.s >>> 15), 1 | this.s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive);
  }
  uniform(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }
  normal(sigma: number): number {
    const u1 = Math.max(1e-7, this.next());
    const u2 = this.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * sigma;
  }
}

/** Calcula ganancias suaves por fotograma para equilibrar brillo entre tomas. */
export function computeExposureGains(lumas: number[]): number[] {
  if (lumas.length === 0) return [];
  const target = clamp(median(lumas), TARGET_LUMA_MIN, TARGET_LUMA_MAX);
  return lumas.map((l) => roundTo(clamp(target / Math.max(l, 1), GAIN_MIN, GAIN_MAX), 3));
}

/** Convierte sRGB (0..255) a CIELAB 8-bit (L in 0..255, a/b centrados en 128). */
export function rgbToLab8(r: number, g: number, b: number): [number, number, number] {
  const lin = (c: number) => {
    const v = clamp(c, 0, 255) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(r);
  const G = lin(g);
  const B = lin(b);
  const X = (0.412453 * R + 0.35758 * G + 0.180423 * B) / 0.950456;
  const Y = 0.212671 * R + 0.71516 * G + 0.072169 * B;
  const Z = (0.019334 * R + 0.119193 * G + 0.950227 * B) / 1.088754;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const L = Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y;
  return [
    clamp(Math.round((L * 255) / 100), 0, 255),
    clamp(Math.round(500 * (f(X) - f(Y)) + 128), 0, 255),
    clamp(Math.round(200 * (f(Y) - f(Z)) + 128), 0, 255),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toH = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toH(r)}${toH(g)}${toH(b)}`;
}

/**
 * Extrae los `k` colores dominantes de una nube RGB plana usando k-means++ determinista en CIELAB.
 */
export function extractDominantRoomColors(
  rgbFlat: Uint8Array | number[],
  k = 4,
  maxSamples = 4000
): RoomColorSwatch[] {
  const totalPts = Math.floor(rgbFlat.length / 3);
  if (totalPts < 4 || k <= 0) return [];

  const stride = Math.max(1, Math.floor(totalPts / maxSamples));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const labs: Array<[number, number, number]> = [];
  const uniqueKeys = new Set<number>();

  for (let i = 0; i < totalPts; i += stride) {
    const r = rgbFlat[i * 3] & 0xff;
    const g = rgbFlat[i * 3 + 1] & 0xff;
    const b = rgbFlat[i * 3 + 2] & 0xff;
    rs.push(r);
    gs.push(g);
    bs.push(b);
    labs.push(rgbToLab8(r, g, b));
    uniqueKeys.add((r << 16) | (g << 8) | b);
  }

  const n = labs.length;
  const effK = Math.min(k, uniqueKeys.size, n);
  if (effK <= 0) return [];

  const rng = new SeededRng(1337);
  const centers: Array<[number, number, number]> = [labs[rng.int(n)]];
  const distSq = (a: [number, number, number], b: [number, number, number]) =>
    (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

  // Inicialización k-means++
  while (centers.length < effK) {
    let totalD = 0;
    const ds = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let best = Infinity;
      for (const c of centers) {
        const d = distSq(labs[i], c);
        if (d < best) best = d;
      }
      ds[i] = best;
      totalD += best;
    }
    if (totalD <= 1e-6) break;
    let pick = rng.next() * totalD;
    let chosenIdx = n - 1;
    for (let i = 0; i < n; i++) {
      pick -= ds[i];
      if (pick <= 0) {
        chosenIdx = i;
        break;
      }
    }
    centers.push(labs[chosenIdx]);
  }

  const ck = centers.length;
  const labels = new Int32Array(n);

  for (let iter = 0; iter < 12; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      let bestC = 0;
      let bestD = Infinity;
      for (let c = 0; c < ck; c++) {
        const d = distSq(labs[i], centers[c]);
        if (d < bestD) {
          bestD = d;
          bestC = c;
        }
      }
      if (labels[i] !== bestC) {
        labels[i] = bestC;
        changed = true;
      }
    }
    if (!changed && iter > 0) break;

    const sumL = new Float64Array(ck);
    const sumA = new Float64Array(ck);
    const sumB = new Float64Array(ck);
    const cnt = new Int32Array(ck);
    for (let i = 0; i < n; i++) {
      const c = labels[i];
      sumL[c] += labs[i][0];
      sumA[c] += labs[i][1];
      sumB[c] += labs[i][2];
      cnt[c] += 1;
    }
    for (let c = 0; c < ck; c++) {
      if (cnt[c] > 0) {
        centers[c] = [sumL[c] / cnt[c], sumA[c] / cnt[c], sumB[c] / cnt[c]];
      }
    }
  }

  const sumR = new Float64Array(ck);
  const sumG = new Float64Array(ck);
  const sumBl = new Float64Array(ck);
  const counts = new Int32Array(ck);
  for (let i = 0; i < n; i++) {
    const c = labels[i];
    sumR[c] += rs[i];
    sumG[c] += gs[i];
    sumBl[c] += bs[i];
    counts[c] += 1;
  }

  const swatches: RoomColorSwatch[] = [];
  for (let c = 0; c < ck; c++) {
    if (counts[c] === 0) continue;
    swatches.push({
      hex: rgbToHex(sumR[c] / counts[c], sumG[c] / counts[c], sumBl[c] / counts[c]),
      sharePct: Math.round((counts[c] / n) * 100),
    });
  }
  return swatches.sort((a, b) => b.sharePct - a.sharePct);
}

/** Formatea un rango 90% en español ("3.8 a 4.2 m", o "al menos 2.7 m" si falta muro). */
export function formatUncertaintyRange(
  range: [number, number | null],
  unit: string
): string {
  return range[1] === null
    ? `al menos ${range[0]} ${unit}`
    : `${range[0]}–${range[1]} ${unit}`;
}

/**
 * Simulación Monte Carlo (240 muestras) para calcular rangos 90% honestos
 * considerando error de escala, bootstrap de coordenadas y sensibilidad de borde.
 */
export function runMonteCarloRoomUncertainty(
  wallPointsMm: Point2D[],
  widthM: number,
  depthM: number,
  areaM2: number,
  opts: {
    scaleSource: UncertaintyScaleSource;
    coveragePct: number;
    keyframesUsed: number;
    fusedPointsCount: number;
    avgSharpness: number;
  }
): MonteCarloRoomUncertainty {
  const sigmaScale = SCALE_SIGMA_MAP[opts.scaleSource];
  const lowerBoundOnly = opts.coveragePct < 58;
  const rng = new SeededRng(2026);
  const draws = 240;

  const hasWallPts = wallPointsMm.length >= 6;
  const xs = wallPointsMm.map((p) => p.x * 0.001);
  const ys = wallPointsMm.map((p) => p.y * 0.001);
  const m = wallPointsMm.length;

  const wSamples: number[] = [];
  const dSamples: number[] = [];
  const aSamples: number[] = [];

  for (let i = 0; i < draws; i++) {
    const f = clamp(1 + rng.normal(sigmaScale), 0.65, 1.45);
    let w = widthM;
    let d = depthM;

    if (hasWallPts) {
      // Bootstrap ligero + jitter de umbral (0.04..0.14)
      const tail = rng.uniform(0.04, 0.14);
      const sx: number[] = [];
      const sy: number[] = [];
      const take = Math.min(m, 80);
      for (let j = 0; j < take; j++) {
        const idx = rng.int(m);
        sx.push(xs[idx]);
        sy.push(ys[idx]);
      }
      sx.sort((a, b) => a - b);
      sy.sort((a, b) => a - b);
      const spanX = percentileSorted(sx, 1 - tail) - percentileSorted(sx, tail);
      const spanY = percentileSorted(sy, 1 - tail) - percentileSorted(sy, tail);
      if (spanX > 0.3 && spanY > 0.3) {
        // Mezclar con la dimensión central para mantener consistencia en formas irregulares
        w = widthM * 0.65 + spanX * 0.35;
        d = depthM * 0.65 + spanY * 0.35;
      }
    }

    const wf = w * f;
    const df = d * f;
    const af = areaM2 * f * f;
    wSamples.push(wf);
    dSamples.push(df);
    aSamples.push(af);
  }

  wSamples.sort((a, b) => a - b);
  dSamples.sort((a, b) => a - b);
  aSamples.sort((a, b) => a - b);

  const wLo = roundTo(percentileSorted(wSamples, 0.05), 2);
  const wHi = roundTo(percentileSorted(wSamples, 0.95), 2);
  const dLo = roundTo(percentileSorted(dSamples, 0.05), 2);
  const dHi = roundTo(percentileSorted(dSamples, 0.95), 2);
  const aLo = roundTo(percentileSorted(aSamples, 0.05), 2);
  const aHi = roundTo(percentileSorted(aSamples, 0.95), 2);

  // Puntuación honesta 0..100
  const covScore = Math.min(42, (opts.coveragePct / 100) * 42);
  const kfScore = Math.min(18, (opts.keyframesUsed / 24) * 18);
  const fusionScore = Math.min(22, (opts.fusedPointsCount / 160) * 22);
  const sharpScore = Math.min(10, opts.avgSharpness > 120 ? 10 : opts.avgSharpness > 40 ? 6 : 2);
  const scaleBonus =
    opts.scaleSource === 'calibrated'
      ? 8
      : opts.scaleSource === 'ceiling'
        ? 5
        : opts.scaleSource === 'camera'
          ? 2
          : 0;
  const confidenceScore = Math.round(
    clamp(covScore + kfScore + fusionScore + sharpScore + scaleBonus, 5, 96)
  );
  const confidenceLabel: 'alta' | 'media' | 'baja' =
    confidenceScore >= 72 ? 'alta' : confidenceScore >= 45 ? 'media' : 'baja';

  return {
    widthRangeM: [wLo, lowerBoundOnly ? null : wHi],
    depthRangeM: [dLo, lowerBoundOnly ? null : dHi],
    areaRangeM2: [aLo, lowerBoundOnly ? null : aHi],
    lowerBoundOnly,
    confidenceScore,
    confidenceLabel,
    scaleSigmaRel: sigmaScale,
  };
}
