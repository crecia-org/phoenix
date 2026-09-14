import { applicationName, connect } from "../db.ts";
import { dim, warn } from "../ui.ts";
import { displayName, listMigrationFiles, readMigration, type MigrationFile } from "./files.ts";
import type { Fingerprint, StoredFingerprint } from "../schema/fingerprint.ts";
import { busyMessage, advisoryKey, lockHolder, release, tryAcquire } from "./lock.ts";
import {
  describeRun,
  ensureRunsTable,
  finishRun,
  lastFingerprint,
  reconcileAbandoned,
  recordFingerprint,
  runningRun,
  runsTable,
  startRun,
  type RunsTable,
} from "./runs.ts";
import {
  appliedVersions,
  ensureMigrationsTable,
  forgetVersion,
  recordVersion,
  type MigrationsTable,
} from "./table.ts";

/**
 * El que aplica y revierte migraciones — reemplaza a dbmate.
 *
 * Se reescribió por dos razones, y ninguna es "porque sí": dbmate son 46MB de
 * binario Go (más que psqldef y squawk juntos) que habría que embeber en cada
 * ejecutable, y era la tercera dependencia externa que cada máquina tenía que
 * instalar en la versión correcta. Lo que hace son tres cosas —listar archivos,
 * mirar qué versiones faltan, aplicarlas en una transacción— y el formato de
 * archivo y de tabla se mantienen idénticos, así que una base migrada con
 * dbmate sigue funcionando con esto sin tocar nada.
 */

export interface RunnerContext {
  sql: Bun.SQL;
  table: MigrationsTable;
  migrationsDir: string;
  /**
   * Anota en el historial QUÉ se va a aplicar, antes de aplicarlo.
   *
   * Es a propósito un paso aparte de abrir la corrida: la fila se abre apenas
   * se toma el lock (para que exista desde el primer instante y se la pueda
   * ver como `running`) y recién se llena cuando se sabe la lista. Las dos
   * cosas pasan antes de que se ejecute la primera migración, que es lo que
   * importa: si el proceso muere a mitad, la fila ya dice qué estaba
   * intentando.
   *
   * En los comandos de solo lectura no hace nada.
   */
  declare(versions: string[]): Promise<void>;
  /** La huella del schema que dejó la corrida anterior, para comparar. */
  lastFingerprint(): Promise<StoredFingerprint | null>;
  /** Deja la huella de cómo quedó la base al terminar esta corrida. */
  recordFingerprint(fingerprint: Fingerprint): Promise<void>;
}

/** Se lanza cuando ya hay otra corrida con el lock. La atrapa `run()` en
 *  cli.ts, que la imprime y sale con 1 — no es un crash, es un "ahora no". */
export class BusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusyError";
  }
}

export interface AppliedMigration {
  file: MigrationFile;
  durationMs: number;
}

export async function pendingMigrations(ctx: RunnerContext): Promise<MigrationFile[]> {
  const applied = await appliedVersions(ctx.sql, ctx.table);
  return listMigrationFiles(ctx.migrationsDir).filter((file) => !applied.has(file.version));
}

/**
 * Cada migración corre en su propia transacción junto con el INSERT que la
 * registra: si el SQL falla, no queda registrada, y si se registra es porque
 * el SQL pasó. Las dos cosas separadas es como una base termina diciendo que
 * aplicó algo que no aplicó.
 *
 * `transaction:false` en el marcador es la excepción, y existe para
 * `CREATE INDEX CONCURRENTLY`, que Postgres prohíbe dentro de una transacción.
 * Ahí el registro va después, sin atomicidad — es el precio de ese comando, y
 * por eso una migración así conviene que sea la única del archivo.
 */
export async function applyMigration(ctx: RunnerContext, file: MigrationFile): Promise<AppliedMigration> {
  const parsed = await readMigration(file);
  if (parsed.up == null) {
    throw new Error(
      `${displayName(file)} no tiene el marcador "-- migrate:up".\n` +
        `  Sin él no se sabe qué parte del archivo aplicar. Agregalo (y su\n` +
        `  "-- migrate:down") o sacá el archivo de migrations/.`,
    );
  }

  const started = Bun.nanoseconds();
  if (parsed.up.transaction) {
    await ctx.sql.begin(async (tx) => {
      await tx.unsafe(parsed.up!.sql);
      await recordVersion(tx as unknown as Bun.SQL, ctx.table, file.version);
    });
  } else {
    await ctx.sql.unsafe(parsed.up.sql);
    await recordVersion(ctx.sql, ctx.table, file.version);
  }

  return { file, durationMs: (Bun.nanoseconds() - started) / 1e6 };
}

/** Revierte SOLO la última aplicada, como hace dbmate: revertir varias de
 *  corrido es la clase de comando que se ejecuta sin querer. */
export async function rollbackLast(ctx: RunnerContext): Promise<MigrationFile | null> {
  const applied = await appliedVersions(ctx.sql, ctx.table);
  const files = listMigrationFiles(ctx.migrationsDir).filter((file) => applied.has(file.version));
  const last = files.at(-1);
  if (last == null) return null;

  // Igual que en migrate: qué se va a revertir queda anotado ANTES de
  // revertirlo, así una interrupción a mitad deja dicho qué estaba haciendo.
  await ctx.declare([last.version]);

  const parsed = await readMigration(last);
  if (parsed.down == null || parsed.down.sql === "") {
    throw new Error(
      `${displayName(last)} no tiene "-- migrate:down" con contenido: no se puede revertir.`,
    );
  }

  if (parsed.down.transaction) {
    await ctx.sql.begin(async (tx) => {
      await tx.unsafe(parsed.down!.sql);
      await forgetVersion(tx as unknown as Bun.SQL, ctx.table, last.version);
    });
  } else {
    await ctx.sql.unsafe(parsed.down.sql);
    await forgetVersion(ctx.sql, ctx.table, last.version);
  }

  return last;
}

export interface RunnerOptions {
  migrationsDir: string;
  table: MigrationsTable;
  /** Qué comando es: va al `application_name` de la sesión y al historial. */
  command: string;
}

/**
 * Camino de SOLO LECTURA: sin DDL, sin lock, sin historial.
 *
 * No toma el lock a propósito — un `status` tiene que poder contestar MIENTRAS
 * corre un `migrate`, que es justo cuando uno lo quiere correr. Y no emite DDL
 * porque el `ensureMigrationsTable` que antes corría acá tomaba
 * ACCESS EXCLUSIVE sobre la tabla de control y metía a los comandos de lectura
 * en la misma pelea de locks que se quiere evitar. Si la tabla todavía no
 * existe, no hay nada aplicado: eso ya lo resuelve `appliedVersions`.
 *
 * El `statement_timeout` acá sí es corto: una consulta de lectura que tarda
 * más de eso está esperando por un lock que no le corresponde esperar.
 */
export async function withReader<T>(
  options: RunnerOptions,
  fn: (ctx: RunnerContext) => Promise<T>,
): Promise<T> {
  const sql = connect(undefined, { command: options.command, statementTimeout: "30s" });
  try {
    return await fn({
      sql,
      table: options.table,
      migrationsDir: options.migrationsDir,
      declare: async () => {},
      lastFingerprint: async () => {
        try {
          return await lastFingerprint(sql, runsTable(options.table));
        } catch {
          return null; // la tabla de historial todavía no existe
        }
      },
      recordFingerprint: async () => {}, // un comando de lectura no deja huella
    });
  } finally {
    await sql.end();
  }
}

/**
 * Camino de ESCRITURA: un solo proceso a la vez, y queda registrado.
 *
 * El orden importa y es el siguiente:
 *
 *   1. tomar el advisory lock SIN esperar — si hay otro, se sale ya
 *   2. recién ahí emitir el DDL de las tablas de control (los `IF NOT EXISTS`
 *      de catálogo no son seguros entre sesiones; el lock es lo que los hace
 *      seguros)
 *   3. reconciliar corridas que quedaron abiertas por procesos muertos
 *   4. abrir la fila de esta corrida
 *   5. hacer el trabajo
 *   6. cerrar la fila con el resultado, pase lo que pase
 *
 * Los pasos 4 y 6 van SIEMPRE fuera de cualquier transacción: si fueran
 * adentro, el ROLLBACK de una migración fallida borraría el registro de que se
 * intentó. Por eso el pool es de una conexión y el bookkeeping nunca entra en
 * `sql.begin()`.
 */
export async function withWriter<T>(
  options: RunnerOptions,
  fn: (ctx: RunnerContext) => Promise<T>,
): Promise<T> {
  const sql = connect(undefined, { command: options.command });
  const runs: RunsTable = runsTable(options.table);
  const key = advisoryKey(options.table);
  let held = false;
  let runId: number | null = null;

  try {
    if (!(await tryAcquire(sql, key))) {
      throw new BusyError(busyMessage(await lockHolder(sql, key), await describeHolderRun(sql, runs)));
    }
    held = true;

    await ensureMigrationsTable(sql, options.table);
    await ensureRunsTable(sql, runs);

    const abandoned = await reconcileAbandoned(sql, runs);
    if (abandoned > 0) {
      warn(
        `${String(abandoned)} corrida(s) anterior(es) habían quedado abiertas por procesos que ya no existen; ` +
          `se marcaron como abandonadas.`,
      );
      warn(dim("  No bloqueaban nada: el lock ya se había liberado solo al caerse su conexión."));
    }

    runId = await startRun(sql, runs, {
      command: options.command,
      versions: [],
      client: applicationName(options.command),
    });

    const ctx: RunnerContext = {
      sql,
      table: options.table,
      migrationsDir: options.migrationsDir,
      declare: async (versions) => {
        await sql.unsafe(`UPDATE ${runs.qualified} SET versions = $2::jsonb WHERE id = $1`, [
          runId,
          JSON.stringify(versions),
        ]);
      },
      lastFingerprint: () => lastFingerprint(sql, runs),
      recordFingerprint: (fingerprint) => recordFingerprint(sql, runs, runId!, fingerprint),
    };

    const result = await fn(ctx);
    await finishRun(sql, runs, runId, "ok");
    return result;
  } catch (error) {
    if (runId != null) {
      // Best-effort: si la conexión ya está rota no hay dónde escribir, y el
      // error original vale más que este. La corrida queda en `running` y la
      // próxima la reconcilia como abandonada.
      try {
        await finishRun(sql, runs, runId, "failed", error instanceof Error ? error.message : String(error));
      } catch {
        /* se pierde el detalle, no el error */
      }
    }
    throw error;
  } finally {
    if (held) {
      try {
        await release(sql, key);
      } catch {
        // Da igual: cerrar la conexión lo libera de todos modos. Ese es
        // justamente el punto de usar un advisory lock y no una fila.
      }
    }
    await sql.end();
  }
}

/** La corrida abierta que explica el lock, si la tabla de historial ya existe.
 *  En una base donde phoenix nunca corrió, no existe — y no es un error. */
async function describeHolderRun(sql: Bun.SQL, runs: RunsTable): Promise<{ description: string } | null> {
  try {
    const run = await runningRun(sql, runs);
    return run == null ? null : { description: describeRun(run) };
  } catch {
    return null;
  }
}
