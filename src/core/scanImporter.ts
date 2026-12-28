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
  const cloudObjs: Array<THREE.Mesh | THREE.Points> = [...meshes];
  group.traverse((child) => {
    if (child instanceof THREE.Points) cloudObjs.push(child);
  });
  const totalVertices = cloudObjs.reduce(
    (total, obj) => total + (obj.geometry.getAttribute('position')?.count ?? 0),
    0
  );
  if (totalVertices === 0) return [];

  group.updateMatrixWorld(true);
  const stride = Math.max(1, Math.ceil(totalVertices / maxSamples));
  const rawXZ: number[] = [];
  const points: Point2D[] = [];
  const vertex = new THREE.Vector3();
  let vertexIndex = 0;

  for (const obj of cloudObjs) {
    const position = obj.geometry.getAttribute('position');
    if (!position) continue;
    for (let i = 0; i < position.count; i++, vertexIndex++) {
      if (vertexIndex % stride !== 0) continue;
      vertex.fromBufferAttribute(position, i).applyMatrix4(obj.matrixWorld);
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

export type ScanColorMode = 'original' | 'height';

/**
 * Parsea una nube de puntos ASCII `.ply` (con `x y z` y `red green blue` opcionales)
 * sin dependencias externas, lista para renderizar como `THREE.Points`.
 */
export function parseAsciiPlyToGroup(text: string): THREE.Group {
  const lines = text.split(/\r?\n/);
  let vertexCount = 0;
  let headerEnd = -1;
  let xIdx = 0;
  let yIdx = 1;
  let zIdx = 2;
  let rIdx = -1;
  let gIdx = -1;
  let bIdx = -1;
  let propIdx = 0;
  let inVertexElement = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('element vertex')) {
      vertexCount = parseInt(line.split(/\s+/)[2] ?? '0', 10) || 0;
      inVertexElement = true;
      propIdx = 0;
    } else if (line.startsWith('element ')) {
      inVertexElement = false;
    } else if (inVertexElement && line.startsWith('property ')) {
      const parts = line.split(/\s+/);
      const name = parts[parts.length - 1];
      if (name === 'x') xIdx = propIdx;
      else if (name === 'y') yIdx = propIdx;
      else if (name === 'z') zIdx = propIdx;
      else if (name === 'red' || name === 'r') rIdx = propIdx;
      else if (name === 'green' || name === 'g') gIdx = propIdx;
      else if (name === 'blue' || name === 'b') bIdx = propIdx;
      propIdx += 1;
    } else if (line === 'end_header') {
      headerEnd = i + 1;
      break;
    }
  }

  const group = new THREE.Group();
  if (headerEnd < 0 || vertexCount <= 0) return group;

  const positions = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);
  let written = 0;
  const hasRgb = rIdx >= 0 && gIdx >= 0 && bIdx >= 0;

  for (let i = headerEnd; i < lines.length && written < vertexCount; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    const x = parseFloat(cols[xIdx]);
    const y = parseFloat(cols[yIdx]);
    const z = parseFloat(cols[zIdx]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const o = written * 3;
    positions[o] = x;
    positions[o + 1] = y;
    positions[o + 2] = z;
    if (hasRgb) {
      const rv = parseFloat(cols[rIdx]);
      const gv = parseFloat(cols[gIdx]);
      const bv = parseFloat(cols[bIdx]);
      const scale = rv > 1 || gv > 1 || bv > 1 ? 1 / 255 : 1;
      colors[o] = Math.max(0, Math.min(1, Number.isFinite(rv) ? rv * scale : 0.22));
      colors[o + 1] = Math.max(0, Math.min(1, Number.isFinite(gv) ? gv * scale : 0.74));
      colors[o + 2] = Math.max(0, Math.min(1, Number.isFinite(bv) ? bv * scale : 0.97));
    } else {
      colors[o] = 0.22;
      colors[o + 1] = 0.74;
      colors[o + 2] = 0.97;
    }
    written += 1;
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions.subarray(0, written * 3), 3));
  const colorArr = colors.subarray(0, written * 3);
  geom.setAttribute('color', new THREE.BufferAttribute(colorArr, 3));
  geom.userData.origColors = new Float32Array(colorArr);
  const mat = new THREE.PointsMaterial({
    size: 0.055,
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
  });
  group.add(new THREE.Points(geom, mat));
  return group;
}

/**
 * Alterna entre colores originales y mapa térmico por altura (esmeralda piso -> cyan muro -> ámbar cielo).
 */
export function setScanColorMode(group: THREE.Group, mode: ScanColorMode): void {
  const box = new THREE.Box3().setFromObject(group);
  const minY = box.isEmpty() ? 0 : box.min.y;
  const spanY = Math.max(0.5, box.isEmpty() ? 2.4 : box.max.y - box.min.y);
  const vTmp = new THREE.Vector3();

  group.traverse((child) => {
    if (!(child instanceof THREE.Mesh || child instanceof THREE.Points)) return;
    const geom = child.geometry;
    const pos = geom.getAttribute('position');
    if (!pos) return;

    if (mode === 'original') {
      const orig = geom.userData.origColors as Float32Array | undefined;
      if (orig && orig.length === pos.count * 3) {
        geom.setAttribute('color', new THREE.BufferAttribute(new Float32Array(orig), 3));
        const mat = child.material as THREE.Material & { vertexColors?: boolean };
        if (mat) {
          mat.vertexColors = true;
          mat.needsUpdate = true;
        }
      } else if (child instanceof THREE.Mesh) {
        const mat = child.material as THREE.MeshStandardMaterial;
        if (mat && 'vertexColors' in mat) {
          mat.vertexColors = false;
          mat.needsUpdate = true;
        }
      }
      return;
    }

    // Guardar copia de colores originales la primera vez
    if (!geom.userData.origColors) {
      const existing = geom.getAttribute('color');
      if (existing) {
        geom.userData.origColors = new Float32Array(existing.array as Float32Array);
      }
    }

    const heat = new Float32Array(pos.count * 3);
    child.updateWorldMatrix(true, false);
    for (let i = 0; i < pos.count; i++) {
      vTmp.fromBufferAttribute(pos, i).applyMatrix4(child.matrixWorld);
      const t = Math.max(0, Math.min(1, (vTmp.y - minY) / spanY));
      let r: number;
      let g: number;
      let b: number;
      if (t < 0.5) {
        const k = t * 2;
        r = 0.06 + (0.22 - 0.06) * k;
        g = 0.73 + (0.74 - 0.73) * k;
        b = 0.51 + (0.97 - 0.51) * k;
      } else {
        const k = (t - 0.5) * 2;
        r = 0.22 + (0.98 - 0.22) * k;
        g = 0.74 + (0.68 - 0.74) * k;
        b = 0.97 + (0.18 - 0.97) * k;
      }
      heat[i * 3] = r;
      heat[i * 3 + 1] = g;
      heat[i * 3 + 2] = b;
    }
    geom.setAttribute('color', new THREE.BufferAttribute(heat, 3));
    const mat = child.material as THREE.Material & { vertexColors?: boolean };
    if (mat && 'vertexColors' in mat) {
      mat.vertexColors = true;
      mat.needsUpdate = true;
    }
  });
}

export function setScanGroupOpacity(group: THREE.Group, opacity: number): void {
  const safeOpacity = Number.isFinite(opacity) ? THREE.MathUtils.clamp(opacity, 0.05, 1) : 1;
  group.traverse((child) => {
    if (!(child instanceof THREE.Mesh || child instanceof THREE.Points)) return;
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
 * Carga una malla/nube 3D externa (.obj, .ply, .glb, .gltf, .usdz o .stl) como guía de calco.
 */
export async function loadExternalScanWithMeta(file: File): Promise<ScanLoadResult> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  let loaded: THREE.Group;

  if (ext === 'obj') {
    const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js');
    loaded = new OBJLoader().parse(await file.text());
  } else if (ext === 'ply') {
    loaded = parseAsciiPlyToGroup(await file.text());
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
    throw new Error('Formato no soportado. Usa un archivo .obj, .ply, .glb, .gltf, .usdz o .stl.');
  }

  if (ext !== 'ply') {
    applyReferenceMaterial(loaded);
  }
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
