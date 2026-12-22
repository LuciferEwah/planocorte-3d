# Contribuir a PlanoCorte 3D

¡Gracias por tu interés en contribuir! Este proyecto es open-source bajo licencia MIT y busca ser una herramienta simple, gratuita y práctica para pasar de un espacio real a planos 3D y despiece de cortes.

## Cómo levantar el entorno local

```bash
bun install
bun run dev
```

## Cómo verificar cambios

Antes de abrir un Pull Request, asegúrate de que las pruebas y el build pasen:

```bash
bun test
bun run build
```

## Ideas donde se necesita ayuda

- Mejorar la captura WebXR en distintos dispositivos Android (ARCore).
- Agregar un companion nativo en SwiftUI (`RoomPlan`) para iPhone/iPad con LiDAR.
- Añadir importación de escaneos `.obj` / `.glb` / `.usdz` para calcar muros o ubicar muebles.
- Agregar nuevos tipos de muebles paramétricos (clóset en L, mueble aéreo, cama con cajones, bancas).
- Mejorar el algoritmo de empaquetado 2D (MaxRects / consideración de veta de madera).
- Traducciones e internacionalización.
