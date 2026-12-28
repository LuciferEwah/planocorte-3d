import * as THREE from 'three';
import { generateModelPieces } from './modelGenerator';
import { analyzeModelPhysics } from './physicsEngine';
import { getRoomBounds } from './roomBounds';
import { buildBoxesBatchWasm, type BoxBatchDescriptor } from './wasmBridge';
import type { CustomModel, GrainDirection, Point2D, RoomConfig, Vec3, WallOpening } from './types';

export { getRoomBounds };

export type WallDisplayMode = 'cutaway' | 'all' | 'hidden';

export interface BatchedPieceHitBox {
  modelId: string;
  halfSize: Vec3;
  data: PieceUserData;
}

export interface BatchedWallEntry {
  group: THREE.Group;
  outwardNormalX: number;
  outwardNormalZ: number;
  midX: number;
  midZ: number;
}

export const MM_TO_M = 0.001;
const EXPLODE_MAX_METERS = 0.28;

export interface PieceUserData {
  modelId: string;
  modelName: string;
  pieceId: string;
  pieceLabel: string;
  material: string;
  lengthMm: number;
  widthMm: number;
  thicknessMm: number;
  edgeBanding?: string;
  basePosition: Vec3;
  explodeDir: Vec3;
}

const woodTextureCache = new Map<string, THREE.CanvasTexture>();
const UNIT_BOX_GEO = new THREE.BoxGeometry(1, 1, 1);
const UNIT_BOX_EDGES = new THREE.EdgesGeometry(UNIT_BOX_GEO);

function getWoodGrainTexture(baseHex: string, direction: GrainDirection): THREE.CanvasTexture | null {
  if (direction === 'none' || typeof document === 'undefined') return null;
  const key = `${baseHex}__${direction}`;
  const cached = woodTextureCache.get(key);
  if (cached) return cached;

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, size, size);

  const baseColor = new THREE.Color(baseHex);
  const dark = baseColor.clone().multiplyScalar(0.84).getStyle();
  const darker = baseColor.clone().multiplyScalar(0.74).getStyle();
  const light = baseColor.clone().lerp(new THREE.Color('#ffffff'), 0.1).getStyle();

  // Semilla determinista para que la textura sea estable entre renders
  let seed = 0;
  for (let i = 0; i < baseHex.length; i++) seed = (seed * 31 + baseHex.charCodeAt(i)) >>> 0;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  ctx.save();
  if (direction === 'width') {
    ctx.translate(size / 2, size / 2);
    ctx.rotate(Math.PI / 2);
    ctx.translate(-size / 2, -size / 2);
  }

  for (let i = 0; i < 42; i++) {
    const y = rand() * size;
    const h = 1 + rand() * 3.5;
    ctx.fillStyle = i % 5 === 0 ? light : i % 3 === 0 ? darker : dark;
    ctx.globalAlpha = 0.08 + rand() * 0.14;
    ctx.beginPath();
    ctx.moveTo(0, y);
    const amp = 1.5 + rand() * 4;
    const freq = (1 + Math.floor(rand() * 2)) * ((Math.PI * 2) / size);
    const phase = rand() * Math.PI * 2;
    for (let x = 0; x <= size; x += 16) {
      ctx.lineTo(x, y + Math.sin(x * freq + phase) * amp);
    }
    ctx.lineTo(size, y + h);
    ctx.lineTo(0, y + h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  woodTextureCache.set(key, texture);
  return texture;
}

interface ClampedOpening {
  opening: WallOpening;
  startMm: number;
  endMm: number;
  sillMm: number;
  topMm: number;
}

function clampOpeningsForWall(
  openings: WallOpening[],
  wallLenMm: number,
  wallHeightMm: number
): ClampedOpening[] {
  const result: ClampedOpening[] = [];
  for (const op of openings) {
    const rawW = Math.max(250, op.widthMm);
    if (wallLenMm < 350) continue;
    const width = Math.min(rawW, wallLenMm - 60);
    const startMm = Math.max(30, Math.min(op.offsetMm, wallLenMm - width - 30));
    const endMm = startMm + width;
    const sillMm = op.kind === 'door' ? 0 : Math.max(100, Math.min(op.sillHeightMm, wallHeightMm - 400));
    const maxH = wallHeightMm - sillMm - 60;
    if (maxH < 250) continue;
    const height = Math.max(250, Math.min(op.heightMm, maxH));
    result.push({
      opening: op,
      startMm,
      endMm,
      sillMm,
      topMm: sillMm + height,
    });
  }
  result.sort((a, b) => a.startMm - b.startMm);

  // Evitar traslapes entre aberturas del mismo muro
  const nonOverlapping: ClampedOpening[] = [];
  for (const item of result) {
    const prev = nonOverlapping[nonOverlapping.length - 1];
    if (!prev || item.startMm >= prev.endMm + 20) {
      nonOverlapping.push(item);
    }
  }
  return nonOverlapping;
}

function addWallBox(
  parent: THREE.Group,
  name: string,
  lenM: number,
  hM: number,
  tM: number,
  localCenterX: number,
  localCenterY: number,
  wallMat: THREE.Material,
  edgeMat: THREE.LineBasicMaterial
): void {
  if (lenM < 0.01 || hM < 0.01 || tM < 0.01) return;
  const mesh = new THREE.Mesh(UNIT_BOX_GEO, wallMat);
  mesh.name = name;
  mesh.scale.set(lenM, hM, tM);
  mesh.position.set(localCenterX, localCenterY, 0);
  mesh.receiveShadow = false;
  mesh.add(new THREE.LineSegments(UNIT_BOX_EDGES, edgeMat));
  parent.add(mesh);
}

function computePolygonSignedArea(vertices: Point2D[]): number {
  let signedArea = 0;
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i];
    const b = vertices[(i + 1) % vertices.length];
    signedArea += a.x * b.y - b.x * a.y;
  }
  return signedArea;
}

function isCornerConvex(vertices: Point2D[], idx: number, normalSign: number): boolean {
  const n = vertices.length;
  if (n < 3) return false;
  const prev = vertices[(idx - 1 + n) % n];
  const curr = vertices[idx];
  const next = vertices[(idx + 1) % n];
  const v1x = curr.x - prev.x;
  const v1y = curr.y - prev.y;
  const v2x = next.x - curr.x;
  const v2y = next.y - curr.y;
  return normalSign * (v1x * v2y - v1y * v2x) > 1e-3;
}

/**
 * Construye el grupo 3D completo en escala 1:1 metros (ideal para Blender/FreeCAD).
 */
export function buildProjectGroup(
  room: RoomConfig,
  models: CustomModel[],
  explodeFactor = 0,
  showWalls = true,
  selectedModelId?: string | null,
  selectedPieceId?: string | null,
  showPhysicsOverlay = false
): THREE.Group {
  const root = new THREE.Group();
  root.name = 'PlanoCorte3D_Proyecto';

  const clampedExplode = Math.max(0, Math.min(1, explodeFactor));
  const explodeOffsetMeters = 0.28 * clampedExplode;

  // --- Habitación (Piso + Muros + Aberturas) ---
  if (room.vertices.length >= 3) {
    const roomGroup = new THREE.Group();
    roomGroup.name = 'Habitacion';

    const shape = new THREE.Shape();
    shape.moveTo(room.vertices[0].x * MM_TO_M, -room.vertices[0].y * MM_TO_M);
    for (let i = 1; i < room.vertices.length; i++) {
      shape.lineTo(room.vertices[i].x * MM_TO_M, -room.vertices[i].y * MM_TO_M);
    }
    shape.closePath();

    const floorGeo = new THREE.ShapeGeometry(shape);
    const floorMat = new THREE.MeshLambertMaterial({
      color: 0x334155,
      side: THREE.DoubleSide,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.name = 'Piso';
    floorMesh.receiveShadow = true;
    roomGroup.add(floorMesh);

    if (showWalls) {
      const wallHMm = Math.max(200, room.ceilingHeightMm);
      const wallH = wallHMm * MM_TO_M;
      const wallT = Math.max(0.05, room.wallThicknessMm * MM_TO_M);
      const wallMat = new THREE.MeshLambertMaterial({
        color: 0xe2e8f0,
        transparent: true,
        opacity: 0.34,
        depthWrite: false,
      });
      const frameMat = new THREE.MeshLambertMaterial({
        color: 0x475569,
      });
      const glassMat = new THREE.MeshLambertMaterial({
        color: 0x7dd3fc,
        transparent: true,
        opacity: 0.28,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const doorLeafMat = new THREE.MeshLambertMaterial({
        color: 0xb08968,
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
      });
      const edgeLineMat = new THREE.LineBasicMaterial({ color: 0x94a3b8 });
      const openings = room.openings ?? [];
      const normalSign = computePolygonSignedArea(room.vertices) >= 0 ? 1 : -1;

      for (let i = 0; i < room.vertices.length; i++) {
        const a = room.vertices[i];
        const b = room.vertices[(i + 1) % room.vertices.length];
        const dx = (b.x - a.x) * MM_TO_M;
        const dz = (b.y - a.y) * MM_TO_M;
        const lenM = Math.hypot(dx, dz);
        const lenMm = lenM / MM_TO_M;
        if (lenM < 0.05) continue;

        const outX = (dz / lenM) * normalSign;
        const outZ = (-dx / lenM) * normalSign;
        const midX = ((a.x + b.x) / 2) * MM_TO_M;
        const midZ = ((a.y + b.y) / 2) * MM_TO_M;
        const wallPosX = midX + outX * (wallT * 0.5);
        const wallPosZ = midZ + outZ * (wallT * 0.5);
        const leftExt = isCornerConvex(room.vertices, i, normalSign) ? wallT : 0;

        const wallGroup = new THREE.Group();
        wallGroup.name = `Muro_${i + 1}`;
        wallGroup.position.set(wallPosX, 0, wallPosZ);
        wallGroup.rotation.y = -Math.atan2(dz, dx);

        const wallOpenings = clampOpeningsForWall(
          openings.filter((o) => o.wallIndex === i),
          lenMm,
          wallHMm
        );

        if (wallOpenings.length === 0) {
          addWallBox(
            wallGroup,
            `Muro_${i + 1}_Solido`,
            lenM + leftExt,
            wallH,
            wallT,
            -leftExt * 0.5,
            wallH / 2,
            wallMat,
            edgeLineMat
          );
        } else {
          if (leftExt > 0.001) {
            addWallBox(
              wallGroup,
              `Muro_${i + 1}_Esquina`,
              leftExt,
              wallH,
              wallT,
              -lenM * 0.5 - leftExt * 0.5,
              wallH / 2,
              wallMat,
              edgeLineMat
            );
          }
          let cursorMm = 0;
          wallOpenings.forEach((opItem, opIdx) => {
            const { opening, startMm, endMm, sillMm, topMm } = opItem;
            // Tramo sólido izquierdo
            if (startMm > cursorMm + 10) {
              const segLenM = (startMm - cursorMm) * MM_TO_M;
              const segCenterX = ((cursorMm + startMm) / 2 - lenMm / 2) * MM_TO_M;
              addWallBox(
                wallGroup,
                `Muro_${i + 1}_Seg_${opIdx}`,
                segLenM,
                wallH,
                wallT,
                segCenterX,
                wallH / 2,
                wallMat,
                edgeLineMat
              );
            }

            const opWM = (endMm - startMm) * MM_TO_M;
            const opHM = (topMm - sillMm) * MM_TO_M;
            const opCenterX = ((startMm + endMm) / 2 - lenMm / 2) * MM_TO_M;

            // Antepecho (para ventanas)
            if (sillMm > 20) {
              const sillHM = sillMm * MM_TO_M;
              addWallBox(
                wallGroup,
                `Muro_${i + 1}_Antepecho_${opIdx}`,
                opWM,
                sillHM,
                wallT,
                opCenterX,
                sillHM / 2,
                wallMat,
                edgeLineMat
              );
            }

            // Dintel superior
            if (wallHMm - topMm > 20) {
              const lintelHM = (wallHMm - topMm) * MM_TO_M;
              addWallBox(
                wallGroup,
                `Muro_${i + 1}_Dintel_${opIdx}`,
                opWM,
                lintelHM,
                wallT,
                opCenterX,
                (topMm + (wallHMm - topMm) / 2) * MM_TO_M,
                wallMat,
                edgeLineMat
              );
            }

            // Marco + vidrio/hoja de puerta
            const frameT = Math.min(0.04, opWM * 0.08);
            const frameDepth = wallT * 1.06;
            const opMidY = ((sillMm + topMm) / 2) * MM_TO_M;

            // Jambas izq/der y cabezal
            addWallBox(
              wallGroup,
              `${opening.kind === 'door' ? 'Puerta' : 'Ventana'}_MarcoIzq_${opIdx}`,
              frameT,
              opHM,
              frameDepth,
              opCenterX - opWM / 2 + frameT / 2,
              opMidY,
              frameMat,
              edgeLineMat
            );
            addWallBox(
              wallGroup,
              `${opening.kind === 'door' ? 'Puerta' : 'Ventana'}_MarcoDer_${opIdx}`,
              frameT,
              opHM,
              frameDepth,
              opCenterX + opWM / 2 - frameT / 2,
              opMidY,
              frameMat,
              edgeLineMat
            );
            addWallBox(
              wallGroup,
              `${opening.kind === 'door' ? 'Puerta' : 'Ventana'}_MarcoSup_${opIdx}`,
              opWM,
              frameT,
              frameDepth,
              opCenterX,
              topMm * MM_TO_M - frameT / 2,
              frameMat,
              edgeLineMat
            );

            if (opening.kind === 'window') {
              addWallBox(
                wallGroup,
                `Ventana_MarcoInf_${opIdx}`,
                opWM,
                frameT,
                frameDepth,
                opCenterX,
                sillMm * MM_TO_M + frameT / 2,
                frameMat,
                edgeLineMat
              );
              const glassMesh = new THREE.Mesh(UNIT_BOX_GEO, glassMat);
              glassMesh.name = `Ventana_Vidrio_${opIdx}`;
              glassMesh.scale.set(
                Math.max(0.05, opWM - frameT * 2),
                Math.max(0.05, opHM - frameT * 2),
                0.015
              );
              glassMesh.position.set(opCenterX, opMidY, 0);
              wallGroup.add(glassMesh);
            } else {
              const leafMesh = new THREE.Mesh(UNIT_BOX_GEO, doorLeafMat);
              leafMesh.name = `Puerta_Hoja_${opIdx}`;
              leafMesh.scale.set(
                Math.max(0.05, opWM - frameT * 2),
                Math.max(0.05, opHM - frameT),
                0.036
              );
              leafMesh.position.set(opCenterX, (opHM - frameT) / 2, 0);
              leafMesh.add(new THREE.LineSegments(UNIT_BOX_EDGES, edgeLineMat));
              wallGroup.add(leafMesh);
            }

            cursorMm = endMm;
          });

          // Tramo sólido derecho final
          if (lenMm > cursorMm + 10) {
            const segLenM = (lenMm - cursorMm) * MM_TO_M;
            const segCenterX = ((cursorMm + lenMm) / 2 - lenMm / 2) * MM_TO_M;
            addWallBox(
              wallGroup,
              `Muro_${i + 1}_Seg_End`,
              segLenM,
              wallH,
              wallT,
              segCenterX,
              wallH / 2,
              wallMat,
              edgeLineMat
            );
          }
        }

        roomGroup.add(wallGroup);
      }
    }

    root.add(roomGroup);
  }

  // --- Modelos a medida ---
  const modelsGroup = new THREE.Group();
  modelsGroup.name = 'Modelos';

  // Materiales compartidos (MeshLambertMaterial es ~4-5× más rápido en GPU móvil que PBR)
  const edgeNormalMat = new THREE.LineBasicMaterial({ color: 0x1e293b });
  const edgeModelSelMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
  const edgePieceSelMat = new THREE.LineBasicMaterial({ color: 0xf59e0b });
  const pieceMatCache = new Map<string, THREE.MeshLambertMaterial>();

  for (const model of models) {
    const mGroup = new THREE.Group();
    mGroup.name = model.name.replace(/\s+/g, '_');
    mGroup.userData = { modelId: model.id };
    const elevationMm = Math.max(0, model.elevationMm ?? 0);
    mGroup.position.set(model.posXMm * MM_TO_M, elevationMm * MM_TO_M, model.posZMm * MM_TO_M);
    mGroup.rotation.y = (model.rotationDeg * Math.PI) / 180;

    const pieces = generateModelPieces(model);
    const isModelSelected = selectedModelId === model.id;
    const grainDir: GrainDirection = model.grainDirection ?? 'none';

    for (const piece of pieces) {
      const isPieceSelected = selectedPieceId === piece.id;
      const useGrain = grainDir !== 'none' && piece.thicknessMm >= 12 && piece.grainLocked !== false;
      const matKey = `${piece.color}|${useGrain ? grainDir : 'none'}|${isPieceSelected ? 'p' : isModelSelected ? 'm' : 'n'}`;
      let mat = pieceMatCache.get(matKey);
      if (!mat) {
        const woodTex = useGrain ? getWoodGrainTexture(piece.color, grainDir) : null;
        mat = new THREE.MeshLambertMaterial({
          color: woodTex ? new THREE.Color('#ffffff') : new THREE.Color(piece.color),
          map: woodTex ?? null,
          emissive: isPieceSelected
            ? new THREE.Color('#f59e0b')
            : isModelSelected
              ? new THREE.Color('#0284c7')
              : new THREE.Color('#000000'),
          emissiveIntensity: isPieceSelected ? 0.3 : isModelSelected ? 0.14 : 0,
        });
        pieceMatCache.set(matKey, mat);
      }

      const basePosition: Vec3 = {
        x: piece.position3D.x * MM_TO_M,
        y: piece.position3D.y * MM_TO_M,
        z: piece.position3D.z * MM_TO_M,
      };

      const mesh = new THREE.Mesh(UNIT_BOX_GEO, mat);
      mesh.name = `${piece.label}`.replace(/\s+/g, '_');
      mesh.scale.set(
        piece.size3D.x * MM_TO_M,
        piece.size3D.y * MM_TO_M,
        piece.size3D.z * MM_TO_M
      );
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      mesh.position.set(
        basePosition.x + piece.explodeDir.x * explodeOffsetMeters,
        basePosition.y + piece.explodeDir.y * explodeOffsetMeters,
        basePosition.z + piece.explodeDir.z * explodeOffsetMeters
      );

      const userData: PieceUserData = {
        modelId: model.id,
        modelName: model.name,
        pieceId: piece.id,
        pieceLabel: piece.label,
        material: piece.material,
        lengthMm: piece.lengthMm,
        widthMm: piece.widthMm,
        thicknessMm: piece.thicknessMm,
        edgeBanding: piece.edgeBanding,
        basePosition,
        explodeDir: { ...piece.explodeDir },
      };
      mesh.userData = userData;

      const edgeMat = isPieceSelected
        ? edgePieceSelMat
        : isModelSelected
          ? edgeModelSelMat
          : edgeNormalMat;
      mesh.add(new THREE.LineSegments(UNIT_BOX_EDGES, edgeMat));

      mGroup.add(mesh);
    }

    // Superposición 3D de Centro de Gravedad, línea de plomada y puntos de anclaje
    if (showPhysicsOverlay && isModelSelected && model.type !== 'tabique') {
      const physics = analyzeModelPhysics(model);
      const physGroup = new THREE.Group();
      physGroup.name = 'Fisica_CG';

      const isWallDanger = physics.selectedWallResult.status === 'overloaded';
      const isCaution =
        physics.stabilityStatus === 'anchor_recommended' ||
        physics.selectedWallResult.status === 'caution';
      const indicatorColor =
        isWallDanger || physics.stabilityStatus === 'requires_wall_mount' && physics.mountMode !== 'wall_hung'
          ? 0xf87171
          : isCaution
            ? 0xf59e0b
            : 0x22c55e;

      const cgX = physics.centerOfMassMm.x * MM_TO_M;
      const cgY = physics.centerOfMassMm.y * MM_TO_M;
      const cgZ = physics.centerOfMassMm.z * MM_TO_M;
      const floorLocalY = -elevationMm * MM_TO_M + 0.008;

      const sphereGeo = new THREE.SphereGeometry(0.048, 16, 12);
      const sphereMat = new THREE.MeshBasicMaterial({
        color: indicatorColor,
        depthTest: false,
        transparent: true,
        opacity: 0.92,
      });
      const sphere = new THREE.Mesh(sphereGeo, sphereMat);
      sphere.position.set(cgX, cgY, cgZ);
      sphere.renderOrder = 20;
      physGroup.add(sphere);

      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(cgX, cgY, cgZ),
        new THREE.Vector3(cgX, floorLocalY, cgZ),
      ]);
      const lineMat = new THREE.LineBasicMaterial({ color: indicatorColor });
      physGroup.add(new THREE.Line(lineGeo, lineMat));

      const ringGeo = new THREE.RingGeometry(0.055, 0.085, 24);
      const ringMat = new THREE.MeshBasicMaterial({
        color: indicatorColor,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.85,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(cgX, floorLocalY, cgZ);
      physGroup.add(ring);

      // Marcadores de anclaje en el muro trasero
      if (physics.mountMode !== 'floor') {
        const anchorCount = physics.anchorCount;
        const anchorColor = isWallDanger ? 0xf87171 : 0x38bdf8;
        const anchorGeo = new THREE.CylinderGeometry(0.022, 0.022, 0.03, 12);
        const anchorMat = new THREE.MeshBasicMaterial({ color: anchorColor });
        const railY = model.heightMm * 0.85 * MM_TO_M;
        const railZ = (-model.depthMm / 2 - 12) * MM_TO_M;
        const spanW = Math.max(0.15, (model.widthMm - 180) * MM_TO_M);
        for (let i = 0; i < anchorCount; i++) {
          const ax =
            anchorCount === 1 ? 0 : -spanW / 2 + (spanW / (anchorCount - 1)) * i;
          const marker = new THREE.Mesh(anchorGeo, anchorMat);
          marker.rotation.x = Math.PI / 2;
          marker.position.set(ax, railY, railZ);
          physGroup.add(marker);
        }
      }

      mGroup.add(physGroup);
    }

    modelsGroup.add(mGroup);
  }

  root.add(modelsGroup);
  return root;
}

/**
 * Sincroniza posición/rotación/elevación de los muebles existentes sin reconstruir geometrías (<0.02 ms).
 */
export function syncModelTransforms(root: THREE.Object3D, models: CustomModel[]): boolean {
  const modelsObj = root.getObjectByName('Modelos');
  if (!modelsObj) return false;
  const byId = new Map<string, CustomModel>();
  for (const m of models) byId.set(m.id, m);

  let matched = 0;
  for (const child of modelsObj.children) {
    const id = child.userData?.modelId as string | undefined;
    if (!id) return false;
    const model = byId.get(id);
    if (!model) return false;
    const elevationMm = Math.max(0, model.elevationMm ?? 0);
    child.position.set(model.posXMm * MM_TO_M, elevationMm * MM_TO_M, model.posZMm * MM_TO_M);
    child.rotation.y = (model.rotationDeg * Math.PI) / 180;
    matched += 1;
  }
  return matched === models.length;
}

/**
 * Actualiza el desplazamiento de vista explotada en el sitio sin reconstruir geometrías.
 */
export function applyExplodeFactor(object: THREE.Object3D, explodeFactor: number): void {
  const clamped = Math.max(0, Math.min(1, explodeFactor));
  const offset = EXPLODE_MAX_METERS * clamped;
  const modelsObj = object.getObjectByName('Modelos') ?? object;
  modelsObj.traverse((child) => {
    if (child instanceof THREE.Mesh && child.userData?.basePosition && child.userData?.explodeDir) {
      const data = child.userData as PieceUserData;
      child.position.set(
        data.basePosition.x + data.explodeDir.x * offset,
        data.basePosition.y + data.explodeDir.y * offset,
        data.basePosition.z + data.explodeDir.z * offset
      );
    }
  });
}

export function disposeObject3D(object: THREE.Object3D): void {
  const cachedTextures = new Set<THREE.Texture>(woodTextureCache.values());
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  const disposedMaterials = new Set<THREE.Material>();
  const disposedTextures = new Set<THREE.Texture>();
  const textureKeys = [
    'map',
    'normalMap',
    'roughnessMap',
    'metalnessMap',
    'emissiveMap',
    'aoMap',
  ] as const;

  const disposeMaterial = (mat: THREE.Material) => {
    if (disposedMaterials.has(mat)) return;
    disposedMaterials.add(mat);
    const rec = mat as unknown as Record<string, unknown>;
    for (const key of textureKeys) {
      const val = rec[key];
      if (val instanceof THREE.Texture && !cachedTextures.has(val) && !disposedTextures.has(val)) {
        val.dispose();
        disposedTextures.add(val);
      }
    }
    mat.dispose();
  };

  object.traverse((child) => {
    if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments || child instanceof THREE.Line) {
      if (
        child.geometry !== UNIT_BOX_GEO &&
        child.geometry !== UNIT_BOX_EDGES &&
        !disposedGeometries.has(child.geometry)
      ) {
        disposedGeometries.add(child.geometry);
        child.geometry.dispose();
      }
      const mat = child.material;
      if (Array.isArray(mat)) {
        mat.forEach(disposeMaterial);
      } else {
        disposeMaterial(mat);
      }
    }
  });
}

function createBatchedGeometryFromBuffers(
  boxes: BoxBatchDescriptor[],
  explodeFactor: number
): { meshGeo: THREE.BufferGeometry; edgeGeo: THREE.BufferGeometry } {
  const buffers = buildBoxesBatchWasm(boxes, explodeFactor);

  const meshGeo = new THREE.BufferGeometry();
  meshGeo.setAttribute('position', new THREE.BufferAttribute(buffers.positions, 3));
  meshGeo.setAttribute('normal', new THREE.BufferAttribute(buffers.normals, 3));
  meshGeo.setAttribute('color', new THREE.BufferAttribute(buffers.colors, 3));
  meshGeo.setIndex(new THREE.BufferAttribute(buffers.indices, 1));
  meshGeo.computeBoundingSphere();

  const edgeGeo = new THREE.BufferGeometry();
  edgeGeo.setAttribute('position', new THREE.BufferAttribute(buffers.edgePositions, 3));
  edgeGeo.computeBoundingSphere();

  return { meshGeo, edgeGeo };
}

function pushWallBoxDescriptor(
  out: BoxBatchDescriptor[],
  lenM: number,
  hM: number,
  tM: number,
  cx: number,
  cy: number,
  color: THREE.Color
): void {
  if (lenM < 0.01 || hM < 0.01 || tM < 0.01) return;
  out.push({
    cx,
    cy,
    cz: 0,
    sx: lenM,
    sy: hM,
    sz: tM,
    rotY: 0,
    r: color.r,
    g: color.g,
    b: color.b,
    ex: 0,
    ey: 0,
    ez: 0,
  });
}

function buildPhysicsOverlayGroup(
  model: CustomModel,
  elevationMm: number
): THREE.Group {
  const physics = analyzeModelPhysics(model);
  const physGroup = new THREE.Group();
  physGroup.name = 'Fisica_CG';

  const isWallDanger = physics.selectedWallResult.status === 'overloaded';
  const isCaution =
    physics.stabilityStatus === 'anchor_recommended' ||
    physics.selectedWallResult.status === 'caution';
  const indicatorColor =
    isWallDanger || (physics.stabilityStatus === 'requires_wall_mount' && physics.mountMode !== 'wall_hung')
      ? 0xf87171
      : isCaution
        ? 0xf59e0b
        : 0x22c55e;

  const cgX = physics.centerOfMassMm.x * MM_TO_M;
  const cgY = physics.centerOfMassMm.y * MM_TO_M;
  const cgZ = physics.centerOfMassMm.z * MM_TO_M;
  const floorLocalY = -elevationMm * MM_TO_M + 0.008;

  const sphereGeo = new THREE.SphereGeometry(0.048, 12, 10);
  const sphereMat = new THREE.MeshBasicMaterial({
    color: indicatorColor,
    depthTest: false,
    transparent: true,
    opacity: 0.92,
  });
  const sphere = new THREE.Mesh(sphereGeo, sphereMat);
  sphere.position.set(cgX, cgY, cgZ);
  sphere.renderOrder = 20;
  physGroup.add(sphere);

  const lineGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(cgX, cgY, cgZ),
    new THREE.Vector3(cgX, floorLocalY, cgZ),
  ]);
  physGroup.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: indicatorColor })));

  const ringGeo = new THREE.RingGeometry(0.055, 0.085, 20);
  const ringMat = new THREE.MeshBasicMaterial({
    color: indicatorColor,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.85,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.set(cgX, floorLocalY, cgZ);
  physGroup.add(ring);

  if (physics.mountMode !== 'floor') {
    const anchorCount = physics.anchorCount;
    const anchorColor = isWallDanger ? 0xf87171 : 0x38bdf8;
    const anchorGeo = new THREE.CylinderGeometry(0.022, 0.022, 0.03, 10);
    const anchorMat = new THREE.MeshBasicMaterial({ color: anchorColor });
    const railY = model.heightMm * 0.85 * MM_TO_M;
    const railZ = (-model.depthMm / 2 - 12) * MM_TO_M;
    const spanW = Math.max(0.15, (model.widthMm - 180) * MM_TO_M);
    for (let i = 0; i < anchorCount; i++) {
      const ax = anchorCount === 1 ? 0 : -spanW / 2 + (spanW / (anchorCount - 1)) * i;
      const marker = new THREE.Mesh(anchorGeo, anchorMat);
      marker.rotation.x = Math.PI / 2;
      marker.position.set(ax, railY, railZ);
      physGroup.add(marker);
    }
  }

  return physGroup;
}

/**
 * Constructor ultrarrápido por lotes Rust/WASM para el visor interactivo 3D.
 * Reduce 100-200 draw calls a ~2 draw calls por mueble y 2 por muro opaco (sin overdraw transparente).
 */
export function buildBatchedViewportGroup(
  room: RoomConfig,
  models: CustomModel[],
  explodeFactor = 0,
  showWalls = true,
  selectedModelId?: string | null,
  selectedPieceId?: string | null,
  showPhysicsOverlay = false
): THREE.Group {
  const root = new THREE.Group();
  root.name = 'PlanoCorte3D_Batched';

  const clampedExplode = Math.max(0, Math.min(1, explodeFactor));
  const cutawayWalls: BatchedWallEntry[] = [];

  // --- Habitación: Piso (1 draw call) + Muros opacos por lotes con cutaway automático ---
  if (room.vertices.length >= 3) {
    const roomGroup = new THREE.Group();
    roomGroup.name = 'Habitacion';

    const shape = new THREE.Shape();
    shape.moveTo(room.vertices[0].x * MM_TO_M, -room.vertices[0].y * MM_TO_M);
    for (let i = 1; i < room.vertices.length; i++) {
      shape.lineTo(room.vertices[i].x * MM_TO_M, -room.vertices[i].y * MM_TO_M);
    }
    shape.closePath();

    const floorGeo = new THREE.ShapeGeometry(shape);
    const floorMat = new THREE.MeshLambertMaterial({
      color: 0x334155,
      side: THREE.DoubleSide,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.name = 'Piso';
    roomGroup.add(floorMesh);

    if (showWalls) {
      const normalSign = computePolygonSignedArea(room.vertices) >= 0 ? 1 : -1;

      const wallHMm = Math.max(200, room.ceilingHeightMm);
      const wallH = wallHMm * MM_TO_M;
      const wallT = Math.max(0.05, room.wallThicknessMm * MM_TO_M);

      const wallCol = new THREE.Color(0xcbd5e1);
      const frameCol = new THREE.Color(0x475569);
      const doorCol = new THREE.Color(0xb08968);

      const sharedWallMat = new THREE.MeshLambertMaterial({
        vertexColors: true,
        color: 0xffffff,
      });
      const sharedWallEdgeMat = new THREE.LineBasicMaterial({ color: 0x64748b });
      const sharedGlassMat = new THREE.MeshBasicMaterial({
        color: 0x7dd3fc,
        transparent: true,
        opacity: 0.25,
        side: THREE.DoubleSide,
        depthWrite: false,
      });

      const openings = room.openings ?? [];

      for (let i = 0; i < room.vertices.length; i++) {
        const a = room.vertices[i];
        const b = room.vertices[(i + 1) % room.vertices.length];
        const dx = (b.x - a.x) * MM_TO_M;
        const dz = (b.y - a.y) * MM_TO_M;
        const lenM = Math.hypot(dx, dz);
        const lenMm = lenM / MM_TO_M;
        if (lenM < 0.05) continue;

        const outX = (dz / lenM) * normalSign;
        const outZ = (-dx / lenM) * normalSign;
        const midX = ((a.x + b.x) / 2) * MM_TO_M;
        const midZ = ((a.y + b.y) / 2) * MM_TO_M;
        const wallPosX = midX + outX * (wallT * 0.5);
        const wallPosZ = midZ + outZ * (wallT * 0.5);
        const leftExt = isCornerConvex(room.vertices, i, normalSign) ? wallT : 0;

        const wallGroup = new THREE.Group();
        wallGroup.name = `Muro_${i + 1}`;
        wallGroup.position.set(wallPosX, 0, wallPosZ);
        wallGroup.rotation.y = -Math.atan2(dz, dx);

        const wallBoxes: BoxBatchDescriptor[] = [];
        const glassBoxes: BoxBatchDescriptor[] = [];
        const wallOpenings = clampOpeningsForWall(
          openings.filter((o) => o.wallIndex === i),
          lenMm,
          wallHMm
        );

        if (wallOpenings.length === 0) {
          pushWallBoxDescriptor(wallBoxes, lenM + leftExt, wallH, wallT, -leftExt * 0.5, wallH / 2, wallCol);
        } else {
          if (leftExt > 0.001) {
            pushWallBoxDescriptor(wallBoxes, leftExt, wallH, wallT, -lenM * 0.5 - leftExt * 0.5, wallH / 2, wallCol);
          }
          let cursorMm = 0;
          wallOpenings.forEach((opItem) => {
            const { opening, startMm, endMm, sillMm, topMm } = opItem;
            if (startMm > cursorMm + 10) {
              const segLenM = (startMm - cursorMm) * MM_TO_M;
              const segCenterX = ((cursorMm + startMm) / 2 - lenMm / 2) * MM_TO_M;
              pushWallBoxDescriptor(wallBoxes, segLenM, wallH, wallT, segCenterX, wallH / 2, wallCol);
            }

            const opWM = (endMm - startMm) * MM_TO_M;
            const opHM = (topMm - sillMm) * MM_TO_M;
            const opCenterX = ((startMm + endMm) / 2 - lenMm / 2) * MM_TO_M;

            if (sillMm > 20) {
              const sillHM = sillMm * MM_TO_M;
              pushWallBoxDescriptor(wallBoxes, opWM, sillHM, wallT, opCenterX, sillHM / 2, wallCol);
            }
            if (wallHMm - topMm > 20) {
              const lintelHM = (wallHMm - topMm) * MM_TO_M;
              pushWallBoxDescriptor(
                wallBoxes,
                opWM,
                lintelHM,
                wallT,
                opCenterX,
                (topMm + (wallHMm - topMm) / 2) * MM_TO_M,
                wallCol
              );
            }

            const frameT = Math.min(0.04, opWM * 0.08);
            const frameDepth = wallT * 1.06;
            const opMidY = ((sillMm + topMm) / 2) * MM_TO_M;

            pushWallBoxDescriptor(wallBoxes, frameT, opHM, frameDepth, opCenterX - opWM / 2 + frameT / 2, opMidY, frameCol);
            pushWallBoxDescriptor(wallBoxes, frameT, opHM, frameDepth, opCenterX + opWM / 2 - frameT / 2, opMidY, frameCol);
            pushWallBoxDescriptor(wallBoxes, opWM, frameT, frameDepth, opCenterX, topMm * MM_TO_M - frameT / 2, frameCol);

            if (opening.kind === 'window') {
              pushWallBoxDescriptor(wallBoxes, opWM, frameT, frameDepth, opCenterX, sillMm * MM_TO_M + frameT / 2, frameCol);
              glassBoxes.push({
                cx: opCenterX,
                cy: opMidY,
                cz: 0,
                sx: Math.max(0.05, opWM - frameT * 2),
                sy: Math.max(0.05, opHM - frameT * 2),
                sz: 0.015,
                rotY: 0,
                r: 0.49,
                g: 0.83,
                b: 0.99,
                ex: 0,
                ey: 0,
                ez: 0,
              });
            } else {
              pushWallBoxDescriptor(
                wallBoxes,
                Math.max(0.05, opWM - frameT * 2),
                Math.max(0.05, opHM - frameT),
                0.036,
                opCenterX,
                (opHM - frameT) / 2,
                doorCol
              );
            }

            cursorMm = endMm;
          });

          if (lenMm > cursorMm + 10) {
            const segLenM = (lenMm - cursorMm) * MM_TO_M;
            const segCenterX = ((cursorMm + lenMm) / 2 - lenMm / 2) * MM_TO_M;
            pushWallBoxDescriptor(wallBoxes, segLenM, wallH, wallT, segCenterX, wallH / 2, wallCol);
          }
        }

        if (wallBoxes.length > 0) {
          const { meshGeo, edgeGeo } = createBatchedGeometryFromBuffers(wallBoxes, 0);
          wallGroup.add(new THREE.Mesh(meshGeo, sharedWallMat));
          wallGroup.add(new THREE.LineSegments(edgeGeo, sharedWallEdgeMat));
        }

        if (glassBoxes.length > 0) {
          const { meshGeo } = createBatchedGeometryFromBuffers(glassBoxes, 0);
          wallGroup.add(new THREE.Mesh(meshGeo, sharedGlassMat));
        }

        cutawayWalls.push({
          group: wallGroup,
          outwardNormalX: outX,
          outwardNormalZ: outZ,
          midX: wallPosX,
          midZ: wallPosZ,
        });
        roomGroup.add(wallGroup);
      }
    }

    root.add(roomGroup);
  }

  // --- Modelos por lotes: 1 Mesh + 1 LineSegments por modelo ---
  const modelsGroup = new THREE.Group();
  modelsGroup.name = 'Modelos';

  const sharedModelMat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    color: 0xffffff,
  });
  const sharedEdgeNormalMat = new THREE.LineBasicMaterial({ color: 0x1e293b });
  const sharedEdgeSelectedMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
  const pieceHighlightColor = new THREE.Color('#f59e0b');
  const modelHighlightTint = new THREE.Color('#38bdf8');
  const tmpColor = new THREE.Color();

  for (const model of models) {
    const mGroup = new THREE.Group();
    mGroup.name = model.name.replace(/\s+/g, '_');
    const elevationMm = Math.max(0, model.elevationMm ?? 0);
    mGroup.position.set(model.posXMm * MM_TO_M, elevationMm * MM_TO_M, model.posZMm * MM_TO_M);
    mGroup.rotation.y = (model.rotationDeg * Math.PI) / 180;

    const pieces = generateModelPieces(model);
    const isModelSelected = selectedModelId === model.id;
    const boxDescriptors: BoxBatchDescriptor[] = [];
    const hitBoxes: BatchedPieceHitBox[] = [];

    for (const piece of pieces) {
      const isPieceSelected = selectedPieceId === piece.id;
      tmpColor.set(piece.color);
      if (isPieceSelected) {
        tmpColor.lerp(pieceHighlightColor, 0.55);
      } else if (isModelSelected) {
        tmpColor.lerp(modelHighlightTint, 0.14);
      }

      const basePosition: Vec3 = {
        x: piece.position3D.x * MM_TO_M,
        y: piece.position3D.y * MM_TO_M,
        z: piece.position3D.z * MM_TO_M,
      };
      const sx = piece.size3D.x * MM_TO_M;
      const sy = piece.size3D.y * MM_TO_M;
      const sz = piece.size3D.z * MM_TO_M;

      boxDescriptors.push({
        cx: basePosition.x,
        cy: basePosition.y,
        cz: basePosition.z,
        sx,
        sy,
        sz,
        rotY: 0,
        r: tmpColor.r,
        g: tmpColor.g,
        b: tmpColor.b,
        ex: piece.explodeDir.x * EXPLODE_MAX_METERS,
        ey: piece.explodeDir.y * EXPLODE_MAX_METERS,
        ez: piece.explodeDir.z * EXPLODE_MAX_METERS,
      });

      hitBoxes.push({
        modelId: model.id,
        halfSize: { x: sx * 0.5, y: sy * 0.5, z: sz * 0.5 },
        data: {
          modelId: model.id,
          modelName: model.name,
          pieceId: piece.id,
          pieceLabel: piece.label,
          material: piece.material,
          lengthMm: piece.lengthMm,
          widthMm: piece.widthMm,
          thicknessMm: piece.thicknessMm,
          edgeBanding: piece.edgeBanding,
          basePosition,
          explodeDir: {
            x: piece.explodeDir.x * EXPLODE_MAX_METERS,
            y: piece.explodeDir.y * EXPLODE_MAX_METERS,
            z: piece.explodeDir.z * EXPLODE_MAX_METERS,
          },
        },
      });
    }

    let batchedMesh: THREE.Mesh | null = null;
    let batchedEdges: THREE.LineSegments | null = null;
    if (boxDescriptors.length > 0) {
      const { meshGeo, edgeGeo } = createBatchedGeometryFromBuffers(boxDescriptors, clampedExplode);
      batchedMesh = new THREE.Mesh(meshGeo, sharedModelMat);
      batchedMesh.name = `${mGroup.name}_Batch`;
      batchedEdges = new THREE.LineSegments(
        edgeGeo,
        isModelSelected ? sharedEdgeSelectedMat : sharedEdgeNormalMat
      );
      batchedEdges.name = `${mGroup.name}_Edges`;
      mGroup.add(batchedMesh);
      mGroup.add(batchedEdges);
    }

    mGroup.userData = {
      modelId: model.id,
      boxDescriptors,
      hitBoxes,
      batchedMesh,
      batchedEdges,
    };

    if (showPhysicsOverlay && isModelSelected && model.type !== 'tabique') {
      mGroup.add(buildPhysicsOverlayGroup(model, elevationMm));
    }

    modelsGroup.add(mGroup);
  }

  root.add(modelsGroup);
  root.userData.cutawayWalls = cutawayWalls;
  return root;
}

/**
 * Actualiza los vértices y aristas de los muebles por lotes in-place vía Rust/WASM (<0.1 ms).
 */
export function applyBatchedExplodeFactor(root: THREE.Object3D, explodeFactor: number): void {
  const modelsObj = root.getObjectByName('Modelos');
  if (!modelsObj) return;
  const clamped = Math.max(0, Math.min(1, explodeFactor));

  for (const child of modelsObj.children) {
    const descriptors = child.userData?.boxDescriptors as BoxBatchDescriptor[] | undefined;
    const mesh = child.userData?.batchedMesh as THREE.Mesh | null | undefined;
    const edges = child.userData?.batchedEdges as THREE.LineSegments | null | undefined;
    if (!descriptors || descriptors.length === 0 || !mesh || !edges) continue;

    const buffers = buildBoxesBatchWasm(descriptors, clamped);
    const posAttr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    const edgeAttr = edges.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (posAttr && posAttr.array.length === buffers.positions.length) {
      (posAttr.array as Float32Array).set(buffers.positions);
      posAttr.needsUpdate = true;
      mesh.geometry.computeBoundingSphere();
    }
    if (edgeAttr && edgeAttr.array.length === buffers.edgePositions.length) {
      (edgeAttr.array as Float32Array).set(buffers.edgePositions);
      edgeAttr.needsUpdate = true;
      edges.geometry.computeBoundingSphere();
    }
  }
}

/**
 * Oculta dinámicamente los muros frontales que miran hacia la cámara (modo cutaway arquitectónico).
 */
export function updateAutoCutawayWalls(
  root: THREE.Object3D,
  cameraPos: THREE.Vector3,
  mode: WallDisplayMode
): void {
  const walls = root.userData?.cutawayWalls as BatchedWallEntry[] | undefined;
  if (!walls || walls.length === 0) return;

  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    if (mode === 'hidden') {
      w.group.visible = false;
    } else if (mode === 'all') {
      w.group.visible = true;
    } else {
      const dx = cameraPos.x - w.midX;
      const dz = cameraPos.z - w.midZ;
      const dot = dx * w.outwardNormalX + dz * w.outwardNormalZ;
      w.group.visible = dot <= 0.15;
    }
  }
}

const _pickInvMat = new THREE.Matrix4();
const _pickLocalRay = new THREE.Ray();

/**
 * Selección instantánea de pieza mediante intersección ray-vs-AABB en espacio local (sin triángulos).
 */
export function pickBatchedPieceByRay(
  root: THREE.Object3D,
  worldRay: THREE.Ray,
  explodeFactor = 0
): PieceUserData | null {
  const modelsObj = root.getObjectByName('Modelos');
  if (!modelsObj) return null;
  const clamped = Math.max(0, Math.min(1, explodeFactor));

  let closestT = Infinity;
  let closestData: PieceUserData | null = null;

  for (const mGroup of modelsObj.children) {
    const hitBoxes = mGroup.userData?.hitBoxes as BatchedPieceHitBox[] | undefined;
    if (!hitBoxes || hitBoxes.length === 0) continue;

    mGroup.updateWorldMatrix(true, false);
    _pickInvMat.copy(mGroup.matrixWorld).invert();
    _pickLocalRay.copy(worldRay).applyMatrix4(_pickInvMat);

    const ox = _pickLocalRay.origin.x;
    const oy = _pickLocalRay.origin.y;
    const oz = _pickLocalRay.origin.z;
    const dx = _pickLocalRay.direction.x;
    const dy = _pickLocalRay.direction.y;
    const dz = _pickLocalRay.direction.z;
    const invX = Math.abs(dx) > 1e-8 ? 1 / dx : 1e8;
    const invY = Math.abs(dy) > 1e-8 ? 1 / dy : 1e8;
    const invZ = Math.abs(dz) > 1e-8 ? 1 / dz : 1e8;

    for (let i = 0; i < hitBoxes.length; i++) {
      const hb = hitBoxes[i];
      const cx = hb.data.basePosition.x + hb.data.explodeDir.x * clamped;
      const cy = hb.data.basePosition.y + hb.data.explodeDir.y * clamped;
      const cz = hb.data.basePosition.z + hb.data.explodeDir.z * clamped;

      const minX = cx - hb.halfSize.x;
      const maxX = cx + hb.halfSize.x;
      const minY = cy - hb.halfSize.y;
      const maxY = cy + hb.halfSize.y;
      const minZ = cz - hb.halfSize.z;
      const maxZ = cz + hb.halfSize.z;

      const t1 = (minX - ox) * invX;
      const t2 = (maxX - ox) * invX;
      const t3 = (minY - oy) * invY;
      const t4 = (maxY - oy) * invY;
      const t5 = (minZ - oz) * invZ;
      const t6 = (maxZ - oz) * invZ;

      const tmin = Math.max(Math.min(t1, t2), Math.min(t3, t4), Math.min(t5, t6));
      const tmax = Math.min(Math.max(t1, t2), Math.max(t3, t4), Math.max(t5, t6));

      if (tmax >= 0 && tmin <= tmax) {
        const hitT = tmin >= 0 ? tmin : tmax;
        if (hitT < closestT) {
          closestT = hitT;
          closestData = hb.data;
        }
      }
    }
  }

  return closestData;
}
