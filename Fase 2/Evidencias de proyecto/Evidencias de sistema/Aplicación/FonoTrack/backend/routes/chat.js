const express = require('express');
const router = express.Router();
const { GoogleGenerativeAI } = require('@google/generative-ai');
const prisma = require('../config/prisma');
const { obtenerHorariosDisponiblesEspecialista } = require('../config/whatsapp');

// POST PARA EL CHATBOT WEB (FONOBOT CON VALIDACIÓN DE RUT Y CONSULTA CLÍNICA)

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const ESPECIALIDADES_FONOTRACK = [
  "Lactancia y frenillo lingual",
  "Deglución infantil",
  "Rehabilitación post ACV",
  "Deglución (disfagia)",
  "Voz",
  "Tartamudez",
  "Espectro autista (TEA)",
  "Lenguaje infantil",
  "Motricidad orofacial"
];

const normalizarTexto = (txt) =>
  String(txt || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

const normalizarRut = (rut) => {
  if (!rut) return '';
  return String(rut).replace(/[^0-9kK]/g, '').toUpperCase();
};

const buscarEnCatalogo = (textoNorm, catalogoOrdenado = [], publicoSugerido = null) => {
  if (!textoNorm) return null;
  if (publicoSugerido) {
    for (const item of catalogoOrdenado) {
      if (item.publico_objetivo !== publicoSugerido) continue;
      const servNorm = normalizarTexto(item.nombre_servicio);
      if (servNorm && textoNorm.includes(servNorm)) {
        return item.nombre_servicio;
      }
    }
  }
  for (const item of catalogoOrdenado) {
    const servNorm = normalizarTexto(item.nombre_servicio);
    if (servNorm && textoNorm.includes(servNorm)) {
      return item.nombre_servicio;
    }
  }
  return null;
};

const buscarAliasEnCatalogo = (clave, catalogoBD = [], publicoSugerido = null) => {
  if (publicoSugerido) {
    const coincidenciaPublico = catalogoBD.find(
      (c) =>
        c.publico_objetivo === publicoSugerido &&
        normalizarTexto(c.nombre_servicio).includes(clave)
    );
    if (coincidenciaPublico) return coincidenciaPublico.nombre_servicio;
  }
  const coincidenciaGeneral = catalogoBD.find((c) =>
    normalizarTexto(c.nombre_servicio).includes(clave)
  );
  return coincidenciaGeneral ? coincidenciaGeneral.nombre_servicio : null;
};

// Extrae y limpia la etiqueta estructurada [[ESPECIALIDAD: ...]] de la respuesta de Gemini
const extraerTagEspecialidadIA = (respuestaIA = '', catalogoBD = [], publicoSugerido = null) => {
  const textoOriginal = String(respuestaIA || '');
  const match = textoOriginal.match(/\[\[\s*ESPECIALIDAD\s*:\s*([^\]]+)\s*\]\]/i);
  const respuestaLimpia = textoOriginal
    .replace(/\n?\s*\[\[\s*ESPECIALIDAD\s*:\s*[^\]]+\s*\]\]\s*/gi, '')
    .trim();

  if (!match) {
    return { respuestaLimpia, especialidadDesdeTag: null, iaIndicoNinguna: false };
  }

  const valorTag = match[1].trim();
  const valorNorm = normalizarTexto(valorTag);
  if (!valorNorm || ['ninguna', 'ninguno', 'none', 'null', 'n/a', 'no aplica'].includes(valorNorm)) {
    return { respuestaLimpia, especialidadDesdeTag: null, iaIndicoNinguna: true };
  }

  const catalogoOrdenado = [...catalogoBD].sort(
    (a, b) => String(b.nombre_servicio || '').length - String(a.nombre_servicio || '').length
  );

  // 1. Coincidencia exacta en catálogo (priorizando público objetivo)
  const exacta =
    (publicoSugerido &&
      catalogoOrdenado.find(
        (c) => c.publico_objetivo === publicoSugerido && normalizarTexto(c.nombre_servicio) === valorNorm
      )) ||
    catalogoOrdenado.find((c) => normalizarTexto(c.nombre_servicio) === valorNorm);

  if (exacta) {
    return { respuestaLimpia, especialidadDesdeTag: exacta.nombre_servicio, iaIndicoNinguna: false };
  }

  // 2. Coincidencia parcial en catálogo
  const parcial =
    (publicoSugerido &&
      catalogoOrdenado.find(
        (c) =>
          c.publico_objetivo === publicoSugerido &&
          (normalizarTexto(c.nombre_servicio).includes(valorNorm) || valorNorm.includes(normalizarTexto(c.nombre_servicio)))
      )) ||
    catalogoOrdenado.find(
      (c) =>
        normalizarTexto(c.nombre_servicio).includes(valorNorm) || valorNorm.includes(normalizarTexto(c.nombre_servicio))
    );

  return {
    respuestaLimpia,
    especialidadDesdeTag: parcial ? parcial.nombre_servicio : valorTag,
    iaIndicoNinguna: false
  };
};

// Detecta ubicación (comuna), público objetivo (Infantil / Adultos) y subespecialidad según lo que consultó el usuario y lo que recomendó la IA
const detectarFiltrosDirectorio = (
  textoUsuario = '',
  respuestaIA = '',
  comunasBD = [],
  catalogoBD = [],
  opciones = {}
) => {
  const txtUsuarioNorm = normalizarTexto(textoUsuario);
  const txtIANorm = normalizarTexto(respuestaIA);
  const { especialidadDesdeTag = null, iaIndicoNinguna = false } = opciones;

  // 1. Detectar ubicación (comuna) según lo que escribió el usuario
  const comunasOrdenadas = [...comunasBD].sort(
    (a, b) => String(b.comuna || '').length - String(a.comuna || '').length
  );

  let ubicacionSugerida = null;
  for (const c of comunasOrdenadas) {
    const comunaNorm = normalizarTexto(c.comuna);
    if (!comunaNorm) continue;
    const regexComuna = new RegExp(`(?:^|[^a-z0-9])${comunaNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i');
    if (regexComuna.test(txtUsuarioNorm)) {
      ubicacionSugerida = c.comuna;
      break;
    }
  }

  // 2. Detectar público objetivo ("Infantil" o "Adultos") únicamente si el usuario lo mencionó en su consulta
  let publicoSugerido = null;
  if (
    /\b(infantil|infantiles|nino|ninos|nina|ninas|bebe|bebes|hijo|hija|pequeno|pequena|escolar|pediatrico|pediatrica|lactancia|menor|menores)\b/.test(
      txtUsuarioNorm
    )
  ) {
    publicoSugerido = 'Infantil';
  } else if (
    /\b(adulto|adultos|adulto mayor|adultos mayores|tercera edad|abuelo|abuela|persona mayor|post acv)\b/.test(
      txtUsuarioNorm
    )
  ) {
    publicoSugerido = 'Adultos';
  }

  // 3. Detectar subespecialidad:
  const mapaAlias = [
    { regex: /\b(dislalia|pronunciar|pronunciacion|erre|articulacion|habla|palabras)\b/, clave: 'dislalia', fallback: 'Lenguaje infantil' },
    { regex: /\b(tea|autismo|espectro autista)\b/, clave: 'espectro autista', fallback: 'Espectro autista (TEA)' },
    { regex: /\b(frenillo|lactancia|mamar|succion)\b/, clave: 'frenillo', fallback: 'Lactancia y frenillo lingual' },
    { regex: /\b(motricidad orofacial|miofuncional|masticar|respiracion oral|respirador oral)\b/, clave: 'motricidad orofacial', fallback: 'Motricidad orofacial' },
    { regex: /\b(lenguaje|tarda en hablar|no habla|habla poco|retraso del lenguaje|tel)\b/, clave: 'lenguaje infantil', fallback: 'Lenguaje infantil' },
    { regex: /\b(voz|vocal|disfonia|ronquera|ronco|ronca|cuerdas vocales|afonia|afonica|afonico)\b/, clave: 'voz', fallback: 'Voz' },
    { regex: /\b(acv|accidente cerebrovascular|derrame|afasia|post acv|cognitiva|memoria)\b/, clave: 'acv', fallback: 'Rehabilitación post ACV' },
    { regex: /\b(disfagia|deglucion|tragar|atoro|atora|ahogo al comer|atraganta)\b/, clave: 'deglucion', fallback: 'Deglución (disfagia)' },
    { regex: /\b(tartamudez|fluidez|tartamudea|traba al hablar)\b/, clave: 'tartamudez', fallback: 'Tartamudez' },
    { regex: /\b(lavado de oidos|cerumen|tapon de oido|oido tapado)\b/, clave: 'lavado de oidos', fallback: 'Lavado de oídos infantil y adultos' },
    { regex: /\b(auditiva|vestibular|vertigo|mareo|mareos|hipoacusia|audicion|escucha mal|sordera)\b/, clave: 'auditiva', fallback: 'Rehabilitación auditiva y vestibular' }
  ];

  const catalogoOrdenado = [...catalogoBD].sort(
    (a, b) => String(b.nombre_servicio || '').length - String(a.nombre_servicio || '').length
  );

  // Prioridad 1: Etiqueta explícita entregada por la IA al recomendar una subespecialidad
  let subespecialidadSugerida = especialidadDesdeTag || null;

  // Prioridad 2: Coincidencia directa en el texto del usuario
  if (!subespecialidadSugerida) {
    subespecialidadSugerida = buscarEnCatalogo(txtUsuarioNorm, catalogoOrdenado, publicoSugerido);
  }

  if (!subespecialidadSugerida) {
    for (const alias of mapaAlias) {
      if (alias.regex.test(txtUsuarioNorm)) {
        subespecialidadSugerida =
          buscarAliasEnCatalogo(alias.clave, catalogoBD, publicoSugerido) || alias.fallback;
        break;
      }
    }
  }

  // Prioridad 3: Extraer la subespecialidad recomendada dentro de la respuesta de la IA
  // (solo se omite si la IA indicó explícitamente NINGUNA por ser una consulta genérica de comuna/público sin síntomas)
  if (!subespecialidadSugerida && txtIANorm && !iaIndicoNinguna) {
    subespecialidadSugerida = buscarEnCatalogo(txtIANorm, catalogoOrdenado, publicoSugerido);

    if (!subespecialidadSugerida) {
      for (const alias of mapaAlias) {
        if (alias.regex.test(txtIANorm)) {
          subespecialidadSugerida =
            buscarAliasEnCatalogo(alias.clave, catalogoBD, publicoSugerido) || alias.fallback;
          break;
        }
      }
    }

    if (!subespecialidadSugerida) {
      subespecialidadSugerida =
        ESPECIALIDADES_FONOTRACK.find((esp) => txtIANorm.includes(normalizarTexto(esp))) || null;
    }
  }

  return {
    subespecialidad: subespecialidadSugerida,
    ubicacion: ubicacionSugerida,
    publico: publicoSugerido
  };
};

const buscarRutEnMensaje = (texto, todosPacientes) => {
  const textoLimpio = (texto || '').trim();
  if (!textoLimpio) return { rutDetectado: null, paciente: null, preguntaAdicional: '' };

  const regexRut = /\b(\d{1,2}\.\d{3}\.?\d{3}-?[\dkK]|\d{6,9}-[\dkK]|\d{7,9}[\dkK])\b/i;
  const match = textoLimpio.match(regexRut);

  if (match) {
    const rutTexto = match[1];
    const rutNorm = normalizarRut(rutTexto);
    const paciente = todosPacientes.find((p) => normalizarRut(p.rut) === rutNorm) || null;
    const preguntaAdicional = textoLimpio.replace(match[0], '').replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '');
    return { rutDetectado: rutTexto, paciente, preguntaAdicional };
  }

  const msgNorm = normalizarRut(textoLimpio);
  if (msgNorm.length >= 5 && /^[\dK]+$/.test(msgNorm)) {
    const pacienteDirecto = todosPacientes.find((p) => normalizarRut(p.rut) === msgNorm);
    if (pacienteDirecto) {
      return { rutDetectado: pacienteDirecto.rut, paciente: pacienteDirecto, preguntaAdicional: '' };
    }
  }

  return { rutDetectado: null, paciente: null, preguntaAdicional: textoLimpio };
};

const esPreguntaQuePuedeHacerBotWeb = (texto = '') => {
  const limpio = String(texto || '').trim().toLowerCase();
  if (['menu', 'menú', 'ayuda', 'opciones', 'funciones', 'comandos', 'que haces', 'qué haces'].includes(limpio)) {
    return true;
  }
  return /(qu[eé]\s+(puedes?|puede|sabes?|sabe)\s+hacer|qu[eé]\s+hace\s+el\s+bot|en\s+qu[eé]\s+(me\s+)?(puedes?|puede|pude)\s+ayudar|cu[aá]les\s+son\s+tus\s+funciones|qu[eé]\s+funciones\s+tienes|para\s+qu[eé]\s+sirves|c[oó]mo\s+funcionas|qu[eé]\s+opciones\s+(tienes|hay))/i.test(
    limpio
  );
};

const construirEncabezadoPresentacionWeb = (nombrePaciente = '', rutPaciente = '') => {
  const saludoNombre = nombrePaciente && nombrePaciente !== 'Paciente' ? ` ${nombrePaciente}` : '';
  const lineaFicha = rutPaciente
    ? `👤 *Ficha consultada:* ${nombrePaciente} (RUT: *${rutPaciente}*)\n`
    : '';
  return (
    `🤖 *¡Hola${saludoNombre}! Soy FonoBot, tu asistente virtual de FonoTrack.*\n\n` +
    `*¿En qué te puedo ayudar?*\n` +
    `• 📅 *Próximas sesiones:* Consultar fechas, horarios, especialista y estado de tus citas.\n` +
    `• 🔄 *Disponibilidad:* Consultar los horarios libres creados por tu especialista.\n` +
    `• 🩺 *Observaciones y tareas:* Revisar las observaciones clínicas y ejercicios indicados en tus sesiones.\n` +
    `• 🗣️ *Orientación de especialidad:* Recomendarte a qué fonoaudiólogo/a acudir según tus síntomas.\n` +
    (lineaFicha ? `\n${lineaFicha}` : '') +
    `────────────────────\n\n`
  );
};

const obtenerContextoClinicoPacienteWeb = async (paciente) => {
  const ahora = new Date();
  const inicioDeHoy = new Date(Date.UTC(ahora.getFullYear(), ahora.getMonth(), ahora.getDate()));

  const [todasCitas, fonoaudiologos, servicios] = await Promise.all([
    prisma.citas.findMany({
      where: { id_paciente: paciente.id_paciente },
      orderBy: [{ fecha: 'asc' }, { hora_inicio: 'asc' }]
    }),
    prisma.fonoaudiologos.findMany(),
    prisma.servicios.findMany()
  ]);

  const mapaFonos = new Map(fonoaudiologos.map((f) => [f.id_fonoaudiologo, f]));
  const mapaServicios = new Map(servicios.map((s) => [s.id_servicios, s]));

  const proximasCitas = todasCitas.filter((c) => {
    const esFuturaOHoy = c.fecha && c.fecha >= inicioDeHoy;
    const noAnulada = c.estado_asistencia !== 'Anulada' && c.estado_asistencia !== 'Faltó';
    const noCancelada = c.estado_pago !== 'Cancelado';
    return esFuturaOHoy && noAnulada && noCancelada;
  });

  const idsTodasCitas = todasCitas.map((c) => c.id_citas);
  const evoluciones = idsTodasCitas.length > 0
    ? await prisma.evoluciones_sesion.findMany({
        where: { id_cita: { in: idsTodasCitas } },
        orderBy: { id_fichas: 'desc' }
      })
    : [];

  const mapaCitas = new Map(todasCitas.map((c) => [c.id_citas, c]));
  const citaRef = proximasCitas[0] || todasCitas[todasCitas.length - 1] || null;
  const dispEsp = await obtenerHorariosDisponiblesEspecialista(
    citaRef?.id_fonoaudiologo || null,
    citaRef?.id_servicio || null
  );
  const listaHorariosDisponiblesTexto =
    dispEsp.opciones && dispEsp.opciones.length > 0
      ? dispEsp.opciones.map((op) => `• ${op.etiqueta} (Especialista: ${op.nombre_fono})`).join('\n')
      : 'El fonoaudiólogo no tiene otros bloques horarios libres creados actualmente.';

  const listaProximasTexto = proximasCitas.length > 0
    ? proximasCitas.map((c, idx) => {
        const fechaStr = c.fecha ? c.fecha.toISOString().split('T')[0] : 'Sin fecha';
        const horaStr = c.hora_inicio ? c.hora_inicio.toISOString().substring(11, 16) : '00:00';
        const fono = mapaFonos.get(c.id_fonoaudiologo);
        const serv = mapaServicios.get(c.id_servicio);
        const estado = c.estado_asistencia || 'Pendiente por confirmar';
        return `${idx + 1}. Fecha: ${fechaStr} | Hora: ${horaStr} hrs | Especialista: ${fono?.nombre_completo || 'Especialista FonoTrack'} (${fono?.subespecialidad || 'Fonoaudiología'}) | Servicio: ${serv?.nombre_servicio || 'Sesión Fonoaudiológica'} | Estado: ${estado}`;
      }).join('\n')
    : 'No tiene próximas sesiones agendadas actualmente.';

  const listaObservacionesTexto = evoluciones.length > 0
    ? evoluciones.slice(0, 5).map((evo, idx) => {
        const cita = mapaCitas.get(evo.id_cita);
        const fechaStr = cita?.fecha ? cita.fecha.toISOString().split('T')[0] : 'Fecha no registrada';
        const horaStr = cita?.hora_inicio ? cita.hora_inicio.toISOString().substring(11, 16) : '';
        const fono = cita ? mapaFonos.get(cita.id_fonoaudiologo) : null;
        const serv = cita ? mapaServicios.get(cita.id_servicio) : null;
        return `${idx + 1}. Sesión del ${fechaStr}${horaStr ? ` (${horaStr} hrs)` : ''} con ${fono?.nombre_completo || 'Especialista FonoTrack'} (${serv?.nombre_servicio || 'Atención Fonoaudiológica'}):\n   - Observaciones Clínicas: ${evo.observaciones_clinicas || 'Sin observaciones.'}\n   - Tareas Asignadas: ${evo.actividades_hogar || 'Sin tareas adicionales.'}`;
      }).join('\n\n')
    : 'Aún no tiene observaciones clínicas ni tareas registradas en su ficha.';

  return {
    nombrePaciente: paciente.nombre_completo || 'Paciente',
    rutPaciente: paciente.rut || '',
    proximasCitas,
    evoluciones,
    listaProximasTexto,
    listaObservacionesTexto,
    listaHorariosDisponiblesTexto
  };
};

const generarRespuestaRespaldoWeb = (textoUsuario, ctx) => {
  const t = (textoUsuario || '').toLowerCase();
  const preguntaDisponibilidad = /disponibilidad|horarios?\s*(disponibles?|libres?)|horas?\s*(disponibles?|libres?)|reagendar|cambiar\s*(hora|cita)/.test(t);
  const preguntaCitas = /cita|sesi[oó]n|sesiones|hora|agenda|cu[aá]ndo|pr[oó]xim/.test(t);
  const preguntaObservaciones = /observaci[oó]n|observaciones|ficha|tarea|ejercicio|evoluci[oó]n|indicaci[oó]n|resumen|nota/.test(t);

  if (preguntaDisponibilidad) {
    return `*Horarios disponibles creados por el fonoaudiólogo:*\n\n${ctx.listaHorariosDisponiblesTexto}`;
  }

  if (preguntaCitas && !preguntaObservaciones) {
    if (ctx.proximasCitas.length === 0) {
      return `*Respuesta a tu consulta:*\nEl paciente *${ctx.nombrePaciente}* (RUT *${ctx.rutPaciente}*) no tiene próximas sesiones agendadas actualmente en FonoTrack.`;
    }
    return `*Próximas sesiones de ${ctx.nombrePaciente}:*\n\n${ctx.listaProximasTexto}`;
  }

  if (preguntaObservaciones && !preguntaCitas) {
    if (ctx.evoluciones.length === 0) {
      return `*Respuesta a tu consulta:*\nEl paciente *${ctx.nombrePaciente}* (RUT *${ctx.rutPaciente}*) aún no tiene observaciones clínicas ni tareas registradas en su ficha.`;
    }
    return `*Observaciones y tareas de ${ctx.nombrePaciente}:*\n\n${ctx.listaObservacionesTexto}`;
  }

  return (
    `*Resumen actual de la ficha de ${ctx.nombrePaciente} (RUT ${ctx.rutPaciente}):*\n\n` +
    `📅 *Próximas sesiones:*\n${ctx.listaProximasTexto}\n\n` +
    `🩺 *Últimas observaciones y tareas:*\n${ctx.listaObservacionesTexto}`
  );
};

const generarRespuestaDirectorioRespaldo = (filtros, fonoaudiologosEnriquecidos) => {
  const { subespecialidad, ubicacion, publico } = filtros;
  const coincidencias = fonoaudiologosEnriquecidos.filter((f) => {
    const cumpleUbi = !ubicacion || normalizarTexto(f.comuna) === normalizarTexto(ubicacion);
    const cumplePub =
      !publico || f.publico_objetivo === publico || f.publico_objetivo === 'Ambos';
    const cumpleEsp =
      !subespecialidad ||
      f.especialidades.some((e) => {
        const eNorm = normalizarTexto(e);
        const busqNorm = normalizarTexto(subespecialidad);
        return eNorm.includes(busqNorm) || busqNorm.includes(eNorm);
      });
    return cumpleUbi && cumplePub && cumpleEsp;
  });

  const partesFiltro = [];
  if (subespecialidad) partesFiltro.push(`especialidad *${subespecialidad}*`);
  if (publico) partesFiltro.push(`público *${publico === 'Infantil' ? 'Infantil (Niños)' : 'Adultos'}*`);
  if (ubicacion) partesFiltro.push(`comuna de *${ubicacion}*`);

  const descFiltros = partesFiltro.length > 0 ? partesFiltro.join(', ') : 'tu búsqueda';

  if (coincidencias.length > 0) {
    const listaNombres = coincidencias
      .slice(0, 4)
      .map((f) => `• *${f.nombre_completo}* (${f.comuna} — Público: ${f.publico_objetivo})`)
      .join('\n');
    return (
      `¡Claro! Para ${descFiltros}, contamos con ${coincidencias.length} profesional(es) disponible(s) en FonoTrack:\n\n` +
      `${listaNombres}\n\n` +
      `👇 Haz clic en el botón de abajo para ir directamente al directorio con estos filtros aplicados.`
    );
  }

  return (
    `He preparado los filtros para ${descFiltros}. ` +
    `Haz clic en el botón de abajo para revisar el directorio de profesionales con tu búsqueda aplicada.`
  );
};

router.post('/', async (req, res) => {
  try {
    const { mensaje, rutVerificado } = req.body;
    const textoUsuario = (mensaje || '').trim();

    if (!textoUsuario) {
      return res.status(400).json({ error: 'El mensaje no puede estar vacío.' });
    }

    const [todosPacientes, comunasBD, catalogoBD, fonoaudiologosBD, serviciosBD] = await Promise.all([
      prisma.pacientes.findMany(),
      prisma.ubicacion.findMany({ orderBy: { comuna: 'asc' } }),
      prisma.catalogo_servicios.findMany(),
      prisma.fonoaudiologos.findMany({ include: { ubicacion: true } }),
      prisma.servicios.findMany()
    ]);

    const mapaComunasDefecto = {
      1: 'Providencia',
      2: 'Providencia',
      3: 'Las Condes',
      4: 'Ñuñoa'
    };

    const fonoaudiologosEnriquecidos = fonoaudiologosBD.map((f) => {
      const servs = serviciosBD
        .filter((s) => s.id_fonoaudiologo === f.id_fonoaudiologo)
        .map((s) => s.nombre_servicio);
      const comunaReal = f.ubicacion?.comuna || mapaComunasDefecto[f.id_fonoaudiologo] || 'Providencia';
      return {
        id_fonoaudiologo: f.id_fonoaudiologo,
        nombre_completo: f.nombre_completo,
        comuna: comunaReal,
        publico_objetivo: f.publico_objetivo || 'Ambos',
        subespecialidad: f.subespecialidad || 'Fonoaudiología General',
        especialidades: [...new Set([f.subespecialidad || 'Fonoaudiología General', ...servs])].filter(Boolean)
      };
    });

    const resumenDirectorioTexto =
      fonoaudiologosEnriquecidos.length > 0
        ? fonoaudiologosEnriquecidos
            .map(
              (f) =>
                `- ${f.nombre_completo} | Comuna: ${f.comuna} | Público: ${f.publico_objetivo} | Especialidades: ${f.especialidades.join(', ')}`
            )
            .join('\n')
        : 'Sin profesionales registrados.';

    const listaCatalogoTexto =
      catalogoBD.length > 0
        ? catalogoBD.map((c) => `- ${c.nombre_servicio} (Público: ${c.publico_objetivo})`).join('\n')
        : ESPECIALIDADES_FONOTRACK.map((e) => `- ${e}`).join('\n');

    const { rutDetectado, paciente: pacientePorMensaje, preguntaAdicional } = buscarRutEnMensaje(textoUsuario, todosPacientes);

    const pidioQueHaceElBot = esPreguntaQuePuedeHacerBotWeb(textoUsuario);

    // Si escribió un RUT que no existe en la base de datos
    if (rutDetectado && !pacientePorMensaje) {
      const encabezado = pidioQueHaceElBot ? construirEncabezadoPresentacionWeb() : '';
      return res.status(200).json({
        respuesta:
          `${encabezado}` +
          `⚠️ No encontré ningún paciente registrado con el RUT *${rutDetectado}* en *FonoTrack*.\n\n` +
          `Por favor verifica que esté bien escrito (por ejemplo: *21.570.782-2* o *21570782-2*) y vuelve a enviarlo.`,
        subespecialidad: null,
        ubicacion: null,
        publico: null,
        rutActivo: rutVerificado || null
      });
    }

    // Determinar paciente activo (ya sea por RUT recién enviado o por RUT ya verificado en la sesión del chat)
    let pacienteActivo = pacientePorMensaje;
    if (!pacienteActivo && rutVerificado) {
      const rutNormPrevio = normalizarRut(rutVerificado);
      pacienteActivo = todosPacientes.find((p) => normalizarRut(p.rut) === rutNormPrevio) || null;
    }

    if (pidioQueHaceElBot) {
      return res.status(200).json({
        respuesta: construirEncabezadoPresentacionWeb(
          pacienteActivo?.nombre_completo || '',
          pacienteActivo?.rut || ''
        ).trim(),
        subespecialidad: null,
        ubicacion: null,
        publico: null,
        rutActivo: pacienteActivo?.rut || null,
        nombrePaciente: pacienteActivo?.nombre_completo || null
      });
    }

    // Detectar si ya en la pregunta del usuario está buscando por ubicación, público o especialidad
    const filtrosIniciales = detectarFiltrosDirectorio(textoUsuario, '', comunasBD, catalogoBD);
    const esBusquedaDirectorio = Boolean(
      filtrosIniciales.ubicacion ||
        filtrosIniciales.publico ||
        filtrosIniciales.subespecialidad ||
        /\b(fonoaudi[oó]logos?|especialistas?|profesionales?|atenci[oó]n|busco|recomienda|d[oó]nde\s+atienden)\b/i.test(textoUsuario)
    );

    const esConsultaPersonal =
      !esBusquedaDirectorio &&
      /cita|sesi[oó]n|sesiones|hora|agenda|cu[aá]ndo|pr[oó]xim|observaci[oó]n|observaciones|ficha|tarea|ejercicio|evoluci[oó]n|indicaci[oó]n|resumen|nota|mi rut|mis datos/i.test(
        textoUsuario
      );

    // Si no hay RUT verificado y pregunta por sus sesiones/observaciones (o saluda), pedimos el RUT primero
    if (!pacienteActivo && (esConsultaPersonal || /^(hola|buenas|buenos d[ií]as|buenas tardes|buenas noches|ayuda|menu|men[uú])$/i.test(textoUsuario))) {
      return res.status(200).json({
        respuesta:
          `🔒 *Validación de seguridad:*\n` +
          `Para brindarte información personal sobre tus próximas sesiones, observaciones clínicas o tareas asignadas, por favor *escribe tu RUT* (por ejemplo: *21.570.782-2*).\n\n` +
          `💡 _Si deseas buscar fonoaudiólogos por comuna (ej. Providencia), público (niños o adultos) o síntomas, escríbelo directamente._`,
        subespecialidad: null,
        ubicacion: null,
        publico: null,
        rutActivo: null
      });
    }

    // Si hay un paciente con RUT verificado y no es una búsqueda exclusiva del directorio sin RUT
    if (pacienteActivo) {
      const ctx = await obtenerContextoClinicoPacienteWeb(pacienteActivo);
      const consultaEfectiva = preguntaAdicional || 'Muéstrame el resumen de mis próximas sesiones y mis últimas observaciones clínicas y tareas asignadas.';

      try {
        const model = genAI.getGenerativeModel({ model: "gemini-flash-lite-latest" });
        const promptConFicha = `Eres FonoBot, el asistente virtual de FonoTrack en la web.
Estás atendiendo exclusivamente la ficha del paciente "${ctx.nombrePaciente}" (RUT: "${ctx.rutPaciente}").
NOTA ESTRICTA: NO saludes diciendo "Hola soy FonoBot", NO listes tus funciones generales y NO cierres diciendo "¿En qué te puedo ayudar?"; responde directo a la consulta usando únicamente los datos reales de este RUT.

[PRÓXIMAS SESIONES AGENDADAS]
${ctx.listaProximasTexto}

[HORARIOS DISPONIBLES CREADOS POR EL FONOAUDIÓLOGO]
${ctx.listaHorariosDisponiblesTexto}

[HISTORIAL DE OBSERVACIONES CLÍNICAS Y TAREAS ASIGNADAS]
${ctx.listaObservacionesTexto}

[PROFESIONALES REGISTRADOS EN EL DIRECTORIO DE FONOTRACK]
${resumenDirectorioTexto}

[CATÁLOGO DE SUBESPECIALIDADES FONOTRACK]
${listaCatalogoTexto}

REGLAS:
1. Sé claro, empático y conciso. No incluyas saludos de presentación ni cierres preguntando "¿En qué te puedo ayudar?".
2. Si consulta por próximas sesiones o citas, usa exactamente [PRÓXIMAS SESIONES AGENDADAS].
3. Si consulta por disponibilidad u horarios disponibles para agendar/reagendar, usa únicamente [HORARIOS DISPONIBLES CREADOS POR EL FONOAUDIÓLOGO].
4. Si consulta por observaciones clínicas, evoluciones o tareas para la casa, usa exactamente [HISTORIAL DE OBSERVACIONES CLÍNICAS Y TAREAS ASIGNADAS].
5. Si busca fonoaudiólogos por comuna/ubicación, público (Infantil o Adultos) o describe síntomas, oriéntalo usando [PROFESIONALES REGISTRADOS EN EL DIRECTORIO DE FONOTRACK] y menciona explícitamente el nombre exacto de la subespecialidad del [CATÁLOGO DE SUBESPECIALIDADES FONOTRACK] que recomiendes.
6. Si recomendaste una subespecialidad/servicio del catálogo (porque describió síntomas o pidió una especialidad), termina tu respuesta agregando en una línea final exacta: [[ESPECIALIDAD: Nombre exacto del catálogo]]. Si no recomendaste ninguna subespecialidad específica, termina con: [[ESPECIALIDAD: NINGUNA]].

Consulta del paciente: "${consultaEfectiva}"`;

        const result = await model.generateContent(promptConFicha);
        const respuestaIABruta = (result.response.text() || '').trim();
        const { respuestaLimpia, especialidadDesdeTag, iaIndicoNinguna } = extraerTagEspecialidadIA(
          respuestaIABruta,
          catalogoBD,
          filtrosIniciales.publico
        );
        const debeFiltrarDirectorio = esBusquedaDirectorio || Boolean(especialidadDesdeTag);
        const filtrosDetectados = debeFiltrarDirectorio
          ? detectarFiltrosDirectorio(consultaEfectiva, respuestaLimpia, comunasBD, catalogoBD, {
              especialidadDesdeTag,
              iaIndicoNinguna
            })
          : { subespecialidad: null, ubicacion: null, publico: null };

        return res.status(200).json({
          respuesta: respuestaLimpia || generarRespuestaRespaldoWeb(consultaEfectiva, ctx),
          subespecialidad: filtrosDetectados.subespecialidad,
          ubicacion: filtrosDetectados.ubicacion,
          publico: filtrosDetectados.publico,
          rutActivo: ctx.rutPaciente,
          nombrePaciente: ctx.nombrePaciente
        });
      } catch (errIA) {
        console.warn("Usando respuesta de respaldo en FonoBot Web:", errIA.message);
        const filtrosRespaldo = esBusquedaDirectorio
          ? detectarFiltrosDirectorio(consultaEfectiva, '', comunasBD, catalogoBD)
          : { subespecialidad: null, ubicacion: null, publico: null };
        const textoResp =
          filtrosRespaldo.subespecialidad || filtrosRespaldo.ubicacion || filtrosRespaldo.publico
            ? generarRespuestaDirectorioRespaldo(filtrosRespaldo, fonoaudiologosEnriquecidos)
            : generarRespuestaRespaldoWeb(consultaEfectiva, ctx);

        return res.status(200).json({
          respuesta: textoResp,
          subespecialidad: filtrosRespaldo.subespecialidad,
          ubicacion: filtrosRespaldo.ubicacion,
          publico: filtrosRespaldo.publico,
          rutActivo: ctx.rutPaciente,
          nombrePaciente: ctx.nombrePaciente
        });
      }
    }

    // Caso general: búsqueda de especialistas por ubicación, público o síntomas sin RUT
    try {
      const model = genAI.getGenerativeModel({ model: "gemini-flash-lite-latest" });

      const promptContexto = `Eres FonoBot, el asistente de orientación clínica y búsqueda de especialistas de FonoTrack.
Lee la consulta del usuario (que puede incluir síntomas, una comuna/ubicación como Providencia, y/o un público objetivo como Infantil/Niños o Adultos) y oriéntalo usando los datos reales del directorio:

[PROFESIONALES EN EL DIRECTORIO DE FONOTRACK]
${resumenDirectorioTexto}

[CATÁLOGO DE SUBESPECIALIDADES FONOTRACK]
${listaCatalogoTexto}

REGLAS ESTRICTAS:
1. No incluyas saludo de presentación ni preguntes "¿En qué te puedo ayudar?".
2. Bajo ninguna circunstancia entregues un diagnóstico médico.
3. Sé empático, claro y breve (máximo 3 o 4 líneas).
4. Si el usuario consulta por una comuna (ej: Providencia) o un público (Infantil / Adultos), menciona qué profesionales del directorio atienden allí o para ese público e invítalo a presionar el botón inferior para ver el directorio filtrado.
5. Si el usuario describe síntomas o busca una especialidad, menciona explícitamente el nombre exacto del servicio/subespecialidad del [CATÁLOGO DE SUBESPECIALIDADES FONOTRACK] que mejor se ajuste y agrega al final en una línea aparte: [[ESPECIALIDAD: Nombre exacto del catálogo]].
6. Si el usuario solo pidió buscar por comuna o público sin mencionar síntomas ni una especialidad concreta, agrega al final en una línea aparte: [[ESPECIALIDAD: NINGUNA]].

Consulta del usuario: "${textoUsuario}"`;

      const result = await model.generateContent(promptContexto);
      const respuestaIABruta = (result.response.text() || '').trim();
      const { respuestaLimpia, especialidadDesdeTag, iaIndicoNinguna } = extraerTagEspecialidadIA(
        respuestaIABruta,
        catalogoBD,
        filtrosIniciales.publico
      );
      const filtrosDetectados = detectarFiltrosDirectorio(textoUsuario, respuestaLimpia, comunasBD, catalogoBD, {
        especialidadDesdeTag,
        iaIndicoNinguna
      });

      return res.status(200).json({
        respuesta: `${respuestaLimpia || generarRespuestaDirectorioRespaldo(filtrosDetectados, fonoaudiologosEnriquecidos)}\n\n🔒 _Recuerda: si también deseas consultar tus próximas sesiones u observaciones clínicas, escribe tu *RUT*._`,
        subespecialidad: filtrosDetectados.subespecialidad,
        ubicacion: filtrosDetectados.ubicacion,
        publico: filtrosDetectados.publico,
        rutActivo: null
      });
    } catch (errGeneral) {
      console.warn("Usando respaldo de directorio en FonoBot Web:", errGeneral.message);
      const filtrosRespaldo = detectarFiltrosDirectorio(textoUsuario, '', comunasBD, catalogoBD);
      return res.status(200).json({
        respuesta: `${generarRespuestaDirectorioRespaldo(filtrosRespaldo, fonoaudiologosEnriquecidos)}\n\n🔒 _Recuerda: si también deseas consultar tus próximas sesiones u observaciones clínicas, escribe tu *RUT*._`,
        subespecialidad: filtrosRespaldo.subespecialidad,
        ubicacion: filtrosRespaldo.ubicacion,
        publico: filtrosRespaldo.publico,
        rutActivo: null
      });
    }

  } catch (error) {
    console.error("Error en el chatbot:", error);
    res.status(500).json({ error: "No se pudo procesar la consulta clínica." });
  }
});

module.exports = router;

