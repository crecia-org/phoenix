import type { ResolvedConfig } from "../config.ts";
import type { RunnerContext } from "../migrations/runner.ts";
import { schemaFingerprint, type Fingerprint } from "../schema/fingerprint.ts";
import { parseMigrationsTable } from "../migrations/table.ts";
import { exportSchema } from "../psqldef.ts";
import { reorderForBootstrap } from "../schema/reorder.ts";
import { fail, ok, warn } from "../ui.ts";

/**
 * Regenera el archivo de schema desde la base viva.
 *
 * Por default lo reordena para que sea ejecutable de arriba a abajo contra una
 * base vacía (ver schema/reorder.ts) — el baseline es exactamente ese caso, y
 * el orden en que psqldef exporta no sirve para eso.
 */
export async function exportCommand(config: ResolvedConfig, precomputed?: Fingerprint): Promise<number> {
  let sql: string;

  // La huella del schema ya contiene el export reordenado, así que cuando
  // `migrate` acaba de calcularla se reusa en vez de volver a invocar psqldef
  // (que contra una base real son ~1.5s). Solo aplica si el repo quiere el
  // reordenamiento: la huella SIEMPRE viene reordenada, y con
  // `reorderExport: false` eso sería escribir un archivo distinto del pedido.
  if (precomputed != null && config.reorderExport) {
    sql = precomputed.sql;
  } else {
    const result = await exportSchema(config);
    if (result.exitCode !== 0) {
      fail(`psqldef --export falló (exit ${String(result.exitCode)}):`);
      process.stderr.write(result.stderr);
      return result.exitCode;
    }
    sql = result.stdout;
    if (config.reorderExport) {
      sql = reorderForBootstrap(sql, { migrationsSchema: parseMigrationsTable(config.migrationsTable).schema });
    }
  }
  if (config.transformExport != null) {
    sql = await config.transformExport(sql);
  }

  await Bun.write(config.schemaFile, sql);
  ok(`schema exportado a ${config.schemaFile}`);
  return 0;
}

/**
 * Deja la huella de cómo quedó la base y re-exporta el schema, TODAVÍA con el
 * lock en la mano.
 *
 * Que el export pase adentro del lock y no después importa: antes se soltaba el
 * lock y recién ahí se exportaba, así que otra corrida podía empezar a cambiar
 * la base mientras se la estaba snapshoteando, y el schema.sql resultante no
 * correspondía a ningún estado real.
 *
 * Si `fingerprint` llega no nula es porque no se aplicó nada y sigue siendo
 * válida: se evita un export de más (~1.5s contra una base real).
 */
export async function finishSchema(
  ctx: RunnerContext,
  config: ResolvedConfig,
  fingerprint: Fingerprint | null,
  skipExport: boolean,
): Promise<number> {
  // Nada de lo que sigue puede convertir la corrida en un fallo. Para cuando se
  // llega acá las migraciones ya están aplicadas y registradas; devolver el
  // código del export hacía que un deploy viera "falló" una base que quedó
  // bien, y bastaba con UN objeto que psqldef no supiera parsear (un CHECK que
  // compara dos booleanos) para que pasara en cada corrida. Se avisa y se sigue.
  try {
    const current = fingerprint ?? (await schemaFingerprint(config));
    if (current != null) await ctx.recordFingerprint(current);

    // Se re-exporta siempre: así el schema refleja la base incluso para una
    // migración escrita a mano que nunca pasó por el archivo.
    if (skipExport) return 0;
    if ((await exportCommand(config, current ?? undefined)) === 0) return 0;
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  warn(
    `la base quedó como la dejaron las migraciones, pero no se pudo re-exportar ${config.schemaFile}: ` +
      "el archivo quedó como estaba. Corré `phoenix export` cuando el error de arriba esté resuelto.",
  );
  return 0;
}
