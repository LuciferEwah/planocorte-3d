# PlanoCorte 3D

Aplicación web móvil-first (PWA) **100% open-source** (licencia MIT) con motor nativo **Rust / WebAssembly (WASM)** para:

1. **Capturar o medir un espacio/casa en 3D** desde el celular:
   - Soporte **WebXR AR** con DOM Overlay interactivo (Android / ARCore).
   - **Medidor muro por muro** (cinta/láser) con ángulos y tramos.
   - **Editor táctil 2D** con grilla métrica, inserción de vértices y **puertas/ventanas** reales.
   - **Importación de escaneos 3D** (`.OBJ`, `.GLB`, `.GLTF`, **`.USDZ`**, `.STL`) con ajuste de escala/posición/opacidad y **calco automático del contorno 2D**.
   - **Companion nativo iOS (`ios-roomplan-companion/`)** en SwiftUI + Apple `RoomPlan` (LiDAR).
2. **Exportar planos gratuitos a programas 3D/CAD libres**:
   - `.OBJ`, `.GLB` (escala 1:1 en metros para **Blender**, **FreeCAD**, **Sweet Home 3D**).
   - `.DXF` en mm (capas `MUROS`, `ABERTURAS` y `MODELOS` para **LibreCAD** / **FreeCAD**).
   - `.DXF` de **planchas CNC** (`PLANCHAS`, `PIEZAS`, `RETAZOS`) y `.SVG` vectorial por plancha.
3. **Diseñar 9 modelos paramétricos a medida** con holguras reales de carpintería, dirección de veta, elevación del piso y **vista explotada**:
   - Estantería, Mueble Base (con cajones), Mueble Aéreo, Cajonera (caja completa con descuento 13 mm/lado para correderas telescópicas), Clóset, Clóset Corredero (puertas traslapadas + rieles), Rack TV (3 vanos), Escritorio y Tabique divisorio.
4. **Motor nativo Rust/WASM de optimización de cortes**:
   - **MaxRects en Rust/WASM** (~42 KB) con **5 heurísticas × 6 órdenes + búsqueda local Deep Optimize (400×)**, división exacta por sierra (`kerf`), refilado perimetral (`trim`), bloqueo de **veta de madera** y extracción de **retazos aprovechables sin traslapes**.
   - **Comparador automático de formatos de plancha** estándar (`1830×2500`, `1220×2440`, `1830×2440`).
   - **Cálculo de metros de tapacanto**, **lista de herrajes estimados** (bisagras, correderas, rieles, tiradores, soportes y tornillos), **guía paso a paso de armado** y botón de **copiar lista para WhatsApp**.
   - Exportación `.CSV`, `.DXF` CNC, `.SVG` y vista imprimible/PDF.
   - **Undo / Redo** (`Ctrl+Z` / `Ctrl+Y`), **selector de proyectos locales** y **raycast 3D** con inspector de piezas y vistas de cámara (`3D`, `Planta`, `Frente`, `Lateral`).

## Instalar en tu celular (desde este mismo GitHub)

- **Android (Instalador `.APK` directo):** entra a [**Releases**](https://github.com/LuciferEwah/planocorte-3d/releases/latest) y descarga `PlanoCorte3D-android.apk`. El APK se compila automáticamente en GitHub Actions con Capacitor 6.
- **Android y iPhone (App Web / PWA offline):** abre [**luciferewah.github.io/planocorte-3d**](https://luciferewah.github.io/planocorte-3d/) en tu celular:
  - En **Android (Chrome):** toca **"Instalar App"** en el aviso superior (o menú `⋮ → Instalar aplicación`).
  - En **iPhone / iPad (Safari):** toca **Compartir → Agregar a pantalla de inicio**.

## Cómo ejecutarlo en local

Requisitos: [Bun](https://bun.sh/) 1.x (y opcionalmente Rust + `wasm32-unknown-unknown` si deseas recompilar el binario `public/wasm/planocorte_wasm.wasm`, que ya viene incluido precompilado).

```bash
git clone https://github.com/LuciferEwah/planocorte-3d.git
cd planocorte-3d
bun install
bun run dev
```

Para recompilar el motor nativo Rust/WASM:

```bash
bun run build:wasm
```

## Pruebas y compilación

```bash
bun test
bun run build
bun run cap:sync
```

## Companion iOS (LiDAR / RoomPlan)

La carpeta [`ios-roomplan-companion/`](ios-roomplan-companion/) contiene un proyecto SwiftUI listo para abrir en Xcode (iOS 16+ con LiDAR) que exporta archivos `.usdz` y `.json` compatibles directamente con PlanoCorte 3D v0.2.

## Proyectos open-source de referencia

Documentados en [docs/REFERENCIAS_OPENSOURCE.md](docs/REFERENCIAS_OPENSOURCE.md): `laanlabs/openPlan3D`, `SD1920/roomcraft`, `BaidetskyiYurii/RoomPlanDemo`, `grebtsew/FloorplanToBlender3d`, `kovacsv/Online3DViewer`, `RajwanYair/WoodworkingShop`, `andyseubert/cabinet-drafter`, `OpenCutList`, `XDGFX/cutlist` y `pelletier197/Panelizer`.

## Licencia

Distribuido bajo la licencia [MIT](LICENSE).
