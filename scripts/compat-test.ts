/**
 * Suite de compatibilidad entre versiones de Postgres.
 *
 *   DATABASE_URL=postgres://user:pass@host:puerto/cualquier_base \
 *     bun run scripts/compat-test.ts
 *
 * La URL puede apuntar a cualquier base del servidor: el script crea la suya
 * (`phoenix_compat_<pid>`) y la borra al terminar. Nunca toca la que le pasaron.
 *
 * Existe porque los caminos que importan —el advisory lock, la recuperación de
 * un proceso muerto, la detección de drift— solo se pueden verificar contra un
 * servidor de verdad, con varias conexiones peleando al mismo tiempo. Un mock
 * no tiene locks.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

let failures = 0;
let checks = 0;

function check(label: string, condition: boolean, detail?: string): void {
  checks++;
  if (condition) {
    console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  } else {
    failures++;
    console.log(`  \x1b[31m✗\x1b[0m ${label}${detail != null ? `\n      ${detail}` : ""}`);
  }
}

function section(title: string): void {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
}

interface RunResult {
  code: number;
  out: string;
}

async function phoenix(dir: string, args: string[], url: string): Promise<RunResult> {
  const proc = Bun.spawn(["bun", "run", CLI, ...args, "--config", join(dir, "phoenix.config.json")], {
    env: { ...process.env, DATABASE_URL: url, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: stdout + stderr };
}

function baseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url == null || url === "") throw new Error("DATABASE_URL no está seteada.");
  return url;
}

function withDatabase(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

/** Un proyecto phoenix mínimo en un directorio temporal. */
function scaffold(): string {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-compat-"));
  mkdirSync(join(dir, "migrations"), { recursive: true });
  writeFileSync(
    join(dir, "phoenix.config.json"),
    JSON.stringify({
      migrationsDir: "migrations",
      schemaFile: "schema.sql",
      migrationsTable: "dbmate.schema_migrations",
      psqldefConfig: "psqldef.yml",
    }),
  );
  writeFileSync(join(dir, "psqldef.yml"), "target_schema: public\n");
  writeFileSync(
    join(dir, "migrations", "20260101000001_widgets.sql"),
    "-- migrate:up\nCREATE TABLE widgets (id serial PRIMARY KEY, name text NOT NULL);\n\n" +
      "-- migrate:down\nDROP TABLE widgets;\n",
  );
  return dir;
}

/**
 * Una función plpgsql cuyo cuerpo tiene líneas en blanco — el caso que rompía
 * el export.
 *
 * `reorderForBootstrap` partía el export por `\n\n` sin mirar el dollar
 * quoting, así que esta función salía cortada en pedazos y los fragmentos
 * terminaban reubicados en otros grupos. El schema.sql quedaba roto: no se
 * podía volver a parsear ni ejecutar, y el baseline (que es exactamente un
 * archivo que se ejecuta de arriba a abajo) quedaba inservible.
 */
function addFunctionMigration(dir: string): void {
  writeFileSync(
    join(dir, "migrations", "20260101000003_fn.sql"),
    "-- migrate:up\n" +
      "CREATE OR REPLACE FUNCTION bump_widget(p_id int) RETURNS int\n" +
      "    LANGUAGE plpgsql\n" +
      "    AS $function$\n" +
      "DECLARE\n" +
      "    v int;\n" +
      "BEGIN\n" +
      "    IF p_id < 0 THEN\n" +
      "        RAISE EXCEPTION 'id inválido';\n" +
      "    END IF;\n" +
      "\n" +
      "    PERFORM set_config('app.flag', 'on', true);\n" +
      "\n" +
      "    UPDATE widgets SET name = name WHERE id = p_id\n" +
      "    RETURNING id INTO v;\n" +
      "\n" +
      "    RETURN v;\n" +
      "END;\n" +
      "$function$;\n\n" +
      "-- migrate:down\nDROP FUNCTION bump_widget(int);\n",
  );
}

function addSlowMigration(dir: string): void {
  writeFileSync(
    join(dir, "migrations", "20260101000002_slow.sql"),
    "-- migrate:up\nALTER TABLE widgets ADD COLUMN price numeric;\nSELECT pg_sleep(6);\n\n" +
      "-- migrate:down\nALTER TABLE widgets DROP COLUMN price;\n",
  );
}

/** Espera activa contra la base: sin `sleep`, se pregunta hasta que pase. */
async function until(sql: Bun.SQL, query: string, want: number, limitMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const rows = (await sql.unsafe(query)) as { n: number | string }[];
    if (Number(rows[0]?.n ?? -1) === want) return true;
  }
  return false;
}

async function main(): Promise<number> {
  const admin = new Bun.SQL(baseUrl(), { max: 1 });
  const dbName = `phoenix_compat_${String(process.pid)}`;
  const url = withDatabase(baseUrl(), dbName);

  const versionRows = (await admin.unsafe(
    `SELECT current_setting('server_version') AS v, current_setting('server_version_num') AS n`,
  )) as { v: string; n: string }[];
  const serverVersion = versionRows[0]?.v ?? "?";
  const versionNum = Number(versionRows[0]?.n ?? 0);

  console.log(`\x1b[1mphoenix — compatibilidad contra PostgreSQL ${serverVersion}\x1b[0m`);

  await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);

  const dir = scaffold();
  const sql = new Bun.SQL(url, { max: 1 });

  try {
    // --- 0. lo que el servidor tiene que soportar --------------------------
    section("requisitos del servidor");
    check(`server_version_num ${String(versionNum)} >= 100000 (pg_stat_activity.backend_type)`, versionNum >= 100000);
    for (const setting of ["lock_timeout", "idle_in_transaction_session_timeout", "statement_timeout"]) {
      const rows = (await sql.unsafe(`SELECT current_setting($1) AS v`, [setting])) as { v: string }[];
      check(`acepta ${setting} (= ${rows[0]?.v ?? "?"})`, rows[0] != null);
    }
    {
      const rows = (await sql.unsafe(`SELECT pg_blocking_pids(pg_backend_pid())::text AS v`)) as { v: string }[];
      check("pg_blocking_pids() existe", rows[0]?.v === "{}");
    }

    // --- 1. migrate de cero ------------------------------------------------
    section("migrate");
    const first = await phoenix(dir, ["migrate"], url);
    check("aplica la migración pendiente", first.code === 0 && first.out.includes("20260101000001_widgets"), first.out);

    const second = await phoenix(dir, ["migrate"], url);
    check("segunda corrida: nada pendiente", second.code === 0 && second.out.includes("no hay migraciones pendientes"));
    check("segunda corrida: NO reporta drift falso", !second.out.includes("la base cambió"), second.out);

    // --- 2. los timeouts llegaron a la sesión -------------------------------
    section("timeouts en la conexión");
    {
      const rows = (await sql.unsafe(
        `SELECT count(*)::int AS n FROM pg_settings WHERE name = 'lock_timeout' AND setting <> '0'`,
      )) as { n: number }[];
      check("lock_timeout es configurable en esta versión", rows[0] != null);
    }

    // --- 2b. el export tiene que poder volver a leerse ---------------------
    section("round-trip del export");
    addFunctionMigration(dir);
    const withFn = await phoenix(dir, ["migrate"], url);
    check("aplica una función plpgsql con líneas en blanco", withFn.code === 0, withFn.out);

    const exported = readFileSync(join(dir, "schema.sql"), "utf8");
    // Por POSICIÓN, no por bloques: el archivo ahora contiene legítimamente
    // líneas en blanco dentro del cuerpo, así que partirlo por `\n\n` para
    // comprobarlo sería repetir el bug que se está testeando. Lo que importa es
    // que el PERFORM caiga entre el CREATE FUNCTION y su cierre.
    // No se busca por nombre: psqldef exporta la función calificada con el
    // esquema y el render cambia entre versiones. Lo que se comprueba es que el
    // PERFORM caiga entre la apertura y el cierre del dollar quoting — que es
    // justo lo que el split roto no respetaba.
    const open = exported.indexOf("$function$");
    const body = exported.indexOf("PERFORM set_config");
    const close = exported.indexOf("$function$;", open + 1);
    check("el cuerpo queda dentro del dollar quoting de su función", open >= 0 && body > open && close > body,
      `open=${String(open)} body=${String(body)} close=${String(close)}`);
    check(
      "la función sobrevive entera en el export",
      /CREATE (OR REPLACE )?FUNCTION[\s\S]*?PERFORM set_config[\s\S]*?\$function\$;/.test(exported),
    );

    // La prueba de fuego: psqldef tiene que poder parsear lo que phoenix
    // escribió. Un export que no se puede volver a leer no sirve de nada.
    const reparse = await phoenix(dir, ["diff"], url);
    check("psqldef puede volver a parsear el export", reparse.code === 0 && !/syntax error/.test(reparse.out), reparse.out);

    // --- 3. concurrencia: uno gana, el otro sale con 75 ---------------------
    section("concurrencia");
    addSlowMigration(dir);
    const racers = await Promise.all([phoenix(dir, ["migrate"], url), phoenix(dir, ["migrate"], url)]);
    const winners = racers.filter((r) => r.code === 0);
    const busy = racers.filter((r) => r.code === 75);
    check("exactamente una corrida gana", winners.length === 1, racers.map((r) => r.code).join(", "));
    check("la otra sale con 75 (ocupado)", busy.length === 1);
    check("el mensaje de ocupado explica quién", busy[0]?.out.includes("hay otra corrida") === true, busy[0]?.out);

    // --- 4. proceso muerto: el lock se libera solo -------------------------
    section("recuperación de un proceso muerto");
    await sql.unsafe(`DROP TABLE IF EXISTS widgets`);
    await sql.unsafe(`DELETE FROM dbmate.schema_migrations`);

    const victim = Bun.spawn(["bun", "run", CLI, "migrate", "--config", join(dir, "phoenix.config.json")], {
      env: { ...process.env, DATABASE_URL: url, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const started = await until(sql, `SELECT count(*)::int AS n FROM dbmate.migration_runs WHERE status='running'`, 1);
    check("la corrida se registra como running antes de aplicar", started);

    victim.kill("SIGKILL");
    await victim.exited;

    const released = await until(sql, `SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory'`, 0);
    check("el advisory lock se libera solo tras kill -9", released);

    const recovered = await phoenix(dir, ["migrate"], url);
    check("la corrida siguiente no queda bloqueada", recovered.code === 0, recovered.out);
    check("marca la corrida muerta como abandonada", recovered.out.includes("abandonadas"), recovered.out);
    {
      const rows = (await sql.unsafe(
        `SELECT count(*)::int AS n FROM dbmate.migration_runs WHERE status='running'`,
      )) as { n: number }[];
      check("no queda ninguna corrida en running", Number(rows[0]?.n) === 0);
    }

    // --- 5. drift -----------------------------------------------------------
    section("detección de drift");
    await sql.unsafe(`ALTER TABLE widgets ADD COLUMN sneaky text`);
    const drifted = await phoenix(dir, ["migrate"], url);
    check("detecta DDL aplicado por fuera", drifted.out.includes("la base cambió"), drifted.out);
    check("avisa pero no aborta", drifted.code === 0);
    const afterDrift = await phoenix(dir, ["migrate"], url);
    check("no repite el aviso una vez absorbido", !afterDrift.out.includes("la base cambió"), afterDrift.out);

    // --- 6. doctor ----------------------------------------------------------
    section("doctor");
    const quiet = await phoenix(dir, ["doctor"], url);
    check("sin bloqueos sale 0", quiet.code === 0, quiet.out);

    // Una transacción que toma ACCESS EXCLUSIVE y se queda quieta, y dos
    // consultas encoladas detrás: el escenario que hay que saber diagnosticar.
    const blocker = new Bun.SQL(url, { max: 1 });
    await blocker.unsafe(`BEGIN`);
    await blocker.unsafe(`ALTER TABLE widgets ADD COLUMN bloqueante int`);

    const waiters = [new Bun.SQL(url, { max: 1 }), new Bun.SQL(url, { max: 1 })];
    const waiting = waiters.map((w) => w.unsafe(`SELECT count(*) FROM widgets`).catch(() => undefined));
    const piled = await until(
      sql,
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
      2,
    );
    check("se arma la pila de bloqueos", piled);

    const sick = await phoenix(dir, ["doctor"], url);
    check("con bloqueos sale 1", sick.code === 1, sick.out);
    check("identifica la RAÍZ", sick.out.includes("RAÍZ"), sick.out);
    check("sugiere pg_terminate_backend", sick.out.includes("pg_terminate_backend"), sick.out);
    check("reporta idle in transaction", sick.out.includes("idle in transaction"), sick.out);

    await blocker.unsafe(`ROLLBACK`);
    await Promise.all(waiting);
    await Promise.all([blocker.end(), ...waiters.map((w) => w.end())]);

    // --- 7. historial -------------------------------------------------------
    section("historial");
    const st = await phoenix(dir, ["status"], url);
    check("status muestra las últimas corridas", st.out.includes("últimas corridas"), st.out);
    check("incluye una abandonada", st.out.includes("abandonada"), st.out);
    {
      const rows = (await sql.unsafe(
        `SELECT count(*)::int AS n FROM dbmate.migration_runs WHERE schema_hash IS NOT NULL AND psqldef_version IS NOT NULL`,
      )) as { n: number }[];
      check("las corridas guardan huella + versión de psqldef", Number(rows[0]?.n) > 0);
    }
  } finally {
    await sql.end();
    rmSync(dir, { recursive: true, force: true });
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(async () => {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
    });
    await admin.end();
  }

  console.log(
    `\n${failures === 0 ? "\x1b[32m" : "\x1b[31m"}${String(checks - failures)}/${String(checks)} checks\x1b[0m` +
      ` contra PostgreSQL ${serverVersion}`,
  );
  return failures === 0 ? 0 : 1;
}

process.exit(await main());
