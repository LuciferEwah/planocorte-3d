# Repositorios Open-Source de Referencia

Recopilación de proyectos open-source verificados en GitHub que cubren partes clave del flujo de **PlanoCorte 3D** (escaneo móvil 3D de casas → planos gratuitos en software 3D → modelado a medida → inventario y optimización de cortes).

> Nota: Las estrellas y licencias fueron verificadas vía API de GitHub al momento de crear este repositorio.

---

## 1. Escaneo 3D de habitaciones/casas y planos

### [`laanlabs/openPlan3D`](https://github.com/laanlabs/openPlan3D)
- **Licencia:** MIT · **Popularidad:** ~421 estrellas
- **Descripción:** Editor open-source de planos 2D/3D hecho con SvelteKit y Three.js, pensado como alternativa gratuita a apps comerciales de escaneo de planos. Incluye integración con captura LiDAR en iOS (Apple RoomPlan).
- **Cómo aprovecharlo:** Excelente referencia de arquitectura para el paso de escaneo LiDAR → plano editable en navegador.

### [`SD1920/roomcraft`](https://github.com/SD1920/roomcraft)
- **Licencia:** No especificada
- **Descripción:** Escaneo de habitaciones desde el celular usando **WebXR AR** (navegador Android/ARCore), edición 2D/3D con React y Three.js.
- **Cómo aprovecharlo:** Referencia técnica directa para implementar captura de esquinas/muros vía WebXR hit-test en Android sin instalar app nativa.

### [`BaidetskyiYurii/RoomPlanDemo`](https://github.com/BaidetskyiYurii/RoomPlanDemo)
- **Licencia:** No especificada · **Popularidad:** ~24 estrellas
- **Descripción:** Proyecto base en SwiftUI + SpriteKit usando Apple **RoomPlan** para escanear piezas con LiDAR, generar plano 2D interactivo y exportar `.usdz` / PDF.
- **Cómo aprovecharlo:** Punto de partida ideal si en la Fase 2 se agrega un companion nativo para iPhone/iPad Pro.

### [`grebtsew/FloorplanToBlender3d`](https://github.com/grebtsew/FloorplanToBlender3d)
- **Licencia:** GPL-3.0 · **Popularidad:** ~650 estrellas
- **Descripción:** Herramienta en Python que convierte imágenes de planos 2D en estructuras 3D dentro de **Blender**.
- **Cómo aprovecharlo:** Permite complementar este proyecto cuando ya tienes un dibujo o foto del plano de la casa y quieres pasarlo automáticamente a Blender.

### [`kovacsv/Online3DViewer`](https://github.com/kovacsv/Online3DViewer)
- **Licencia:** MIT · **Popularidad:** ~3815 estrellas
- **Descripción:** Visor y conversor 3D web open-source muy maduro (soporta OBJ, glTF/GLB, STL, PLY, 3DS, etc.).
- **Cómo aprovecharlo:** Útil para inspeccionar o convertir mallas 3D escaneadas externamente antes de importarlas.

---

## 2. Modelado a medida, inventario y optimización de cortes

### [`RajwanYair/WoodworkingShop`](https://github.com/RajwanYair/WoodworkingShop)
- **Licencia:** MIT · **Popularidad:** ~46 estrellas
- **Descripción:** Planificador web de gabinetes y muebles con vista 3D, soporte offline, optimizador de cortes MaxRects y exportaciones CNC/DXF/PDF.
- **Cómo aprovecharlo:** Referencia directa de cómo combinar muebles paramétricos con optimización avanzada de planchas (licencia MIT compatible).

### [`andyseubert/cabinet-drafter`](https://github.com/andyseubert/cabinet-drafter)
- **Licencia:** MIT
- **Descripción:** Aplicación web offline para diseño de muebles/gabinetes, planificación de materiales, nesting y vista 3D.
- **Cómo aprovecharlo:** Buen ejemplo de flujo de taller (checklist, etiquetado de piezas y seguimiento de cortes).

### [`lairdubois/lairdubois-opencutlist-sketchup-extension`](https://github.com/lairdubois/lairdubois-opencutlist-sketchup-extension)
- **Licencia:** GPL-3.0 · **Popularidad:** ~647 estrellas
- **Descripción:** **OpenCutList**, el estándar open-source para generar listas de despiece, diagramas de optimización de planchas/listones, pesos y costos en carpintería.
- **Cómo aprovecharlo:** Referencia conceptual para convenciones de carpintería (tapacantos, veta de madera, holgura de sierra / kerf, desperdicios).

### [`XDGFX/cutlist`](https://github.com/XDGFX/cutlist)
- **Licencia:** AGPL-3.0
- **Descripción:** Optimizador ligero de listas de corte para planchas que corre en el navegador.
- **Cómo aprovecharlo:** Referencia simple para comparar estrategias de cortes guillotine y retazos reutilizables.

### [`pelletier197/Panelizer`](https://github.com/pelletier197/Panelizer)
- **Licencia:** MIT · **Popularidad:** ~27 estrellas
- **Descripción:** Herramienta open-source para diseñar muebles en paneles (melamina, terciado) y generar listas de corte optimizadas.
- **Cómo aprovecharlo:** Muy alineada con proyectos de melamina a medida y exportación de planos de corte.

---

## 3. Software 3D y CAD gratuito compatible con PlanoCorte 3D

| Programa | Licencia | Formato que importa desde PlanoCorte 3D |
|---|---|---|
| [Blender](https://www.blender.org/) | GPL (Gratis) | `.OBJ`, `.GLB` (escala 1:1 metros) |
| [FreeCAD](https://www.freecad.org/) | LGPL (Gratis) | `.DXF` (mm), `.OBJ` |
| [LibreCAD](https://librecad.org/) | GPL (Gratis) | `.DXF` (mm) |
| [Sweet Home 3D](https://www.sweethome3d.com/) | GPL (Gratis) | `.OBJ` |
