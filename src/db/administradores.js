// Datos mínimos para poder entrar al panel.
import { cifrarPassword, esHash } from '../seguridad.js';

/** Cifra las contraseñas que aún estén en texto plano y crea el primer super admin si no hay ninguno */
export async function prepararAdministradores(pool, { email = process.env.ADMIN_EMAIL, password = process.env.ADMIN_PASSWORD } = {}) {
  const [filas] = await pool.query('SELECT id, password FROM admin_user');
  const planas = filas.filter((f) => !esHash(f.password));
  for (const f of planas) {
    await pool.query('UPDATE admin_user SET password = ? WHERE id = ?', [cifrarPassword(f.password), f.id]);
  }
  if (planas.length) console.log(`Contraseñas cifradas: ${planas.length}`);

  if (filas.length) return;
  if (email && password) {
    await pool.query("INSERT INTO admin_user (email, password, name, role) VALUES (?, ?, 'Administrador', 'super_admin')", [email, cifrarPassword(password)]);
    console.log(`Primer super admin creado: ${email}`);
  } else {
    console.warn('No hay administradores. Define ADMIN_EMAIL y ADMIN_PASSWORD para crear el primero.');
  }
}
