import type { ResolvedConfig } from "../config.ts";
import { displayName } from "../migrations/files.ts";
import { rollbackLast, withWriter } from "../migrations/runner.ts";
import { parseMigrationsTable } from "../migrations/table.ts";
import { info, ok } from "../ui.ts";
import { finishSchema } from "./export.ts";

/** Revierte la última migración aplicada. Una sola, a propósito. */
export async function rollbackCommand(config: ResolvedConfig, args: string[]): Promise<number> {
  const table = parseMigrationsTable(config.migrationsTable);
  const skipExport = args.includes("--no-export");

  return withWriter({ migrationsDir: config.migrationsDir, table, command: "rollback" }, async (ctx) => {
    const reverted = await rollbackLast(ctx);
    if (reverted == null) {
      info("no hay ninguna migración aplicada para revertir");
      return 0;
    }
    ok(`revertida ${displayName(reverted)}`);

    // La huella se recalcula (null) porque la base acaba de cambiar, y se
    // guarda para que la próxima corrida no lea este rollback como drift.
    return finishSchema(ctx, config, null, skipExport);
  });
}
