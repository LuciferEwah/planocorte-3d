import type {
  CustomModel,
  CutPiece,
  HardwareItem,
  NestingResult,
  ProjectState,
} from './types';

/**
 * Genera una lista de compras formateada lista para copiar y enviar por WhatsApp o correo a la ferretería.
 */
export function formatShoppingListWhatsApp(
  project: ProjectState,
  pieces: CutPiece[],
  nesting: NestingResult,
  hardware: HardwareItem[],
  edgeBandingTotalMeters: number
): string {
  const lines: string[] = [];
  lines.push(`*PlanoCorte 3D — Lista de Compras*`);
  lines.push(`Proyecto: ${project.room.name}`);
  lines.push(`Modelos: ${project.models.map((m) => m.name).join(', ') || 'Sin modelos'}`);
  lines.push('');

  // Agrupar planchas por material + espesor
  const sheetCounts = new Map<string, number>();
  for (const s of nesting.sheets) {
    const key = `${s.material} (${s.thicknessMm} mm) — ${s.widthMm}×${s.heightMm} mm`;
    sheetCounts.set(key, (sheetCounts.get(key) ?? 0) + 1);
  }

  lines.push(`*Planchas (${nesting.totalSheets} en total):*`);
  if (sheetCounts.size === 0) {
    lines.push('• Sin planchas calculadas');
  } else {
    for (const [label, qty] of sheetCounts.entries()) {
      lines.push(`• ${qty}× ${label}`);
    }
  }
  lines.push(
    `Aprovechamiento: ${nesting.utilizationPct}% (piezas: ${pieces.length}, retazos útiles: ${(
      nesting.totalOffcutAreaM2 ?? 0
    ).toFixed(2)} m²)`
  );

  if ((project.sheetPrice ?? 0) > 0 && nesting.totalSheets > 0) {
    const sym = project.currencySymbol ?? '$';
    const total = nesting.totalSheets * (project.sheetPrice ?? 0);
    lines.push(`Costo estimado tableros: ${sym}${total.toLocaleString()}`);
  }

  if (edgeBandingTotalMeters > 0) {
    const withMargin = Math.ceil(edgeBandingTotalMeters * 1.1);
    lines.push('');
    lines.push(`*Tapacanto:*`);
    lines.push(
      `• ${edgeBandingTotalMeters.toFixed(1)} m netos (sugerido con +10% merma: ${withMargin} m)`
    );
  }

  if (hardware.length > 0) {
    lines.push('');
    lines.push(`*Herrajes e insumos:*`);
    for (const h of hardware) {
      lines.push(`• ${h.quantity} ${h.unit} — ${h.name}${h.notes ? ` (${h.notes})` : ''}`);
    }
  }

  lines.push('');
  lines.push(`Generado gratis con PlanoCorte 3D (open-source).`);
  return lines.join('\n');
}

export interface AssemblyGuideSection {
  modelId: string;
  modelName: string;
  steps: string[];
}

/**
 * Genera una guía práctica paso a paso de armado para cada modelo del proyecto.
 */
export function generateAssemblyGuide(models: CustomModel[]): AssemblyGuideSection[] {
  return models.map((m) => {
    const base: string[] = [];
    switch (m.type) {
      case 'estanteria':
        base.push(
          'Revisa el tapacanto frontal (1L) en laterales, base, tapa y repisas antes de armar.',
          'Presenta ambos laterales en el suelo y fija la base inferior y la tapa superior con escuadra a 90°.',
          m.dividers > 0
            ? `Marca y fija las ${m.dividers} división(es) vertical(es) repartiendo los vanos por igual.`
            : 'Marca las alturas de las repisas en ambos laterales con la misma plantilla.',
          m.shelves > 0
            ? `Instala las ${m.shelves} repisa(s) interna(s) usando soportes de repisa o tarugos.`
            : 'Ajusta niveladores si el piso no está plano.',
          m.hasBackPanel
            ? 'Cuadra el mueble midiendo ambas diagonales iguales antes de clavar/atornillar el fondo de 3 mm.'
            : 'Si irá contra el muro, añade escuadras L antivuelco.'
        );
        break;
      case 'cajonera':
        base.push(
          'Arma el casco principal (laterales, base, tapa y zócalo de 80 mm) verificando diagonales exactas.',
          'Ensambla cada cajón con laterales, frente interno y trasera dejando ranura/apoyo para el fondo de 3 mm.',
          'Fija las correderas telescópicas (descuento real 13 mm por lado) en el casco primero, niveladas con escuadra.',
          'Monta los cajones desde abajo hacia arriba y ajusta los frentes dejando luz uniforme de 2–3 mm.'
        );
        break;
      case 'closet_corredero':
        base.push(
          'Arma el casco con el zócalo inferior y verifica que las repisas y divisiones queden retraídas 75 mm.',
          'Cuadra el fondo de 3 mm y fija el riel superior e inferior de aluminio a plomo.',
          m.drawers && m.drawers > 0
            ? `Instala el bloque interior de ${m.drawers} cajón(es) antes de colgar las puertas.`
            : 'Coloca soportes de barra de colgar y repisas según altura de ropa.',
          'Cuelga primero la puerta del riel trasero y luego la delantera; regula las ruedas hasta que cierren a plomo.'
        );
        break;
      case 'mueble_aereo':
        base.push(
          'Ensambla el casco sin zócalo (laterales, base y tapa), cuidando el cuadre diagonal.',
          'Fija el fondo de 3 mm y marca la altura final de instalación en el muro con nivel láser o burbuja.',
          'Instala riel/listón francés o soportes de colgado usando tarugos adecuados al tipo de muro (hormigón/tabique).',
          'Cuelga el mueble, nivela y recién entonces monta y regula las puertas con bisagras de cazoleta.'
        );
        break;
      case 'rack_tv':
        base.push(
          'Arma el casco principal junto al zócalo/patas de 100 mm.',
          'Instala las divisiones verticales creando el vano central abierto para equipos.',
          m.hasBackPanel
            ? 'Antes de fijar el fondo de 3 mm, realiza pasacables en el vano central.'
            : 'Verifica rigidez lateral antes de apoyar la TV.',
          'Coloca la repisa central y finalmente instala las puertas laterales y/o cajones.'
        );
        break;
      case 'mueble_base':
        base.push(
          'Arma laterales, base inferior, zócalo frontal y ambos amarres superiores para la cubierta.',
          m.drawers && m.drawers > 0
            ? `Instala primero las correderas y caja del cajón superior (${m.drawers} un.).`
            : 'Define la altura de la repisa interna antes de fijarla.',
          m.hasDoors
            ? 'Regula bisagras de cazoleta en tres ejes (altura, profundidad y lateral) dejando luz de 2 mm.'
            : 'Comprueba la nivelación total antes de fijar la cubierta superior.'
        );
        break;
      case 'closet':
        base.push(
          'Ensambla laterales, base, tapa y zócalo inferior de 80 mm en posición horizontal.',
          'Instala divisiones verticales y repisas; clava el fondo de 3 mm con el casco bien escuadrado.',
          'Levanta el mueble con ayuda, fíjalo al muro por seguridad y luego monta/regula las puertas abatibles.'
        );
        break;
      case 'escritorio':
        base.push(
          'Une las patas laterales al faldón trasero estructural para dar rigidez lateral.',
          m.shelves > 0 ? 'Instala la repisa inferior manteniendo el mismo retroceso frontal.' : 'Verifica plomo de las patas.',
          'Apoya la cubierta boca abajo sobre una manta y fija el conjunto desde abajo con escuadras o tarugos.'
        );
        break;
      case 'tabique':
        base.push(
          'Traza en piso y cielo el eje del tabique usando tizador y plomada.',
          'Fija solera inferior y superior con anclajes según el tipo de losa/estructura.',
          'Inserta pies derechos cada 400 mm y clava/atornilla diagonalmente a las soleras.',
          m.hasBackPanel
            ? 'Reviste una cara con yeso-cartón/OSB, pasa canalizaciones eléctricas si aplica y cierra la segunda cara.'
            : 'Deja lista la estructura para revestimiento posterior.'
        );
        break;
    }
    return {
      modelId: m.id,
      modelName: m.name,
      steps: base,
    };
  });
}
