/**
 * La exclusión mutua entre corridas de phoenix.
 *
 * Es un advisory lock de Postgres y NO una fila en una tabla, y la diferencia
 * es la razón de ser de este archivo: un advisory lock lo libera el SERVIDOR
 * cuando se cae la conexión, aunque el proceso haya muerto con `kill -9`, la
 * terminal se haya cerrado o la máquina se haya apagado. Una fila que dice
 * "corriendo" no se entera de nada de eso y queda trabando la base hasta que
 * alguien entra a la db y la borra a mano.
 *
 * El registro de corridas (ver runs.ts) sí es una tabla, pero es observabilidad:
 * cuenta QUIÉN tiene el lock y desde cuándo. Nunca decide si se puede correr.
 */

import { dim, formatAge } from "../ui.ts";
import type { MigrationsTable } from "./table.ts";

/**
 * FNV-1a de 64 bits sobre el nombre de la tabla de control, recortado a 62
 * bits.
 *
 * Que salga del nombre y no sea una constante fija es lo que permite que dos
 * bases distintas —o dos tablas de control distintas en la misma base— no se
 * bloqueen entre sí. Los 62 bits son para que el valor entre siempre positivo
 * en un `bigint`: `pg_locks` guarda la clave partida en dos columnas de 32
 * bits sin signo, y reconstruirla abajo se vuelve un problema de signo si se
 * usan los 64 completos.
 */
export function advisoryKey(table: MigrationsTable): string {
  let hash = 0xcbf29ce484222325n;
  const bytes = new TextEncoder().encode(`phoenix:${table.schema}.${table.table}`);
  for (const byte of bytes) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  // Se pasa como string y se castea en SQL: el driver no tiene por qué saber
  // mandar un BigInt, y un `::bigint` explícito no deja lugar a dudas.
  return (hash & 0x3fffffffffffffffn).toString();
}

export interface LockHolder {
  pid: number;
  applicationName: string | null;
  state: string | null;
  heldFor: string | null;
}

/**
 * Intenta tomar el lock SIN esperar.
 *
 * `pg_try_advisory_lock` y no `pg_advisory_lock`, que es la decisión entera:
 * la versión que espera pone al segundo proceso en la misma cola infinita que
 * queremos eliminar. Acá el segundo se entera al instante de que hay otro
 * corriendo y sale con un mensaje, que es lo que uno quiere leer.
 */
export async function tryAcquire(sql: Bun.SQL, key: string): Promise<boolean> {
  const rows = (await sql.unsafe(`SELECT pg_try_advisory_lock($1::bigint) AS locked`, [key])) as {
    locked: boolean;
  }[];
  return rows[0]?.locked === true;
}

export async function release(sql: Bun.SQL, key: string): Promise<void> {
  await sql.unsafe(`SELECT pg_advisory_unlock($1::bigint)`, [key]);
}

/**
 * Quién tiene el lock, según el propio Postgres.
 *
 * `pg_locks` guarda la clave de 64 bits partida en `classid` (los 32 altos) y
 * `objid` (los 32 bajos), con `objsubid = 1` para la forma de un solo bigint.
 * Se reconstruye para poder filtrar por NUESTRA clave y no listar cualquier
 * advisory lock que haya en la base.
 *
 * Puede devolver null aunque el lock exista: un usuario sin privilegios ve las
 * filas de `pg_stat_activity` de otros usuarios pero con `state` y `query` en
 * NULL. Por eso esto es informativo y nunca condiciona el flujo.
 */
export async function lockHolder(sql: Bun.SQL, key: string): Promise<LockHolder | null> {
  try {
    const rows = (await sql.unsafe(
      `SELECT a.pid,
              a.application_name,
              a.state,
              EXTRACT(EPOCH FROM (now() - a.backend_start))::bigint AS held_for_s
         FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory'
          AND l.objsubid = 1
          AND l.granted
          AND ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint
        LIMIT 1`,
      [key],
    )) as { pid: number; application_name: string | null; state: string | null; held_for_s: unknown }[];

    const row = rows[0];
    if (row == null) return null;
    return {
      pid: row.pid,
      applicationName: row.application_name,
      state: row.state,
      heldFor: formatAge(row.held_for_s == null ? null : Number(row.held_for_s)),
    };
  } catch {
    // Si la vista no se puede leer, se pierde el detalle y nada más.
    return null;
  }
}

/** El mensaje de "hay otra corrida", armado con lo que se haya podido
 *  averiguar. Sin holder ni corrida igual dice algo útil. */
export function busyMessage(holder: LockHolder | null, run: { description: string } | null): string {
  const lines = ["hay otra corrida de phoenix sobre esta base — no se ejecuta nada."];
  lines.push("");

  if (run != null) {
    lines.push(`  ${run.description}`);
  }
  if (holder != null) {
    const who = holder.applicationName ?? "(desconocido)";
    const age = holder.heldFor != null ? ` hace ${holder.heldFor}` : "";
    lines.push(`  conexión: pid ${String(holder.pid)}, ${who}${age}${holder.state != null ? ` [${holder.state}]` : ""}`);
  }
  if (run == null && holder == null) {
    lines.push("  (no se pudo identificar quién la tiene: sin permiso sobre pg_stat_activity)");
  }

  lines.push("");
  lines.push(dim("  Si esa corrida ya no existe, el lock se libera solo al caerse su conexión."));
  lines.push(dim("  No hay nada que borrar a mano."));
  return lines.join("\n");
}
