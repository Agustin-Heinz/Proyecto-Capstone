const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');

function horaAMinutos(hhmm) {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  if (isNaN(h) || isNaN(m)) return null;
  return (h * 60) + m;
}

async function verificarChoqueHorario({ idFonoaudiologo, dia, inicio, fin, idExcluir = null }) {
  const nuevoInicioMin = horaAMinutos(inicio);
  const nuevoFinMin = horaAMinutos(fin);
  if (nuevoInicioMin === null || nuevoFinMin === null) return null;

  const bloquesMismoDia = await prisma.disponibilidad.findMany({
    where: {
      id_fonoaudiologo: parseInt(idFonoaudiologo),
      dia_semana: dia,
      ...(idExcluir ? { id_disponibilidad: { not: parseInt(idExcluir) } } : {})
    }
  });

  for (const bloque of bloquesMismoDia) {
    const bInicio = bloque.hora_inicio ? bloque.hora_inicio.toISOString().substring(11, 16) : '';
    const bFin = bloque.hora_fin ? bloque.hora_fin.toISOString().substring(11, 16) : '';
    const bInicioMin = horaAMinutos(bInicio);
    const bFinMin = horaAMinutos(bFin);
    if (bInicioMin === null || bFinMin === null) continue;

    if (nuevoInicioMin < bFinMin && nuevoFinMin > bInicioMin) {
      const serv = await prisma.servicios.findUnique({ where: { id_servicios: bloque.id_servicio } });
      return {
        bloque,
        bInicio,
        bFin,
        nombreServicio: serv?.nombre_servicio || 'otro servicio'
      };
    }
  }
  return null;
}

// CRUD DE DISPONIBILIDAD

router.get('/', async (req, res) => {
  try {
    const { id_fonoaudiologo, id_servicio } = req.query;
    if (!id_fonoaudiologo || id_fonoaudiologo === 'undefined' || id_fonoaudiologo === 'null') {
      return res.status(400).json({ error: "ID faltante" });
    }
    const filtro = { id_fonoaudiologo: parseInt(id_fonoaudiologo) };
    if (id_servicio) filtro.id_servicio = parseInt(id_servicio);

    const horarios = await prisma.disponibilidad.findMany({
      where: filtro
    });
    res.status(200).json(horarios);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const { id_fonoaudiologo, id_servicio, dia, inicio, fin } = req.body;
    if (!id_fonoaudiologo || isNaN(id_fonoaudiologo)) return res.status(400).json({ error: "ID de fonoaudiólogo inválido" });
    if (!id_servicio || isNaN(id_servicio)) return res.status(400).json({ error: "ID de servicio inválido" });

    const choque = await verificarChoqueHorario({ idFonoaudiologo: id_fonoaudiologo, dia, inicio, fin });
    if (choque) {
      return res.status(400).json({
        mensaje: `Choque de horario: ya tienes asignado de ${choque.bInicio} a ${choque.bFin} el día ${dia} en "${choque.nombreServicio}".`
      });
    }

    const horaInicio = new Date(`1970-01-01T${inicio}:00.000Z`);
    const horaFin = new Date(`1970-01-01T${fin}:00.000Z`);

    const nuevaDisponibilidad = await prisma.disponibilidad.create({
      data: {
        id_fonoaudiologo: parseInt(id_fonoaudiologo),
        id_servicio: parseInt(id_servicio),
        dia_semana: dia,
        hora_inicio: horaInicio,
        hora_fin: horaFin
      }
    });
    res.status(201).json(nuevaDisponibilidad);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al crear disponibilidad", detalle: error.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const idDisp = parseInt(req.params.id);
    const { dia, inicio, fin } = req.body;

    const existente = await prisma.disponibilidad.findUnique({ where: { id_disponibilidad: idDisp } });
    if (!existente) {
      return res.status(404).json({ mensaje: "Horario no encontrado" });
    }

    const choque = await verificarChoqueHorario({
      idFonoaudiologo: existente.id_fonoaudiologo,
      dia,
      inicio,
      fin,
      idExcluir: idDisp
    });
    if (choque) {
      return res.status(400).json({
        mensaje: `Choque de horario: ya tienes asignado de ${choque.bInicio} a ${choque.bFin} el día ${dia} en "${choque.nombreServicio}".`
      });
    }

    const horaInicio = new Date(`1970-01-01T${inicio}:00.000Z`);
    const horaFin = new Date(`1970-01-01T${fin}:00.000Z`);

    const actualizado = await prisma.disponibilidad.update({
      where: { id_disponibilidad: idDisp },
      data: { dia_semana: dia, hora_inicio: horaInicio, hora_fin: horaFin }
    });
    res.status(200).json(actualizado);
  } catch (error) {
    res.status(500).json({ mensaje: "Error", detalle: error.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const idDisp = parseInt(req.params.id);
    await prisma.disponibilidad.delete({ where: { id_disponibilidad: idDisp } });
    res.status(200).json({ mensaje: "Ok" });
  } catch (error) {
    res.status(500).json({ mensaje: "Error", detalle: error.message });
  }
});

module.exports = router;

