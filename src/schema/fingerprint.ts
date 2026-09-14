/**
 * La huella del schema vivo: cómo se detecta que alguien tocó la base por
 * fuera de phoenix.
 *
 * La idea es barata porque el trabajo ya se hacía: `migrate` re-exporta el
 * schema al terminar, así que hashear ESE export y guardarlo en la fila de la
 * corrida cuesta una columna. En la corrida siguiente se compara: si el schema
 * cambió y no corrió ninguna migración en el medio, el cambio lo hizo alguien
 * a mano.
 */

import { createHash } from "node:crypto";
import type { ResolvedConfig } from "../config.ts";
import { exportSchema, psqldefVersion } from "../psqldef.ts";
import { parseMigrationsTable } from "../migrations/table.ts";
import { reorderForBootstrap } from "./reorder.ts";

export interface Fingerprint {
  hash: string;
  /**
   * Con qué psqldef se generó.
   *
   * Sin esto habría un falso positivo garantizado: actualizar el psqldef
   * vendorizado cambia cómo se renderiza el DDL (el orden de las columnas, si
   * una función va calificada con el esquema o no) y por lo tanto cambia TODOS
   * los hashes de golpe, sin que la base se haya movido. Se compara solo entre
   * corridas hechas con la misma versión.
   */
  psqldefVersion: string;
  /** El SQL ya reordenado, para que quien lo pidió no exporte dos veces. */
  sql: string;
}

/**
 * Se hashea SIEMPRE el export reordenado, aunque el repo tenga
 * `reorderExport: false`.
 *
 * Son dos propiedades que necesita la huella y que el reordenamiento ya da
 * gratis: es estable (agrupa en un orden fijo en vez de depender de cómo salga
 * psqldef) y descarta todo lo que cuelgue del esquema de migraciones — así la
 * huella no cambia solo porque nosotros mismos insertamos una fila en
 * `migration_runs`.
 *
 * `transformExport` del repo consumidor NO se aplica: es código de terceros y
 * no hay por qué atar la detección de drift a que sea determinista.
 */
export async function schemaFingerprint(config: ResolvedConfig): Promise<Fingerprint | null> {
  const result = await exportSchema(config);
  if (result.exitCode !== 0) return null;

  const sql = reorderForBootstrap(result.stdout, {
    migrationsSchema: parseMigrationsTable(config.migrationsTable).schema,
  });

  return {
    hash: createHash("sha256").update(sql).digest("hex").slice(0, 32),
    psqldefVersion: await psqldefVersion(),
    sql,
  };
}

export interface StoredFingerprint {
  hash: string;
  psqldefVersion: string;
  runId: number;
  at: Date;
}

export type DriftVerdict =
  | { kind: "sin-referencia" }
  | { kind: "version-distinta"; before: string; now: string }
  | { kind: "igual" }
  | { kind: "drift"; since: StoredFingerprint };

/**
 * Compara la huella de ahora contra la última guardada.
 *
 * Deliberadamente NO aborta nada: hay razones legítimas para que el schema se
 * mueva por fuera (una extensión que crea objetos, otra herramienta, un fix de
 * emergencia). Lo que no puede pasar es que nadie se entere.
 */
export function compareFingerprint(now: Fingerprint, stored: StoredFingerprint | null): DriftVerdict {
  if (stored == null) return { kind: "sin-referencia" };
  if (stored.psqldefVersion !== now.psqldefVersion) {
    return { kind: "version-distinta", before: stored.psqldefVersion, now: now.psqldefVersion };
  }
  return stored.hash === now.hash ? { kind: "igual" } : { kind: "drift", since: stored };
}

/** El aviso a mostrar, o null si no hay nada que decir. Se mantiene puro para
 *  que lo usen por igual `migrate` y `rollback`. */
export function driftMessage(verdict: DriftVerdict, schemaFile: string): string | null {
  switch (verdict.kind) {
    case "igual":
    case "sin-referencia":
      return null;
    case "version-distinta":
      return (
        `el psqldef embebido cambió de ${verdict.before} a ${verdict.now}: no se puede comparar ` +
        `la huella del schema contra la corrida anterior, así que esta vez no se chequea drift.`
      );
    case "drift": {
      const when = verdict.since.at.toISOString().replace("T", " ").slice(0, 19);
      return (
        `la base cambió desde la corrida #${String(verdict.since.runId)} (${when}) sin que corriera ` +
        `ninguna migración en el medio.\n` +
        `  Alguien aplicó DDL por fuera de phoenix. Para ver qué: phoenix diff\n` +
        `  (si el cambio es correcto y el que quedó viejo es ${schemaFile}: phoenix export)`
      );
    }
  }
}
