// Limitador de intentos en memoria (ventana fija deslizante). Una sola instancia por proceso.
// Sin persistencia: al reiniciar se pierden los contadores.

/** @type {Map<string, {count:number, resetAt:number}>} */
const buckets = new Map();

function pruneStale(now) {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/**
 * Registra un intento para `key`. Devuelve si esta permitido y, si no lo esta,
 * cuantos segundos faltan para que la ventana se reinicie.
 * @param {string} key
 * @param {number} limit maximo de intentos por ventana
 * @param {number} windowMs duracion de la ventana en milisegundos
 * @returns {{allowed:boolean, retryAfterSec:number}}
 */
export function hit(key, limit, windowMs) {
  const now = Date.now();
  const max = Math.max(1, Math.trunc(Number(limit) || 1));
  const window = Math.max(1, Math.trunc(Number(windowMs) || 1000));
  const k = String(key);
  let bucket = buckets.get(k);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + window };
    buckets.set(k, bucket);
  }
  if (bucket.count >= max) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  bucket.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

/** Elimina el estado de una clave (p. ej. tras un login correcto). */
export function reset(key) {
  buckets.delete(String(key));
}

/** Purga todas las ventanas ya expiradas. Devuelve cuantas elimino. */
export function sweep() {
  const now = Date.now();
  let removed = 0;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) {
      buckets.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/** Numero de claves activas (introspeccion para pruebas/observabilidad). */
export function size() {
  pruneStale(Date.now());
  return buckets.size;
}
