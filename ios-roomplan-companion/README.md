# RoomPlan Companion para PlanoCorte 3D

Aplicación mínima de SwiftUI que escanea una habitación con Apple RoomPlan y comparte dos archivos:

- **JSON de PlanoCorte 3D:** incluye la planta normalizada en milímetros, altura de cielo, espesor de muros y aberturas asociadas a cada muro. Se importa como proyecto.
- **USDZ:** contiene el escaneo 3D de RoomPlan. Se importa como escaneo externo de referencia.

## Requisitos

- Un Mac con Xcode 14 o posterior.
- Un iPhone o iPad con LiDAR y iOS/iPadOS 16 o posterior.
- Una cuenta de Apple para firmar y ejecutar la app en el dispositivo. RoomPlan no funciona en el Simulador.

## Abrir y compilar en Xcode

1. En Xcode, selecciona **File > New > Project > iOS > App**.
2. Usa **SwiftUI** como interfaz y **Swift** como lenguaje. Define **iOS 16.0** como versión mínima.
3. Arrastra `RoomPlanCompanionApp.swift`, `RoomScannerView.swift` y `PlanoCorteExporter.swift` al navegador del proyecto. Marca el target de la app en **Target Membership**.
4. Reemplaza el archivo `App` generado por Xcode por `RoomPlanCompanionApp.swift` y elimina el `ContentView.swift` generado si no lo utilizas.
5. En **Signing & Capabilities**, selecciona tu equipo de firma.
6. En la configuración **Info** del target, agrega la clave **Privacy - Camera Usage Description** (`NSCameraUsageDescription`) con un texto como: `La cámara se utiliza para medir la habitación con RoomPlan`.
7. Conecta el dispositivo LiDAR, selecciónalo como destino y pulsa **Run**. La primera vez, autoriza el acceso a la cámara en el dispositivo.

No se necesitan paquetes de terceros: SwiftUI, UIKit, simd y RoomPlan pertenecen al SDK de Apple.

## Escanear y exportar

1. Recorre lentamente la habitación apuntando a los muros, puertas y ventanas hasta que RoomPlan los reconozca.
2. Pulsa **Finalizar escaneo** y espera a que RoomPlan procese el resultado.
3. Pulsa **Compartir JSON para PlanoCorte 3D** o **Compartir escaneo USDZ**. El menú nativo de iOS permite guardar en Archivos, enviar por AirDrop o usar otra app compatible.

## Importar en PlanoCorte 3D

- Para cargar la geometría editable, abre PlanoCorte 3D y usa la opción de **importar proyecto JSON**. Selecciona el JSON generado por esta app.
- Para conservar una referencia visual 3D, usa **importar escaneo externo** y selecciona el archivo `.usdz`. También puedes importar el proyecto y el USDZ por separado.

El JSON generado es compatible con la estructura `ProjectState` versión 2; no es el JSON nativo de `CapturedRoom`. La planta se construye uniendo las líneas centrales de los muros y normalizando las coordenadas mínimas a `(0, 0)`. La altura de cielo se estima a partir del muro más alto y el espesor es el promedio de los muros detectados.

RoomPlan es una herramienta de medición aproximada. Revisa en PlanoCorte 3D las diagonales, dimensiones, posiciones de puertas y alturas de ventanas antes de fabricar o cortar materiales.
