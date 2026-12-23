import * as THREE from 'three';
import { convexHull2DWasm, simplifyPolygon2DWasm } from './wasmBridge';
import type { Point2D } from './types';

export interface ScanLoadResult {
  group: THREE.Group;
  footprint2D: Point2D[];
  boundsMm: { widthMm: number; heightMm: number; depthMm: number };
  triangleCount: number;
}

function applyReferenceMaterial(group: THREE.Group): void {
  const defaultRefMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    roughness: 0.8,
    metalness: 0.05,
    transparent: true,
    opacity: 0.35,
    side: THREE.DoubleSide,
  });

  group.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      const mat = child.material;
      if (!mat || (Array.isArray(mat) && mat.length === 0)) {
        child.material = defaultRefMat.clone();
      } else if (Array.isArray(mat)) {
        child.material = mat.map((m) => {
          const clone = m.clone();
          clone.transparent = true;
          clone.opacity = Math.min(clone.opacity ?? 1, 0.45);
          return clone;
        });
      } else if (mat instanceof THREE.MeshStandardMaterial || mat instanceof THREE.MeshBasicMaterial) {
        const hasMap = Boolean(mat.map);
        if (!hasMap) {
          child.material = defaultRefMat.clone();
        } else {
          const clone = mat.clone();
          clone.transparent = true;
          clone.opacity = 0.55;
          clone.side = THREE.DoubleSide;
          child.material = clone;
        }
      }
    }
  });
}

function normalizeScanBounds(group: THREE.Group): THREE.Group {
  const wrapper = new THREE.Group();
  wrapper.name = 'Escaneo_Externo_Referencia';

  group.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(group);
  if (!box.isEmpty()) {
    const center = new THREE.Vector3();
    box.getCenter(center);
    group.position.set(-center.x, -box.min.y, -center.z);
  }

  wrapper.add(group);
  wrapper.updateMatrixWorld(true);
  return wrapper;
}

function collectMeshes(group: THREE.Group): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = [];
  group.traverse((child) => {
    if (child instanceof THREE.Mesh) meshes.push(child);
  });
  return meshes;
}

function countTriangles(meshes: THREE.Mesh[]): number {
  return meshes.reduce((total, mesh) => {
    const geometry = mesh.geometry;
    const vertexCount = geometry.index?.count ?? geometry.getAttribute('position')?.count ?? 0;
    return total + Math.floor(vertexCount / 3);
  }, 0);
}

export function extractScanFootprint2D(group: THREE.Group): Point2D[] {
  const maxSamples = 6000;
  const meshes = collectMeshes(group);
  const totalVertices = meshes.reduce(
    (total, mesh) => total + (mesh.geometry.getAttribute('position')?.count ?? 0),
    0
  );
  if (totalVertices === 0) return [];

  group.updateMatrixWorld(true);
  const stride = Math.max(1, Math.ceil(totalVertices / maxSamples));
  const rawXZ: number[] = [];
  const points: Point2D[] = [];
  const vertex = new THREE.Vector3();
  let vertexIndex = 0;

  for (const mesh of meshes) {
    const position = mesh.geometry.getAttribute('position');
    if (!position) continue;
    for (let i = 0; i < position.count; i++, vertexIndex++) {
      if (vertexIndex % stride !== 0) continue;
      vertex.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
      if (!Number.isFinite(vertex.x) || !Number.isFinite(vertex.z)) continue;
      rawXZ.push(vertex.x, vertex.z);
      points.push({ x: Math.round(vertex.x * 1000), y: Math.round(vertex.z * 1000) });
    }
  }

  // Aceleración nativa Rust/WASM cuando el binario está cargado
  if (rawXZ.length >= 6) {
    const wasmHull = convexHull2DWasm(new Float32Array(rawXZ));
    if (wasmHull && wasmHull.length >= 3) {
      if (wasmHull.length > 8) {
        const simplified = simplifyPolygon2DWasm(wasmHull, 60);
        if (simplified && simplified.length >= 3) return simplified;
      }
      return wasmHull;
    }
  }

  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const unique = points.filter(
    (point, index) => index === 0 || point.x !== points[index - 1].x || point.y !== points[index - 1].y
  );
  if (unique.length <= 2) return unique;

  const cross = (origin: Point2D, a: Point2D, b: Point2D): number =>
    (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
  const lower: Point2D[] = [];
  for (const point of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) {
      lower.pop();
    }
    lower.push(point);
  }

  const upper: Point2D[] = [];
  for (let i = unique.length - 1; i >= 0; i--) {
    const point = unique[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) {
      upper.pop();
    }
    upper.push(point);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

export function setScanGroupOpacity(group: THREE.Group, opacity: number): void {
  const safeOpacity = Number.isFinite(opacity) ? THREE.MathUtils.clamp(opacity, 0.05, 1) : 1;
  group.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      if (!material) continue;
      material.transparent = true;
      material.opacity = safeOpacity;
      material.needsUpdate = true;
    }
  });
}

/**
 * Carga una malla 3D externa (.obj, .glb, .gltf, .usdz o .stl) como guía de calco.
 */
export async function loadExternalScanWithMeta(file: File): Promise<ScanLoadResult> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  let loaded: THREE.Group;

  if (ext === 'obj') {
    const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js');
    loaded = new OBJLoader().parse(await file.text());
  } else if (ext === 'glb' || ext === 'gltf') {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    const buffer = await file.arrayBuffer();
    const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
      new GLTFLoader().parse(buffer, '', resolve, reject);
    });
    loaded = gltf.scene;
  } else if (ext === 'usdz') {
    const { USDZLoader } = await import('three/examples/jsm/loaders/USDZLoader.js');
    loaded = new USDZLoader().parse(await file.arrayBuffer());
  } else if (ext === 'stl') {
    const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js');
    const geometry = new STLLoader().parse(await file.arrayBuffer());
    loaded = new THREE.Group();
    loaded.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial()));
  } else {
    throw new Error('Formato no soportado. Usa un archivo .obj, .glb, .gltf, .usdz o .stl.');
  }

  applyReferenceMaterial(loaded);
  const group = normalizeScanBounds(loaded);
  const bounds = new THREE.Box3().setFromObject(group);
  const size = bounds.isEmpty() ? new THREE.Vector3() : bounds.getSize(new THREE.Vector3());
  const meshes = collectMeshes(group);

  return {
    group,
    footprint2D: extractScanFootprint2D(group),
    boundsMm: {
      widthMm: Math.round(size.x * 1000),
      heightMm: Math.round(size.y * 1000),
      depthMm: Math.round(size.z * 1000),
    },
    triangleCount: countTriangles(meshes),
  };
}

export async function loadExternalScanFile(file: File): Promise<THREE.Group> {
  const result = await loadExternalScanWithMeta(file);
  return result.group;
}
