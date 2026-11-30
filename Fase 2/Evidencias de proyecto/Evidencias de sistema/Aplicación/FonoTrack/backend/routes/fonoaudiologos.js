const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const upload = require('../config/upload');

function calcularDvModulo11(cuerpoNum) {
  let suma = 0;
  let multiplo = 2;
  const digitos = String(cuerpoNum).replace(/\D/g, '');
  for (let i = digitos.length - 1; i >= 0; i--) {
    suma += parseInt(digitos.charAt(i), 10) * multiplo;
    multiplo = multiplo < 7 ? multiplo + 1 : 2;
  }
  const resto = 11 - (suma % 11);
  if (resto === 11) return '0';
  if (resto === 10) return 'K';
  return String(resto);
}

function formatearRutChileno(rutRaw) {
  if (!rutRaw) return '';
  const limpio = String(rutRaw).replace(/[^0-9kK]/g, '').toUpperCase();
  if (limpio.length < 2) return limpio;
  const cuerpo = limpio.slice(0, -1);
  const dv = limpio.slice(-1);
  const cuerpoConPuntos = cuerpo.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${cuerpoConPuntos}-${dv}`;
}

const UBICACIONES_POR_DEFECTO = {
  1: { id_ubicacion: 22, comuna: 'Providencia' },
  2: { id_ubicacion: 22, comuna: 'Providencia' },
  3: { id_ubicacion: 13, comuna: 'Las Condes' },
  4: { id_ubicacion: 19, comuna: 'Ñuñoa' }
};

async function corregirRutLegacySiCorresponde(prof) {
  if (!prof) return prof;
  if (prof.rut && String(prof.rut).startsWith('PD-')) {
    const sufijo = String(prof.rut).replace(/\D/g, '').slice(-6).padStart(6, '0');
    const cuerpo = `17${sufijo}`;
    const dv = calcularDvModulo11(cuerpo);
    const rutCorregido = formatearRutChileno(`${cuerpo}${dv}`);
    try {
      await prisma.fonoaudiologos.update({
        where: { id_fonoaudiologo: prof.id_fonoaudiologo },
        data: { rut: rutCorregido }
      });
      prof.rut = rutCorregido;
    } catch (e) {
      prof.rut = rutCorregido;
    }
  }

  if (!prof.id_ubicacion) {
    const ubDefecto = UBICACIONES_POR_DEFECTO[prof.id_fonoaudiologo] || { id_ubicacion: 22, comuna: 'Providencia' };
    try {
      await prisma.fonoaudiologos.update({
        where: { id_fonoaudiologo: prof.id_fonoaudiologo },
        data: { id_ubicacion: ubDefecto.id_ubicacion }
      });
    } catch (e) {}
    prof.id_ubicacion = ubDefecto.id_ubicacion;
    prof.ubicacion = ubDefecto;
  }

  return prof;
}

// DIRECTORIO Y PERFIL DE FONOAUDIÓLOGOS

router.get('/', async (req, res) => {
  try {
    const incluirDisponibilidad = req.query.incluir_disponibilidad === 'true';

    const [listaProfesionales, todosServicios, todosUsuarios, todasResenas, todaDisponibilidad] = await Promise.all([
      prisma.fonoaudiologos.findMany({
        include: {
          ubicacion: true
        }
      }),
      prisma.servicios.findMany(),
      prisma.usuarios.findMany({
        select: { id_usuario: true, email: true }
      }),
      prisma.resenas.findMany({
        select: { id_fonoaudiologo: true, calificacion: true }
      }),
      incluirDisponibilidad ? prisma.disponibilidad.findMany() : Promise.resolve([])
    ]);

    const pendientesCorreccion = listaProfesionales.filter(
      p => (p.rut && String(p.rut).startsWith('PD-')) || !p.id_ubicacion
    );
    if (pendientesCorreccion.length > 0) {
      await Promise.all(pendientesCorreccion.map(p => corregirRutLegacySiCorresponde(p)));
    }

    const mapaUsuarios = new Map(todosUsuarios.map(u => [u.id_usuario, u.email]));
    const mapaServicios = new Map();
    for (const s of todosServicios) {
      if (!mapaServicios.has(s.id_fonoaudiologo)) mapaServicios.set(s.id_fonoaudiologo, []);
      mapaServicios.get(s.id_fonoaudiologo).push(s);
    }

    const mapaResenas = new Map();
    for (const r of todasResenas) {
      const actual = mapaResenas.get(r.id_fonoaudiologo) || { suma: 0, cantidad: 0 };
      actual.suma += Number(r.calificacion) || 0;
      actual.cantidad += 1;
      mapaResenas.set(r.id_fonoaudiologo, actual);
    }

    const mapaDisponibilidad = new Map();
    if (incluirDisponibilidad) {
      for (const d of todaDisponibilidad) {
        if (!mapaDisponibilidad.has(d.id_fonoaudiologo)) mapaDisponibilidad.set(d.id_fonoaudiologo, []);
        mapaDisponibilidad.get(d.id_fonoaudiologo).push(d);
      }
    }

    const directorioCompleto = listaProfesionales.map(prof => {
      const statsResenas = mapaResenas.get(prof.id_fonoaudiologo);
      const cantidadResenas = statsResenas ? statsResenas.cantidad : 0;
      const ratingPromedio = cantidadResenas > 0 ? statsResenas.suma / cantidadResenas : 5.0;

      return {
        ...prof,
        email: mapaUsuarios.get(prof.id_usuario) || null,
        servicios: mapaServicios.get(prof.id_fonoaudiologo) || [],
        rating: ratingPromedio,
        cantidad_resenas: cantidadResenas,
        ...(incluirDisponibilidad ? { disponibilidad: mapaDisponibilidad.get(prof.id_fonoaudiologo) || [] } : {})
      };
    });

    res.status(200).json(directorioCompleto);
  } catch (error) {
    res.status(500).json({ mensaje: "Error al cargar el directorio", detalle: error.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const idFono = parseInt(req.params.id);
    if (!idFono || isNaN(idFono)) {
      return res.status(400).json({ error: "ID de profesional inválido" });
    }

    const [perfil, servicios] = await Promise.all([
      prisma.fonoaudiologos.findUnique({
        where: { id_fonoaudiologo: idFono },
        include: { ubicacion: true }
      }),
      prisma.servicios.findMany({
        where: { id_fonoaudiologo: idFono }
      })
    ]);

    if (!perfil) {
      return res.status(404).json({ error: "Profesional no encontrado" });
    }

    const [usuario] = await Promise.all([
      perfil.id_usuario
        ? prisma.usuarios.findUnique({
            where: { id_usuario: perfil.id_usuario },
            select: { email: true }
          })
        : Promise.resolve(null),
      corregirRutLegacySiCorresponde(perfil)
    ]);

    res.status(200).json({
      ...perfil,
      email: usuario?.email || null,
      servicios
    });
  } catch (error) {
    res.status(500).json({ error: "Error al cargar el perfil individual", detalle: error.message });
  }
});

// ACTUALIZADO: Ahora también recibe y guarda publico_objetivo ('Infantil', 'Adultos' o 'Ambos'), rut y permite eliminar foto
router.put('/:id', upload.single('foto_archivo'), async (req, res) => {
  try {
    const idFono = parseInt(req.params.id);
    const { nombre_completo, rut, subespecialidad, publico_objetivo, acerca_de_mi, id_ubicacion, foto_perfil, telefono, eliminar_foto } = req.body;

    let rutaImagen = foto_perfil;
    if (req.file) {
      rutaImagen = `http://localhost:3000/uploads/${req.file.filename}`;
    } else if (eliminar_foto === 'true' || foto_perfil === '') {
      rutaImagen = null;
    }

    const datosActualizar = {
      nombre_completo,
      subespecialidad,
      publico_objetivo: publico_objetivo || 'Ambos',
      acerca_de_mi,
      foto_perfil: rutaImagen,
      telefono
    };

    if (id_ubicacion !== undefined && id_ubicacion !== '' && !isNaN(parseInt(id_ubicacion))) {
      datosActualizar.id_ubicacion = parseInt(id_ubicacion);
    }

    if (rut && String(rut).trim()) {
      datosActualizar.rut = formatearRutChileno(rut.trim());
    }

    const perfilActualizado = await prisma.fonoaudiologos.update({
      where: { id_fonoaudiologo: idFono },
      data: datosActualizar
    });

    res.status(200).json(perfilActualizado);
  } catch (error) {
    console.error("Error al actualizar perfil:", error);
    res.status(500).json({ mensaje: "Error al actualizar", detalle: error.message });
  }
});

// ELIMINAR FOTO DE PERFIL DEL FONOAUDIÓLOGO
router.delete('/:id/foto', async (req, res) => {
  try {
    const idFono = parseInt(req.params.id);
    const perfilActualizado = await prisma.fonoaudiologos.update({
      where: { id_fonoaudiologo: idFono },
      data: { foto_perfil: null }
    });
    res.status(200).json(perfilActualizado);
  } catch (error) {
    console.error("Error al eliminar foto de perfil:", error);
    res.status(500).json({ mensaje: "Error al eliminar la foto de perfil", detalle: error.message });
  }
});

module.exports = router;

