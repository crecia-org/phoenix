/**
 * El historial de corridas: qué se iba a correr, quién lo lanzó y cómo terminó.
 *
 * Esto es OBSERVABILIDAD, no un candado. Quien decide si se puede correr es el
 * advisory lock (ver lock.ts); esta tabla solo sabe contar la historia. La
 * distinción no es cosmética: el patrón de "una fila que dice corriendo y todos
 * los demás esperan a que desaparezca" —el DATABASECHANGELOGLOCK de Liquibase—
 * es exactamente cómo una base termina trabada por un proceso que ya no existe,
 * con alguien entrando a mano a borrar la fila. Acá una fila vieja en
 * `running` no bloquea a nadie: se reconcilia y se sigue.
 *
 * Vive en el mismo esquema que la tabla de control (`dbmate` por default), así
 * que queda fuera del diff de psqldef por el `target_schema: public` del repo
 * consumidor — no hay que declararla en schema.sql ni excluirla de nada.
 */

import type { StoredFingerprint } from "../schema/fingerprint.ts";
import type { MigrationsTable } from "./table.ts";

export type RunStatus = "running" | "ok" | "failed" | "abandoned";

export interface RunsTable {
  qualified: string;
}

export function runsTable(target: MigrationsTable): RunsTable {
  // El esquema y el identificador ya vinieron validados por
  // parseMigrationsTable; acá solo se cuelga un nombre fijo al lado.
  return { qualified: `"${target.schema}"."migration_runs"` };
}

export async function ensureRunsTable(sql: Bun.SQL, runs: RunsTable): Promise<void> {
  await sql.unsafe(
    `CREATE TABLE IF NOT EXISTS ${runs.qualified} (
       id            bigserial PRIMARY KEY,
       command       text        NOT NULL,
       versions      jsonb       NOT NULL DEFAULT '[]'::jsonb,
       status        text        NOT NULL,
       started_at    timestamptz NOT NULL DEFAULT now(),
       finished_at   timestamptz,
       duration_ms   double precision,
       error         text,
       client        text        NOT NULL,
       backend_pid   int         NOT NULL,
       backend_start timestamptz NOT NULL
     )`,
  );
  // Se agregan aparte y no en el CREATE para que una base que ya tiene la
  // tabla de una versión anterior las reciba igual.
  await sql.unsafe(`ALTER TABLE ${runs.qualified} ADD COLUMN IF NOT EXISTS schema_hash text`);
  await sql.unsafe(`ALTER TABLE ${runs.qualified} ADD COLUMN IF NOT EXISTS psqldef_version text`);
  await sql.unsafe(
    `CREATE INDEX IF NOT EXISTS migration_runs_started_at_idx ON ${runs.qualified} (started_at DESC)`,
  );
}

/**
 * Abre la fila ANTES de tocar nada, con la lista de lo que se va a aplicar.
 *
 * El INSERT va por fuera de cualquier `BEGIN` a propósito, y es el detalle del
 * que depende todo lo demás: si la fila se escribiera dentro de la transacción
 * de la migración, el ROLLBACK de una migración fallida se llevaría puesto el
 * registro del intento — justo el caso que uno más necesita ver después. Al
 * ir sola, se commitea al instante y sobrevive al fracaso de lo que viene.
 *
 * `backend_start` se guarda junto al pid porque Postgres REUSA pids: sin ella,
 * reconciliar corridas abandonadas confundiría un backend nuevo que heredó el
 * número con el proceso viejo que ya no está.
 */
export async function startRun(
  sql: Bun.SQL,
  runs: RunsTable,
  input: { command: string; versions: string[]; client: string },
): Promise<number> {
  const rows = (await sql.unsafe(
    `INSERT INTO ${runs.qualified} (command, versions, status, client, backend_pid, backend_start)
     SELECT $1, $2::jsonb, 'running', $3, pg_backend_pid(), a.backend_start
       FROM pg_stat_activity a
      WHERE a.pid = pg_backend_pid()
     RETURNING id`,
    [input.command, JSON.stringify(input.versions), input.client],
  )) as { id: number | string }[];

  const id = rows[0]?.id;
  if (id == null) throw new Error("no se pudo registrar la corrida en el historial.");
  return Number(id);
}

/** Cierra la fila. También fuera de transacción: si la migración rollbackeó,
 *  esto tiene que sobrevivir igual para poder contar que falló. */
export async function finishRun(
  sql: Bun.SQL,
  runs: RunsTable,
  id: number,
  status: RunStatus,
  error?: string,
): Promise<void> {
  await sql.unsafe(
    `UPDATE ${runs.qualified}
        SET status = $2,
            finished_at = now(),
            duration_ms = EXTRACT(EPOCH FROM (now() - started_at)) * 1000,
            error = $3
      WHERE id = $1`,
    [id, status, error ?? null],
  );
}

/**
 * Marca como abandonadas las corridas cuyo backend ya no existe.
 *
 * Se llama SOLO con el lock en la mano, así que no hay nadie más escribiendo y
 * cualquier fila en `running` que no tenga backend vivo es, con certeza, un
 * proceso que se murió sin cerrar. Se empareja por (pid, backend_start) para
 * no confundirse con un pid reciclado.
 */
export async function reconcileAbandoned(sql: Bun.SQL, runs: RunsTable): Promise<number> {
  const rows = (await sql.unsafe(
    `UPDATE ${runs.qualified} r
        SET status = 'abandoned',
            finished_at = now(),
            duration_ms = EXTRACT(EPOCH FROM (now() - r.started_at)) * 1000,
            error = COALESCE(r.error, 'el proceso terminó sin cerrar la corrida')
      WHERE r.status = 'running'
        AND NOT EXISTS (
              SELECT 1 FROM pg_stat_activity a
               WHERE a.pid = r.backend_pid
                 AND a.backend_start = r.backend_start
            )
     RETURNING r.id`,
  )) as { id: number | string }[];
  return rows.length;
}

/**
 * La huella guardada por la última corrida que llegó a tomarla.
 *
 * No se pide `status = 'ok'`: una corrida que falló a mitad igual dejó la base
 * en un estado, y ESE es el estado contra el que hay que comparar. Pedir solo
 * las exitosas haría que después de un fallo se reportara como drift lo que en
 * realidad aplicó la corrida anterior.
 */
export async function lastFingerprint(sql: Bun.SQL, runs: RunsTable): Promise<StoredFingerprint | null> {
  const rows = (await sql.unsafe(
    `SELECT id, schema_hash, psqldef_version, started_at
       FROM ${runs.qualified}
      WHERE schema_hash IS NOT NULL
      ORDER BY started_at DESC
      LIMIT 1`,
  )) as Record<string, unknown>[];

  const row = rows[0];
  if (row == null) return null;
  return {
    hash: String(row.schema_hash),
    psqldefVersion: String(row.psqldef_version ?? ""),
    runId: Number(row.id),
    at: new Date(row.started_at as string),
  };
}

export async function recordFingerprint(
  sql: Bun.SQL,
  runs: RunsTable,
  id: number,
  fingerprint: { hash: string; psqldefVersion: string },
): Promise<void> {
  await sql.unsafe(`UPDATE ${runs.qualified} SET schema_hash = $2, psqldef_version = $3 WHERE id = $1`, [
    id,
    fingerprint.hash,
    fingerprint.psqldefVersion,
  ]);
}

export interface RunRow {
  id: number;
  command: string;
  versions: string[];
  status: RunStatus;
  startedAt: Date;
  durationMs: number | null;
  error: string | null;
  client: string;
  backendPid: number;
}

function toRun(row: Record<string, unknown>): RunRow {
  const raw = row.versions;
  const versions = typeof raw === "string" ? (JSON.parse(raw) as string[]) : Array.isArray(raw) ? (raw as string[]) : [];
  return {
    id: Number(row.id),
    command: String(row.command),
    versions,
    status: row.status as RunStatus,
    startedAt: new Date(row.started_at as string),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    error: row.error == null ? null : String(row.error),
    client: String(row.client),
    backendPid: Number(row.backend_pid),
  };
}

/** La corrida que sigue abierta, si hay alguna. Es lo que le da nombre y cara
 *  al "está ocupado" cuando el advisory lock rebota. */
export async function runningRun(sql: Bun.SQL, runs: RunsTable): Promise<RunRow | null> {
  const rows = (await sql.unsafe(
    `SELECT * FROM ${runs.qualified} WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`,
  )) as Record<string, unknown>[];
  return rows[0] == null ? null : toRun(rows[0]);
}

export async function recentRuns(sql: Bun.SQL, runs: RunsTable, limit = 5): Promise<RunRow[]> {
  const rows = (await sql.unsafe(
    `SELECT * FROM ${runs.qualified} ORDER BY started_at DESC LIMIT $1`,
    [limit],
  )) as Record<string, unknown>[];
  return rows.map(toRun);
}

/** Una línea que describe la corrida, para el mensaje de "ocupado". */
export function describeRun(run: RunRow): string {
  // Una corrida abierta sin versiones todavía no llegó a declarar qué va a
  // aplicar (está resolviendo el baseline o chequeando drift). Decir "sin
  // migraciones pendientes" ahí sería afirmar algo que aún no se sabe.
  const what =
    run.versions.length > 0
      ? run.versions.join(", ")
      : run.status === "running"
        ? "todavía decidiendo qué aplicar"
        : "sin migraciones pendientes";
  const age = Math.round((Date.now() - run.startedAt.getTime()) / 1000);
  // El client viene como "phoenix <comando> usuario@host" y el comando ya se
  // nombra acá al lado: se deja solo el usuario@host para no repetirlo.
  const who = run.client.split(" ").at(-1) ?? run.client;
  return `corrida #${String(run.id)}: ${run.command} [${what}], lanzada por ${who} hace ${String(age)}s`;
}
