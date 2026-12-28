import type { RoomConfig } from './types';

export interface RoomBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  widthMm: number;
  depthMm: number;
  centerX: number;
  centerY: number;
}

export function getRoomBounds(room: RoomConfig): RoomBounds {
  if (room.vertices.length === 0) {
    return {
      minX: 0,
      maxX: 4000,
      minY: 0,
      maxY: 3200,
      widthMm: 4000,
      depthMm: 3200,
      centerX: 2000,
      centerY: 1600,
    };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of room.vertices) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    widthMm: Math.max(100, maxX - minX),
    depthMm: Math.max(100, maxY - minY),
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
  };
}
