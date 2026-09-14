/**
 * Conexión a Postgres y el desarmado de la URL que psqldef necesita.
 *
 * Se usa `Bun.SQL` y no `psql`: el CLI se distribuye como un ejecutable y
 * depender de que libpq esté instalado en la máquina destino contradice el
 * punto de todo esto. `psql` "siempre está" hasta que no está.
 */

import { hostname, userInfo } from "node:os";

export interface PostgresParts {
  user: string;
  password: string;
  host: string;
  port: string;
  database: string;
}

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url == null || url === "") {
    throw new Error("DATABASE_URL no está seteada.");
  }
  return url;
}

/**
 * psqldef no acepta una URL de conexión: quiere -U/-h/-p/--password y el nombre
 * de la base como argumento suelto. Se usa el parser de URL del runtime en vez
 * de recortar strings a mano, así una contraseña con `@` o `/` no rompe nada
 * (venían percent-encoded y `decodeURIComponent` las devuelve enteras).
 */
export function parsePostgresUrl(url: string): PostgresParts {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("DATABASE_URL no es una URL válida (postgres://usuario:clave@host:puerto/base).");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`DATABASE_URL tiene un protocolo inesperado: ${parsed.protocol}`);
  }

  const database = parsed.pathname.replace(/^\//, "");
  if (database === "") {
    throw new Error("DATABASE_URL no incluye el nombre de la base.");
  }

  return {
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    host: parsed.hostname,
    port: parsed.port === "" ? "5432" : parsed.port,
    database,
  };
}

/**
 * Cuánto espera una sentencia por un lock antes de rendirse.
 *
 * El default de Postgres es 0 = para siempre, y "para siempre" es exactamente
 * cómo tres `migrate` en paralelo se quedan trabados sin que nadie los
 * destrabe: el detector de deadlocks solo rompe CICLOS, y una cola de espera
 * no es un ciclo — nunca se resuelve sola. Con esto, el que llega segundo
 * muere con un error legible en vez de colgarse.
 */
const DEFAULT_LOCK_TIMEOUT = "10s";

/**
 * Corta la sesión que quedó con una transacción abierta sin hacer nada.
 *
 * Es el estado del proceso huérfano: el CLI murió (Ctrl+C, terminal cerrada,
 * kill -9) sin alcanzar a cerrar la conexión, y del lado del servidor queda un
 * backend `idle in transaction` reteniendo TODOS los locks que esa transacción
 * ya había tomado, hasta que el keepalive TCP se dé cuenta — que puede ser
 * horas. Este timeout lo mata desde el servidor, que es el único lado que
 * sigue vivo cuando el cliente ya no está.
 */
const DEFAULT_IDLE_IN_TX_TIMEOUT = "60s";

export interface ConnectOptions {
  /** Qué comando está corriendo: va al `application_name` y es lo que se ve
   *  en `pg_stat_activity` cuando hay que averiguar quién tiene la base. */
  command?: string;
  /**
   * Tope por sentencia. Default 0 (sin tope) porque una migración legítima
   * puede tardar lo que tarde; los comandos de solo lectura sí lo setean.
   */
  statementTimeout?: string;
}

/** `phoenix migrate ceft@laptop` — el `application_name` con el que la sesión
 *  se presenta. Sin esto, `pg_stat_activity` solo dice "bun" y no sirve para
 *  saber a quién matar. */
export function applicationName(command: string): string {
  let who = "?";
  try {
    who = `${userInfo().username}@${hostname()}`;
  } catch {
    // userInfo() puede fallar en un contenedor sin /etc/passwd. No es motivo
    // para no conectarse.
  }
  return `phoenix ${command} ${who}`.slice(0, 63); // NAMEDATALEN - 1
}

export function connect(url: string = databaseUrl(), options: ConnectOptions = {}): Bun.SQL {
  return new Bun.SQL(url, {
    // UNA sola conexión, a propósito. `pg_advisory_lock` es de SESIÓN: si el
    // pool reparte el trabajo entre varias conexiones, el lock queda tomado en
    // una y las migraciones corren en otra — que es tener el lock y no estar
    // protegido por él. Un CLI hace una cosa por vez; el pool no aporta nada
    // acá y sí rompe la garantía.
    max: 1,
    connection: {
      application_name: applicationName(options.command ?? "cli"),
      lock_timeout: process.env.PHOENIX_LOCK_TIMEOUT ?? DEFAULT_LOCK_TIMEOUT,
      idle_in_transaction_session_timeout:
        process.env.PHOENIX_IDLE_TX_TIMEOUT ?? DEFAULT_IDLE_IN_TX_TIMEOUT,
      statement_timeout: process.env.PHOENIX_STATEMENT_TIMEOUT ?? options.statementTimeout ?? "0",
    },
  });
}
