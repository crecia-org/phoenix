import type { ResolvedConfig } from "../config.ts";
import { displayName, listMigrationFiles, readMigration } from "../migrations/files.ts";
import { withReader } from "../migrations/runner.ts";
import { recentRuns, runsTable, type RunRow } from "../migrations/runs.ts";
import { appliedVersions, parseMigrationsTable } from "../migrations/table.ts";
import { dim, green, info, red, warn, yellow } from "../ui.ts";

/** Qué está aplicado y qué no. Marca además los archivos rotos —sin el
 *  marcador `-- migrate:up`— en vez de esperar a que `migrate` se caiga. */
export async function statusCommand(config: ResolvedConfig): Promise<number> {
  const table = parseMigrationsTable(config.migrationsTable);

  return withReader({ migrationsDir: config.migrationsDir, table, command: "status" }, async (ctx) => {
    const applied = await appliedVersions(ctx.sql, ctx.table);
    const files = listMigrationFiles(config.migrationsDir);

    if (files.length === 0) {
      info(`no hay migraciones en ${config.migrationsDir}`);
      return 0;
    }

    let broken = 0;
    for (const file of files) {
      const isApplied = applied.has(file.version);
      const parsed = await readMigration(file);
      const mark = isApplied ? green("aplicada ") : yellow("pendiente");
      const note = parsed.up == null ? dim("  ← sin marcador -- migrate:up") : "";
      if (parsed.up == null) broken++;
      info(`  ${mark}  ${displayName(file)}${note}`);
    }

    const orphans = [...applied].filter((v) => !files.some((f) => f.version === v));
    if (orphans.length > 0) {
      info("");
      warn(
        `${String(orphans.length)} versión(es) registradas en la base sin archivo en el repo: ${orphans.join(", ")}`,
      );
      info("  (una migración borrada después de aplicarse, o un repo desactualizado)");
    }

    await showRecentRuns(ctx.sql, table);

    if (broken > 0) {
      info("");
      warn(`${String(broken)} archivo(s) sin "-- migrate:up": migrate va a fallar al llegar al primero`);
      return 1;
    }
    return 0;
  });
}

// Se paddea la palabra ANTES de colorearla: los códigos ANSI cuentan como
// caracteres para padEnd y desalinean la columna.
const pad = (word: string): string => word.padEnd(10);

const STATUS_MARK: Record<RunRow["status"], string> = {
  ok: green(pad("ok")),
  failed: red(pad("falló")),
  running: yellow(pad("corriendo")),
  abandoned: yellow(pad("abandonada")),
};

/**
 * Las últimas corridas: quién las lanzó, qué iba a aplicar cada una y cómo
 * terminó.
 *
 * Es la parte del historial que se mira, y sobre todo es lo que contesta la
 * pregunta que antes no tenía respuesta: qué estaba haciendo la corrida que
 * quedó por la mitad. Si la tabla todavía no existe —phoenix nunca escribió en
 * esta base— no se muestra nada: `status` no crea nada.
 */
async function showRecentRuns(sql: Bun.SQL, table: ReturnType<typeof parseMigrationsTable>): Promise<void> {
  let runs: RunRow[];
  try {
    runs = await recentRuns(sql, runsTable(table), 5);
  } catch {
    return; // la tabla no existe todavía
  }
  if (runs.length === 0) return;

  info("");
  info(dim("últimas corridas:"));
  for (const run of runs) {
    const when = run.startedAt.toISOString().replace("T", " ").slice(0, 19);
    const took = run.durationMs == null ? "" : dim(` (${(run.durationMs / 1000).toFixed(1)}s)`);
    const what =
      run.versions.length > 0
        ? run.versions.join(", ")
        : dim(run.status === "running" ? "decidiendo…" : "sin pendientes");
    info(`  ${STATUS_MARK[run.status]}  ${dim(when)}  ${run.command}  ${what}${took}`);
    info(`              ${dim(run.client)}`);
    if (run.error != null) {
      info(`              ${red(run.error.split("\n")[0] ?? "")}`);
    }
  }
}
