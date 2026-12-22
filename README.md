# PlanoCorte 3D

Aplicación web móvil-first (PWA) **100% open-source** (licencia MIT) para:

1. **Capturar o medir un espacio/casa en 3D** desde el celular (soporte WebXR AR en Android/ARCore + editor 2D/3D rápido para cualquier teléfono o PC).
2. **Exportar planos gratuitos a programas 3D libres** (`.OBJ`, `.GLB`, `.DXF` en mm, `.SVG` acotado) para abrirlos en **Blender**, **FreeCAD**, **LibreCAD** o **Sweet Home 3D**.
3. **Diseñar modelos a medida** dentro del espacio (estantería, mueble base, closet, escritorio, tabique divisorio) con **vista explotada** para ver cómo se separan todas las piezas.
4. **Generar el inventario de cortes** automáticamente: despiece exacto en milímetros, cálculo de m², checklist de taller, optimizador visual de cortes en planchas estándar (`1830×2500 mm`, `1220×2440 mm` o personalizada), exportación a `.CSV` y vista imprimible/PDF.

## Instalar en tu celular (desde este mismo GitHub)

Puedes instalar **PlanoCorte 3D** directamente sin tiendas pagadas ni intermediarios:

- **Android (Instalador `.APK` directo):** entra a [**Releases**](https://github.com/LuciferEwah/planocorte-3d/releases/latest) y descarga `PlanoCorte3D-android.apk`. El APK se compila automáticamente en GitHub Actions con Capacitor 6.
- **Android y iPhone (App Web / PWA offline):** abre [**luciferewah.github.io/planocorte-3d**](https://luciferewah.github.io/planocorte-3d/) en tu celular:
  - En **Android (Chrome):** toca **"Instalar App"** en el aviso superior (o menú `⋮ → Instalar aplicación`).
  - En **iPhone / iPad (Safari):** toca **Compartir → Agregar a pantalla de inicio**.

## Flujo de trabajo

```text
[Celular / AR o medidas]
          │
          ▼
   1. Espacio 3D (muros y altura)
          │
          ├──► 4. Exportar gratis (.OBJ / .GLB / .DXF / .SVG)
          │           └─► Blender / FreeCAD / LibreCAD
          ▼
   2. Modelo a medida (mueble / tabique)
          │    └─► Vista explotada (separar piezas)
          ▼
   3. Inventario de cortes (.CSV / Imprimir PDF)
               └─► Diagramas de corte en planchas (kerf 3 mm)
```

## Cómo ejecutarlo en local

Requisitos: [Bun](https://bun.sh/) 1.x.

```bash
git clone https://github.com/LuciferEwah/planocorte-3d.git
cd planocorte-3d
bun install
bun run dev
```

Para probarlo desde el celular en tu misma red Wi-Fi, el servidor Vite escucha en `host: true`: abre la dirección `http://<tu-ip-local>:5173` en el navegador de tu teléfono (para WebXR AR en Android se requiere HTTPS o `localhost`).

## Pruebas y compilación

```bash
bun test
bun run build
```

## Proyectos open-source de referencia

Investigué y documenté repositorios open-source reales para escaneo 3D de casas, paso a Blender/FreeCAD y generación de listas de corte en [docs/REFERENCIAS_OPENSOURCE.md](docs/REFERENCIAS_OPENSOURCE.md):

| Repositorio | Licencia | Para qué sirve |
|---|---|---|
| [`laanlabs/openPlan3D`](https://github.com/laanlabs/openPlan3D) | MIT | Editor 2D/3D de planos + app iOS LiDAR con RoomPlan |
| [`SD1920/roomcraft`](https://github.com/SD1920/roomcraft) | Sin licencia especificada | Escáner móvil WebXR AR en Android + editor 2D/3D Three.js |
| [`BaidetskyiYurii/RoomPlanDemo`](https://github.com/BaidetskyiYurii/RoomPlanDemo) | Sin licencia especificada | Starter SwiftUI + Apple RoomPlan API + exportación USDZ/PDF |
| [`grebtsew/FloorplanToBlender3d`](https://github.com/grebtsew/FloorplanToBlender3d) | GPL-3.0 | Convierte planos 2D a modelos 3D en Blender |
| [`kovacsv/Online3DViewer`](https://github.com/kovacsv/Online3DViewer) | MIT | Visor y conversor 3D web (OBJ, glTF, STL, PLY) |
| [`RajwanYair/WoodworkingShop`](https://github.com/RajwanYair/WoodworkingShop) | MIT | Planificador web de muebles 3D + optimizador MaxRects |
| [`andyseubert/cabinet-drafter`](https://github.com/andyseubert/cabinet-drafter) | MIT | Diseño offline de gabinetes con modo taller |
| [`lairdubois/lairdubois-opencutlist-sketchup-extension`](https://github.com/lairdubois/lairdubois-opencutlist-sketchup-extension) | GPL-3.0 | OpenCutList: estándar open-source para despiece y cortes |
| [`XDGFX/cutlist`](https://github.com/XDGFX/cutlist) | AGPL-3.0 | Optimizador ligero de cortes de planchas en navegador |
| [`pelletier197/Panelizer`](https://github.com/pelletier197/Panelizer) | MIT | Muebles en paneles (melamina/terciado) + lista de cortes |

## Hoja de ruta (Roadmap)

- **Fase 1 (actual):** PWA móvil-first con editor 2D/3D, vista explotada, 5 modelos paramétricos, optimizador de planchas Guillotine, exportación `.OBJ`/`.GLB`/`.DXF`/`.SVG`/`.CSV` y detección WebXR.
- **Fase 2:** Captura continua de esquinas en vivo vía WebXR hit-test en Android (ARCore) + companion nativo SwiftUI con `RoomPlan` para iPhone/iPad con LiDAR.
- **Fase 3:** Importación de escaneos externos (`.obj`, `.glb`, `.usdz`) para calcar muros y posicionar muebles sobre la malla real.
- **Fase 4:** Más muebles paramétricos (cajoneras, puertas correderas, muebles aéreos) y optimizador MaxRects con restricción de veta de madera.

## Licencia

Distribuido bajo la licencia [MIT](LICENSE).
