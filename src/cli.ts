import { killAll } from "./children.ts";
import { loadConfig } from "./config.ts";
import { baselineCommand } from "./commands/baseline.ts";
import { diffCommand } from "./commands/diff.ts";
import { doctorCommand } from "./commands/doctor.ts";
import { exportCommand } from "./commands/export.ts";
import { initCommand } from "./commands/init.ts";
import { lintCommand } from "./commands/lint.ts";
import { migrateCommand } from "./commands/migrate.ts";
import { newCommand } from "./commands/new.ts";
import { pendingCommand } from "./commands/pending.ts";
import { rollbackCommand } from "./commands/rollback.ts";
import { statusCommand } from "./commands/status.ts";
import { versionsCommand } from "./commands/versions.ts";
import { BusyError } from "./migrations/runner.ts";
import { bold, dim, fail, info, warn } from "./ui.ts";

export const CLI_VERSION = "0.4.1";

/** Salida cuando hay otra corrida con el lock. Distinto de 1 a propósito:
 *  un script de CI puede reintentar ante esto y NO ante un fallo real. */
export const EXIT_BUSY = 75;

const HELP = `${bold("phoenix")} ${dim(CLI_VERSION)} — migraciones y schema, con psqldef y squawk adentro

${bold("USO")}
  phoenix <comando> [opciones]

${bold("COMANDOS")}
  status              qué está aplicado y qué no
  migrate             aplica lo pendiente y re-exporta el schema
  rollback            revierte la última migración aplicada
  new <nombre>        crea un archivo de migración vacío
  diff                SQL que llevaría la base a lo que dice el schema
  pending             clasifica y evalúa el riesgo de lo que falta aplicar
  export              regenera el schema desde la base viva
  lint                pasa las migraciones por squawk
  baseline            genera el snapshot inicial (UNA sola vez por repo)
  init                crea un phoenix.config.ts en el directorio actual
  doctor              qué está trabando la base ahora mismo
  versions            qué versiones lleva este ejecutable adentro

${bold("OPCIONES DE migrate")}
  --baseline          fuerza EJECUTAR el baseline (base nueva)
  --adopt             fuerza REGISTRARLO sin ejecutarlo (base preexistente)
  --force             con --adopt, lo registra aunque la base tenga drift
  --no-export         no re-exporta el schema al terminar
  --no-drift-check    no compara el schema contra la huella de la corrida
                       anterior (ahorra un export de ~1.5s)

${bold("OPCIONES DE diff")}
  --check             sale 1 si hay cualquier diferencia (para CI)
  --review            reporte clasificado por riesgo y agrupado por tabla,
                       con impacto real sobre los datos si hay DATABASE_URL
                       (en vez del SQL crudo)

${bold("OPCIONES DE diff --review Y DE pending")}
  --only-risky        oculta el bucket seguro/aditivo — para diffs grandes
  --html=<path>       además escribe un reporte HTML autocontenido
  --md=<path>         además escribe un reporte en Markdown (GitHub-flavored)
  --fail-on-impact    gate de CI: sale 1 solo si un CHECK/UNIQUE/SET NOT NULL
                       nuevo rechazaría filas reales (necesita DATABASE_URL) —
                       más fino que \`diff --check\`, que falla ante CUALQUIER
                       diferencia

${bold("GLOBALES")}
  --config <path>     usa ese config en vez de buscar phoenix.config.ts
  -h, --help          esta ayuda
  -v, --version       la versión del CLI

${bold("ENTORNO")}
  DATABASE_URL        obligatoria para todo lo que toca la base; también
                      habilita el cálculo de impacto en \`diff --review\`/\`pending\`
  PHOENIX_BIN_DIR     dónde buscar psqldef/squawk si el build no los trae
  PHOENIX_LOCK_TIMEOUT
                      cuánto espera una sentencia por un lock (default 10s).
                      Bajarlo hace que falle antes; subirlo NO destraba nada
  PHOENIX_STATEMENT_TIMEOUT
                      tope por sentencia en \`migrate\` (default 0, sin tope):
                      subilo solo si una migración legítima es larga
  PHOENIX_IDLE_TX_TIMEOUT
                      cuánto tolera el servidor una transacción abierta e
                      inactiva antes de cortarla (default 60s)

${bold("CONCURRENCIA")}
  migrate y rollback toman un advisory lock de Postgres: si ya hay otra
  corrida, el segundo sale de inmediato con exit ${String(EXIT_BUSY)} en vez de encolarse.
  status, diff y pending son de solo lectura y corren igual durante un migrate.
  El lock lo libera Postgres al caerse la conexión — no hay nada que limpiar
  a mano si un proceso muere. Si algo parece trabado: phoenix doctor.

${bold("DRIFT")}
  Cada corrida que escribe guarda una huella del schema. La siguiente compara:
  si la base cambió y no corrió ninguna migración en el medio, avisa que
  alguien aplicó DDL por fuera de phoenix. Avisa, no aborta.
`;

/** Comandos que no necesitan config ni base. */
const STANDALONE = new Set(["init", "versions", "help"]);

export async function main(argv: string[]): Promise<number> {
  const args = [...argv];

  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    info(HELP);
    return 0;
  }
  if (args.includes("-v") || args.includes("--version")) {
    info(CLI_VERSION);
    return 0;
  }

  const command = args.shift()!;

  // --config <path> se saca de la lista antes de que lo vea el comando.
  let configPath: string | undefined;
  const configIndex = args.indexOf("--config");
  if (configIndex !== -1) {
    configPath = args[configIndex + 1];
    if (configPath == null) {
      fail("--config necesita una ruta");
      return 1;
    }
    args.splice(configIndex, 2);
  }

  if (command === "init") return initCommand(process.cwd());
  if (command === "versions") return versionsCommand(CLI_VERSION);
  if (command === "help") {
    info(HELP);
    return 0;
  }

  if (STANDALONE.has(command)) return 0;

  const config = await loadConfig({ configPath });

  switch (command) {
    case "status":
      return statusCommand(config);
    case "migrate":
      return migrateCommand(config, args);
    case "rollback":
      return rollbackCommand(config, args);
    case "new":
      return newCommand(config, args);
    case "diff":
      return diffCommand(config, args);
    case "pending":
      return pendingCommand(config, args);
    case "export":
      return exportCommand(config);
    case "lint":
      return lintCommand(config);
    case "baseline":
      return baselineCommand(config, args);
    case "doctor":
      return doctorCommand(config);
    default:
      fail(`comando desconocido: ${command}`);
      info(`  Probá: phoenix --help`);
      return 1;
  }
}

/**
 * Mata a los hijos antes de salir.
 *
 * Un Ctrl+C mataba solo al proceso bun y dejaba al psqldef que había spawneado
 * vivo, conectado a la base y esperando locks. La conexión del CLI sí se cierra
 * sola al morir el proceso, y con ella se libera el advisory lock — por eso acá
 * no hay nada que "destrabar", solo hijos que despedir.
 */
function installSignalHandlers(): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      warn(`recibido ${signal} — cortando`);
      killAll();
      info(dim("  El lock y la transacción se liberan solos al cerrarse la conexión."));
      // 128 + número de señal, como cualquier programa de consola.
      process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129);
    });
  }
}

export async function run(argv: string[] = Bun.argv.slice(2)): Promise<never> {
  installSignalHandlers();
  try {
    const code = await main(argv);
    killAll();
    process.exit(code);
  } catch (error) {
    killAll();

    // "Hay otra corrida" no es un crash: el mensaje ya viene armado con quién
    // la tiene y desde cuándo, y se imprime tal cual, sin stack ni ✗ de error.
    if (error instanceof BusyError) {
      warn(error.message);
      process.exit(EXIT_BUSY);
    }

    fail(error instanceof Error ? error.message : String(error));
    if (process.env.PHOENIX_DEBUG != null && error instanceof Error) {
      process.stderr.write(`\n${error.stack ?? ""}\n`);
    }
    process.exit(1);
  }
}

if (import.meta.main) await run();
