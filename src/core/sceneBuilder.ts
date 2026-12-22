import * as THREE from 'three';
import { generateModelPieces } from './modelGenerator';
import type { CustomModel, RoomConfig } from './types';

export const MM_TO_M = 0.001;

export function getRoomBounds(room: RoomConfig): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  widthMm: number;
  depthMm: number;
  centerX: number;
  centerY: number;
} {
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

/**
 * Construye el grupo 3D completo en escala 1:1 metros (ideal para Blender/FreeCAD).
 */
export function buildProjectGroup(
  room: RoomConfig,
  models: CustomModel[],
  explodeFactor = 0,
  showWalls = true,
  selectedModelId?: string | null
): THREE.Group {
  const root = new THREE.Group();
  root.name = 'PlanoCorte3D_Proyecto';

  const clampedExplode = Math.max(0, Math.min(1, explodeFactor));
  const explodeOffsetMeters = 0.28 * clampedExplode;

  // --- Habitación (Piso + Muros) ---
  if (room.vertices.length >= 3) {
    const roomGroup = new THREE.Group();
    roomGroup.name = 'Habitacion';

    // Piso con ShapeGeometry en plano XZ
    const shape = new THREE.Shape();
    shape.moveTo(room.vertices[0].x * MM_TO_M, -room.vertices[0].y * MM_TO_M);
    for (let i = 1; i < room.vertices.length; i++) {
      shape.lineTo(room.vertices[i].x * MM_TO_M, -room.vertices[i].y * MM_TO_M);
    }
    shape.closePath();

    const floorGeo = new THREE.ShapeGeometry(shape);
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.9,
      metalness: 0.05,
      side: THREE.DoubleSide,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.name = 'Piso';
    floorMesh.receiveShadow = true;
    roomGroup.add(floorMesh);

    if (showWalls) {
      const wallH = Math.max(0.2, room.ceilingHeightMm * MM_TO_M);
      const wallT = Math.max(0.05, room.wallThicknessMm * MM_TO_M);
      const wallMat = new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        roughness: 0.85,
        metalness: 0.02,
        transparent: true,
        opacity: 0.42,
      });

      const edgeLineMat = new THREE.LineBasicMaterial({ color: 0x94a3b8 });

      for (let i = 0; i < room.vertices.length; i++) {
        const a = room.vertices[i];
        const b = room.vertices[(i + 1) % room.vertices.length];
        const dx = (b.x - a.x) * MM_TO_M;
        const dz = (b.y - a.y) * MM_TO_M;
        const len = Math.hypot(dx, dz);
        if (len < 0.01) continue;

        const wallGeo = new THREE.BoxGeometry(len, wallH, wallT);
        const wallMesh = new THREE.Mesh(wallGeo, wallMat);
        wallMesh.name = `Muro_${i + 1}`;
        wallMesh.position.set(
          ((a.x + b.x) / 2) * MM_TO_M,
          wallH / 2,
          ((a.y + b.y) / 2) * MM_TO_M
        );
        wallMesh.rotation.y = -Math.atan2(dz, dx);

        const edges = new THREE.EdgesGeometry(wallGeo);
        wallMesh.add(new THREE.LineSegments(edges, edgeLineMat));

        roomGroup.add(wallMesh);
      }
    }

    root.add(roomGroup);
  }

  // --- Modelos a medida ---
  const modelsGroup = new THREE.Group();
  modelsGroup.name = 'Modelos';

  for (const model of models) {
    const mGroup = new THREE.Group();
    mGroup.name = model.name.replace(/\s+/g, '_');
    mGroup.position.set(model.posXMm * MM_TO_M, 0, model.posZMm * MM_TO_M);
    mGroup.rotation.y = (model.rotationDeg * Math.PI) / 180;

    const pieces = generateModelPieces(model);
    const isSelected = selectedModelId === model.id;

    for (const piece of pieces) {
      const geo = new THREE.BoxGeometry(
        piece.size3D.x * MM_TO_M,
        piece.size3D.y * MM_TO_M,
        piece.size3D.z * MM_TO_M
      );
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(piece.color),
        roughness: 0.65,
        metalness: 0.05,
        emissive: isSelected ? new THREE.Color('#0284c7') : new THREE.Color('#000000'),
        emissiveIntensity: isSelected ? 0.16 : 0,
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = `${piece.label}`.replace(/\s+/g, '_');
      mesh.position.set(
        piece.position3D.x * MM_TO_M + piece.explodeDir.x * explodeOffsetMeters,
        piece.position3D.y * MM_TO_M + piece.explodeDir.y * explodeOffsetMeters,
        piece.position3D.z * MM_TO_M + piece.explodeDir.z * explodeOffsetMeters
      );

      const lineColor = isSelected ? 0x38bdf8 : 0x1e293b;
      const edges = new THREE.EdgesGeometry(geo);
      mesh.add(new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: lineColor })));

      mGroup.add(mesh);
    }

    modelsGroup.add(mGroup);
  }

  root.add(modelsGroup);
  return root;
}

export function disposeObject3D(object: THREE.Object3D): void {
  object.traverse((child) => {
    if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
      child.geometry.dispose();
      const mat = child.material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => m.dispose());
      } else {
        mat.dispose();
      }
    }
  });
}
