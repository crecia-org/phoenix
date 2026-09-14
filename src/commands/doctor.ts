import type { ResolvedConfig } from "../config.ts";
import { advisoryKey, lockHolder } from "../migrations/lock.ts";
import { withReader } from "../migrations/runner.ts";
import { describeRun, recentRuns, runsTable } from "../migrations/runs.ts";
import { parseMigrationsTable } from "../migrations/table.ts";
import { bold, dim, formatAge, green, info, ok, red, yellow } from "../ui.ts";

/**
 * Qué está trabando la base, ahora mismo.
 *
 * Existe porque la alternativa era entrar a psql a hacer arqueología con
 * `pg_locks` cuando algo se colgaba. Lo único que de verdad hace falta saber en
 * ese momento es cuál es la sesión RAÍZ: en una cola de bloqueos, matar al pid
 * equivocado no destraba nada, y encontrar la raíz a ojo entre veinte filas es
 * justamente lo tedioso.
 *
 * Es de solo lectura y no toma el lock: se puede correr —y es cuando más se
 * quiere correr— con un `migrate` en curso. Y NUNCA mata nada: imprime el
 * `pg_terminate_backend` que haría falta, pero apretar el gatillo sobre una
 * sesión ajena es una decisión de quien está mirando, no del CLI.
 */

interface Session {
  pid: number;
  state: string | null;
  applicationName: string | null;
  query: string;
  blockedBy: number[];
  stateAge: string | null;
  xactAge: string | null;
  waitEvent: string | null;
}

/** `pg_blocking_pids` devuelve un int[]; se pide como texto (`{123,456}`) para
 *  no depender de cómo el driver mapee los arrays de Postgres. */
function parsePidArray(value: unknown): number[] {
  const text = String(value ?? "{}");
  const inner = text.slice(1, -1).trim();
  if (inner === "") return [];
  return inner.split(",").map((n) => Number(n.trim())).filter((n) => Number.isFinite(n));
}

function oneLine(query: string, max = 90): string {
  const flat = query.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

async function sessions(sql: Bun.SQL): Promise<Session[]> {
  const rows = (await sql.unsafe(
    `SELECT a.pid,
            a.state,
            a.application_name,
            COALESCE(a.query, '') AS query,
            pg_blocking_pids(a.pid)::text AS blocked_by,
            EXTRACT(EPOCH FROM (now() - a.state_change))::bigint AS state_age_s,
            EXTRACT(EPOCH FROM (now() - a.xact_start))::bigint AS xact_age_s,
            NULLIF(concat_ws(':', a.wait_event_type, a.wait_event), '') AS wait_event
       FROM pg_stat_activity a
      WHERE a.datname = current_database()
        AND a.pid <> pg_backend_pid()
        AND a.backend_type = 'client backend'
      ORDER BY a.pid`,
  )) as Record<string, unknown>[];

  return rows.map((row) => ({
    pid: Number(row.pid),
    state: row.state == null ? null : String(row.state),
    applicationName: row.application_name == null ? null : String(row.application_name),
    query: String(row.query ?? ""),
    blockedBy: parsePidArray(row.blocked_by),
    stateAge: formatAge(row.state_age_s == null ? null : Number(row.state_age_s)),
    xactAge: formatAge(row.xact_age_s == null ? null : Number(row.xact_age_s)),
    waitEvent: row.wait_event == null ? null : String(row.wait_event),
  }));
}

function describeSession(s: Session): string {
  const who = s.applicationName == null || s.applicationName === "" ? "(sin application_name)" : s.applicationName;
  const parts = [who];
  if (s.state != null) parts.push(s.state);
  if (s.stateAge != null) parts.push(`hace ${s.stateAge}`);
  return parts.join(", ");
}

export async function doctorCommand(config: ResolvedConfig): Promise<number> {
  const table = parseMigrationsTable(config.migrationsTable);

  return withReader({ migrationsDir: config.migrationsDir, table, command: "doctor" }, async (ctx) => {
    let problems = 0;

    // --- corridas de phoenix abiertas -------------------------------------
    try {
      const open = (await recentRuns(ctx.sql, runsTable(table), 20)).filter((run) => run.status === "running");
      if (open.length > 0) {
        info(bold("corridas de phoenix abiertas:"));
        for (const run of open) info(`  ${describeRun(run)}`);
        info("");
      }
    } catch {
      // Sin tabla de historial todavía. No es un problema que reportar.
    }

    // --- el lock de migraciones -------------------------------------------
    const holder = await lockHolder(ctx.sql, advisoryKey(table));
    if (holder != null) {
      info(bold("lock de migraciones:"));
      const age = holder.heldFor != null ? ` hace ${holder.heldFor}` : "";
      info(`  tomado por pid ${String(holder.pid)}, ${holder.applicationName ?? "(desconocido)"}${age}`);
      info(dim("  Es lo esperable si hay un migrate corriendo. Se libera solo al cerrarse su conexión."));
      info("");
    }

    // --- quién bloquea a quién --------------------------------------------
    const all = await sessions(ctx.sql);
    const blocked = all.filter((s) => s.blockedBy.length > 0);

    if (blocked.length > 0) {
      problems++;
      const byPid = new Map(all.map((s) => [s.pid, s]));
      const blockedPids = new Set(blocked.map((s) => s.pid));
      // Raíz = alguien que bloquea a otros pero que no está bloqueado él mismo.
      // Es el único pid que sirve de algo matar.
      const roots = [...new Set(blocked.flatMap((s) => s.blockedBy))].filter((pid) => !blockedPids.has(pid));

      info(bold("quién bloquea a quién:"));
      for (const s of blocked) {
        info(`  pid ${String(s.pid)}  ${yellow("← bloqueado por")} ${s.blockedBy.join(", ")}`);
        info(`          ${dim(describeSession(s))}`);
        if (s.query !== "") info(`          ${dim(oneLine(s.query))}`);
      }
      info("");
      for (const pid of roots) {
        const s = byPid.get(pid);
        info(`  ${red("RAÍZ")} pid ${String(pid)}  ${s == null ? "(fuera de esta base)" : describeSession(s)}`);
        if (s?.xactAge != null) info(`          ${dim(`transacción abierta hace ${s.xactAge}`)}`);
        if (s != null && s.query !== "") info(`          ${dim(oneLine(s.query))}`);
      }
      info("");
      info("Para destrabar hay que terminar la RAÍZ, no a los bloqueados:");
      for (const pid of roots) info(`  ${bold(`SELECT pg_terminate_backend(${String(pid)});`)}`);
      info(dim("  (se imprime, no se ejecuta: matar una sesión ajena es decisión tuya)"));
      info("");
    }

    // --- transacciones abiertas sin hacer nada ------------------------------
    const idle = all.filter((s) => s.state != null && s.state.startsWith("idle in transaction"));
    if (idle.length > 0) {
      problems++;
      info(bold("sesiones idle in transaction:"));
      for (const s of idle) {
        info(`  pid ${String(s.pid)}  ${describeSession(s)}`);
        if (s.xactAge != null) info(`          ${dim(`reteniendo locks hace ${s.xactAge}`)}`);
      }
      info(dim("  Es el estado del proceso que murió sin cerrar. PHOENIX_IDLE_TX_TIMEOUT las corta solas."));
      info("");
    }

    if (problems === 0) {
      ok(`${green("sin bloqueos")} — ${String(all.length)} sesión(es) en la base, ninguna esperando por otra`);
    }
    return problems === 0 ? 0 : 1;
  });
}
