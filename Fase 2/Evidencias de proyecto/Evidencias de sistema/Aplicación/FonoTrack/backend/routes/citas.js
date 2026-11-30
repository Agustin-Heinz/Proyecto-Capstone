const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const transporter = require('../config/mailer');
const { enviarMensajeWhatsApp, enviarRecordatoriosManana } = require('../config/whatsapp');

// GET PACIENTES NO LOGEADOS (POR RUT)
router.get('/rut/:rut', async (req, res) => {
  try {
    const rutLimpio = req.params.rut.trim();

    // se verifica que el paciente haya guardado una cita previa
    const paciente = await prisma.pacientes.findFirst({
      where: { rut: rutLimpio }
    });

    if (!paciente) {
      return res.status(404).json({ mensaje: "Este Rut no cuenta con datos de citas" });
    }

    // Busqueda de cita agendada pendiente de atención
    const proximaCita = await prisma.citas.findFirst({
      where: {
        id_paciente: paciente.id_paciente,
        AND: [
          {
            OR: [
              { estado_asistencia: { notIn: ['Anulada', 'Asistió', 'Faltó'] } },
              { estado_asistencia: null }
            ]
          },
          {
            OR: [
              { estado_pago: { notIn: ['Cancelado', 'En proceso'] } },
              { estado_pago: null }
            ]
          }
        ]
      },
      orderBy: [
        { fecha: 'asc' },
        { hora_inicio: 'asc' }
      ]
    });

    if (!proximaCita) {
      return res.status(404).json({ mensaje: "No hay citas programadas." });
    }

    // Buscamos los datos del fonoaudiólogo y del servicio en paralelo
    const [fonoaudiologo, servicio] = await Promise.all([
      prisma.fonoaudiologos.findUnique({
        where: { id_fonoaudiologo: proximaCita.id_fonoaudiologo },
        include: { ubicacion: true }
      }),
      prisma.servicios.findUnique({
        where: { id_servicios: proximaCita.id_servicio }
      })
    ]);

    // Se mandan los datos correspondientes al frontend de React
    res.status(200).json({
      id_citas: proximaCita.id_citas,
      fecha: proximaCita.fecha,
      hora_inicio: proximaCita.hora_inicio,
      estado_asistencia: proximaCita.estado_asistencia,
      nombre_fono: fonoaudiologo?.nombre_completo || 'Especialista',
      especialidad_fono: fonoaudiologo?.subespecialidad || 'Fonoaudiología',
      direccion_fono: fonoaudiologo?.id_ubicacion ? 'Ver ubicación en panel' : 'Presencial',
      nombre_servicio: servicio?.nombre_servicio || 'Atención Fonoaudiológica',
      id_fonoaudiologo: proximaCita.id_fonoaudiologo,
      id_servicio: proximaCita.id_servicio
    });

  } catch (error) {
    console.error(" Error al buscar cita con ese RUT:", error);
    res.status(500).json({ mensaje: "Error interno del servidor." });
  }
});

// Función auxiliar para enviar correo y WhatsApp de confirmación cuando la cita queda efectivamente agendada
async function enviarNotificacionesCita(cita, emailOpcional, telefonoOpcional) {
  try {
    const [pacienteInfo, fonoaudiologoInfo, servicioInfo] = await Promise.all([
      prisma.pacientes.findUnique({ where: { id_paciente: cita.id_paciente || 1 } }),
      prisma.fonoaudiologos.findUnique({ where: { id_fonoaudiologo: Number(cita.id_fonoaudiologo) } }),
      prisma.servicios.findUnique({ where: { id_servicios: Number(cita.id_servicio) } })
    ]);

    let usuarioInfo = null;
    if (pacienteInfo && pacienteInfo.id_usuario) {
      usuarioInfo = await prisma.usuarios.findUnique({
        where: { id_usuario: pacienteInfo.id_usuario }
      });
    }

    const soloFecha = cita.fecha instanceof Date
      ? cita.fecha.toISOString().split('T')[0]
      : String(cita.fecha).split('T')[0];

    let horaLimpia = "00:00";
    if (cita.hora_inicio) {
      const iso = cita.hora_inicio instanceof Date ? cita.hora_inicio.toISOString() : String(cita.hora_inicio);
      const match = iso.match(/(\d{2}:\d{2})/);
      if (match) horaLimpia = match[1];
    }

    const destinatarioEmail = emailOpcional || (usuarioInfo && usuarioInfo.email);

    if (destinatarioEmail) {
      const nombrePaciente = pacienteInfo?.nombre_completo || "Paciente";
      const remitente = process.env.EMAIL_USER || 'diegosepulveda6721@gmail.com';
      const opcionesCorreo = {
        from: `"FonoTrack Clínico" <${remitente}>`,
        to: destinatarioEmail,
        subject: "Confirmación de Cita Médica - FonoTrack",
        html: `
          <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #E2E6EF; border-radius: 14px;">
            <h2 style="color: #4F46E5;">¡Hola ${nombrePaciente}!</h2>
            <p>Tu hora ha sido confirmada exitosamente en FonoTrack.</p>
            <ul>
              <li><strong>Fecha:</strong> ${soloFecha}</li>
              <li><strong>Hora:</strong> ${horaLimpia}</li>
            </ul>
            <p>¡Te esperamos!</p>
          </div>
        `
      };

      try {
        await transporter.sendMail(opcionesCorreo);
        console.log("Correo de confirmación enviado exitosamente a:", destinatarioEmail);
      } catch (errorCorreo) {
        console.error("Error enviando el correo:", errorCorreo);
      }
    }

    const telefonoDestino = telefonoOpcional || (pacienteInfo && pacienteInfo.telefono);
    if (telefonoDestino) {
      const nombrePaciente = pacienteInfo?.nombre_completo || "Paciente";
      const nombreEspecialista = fonoaudiologoInfo?.nombre_completo || "Especialista FonoTrack";
      const nombreServicio = servicioInfo?.nombre_servicio || "Atención Fonoaudiológica";

      const mensajeWhatsApp =
        `¡Hola *${nombrePaciente}*!\n\n` +
        `Tu cita en *FonoTrack* ha sido agendada exitosamente. Aquí tienes el recordatorio de tu atención:\n\n` +
        `- *Fecha:* ${soloFecha}\n` +
        `- *Hora:* ${horaLimpia} hrs\n` +
        `- *Especialista:* ${nombreEspecialista}\n` +
        `- *Servicio:* ${nombreServicio}\n\n` +
        `Responde con *1* para CONFIRMAR tu asistencia, con *2* para ANULAR o con *3* para REAGENDAR tu cita.\n` +
        `¡Te esperamos!`;

      await enviarMensajeWhatsApp(telefonoDestino, mensajeWhatsApp);
    }
  } catch (errNotif) {
    console.error("Error enviando notificaciones de cita:", errNotif);
  }
}

// GET CITAS OCUPADAS
router.get('/ocupadas', async (req, res) => {
  try {
    const { fecha, id_fonoaudiologo } = req.query;
    if (!fecha || !id_fonoaudiologo) return res.status(400).json({ mensaje: "Faltan parámetros" });

    const soloFecha = String(fecha).split('T')[0];
    const inicioDia = new Date(`${soloFecha}T00:00:00.000Z`);
    const finDia = new Date(`${soloFecha}T23:59:59.999Z`);

    const citasOcupadas = await prisma.citas.findMany({
      where: {
        id_fonoaudiologo: Number(id_fonoaudiologo),
        fecha: { gte: inicioDia, lte: finDia },
        AND: [
          {
            OR: [
              { estado_asistencia: { not: 'Anulada' } },
              { estado_asistencia: null }
            ]
          },
          {
            OR: [
              { estado_pago: { notIn: ['Cancelado', 'En proceso'] } },
              { estado_pago: null }
            ]
          }
        ]
      },
      select: { hora_inicio: true }
    });

    // Extraemos los 5 caracteres de la hora ("HH:MM") de forma estándar y sin duplicados
    const horasOcupadas = [...new Set(
      citasOcupadas.map(cita => {
        if (!cita.hora_inicio) return null;
        const iso = cita.hora_inicio instanceof Date
          ? cita.hora_inicio.toISOString()
          : String(cita.hora_inicio);
        const match = iso.match(/(\d{2}:\d{2})/);
        return match ? match[1] : null;
      }).filter(Boolean)
    )];

    res.json(horasOcupadas);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al consultar horas ocupadas", detalle: error.message });
  }
});

// POST CITAS
router.post('/', async (req, res) => {
  try {
    const {
      id_paciente,
      id_fonoaudiologo,
      id_servicio,
      fecha,
      hora_inicio,
      duracion_minutos,
      precio,
      email,
      telefono,
      estado_pago,
      pendiente_pago_online
    } = req.body;

    const soloFecha = String(fecha).split('T')[0];
    let horaLimpia = "00:00";
    if (hora_inicio) {
      const coincidencia = String(hora_inicio).match(/\d{2}:\d{2}/);
      if (coincidencia) horaLimpia = coincidencia[0];
    }
    const fechaHoraInicio = new Date(`${soloFecha}T${horaLimpia}:00.000Z`);
    const inicioDia = new Date(`${soloFecha}T00:00:00.000Z`);
    const finDia = new Date(`${soloFecha}T23:59:59.999Z`);

    // Limpiar intentos previos de pago online interrumpidos ("En proceso") en este mismo bloque
    await prisma.citas.deleteMany({
      where: {
        id_fonoaudiologo: Number(id_fonoaudiologo),
        fecha: { gte: inicioDia, lte: finDia },
        estado_pago: 'En proceso'
      }
    });

    // Validación anti-superposición: verificar si el bloque ya está agendado en la BD
    const citasDelDia = await prisma.citas.findMany({
      where: {
        id_fonoaudiologo: Number(id_fonoaudiologo),
        fecha: { gte: inicioDia, lte: finDia },
        AND: [
          {
            OR: [
              { estado_asistencia: { not: 'Anulada' } },
              { estado_asistencia: null }
            ]
          },
          {
            OR: [
              { estado_pago: { notIn: ['Cancelado', 'En proceso'] } },
              { estado_pago: null }
            ]
          }
        ]
      },
      select: { id_citas: true, hora_inicio: true }
    });

    const bloqueOcupado = citasDelDia.some(c => {
      if (!c.hora_inicio) return false;
      const iso = c.hora_inicio instanceof Date ? c.hora_inicio.toISOString() : String(c.hora_inicio);
      const match = iso.match(/(\d{2}:\d{2})/);
      return match && match[1] === horaLimpia;
    });

    if (bloqueOcupado) {
      return res.status(409).json({
        mensaje: "Este bloque horario ya se encuentra ocupado por otro paciente."
      });
    }

    let idPacienteFinal = Number(id_paciente);
    if ((!idPacienteFinal || isNaN(idPacienteFinal)) && email) {
      const usuarioPorEmail = await prisma.usuarios.findUnique({ where: { email } });
      if (usuarioPorEmail) {
        const pacPorUsuario = await prisma.pacientes.findFirst({
          where: { id_usuario: usuarioPorEmail.id_usuario },
          orderBy: { id_paciente: 'desc' }
        });
        if (pacPorUsuario) idPacienteFinal = pacPorUsuario.id_paciente;
      }
    }

    const estadoPagoInicial = estado_pago === 'Pagado'
      ? 'Pagado'
      : pendiente_pago_online
      ? 'En proceso'
      : 'Pendiente';

    const nuevaCita = await prisma.citas.create({
      data: {
        id_paciente: idPacienteFinal || 1,
        id_fonoaudiologo: Number(id_fonoaudiologo),
        id_servicio: Number(id_servicio),
        fecha: new Date(`${soloFecha}T00:00:00.000Z`),
        hora_inicio: fechaHoraInicio,
        duracion_minutos: Number(duracion_minutos),
        precio: Number(precio),
        estado_pago: estadoPagoInicial,
        estado_asistencia: "Pendiente"
      }
    });

    // Solo enviamos confirmación si NO está esperando el pago online en la pasarela.
    // Se ejecuta en segundo plano para no bloquear ni congelar la respuesta del pago/reserva.
    if (!pendiente_pago_online) {
      enviarNotificacionesCita(nuevaCita, email, telefono).catch((err) => {
        console.error("Error en envío asíncrono de notificaciones:", err);
      });
    }

    res.status(201).json(nuevaCita);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al guardar la cita", detalle: error.message });
  }
});

// PUT CITAS: CONFIRMAR O ANULAR
router.put('/:id/estado', async (req, res) => {
  try {
    const idCita = Number(req.params.id);
    const { estado_asistencia } = req.body; // Recibirá 'Confirmada' o 'Anulada'

    // Si el paciente anula, cambiamos el pago a Cancelado para liberar la hora en el directorio
    const estadoPago = estado_asistencia === 'Anulada' ? 'Cancelado' : undefined;

    const citaActualizada = await prisma.citas.update({
      where: { id_citas: idCita },
      data: {
        estado_asistencia: estado_asistencia,
        ...(estadoPago && { estado_pago: estadoPago })
      }
    });

    res.status(200).json(citaActualizada);
  } catch (error) {
    console.error(" Error al actualizar estado de la cita:", error);
    res.status(500).json({ mensaje: "Error al actualizar la cita", detalle: error.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const idBuscado = parseInt(req.params.id);

    const citaActualizada = await prisma.citas.update({
      where: { id_citas: idBuscado },
      data: { estado_pago: 'Pagado' }
    });

    console.log(`Pago actualizado para la cita ID: ${idBuscado}`);
    res.status(200).json(citaActualizada);
  } catch (error) {
    console.error("Error al actualizar pago:", error);
    res.status(500).json({ mensaje: "Error al actualizar la cita", detalle: error.message });
  }
});

// GET CITAS
router.get('/', async (req, res) => {
  try {
    const { id_fonoaudiologo, id_paciente, incluir_anuladas } = req.query;
    const condicion = {
      where: {
        ...(id_fonoaudiologo ? { id_fonoaudiologo: parseInt(id_fonoaudiologo) } : {}),
        ...(id_paciente ? { id_paciente: parseInt(id_paciente) } : {}),
        AND: [
          {
            OR: [
              { estado_pago: { not: 'En proceso' } },
              { estado_pago: null }
            ]
          },
          ...(incluir_anuladas === 'true'
            ? []
            : [
                {
                  OR: [
                    { estado_asistencia: { not: 'Anulada' } },
                    { estado_asistencia: null }
                  ]
                }
              ])
        ]
      }
    };

    const [historialCitas, listaPacientes, listaServicios] = await Promise.all([
      prisma.citas.findMany(condicion),
      prisma.pacientes.findMany({ select: { id_paciente: true, nombre_completo: true } }),
      prisma.servicios.findMany({ select: { id_servicios: true, nombre_servicio: true } })
    ]);

    const mapaPacientes = new Map(listaPacientes.map(p => [p.id_paciente, p.nombre_completo]));
    const mapaServicios = new Map(listaServicios.map(s => [s.id_servicios, s.nombre_servicio]));

    const citasCompletas = historialCitas.map(cita => ({
      ...cita,
      nombre_paciente: mapaPacientes.get(cita.id_paciente) || `Paciente #${cita.id_paciente}`,
      nombre_servicio: mapaServicios.get(cita.id_servicio) || `Servicio #${cita.id_servicio}`
    }));

    res.status(200).json(citasCompletas);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al buscar citas", detalle: error.message });
  }
});

router.put('/:id/pago', async (req, res) => {
  try {
    const idCita = parseInt(req.params.id);
    const citaActualizada = await prisma.citas.update({
      where: { id_citas: idCita },
      data: { estado_pago: 'Pagado' }
    });
    // Enviar correo y WhatsApp en segundo plano para responder de inmediato al usuario
    enviarNotificacionesCita(citaActualizada).catch((err) => {
      console.error("Error en envío asíncrono de notificaciones al pagar:", err);
    });
    res.status(200).json(citaActualizada);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al actualizar pago", detalle: error.message });
  }
});

// DELETE CITAS: Eliminar intento de reserva cuyo pago fue interrumpido
router.delete('/:id', async (req, res) => {
  try {
    const idCita = parseInt(req.params.id, 10);
    if (!idCita || isNaN(idCita)) {
      return res.status(400).json({ mensaje: "ID de cita inválido" });
    }
    const citaExistente = await prisma.citas.findUnique({ where: { id_citas: idCita } });
    if (citaExistente && citaExistente.estado_pago !== 'Pagado') {
      await prisma.citas.delete({ where: { id_citas: idCita } });
    }
    res.status(200).json({ exito: true, mensaje: "Reserva en proceso anulada" });
  } catch (error) {
    res.status(500).json({ mensaje: "Error al anular reserva interrumpida", detalle: error.message });
  }
});

// POST RECORDATORIOS MANUALES: Permite disparar manualmente los recordatorios de mañana
router.post('/recordatorios-manana', async (req, res) => {
  try {
    const resultado = await enviarRecordatoriosManana();
    res.status(200).json(resultado);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al enviar recordatorios", detalle: error.message });
  }
});

module.exports = router;

