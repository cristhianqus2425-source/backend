// Comandos de base de datos:
//   npm run db:migrar   crea la base si falta y aplica las migraciones pendientes
//   npm run db:estado   muestra qué migraciones están aplicadas y cuáles faltan
import { pool } from './conexion.js';
import { crearBaseSiFalta, estadoMigraciones, migrar } from './migraciones.js';

const comando = process.argv[2];

try {
  if (comando === 'migrar') {
    await crearBaseSiFalta().catch((err) => console.warn(`No se pudo crear la base (${err.code ?? err.message}); se usa la existente.`));
    const hechas = await migrar();
    console.log(hechas.length ? `Listo: ${hechas.length} migración(es) aplicada(s).` : 'La base ya está al día.');
  } else if (comando === 'estado') {
    for (const m of await estadoMigraciones()) {
      const marca = m.modificada ? '!' : m.aplicada ? '✓' : '·';
      const fecha = m.aplicada_at ? ` ${new Date(m.aplicada_at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ' pendiente';
      console.log(`${marca} ${m.archivo}${fecha}${m.modificada ? '  (cambió después de aplicarse)' : ''}`);
    }
  } else {
    console.log('Uso: node src/db/cli.js <migrar|estado>');
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
