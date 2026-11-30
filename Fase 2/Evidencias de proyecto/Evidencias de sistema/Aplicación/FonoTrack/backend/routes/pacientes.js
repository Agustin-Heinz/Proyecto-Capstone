const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const prisma = require('../config/prisma');

const RUTA_EXTRA_PACIENTES = path.join(__dirname, '..', 'config', 'pacientes_extra.json');

function leerExtraPacientes() {
  try {
    if (!fs.existsSync(RUTA_EXTRA_PACIENTES)) return {};
    const contenido = fs.readFileSync(RUTA_EXTRA_PACIENTES, 'utf8');
    return JSON.parse(contenido || '{}');
  } catch (err) {
    console.error('Error leyendo pacientes_extra.json:', err.message);
    return {};
  }
}

function guardarExtraPacientes(datos) {
  try {
    fs.writeFileSync(RUTA_EXTRA_PACIENTES, JSON.stringify(datos, null, 2), 'utf8');
  } catch (err) {
    console.error('Error guardando pacientes_extra.json:', err.message);
  }
}

function normalizarPlanesTerapia(extra = {}) {
  const planes = {};
  if (extra.planesTerapia && typeof extra.planesTerapia === 'object') {
    Object.entries(extra.planesTerapia).forEach(([k, v]) => {
      if (v && typeof v === 'object') planes[String(k)] = v;
    });
  }
  if (extra.planTerapia && typeof extra.planTerapia === 'object') {
    const fonoKey = String(extra.planTerapia.id_fonoaudiologo || extra.id_fonoaudiologo || 'default');
    if (!planes[fonoKey]) {
      planes[fonoKey] = extra.planTerapia;
    }
  }
  return planes;
}

function enriquecerPaciente(paciente, emailUsuario, mapaExtra) {
  const extra = mapaExtra[String(paciente.id_paciente)] || {};
  const planesTerapia = normalizarPlanesTerapia(extra);
  const listaPlanes = Object.values(planesTerapia);
  return {
    ...paciente,
    email: emailUsuario || extra.email || null,
    genero: paciente.genero || extra.genero || 'No especificado',
    direccion: extra.direccion || 'No registrada',
    emergencia: extra.emergencia || paciente.nombre_tutor || 'Sin contacto',
    notas: extra.notas || 'Sin observaciones clínicas.',
    id_fonoaudiologo: extra.id_fonoaudiologo || null,
    estadoPago: extra.estadoPago || 'Al día',
    planTerapia: extra.planTerapia || listaPlanes[0] || null,
    planesTerapia,
    tareasCompletadas: extra.tareasCompletadas || {}
  };
}

// CRUD DE PACIENTES

router.post('/', async (req, res) => {
  try {
    const {
      id_usuario,
      id_fonoaudiologo,
      nombre_completo,
      rut,
      telefono,
      fecha_nacimiento,
      email,
      genero,
      direccion,
      emergencia,
      nombre_tutor,
      notas
    } = req.body;

    const rutLimpio = rut ? String(rut).trim() : '';
    const emailLimpio = email ? String(email).trim() : '';

    if (!nombre_completo || !rutLimpio) {
      return res.status(400).json({ mensaje: 'Nombre completo y RUT son obligatorios.' });
    }

    let usuarioIdFinal = parseInt(id_usuario) || 1;

    // Si viene el email del formulario de contacto o del panel, guardamos o recuperamos su correo en usuarios
    if (emailLimpio) {
      let usuarioInvitado = await prisma.usuarios.findUnique({
        where: { email: emailLimpio }
      });

      if (!usuarioInvitado) {
        usuarioInvitado = await prisma.usuarios.create({
          data: {
            email: emailLimpio,
            contrasena: `invitado-${Date.now()}`,
            rol: 'paciente'
          }
        });
      }
      usuarioIdFinal = usuarioInvitado.id_usuario;
    }

    const fechaNacValida = (fecha_nacimiento && !isNaN(new Date(fecha_nacimiento).getTime()))
      ? new Date(fecha_nacimiento)
      : null;

    const tutorFinal = emergencia || nombre_tutor || null;

    const pacienteExistente = rutLimpio
      ? await prisma.pacientes.findUnique({ where: { rut: rutLimpio } })
      : null;

    let pacienteGuardado;

    if (pacienteExistente) {
      pacienteGuardado = await prisma.pacientes.update({
        where: { id_paciente: pacienteExistente.id_paciente },
        data: {
          ...(nombre_completo && { nombre_completo }),
          ...(telefono !== undefined && { telefono: telefono || null }),
          ...(fechaNacValida && { fecha_nacimiento: fechaNacValida }),
          ...(genero && { genero }),
          ...(tutorFinal && { nombre_tutor: tutorFinal }),
          ...(emailLimpio && { id_usuario: usuarioIdFinal })
        }
      });
    } else {
      pacienteGuardado = await prisma.pacientes.create({
        data: {
          id_usuario: usuarioIdFinal,
          nombre_completo: nombre_completo,
          rut: rutLimpio,
          telefono: telefono || null,
          fecha_nacimiento: fechaNacValida,
          genero: genero || null,
          nombre_tutor: tutorFinal
        }
      });
    }

    const mapaExtra = leerExtraPacientes();
    const idKey = String(pacienteGuardado.id_paciente);
    const extraPrevio = mapaExtra[idKey] || {};
    mapaExtra[idKey] = {
      ...extraPrevio,
      ...(direccion !== undefined ? { direccion } : {}),
      ...(emergencia !== undefined ? { emergencia } : {}),
      ...(notas !== undefined ? { notas } : {}),
      ...(genero !== undefined ? { genero } : {}),
      ...(emailLimpio ? { email: emailLimpio } : {}),
      ...(id_fonoaudiologo ? { id_fonoaudiologo: Number(id_fonoaudiologo) } : {})
    };
    guardarExtraPacientes(mapaExtra);

    res.status(pacienteExistente ? 200 : 201).json(
      enriquecerPaciente(pacienteGuardado, emailLimpio || extraPrevio.email, mapaExtra)
    );
  } catch (error) {
    console.error("Error al crear el paciente:", error);
    res.status(500).json({ mensaje: "Error al crear el paciente", detalle: error.message });
  }
});

router.get('/', async (req, res) => {
  try {
    const [todosLosPacientes, todosUsuarios] = await Promise.all([
      prisma.pacientes.findMany(),
      prisma.usuarios.findMany({
        select: { id_usuario: true, email: true }
      })
    ]);
    const mapaExtra = leerExtraPacientes();
    const mapaUsuarios = new Map(todosUsuarios.map(u => [u.id_usuario, u.email]));

    const pacientesConCorreo = todosLosPacientes.map(p =>
      enriquecerPaciente(p, mapaUsuarios.get(p.id_usuario) || null, mapaExtra)
    );

    res.status(200).json(pacientesConCorreo);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al buscar pacientes", detalle: error.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const idBuscado = parseInt(req.params.id);
    const paciente = await prisma.pacientes.findUnique({
      where: { id_paciente: idBuscado }
    });
    if (!paciente) return res.status(404).json({ mensaje: "Paciente no encontrado" });

    let emailUsuario = null;
    if (paciente.id_usuario) {
      const usuario = await prisma.usuarios.findUnique({
        where: { id_usuario: paciente.id_usuario }
      });
      emailUsuario = usuario?.email || null;
    }

    const mapaExtra = leerExtraPacientes();
    res.status(200).json(enriquecerPaciente(paciente, emailUsuario, mapaExtra));
  } catch (error) {
    res.status(500).json({ mensaje: "Error al buscar el paciente", detalle: error.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const idBuscado = parseInt(req.params.id);
    const {
      nombre_completo,
      rut,
      telefono,
      fecha_nacimiento,
      genero,
      email,
      direccion,
      emergencia,
      nombre_tutor,
      notas,
      estadoPago
    } = req.body;

    const fechaNacValida = (fecha_nacimiento && !isNaN(new Date(fecha_nacimiento).getTime()))
      ? new Date(fecha_nacimiento)
      : undefined;

    const tutorFinal = emergencia !== undefined ? emergencia : nombre_tutor;

    const pacienteActualizado = await prisma.pacientes.update({
      where: { id_paciente: idBuscado },
      data: {
        ...(nombre_completo !== undefined && { nombre_completo }),
        ...(rut !== undefined && { rut: String(rut).trim() }),
        ...(telefono !== undefined && { telefono: telefono || null }),
        ...(fechaNacValida !== undefined && { fecha_nacimiento: fechaNacValida }),
        ...(genero !== undefined && { genero: genero || null }),
        ...(tutorFinal !== undefined && { nombre_tutor: tutorFinal || null })
      }
    });

    const mapaExtra = leerExtraPacientes();
    const idKey = String(idBuscado);
    const extraPrevio = mapaExtra[idKey] || {};
    mapaExtra[idKey] = {
      ...extraPrevio,
      ...(direccion !== undefined ? { direccion } : {}),
      ...(emergencia !== undefined ? { emergencia } : {}),
      ...(notas !== undefined ? { notas } : {}),
      ...(genero !== undefined ? { genero } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(estadoPago !== undefined ? { estadoPago } : {})
    };
    guardarExtraPacientes(mapaExtra);

    let emailUsuario = email || extraPrevio.email || null;
    if (!emailUsuario && pacienteActualizado.id_usuario) {
      const u = await prisma.usuarios.findUnique({ where: { id_usuario: pacienteActualizado.id_usuario } });
      emailUsuario = u?.email || null;
    }

    res.status(200).json(enriquecerPaciente(pacienteActualizado, emailUsuario, mapaExtra));
  } catch (error) {
    console.error("Error al actualizar paciente:", error);
    res.status(500).json({ mensaje: "Error al actualizar", detalle: error.message });
  }
});

// Actualizar o crear el plan terapéutico de seguimiento de un paciente (sin alterar esquema SQL)
router.put('/:id/terapia', async (req, res) => {
  try {
    const idBuscado = parseInt(req.params.id, 10);
    if (!idBuscado || isNaN(idBuscado)) {
      return res.status(400).json({ mensaje: 'ID de paciente inválido' });
    }

    const {
      estado,
      objetivo,
      totalSesiones,
      frecuencia,
      proximaRecomendacion,
      id_fonoaudiologo,
      id_servicio
    } = req.body || {};

    const estadosValidos = ['En evaluación', 'En curso', 'Pausado', 'Alta clínica', 'Atención puntual'];
    const estadoFinal = estadosValidos.includes(estado) ? estado : 'En curso';
    const totalNum = parseInt(totalSesiones, 10);
    const totalFinal = !isNaN(totalNum) && totalNum >= 1 && totalNum <= 100 ? totalNum : 8;

    const mapaExtra = leerExtraPacientes();
    const idKey = String(idBuscado);
    const extraPrevio = mapaExtra[idKey] || {};
    const planesPrevios = normalizarPlanesTerapia(extraPrevio);
    const fonoIdFinal = id_fonoaudiologo
      ? Number(id_fonoaudiologo)
      : (extraPrevio.planTerapia?.id_fonoaudiologo || extraPrevio.id_fonoaudiologo || null);
    const claveFono = String(fonoIdFinal || 'default');

    // Si el especialista marca "Atención puntual", removemos el plan de seguimiento continuo para este especialista
    if (estadoFinal === 'Atención puntual') {
      const nuevosPlanesTerapia = { ...planesPrevios };
      delete nuevosPlanesTerapia[claveFono];
      const listaRestante = Object.values(nuevosPlanesTerapia);

      mapaExtra[idKey] = {
        ...extraPrevio,
        planTerapia: listaRestante[0] || null,
        planesTerapia: nuevosPlanesTerapia
      };
      guardarExtraPacientes(mapaExtra);

      return res.status(200).json({ exito: true, planTerapia: null, planesTerapia: nuevosPlanesTerapia });
    }

    const planPrevio = planesPrevios[claveFono] || {};

    const nuevoPlan = {
      estado: estadoFinal,
      objetivo: String(objetivo || '').trim(),
      totalSesiones: totalFinal,
      frecuencia: String(frecuencia || '1 vez por semana').trim(),
      proximaRecomendacion: String(proximaRecomendacion || '').trim(),
      id_fonoaudiologo: fonoIdFinal,
      id_servicio: id_servicio ? Number(id_servicio) : (planPrevio.id_servicio || null),
      actualizadoEn: new Date().toISOString()
    };

    const nuevosPlanesTerapia = {
      ...planesPrevios,
      [claveFono]: nuevoPlan
    };

    mapaExtra[idKey] = {
      ...extraPrevio,
      planTerapia: nuevoPlan,
      planesTerapia: nuevosPlanesTerapia
    };
    guardarExtraPacientes(mapaExtra);

    res.status(200).json({ exito: true, planTerapia: nuevoPlan, planesTerapia: nuevosPlanesTerapia });
  } catch (error) {
    console.error('Error al guardar plan terapéutico:', error);
    res.status(500).json({ mensaje: 'Error al guardar el plan terapéutico', detalle: error.message });
  }
});

// Marcar o desmarcar tareas para el hogar como realizadas por el paciente
router.put('/:id/tareas-hogar', async (req, res) => {
  try {
    const idBuscado = parseInt(req.params.id, 10);
    const { id_ficha, completada } = req.body || {};
    if (!idBuscado || isNaN(idBuscado) || !id_ficha) {
      return res.status(400).json({ mensaje: 'Datos inválidos para actualizar tarea' });
    }

    const mapaExtra = leerExtraPacientes();
    const idKey = String(idBuscado);
    const extraPrevio = mapaExtra[idKey] || {};
    const tareasPrevias = extraPrevio.tareasCompletadas || {};

    const nuevasTareas = {
      ...tareasPrevias,
      [String(id_ficha)]: {
        completada: Boolean(completada),
        fecha: new Date().toISOString()
      }
    };

    mapaExtra[idKey] = {
      ...extraPrevio,
      tareasCompletadas: nuevasTareas
    };
    guardarExtraPacientes(mapaExtra);

    res.status(200).json({ exito: true, tareasCompletadas: nuevasTareas });
  } catch (error) {
    console.error('Error al actualizar estado de tarea del hogar:', error);
    res.status(500).json({ mensaje: 'Error al actualizar tarea', detalle: error.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const idBuscado = parseInt(req.params.id);
    await prisma.pacientes.delete({
      where: { id_paciente: idBuscado }
    });
    res.status(200).json({ mensaje: "Paciente eliminado correctamente" });
  } catch (error) {
    res.status(500).json({ mensaje: "Error al eliminar", detalle: error.message });
  }
});

module.exports = router;

