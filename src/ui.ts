/** Salida del CLI. Los mensajes van a stderr salvo lo que es DATO (el SQL de
 *  `diff`, el schema de `export`), que va a stdout para poder pipearlo. */
const useColor = process.stderr.isTTY === true && process.env.NO_COLOR == null;

const paint = (code: string, text: string): string => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

export const dim = (t: string): string => paint("2", t);
export const bold = (t: string): string => paint("1", t);
export const red = (t: string): string => paint("31", t);
export const green = (t: string): string => paint("32", t);
export const yellow = (t: string): string => paint("33", t);

export function info(message: string): void {
  process.stderr.write(`${message}\n`);
}

export function warn(message: string): void {
  process.stderr.write(`${yellow("!")} ${message}\n`);
}

export function fail(message: string): void {
  process.stderr.write(`${red("✗")} ${message}\n`);
}

export function ok(message: string): void {
  process.stderr.write(`${green("✓")} ${message}\n`);
}

export function indent(text: string, prefix = "    "): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? line : prefix + line))
    .join("\n");
}

/**
 * Una antigüedad legible a partir de segundos.
 *
 * Se formatea acá y no con `to_char(interval, 'HH24:MI:SS')` en SQL porque ese
 * formato DESCARTA los días: `to_char(interval '3 days 4 hours', 'HH24:MI:SS')`
 * devuelve "04:00:00". Un lock tomado hace tres días mostrándose como cuatro
 * horas es justo el dato que uno mira para decidir si matar una sesión.
 */
export function formatAge(seconds: number | null): string | null {
  if (seconds == null || !Number.isFinite(seconds)) return null;
  const total = Math.max(0, Math.floor(seconds));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s2 = total % 60;

  if (d > 0) return `${String(d)}d ${String(h)}h`;
  if (h > 0) return `${String(h)}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${String(m)}m ${String(s2).padStart(2, "0")}s`;
  return `${String(s2)}s`;
}
