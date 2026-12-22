import * as THREE from 'three';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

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
    // Centrar en XZ y apoyar base en Y = 0
    group.position.set(-center.x, -box.min.y, -center.z);
  }

  wrapper.add(group);
  return wrapper;
}

/**
 * Carga una malla 3D externa (.obj, .glb, .gltf) para usarla como guía de calco
 * (por ejemplo exportada de Apple RoomPlan, OpenPlan3D, Polycam o Scaniverse).
 */
export async function loadExternalScanFile(file: File): Promise<THREE.Group> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';

  if (ext === 'obj') {
    const text = await file.text();
    const loader = new OBJLoader();
    const obj = loader.parse(text);
    applyReferenceMaterial(obj);
    return normalizeScanBounds(obj);
  }

  if (ext === 'glb' || ext === 'gltf') {
    const buffer = await file.arrayBuffer();
    const loader = new GLTFLoader();
    const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
      loader.parse(
        buffer,
        '',
        (res) => resolve(res),
        (err) => reject(err)
      );
    });
    applyReferenceMaterial(gltf.scene);
    return normalizeScanBounds(gltf.scene);
  }

  throw new Error('Formato no soportado. Usa un archivo .obj, .glb o .gltf.');
}
