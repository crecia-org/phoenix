# phoenix

CLI de migraciones y schema para las bases de Crecia. Se distribuye como **un
solo ejecutable con psqldef y squawk adentro**: no hay que instalar nada más en
la máquina que lo usa.

## Por qué existe

Antes esto eran seis scripts de shell en `backend/scripts/` más una docena de
entradas en `package.json`, y para que funcionaran cada máquina tenía que tener
instalados **tres binarios en la versión correcta**. Uno de ellos, psqldef, no
podía salir de `go install ...@latest`: usamos un fork parcheado, y el comando
obvio lo pisa con el upstream, que no sabe parsear `CREATE CONSTRAINT TRIGGER`
y hace fallar el diff de la base **entera** en cuanto existe uno. La única
defensa era un párrafo en un CLAUDE.md pidiendo que no lo corrieras.

Acá el fork viaja adentro del ejecutable. No hay comando obvio que lo rompa.

## Instalar

Bajá el ejecutable de tu plataforma desde los [releases](https://github.com/crecia-org/phoenix/releases)
y ponelo en el PATH:

```bash
curl -sSfL https://github.com/crecia-org/phoenix/releases/latest/download/phoenix-linux-amd64 -o ~/.local/bin/phoenix
chmod +x ~/.local/bin/phoenix
phoenix versions   # confirma qué lleva adentro
```

Binarios disponibles: `phoenix-linux-amd64`, `phoenix-linux-arm64`,
`phoenix-darwin-amd64`, `phoenix-darwin-arm64`.

## Usar

En la raíz del repo, un `phoenix.config.ts` (lo scaffoldea `phoenix init`):

```ts
export default {
  migrationsDir: "database/migrations",
  schemaFile: "database/schema.sql",
  migrationsTable: "dbmate.schema_migrations",
  psqldefConfig: "database/psqldef-config.yml",
};
```

| Comando | Qué hace |
|---|---|
| `phoenix status` | qué está aplicado y qué no |
| `phoenix migrate` | aplica lo pendiente y re-exporta el schema |
| `phoenix rollback` | revierte la última aplicada |
| `phoenix new <nombre>` | crea un archivo de migración vacío |
| `phoenix diff` | SQL que llevaría la base a lo que dice el schema |
| `phoenix diff --check` | sale 1 si hay cualquier diferencia (CI, grueso) |
| `phoenix diff --review` | mismo diff, clasificado por riesgo y agrupado por tabla, con impacto real sobre los datos si hay `DATABASE_URL` |
| `phoenix pending` | igual que `diff --review`, pero de los archivos de migración pendientes |
| `phoenix export` | regenera el schema desde la base viva |
| `phoenix lint` | pasa las migraciones por squawk |
| `phoenix baseline` | genera el snapshot inicial (UNA vez por repo) |
| `phoenix versions` | qué versiones lleva este ejecutable adentro |

`DATABASE_URL` es obligatoria para todo lo que toca la base.

### El baseline

El baseline es el snapshot de todo lo que ya existía antes de adoptar esto.
Ejecutarlo tiene sentido en **un** caso —una base vacía— y en cualquier otro hay
que registrarlo como aplicado sin correrlo. `migrate` distingue los tres estados
solo:

| Estado | Qué hace |
|---|---|
| Ya figura aplicado | nada especial |
| Sin registrar + `public` vacío | base nueva: lo **ejecuta** |
| Sin registrar + `public` con tablas | preexistente: lo **registra** sin ejecutarlo |

En el tercer caso, antes de registrarlo compara la base viva contra el schema y
**aborta mostrando la diferencia si no coinciden**: marcarlo es afirmar "esta
base es igual al snapshot", y si no lo es, ese drift queda enterrado y toda
migración futura parte de una premisa falsa.

Flags para forzar la mano: `--baseline`, `--adopt`, y `--force` (registra pese
al drift; último recurso).

## Formato de migración

El mismo que dbmate, a propósito — una base ya migrada con dbmate sigue
funcionando sin tocar nada:

```sql
-- migrate:up
ALTER TABLE ...;

-- migrate:down
ALTER TABLE ...;
```

Cada dirección corre en su propia transacción junto con el registro en la tabla
de control: si el SQL falla no queda registrada, y si queda registrada es porque
pasó. `-- migrate:up transaction:false` desactiva eso, y es lo único que permite
un `CREATE INDEX CONCURRENTLY` (que es justo lo que el linter recomienda).

Al terminar, `migrate` y `rollback` re-exportan el schema. Si ese export falla
(psqldef no sabe parsear algún objeto, o no está disponible), se avisa y el
comando **igual sale con 0**: las migraciones ya quedaron aplicadas y
registradas, y un deploy no debe leer como fallida una base que quedó bien.
`phoenix export` solo sí sale con el error.

## Una corrida a la vez

`migrate` y `rollback` toman un **advisory lock de Postgres** antes de tocar
nada. Si ya hay otra corrida, la segunda no espera: sale de inmediato con exit
`75` y dice quién tiene la base.

```
$ phoenix migrate
! hay otra corrida de phoenix sobre esta base — no se ejecuta nada.

  corrida #3: migrate [20260101000001, 20260101000002], lanzada por phoenix migrate ceft@extreme hace 0s
  conexión: pid 93443, phoenix migrate ceft@extreme hace 00:00:04 [active]

  Si esa corrida ya no existe, el lock se libera solo al caerse su conexión.
  No hay nada que borrar a mano.
```

Exit `75` y no `1` a propósito: un script de CI puede reintentar ante "ocupado"
y no ante un fallo real.

`status`, `diff` y `pending` son de solo lectura — no toman el lock y no emiten
DDL, así que contestan con normalidad mientras hay un `migrate` en curso.

### Por qué un advisory lock y no una tabla

Es la decisión de diseño de todo esto. Un advisory lock lo libera **Postgres**
cuando se cae la conexión, aunque el proceso haya muerto con `kill -9`, la
terminal se haya cerrado o la máquina se haya apagado. Una fila que dice
"corriendo" no se entera de nada de eso y queda trabando la base hasta que
alguien entra a la db a borrarla a mano — que es exactamente el modo de falla
célebre del `DATABASECHANGELOGLOCK` de Liquibase.

Acá, matar un `migrate` a mitad y volver a correrlo no requiere ninguna
intervención: el lock ya se soltó solo, y la corrida que quedó abierta se marca
como abandonada y se sigue.

### El historial (`dbmate.migration_runs`)

Cada corrida que escribe deja una fila con **qué iba a aplicar, anotado antes de
aplicarlo**, quién la lanzó y cómo terminó. `status` muestra las últimas cinco:

```
últimas corridas:
  ok          2026-09-14 15:48:06  migrate  20260101000002 (5.0s)
              phoenix migrate ceft@extreme
  abandonada  2026-09-14 15:47:51  migrate  20260101000001, 20260101000002 (15.3s)
              phoenix migrate ceft@extreme
              el proceso terminó sin cerrar la corrida
```

Dos cosas que lo hacen útil y que son fáciles de romper si se toca:

- **Es observabilidad, nunca un candado.** Una fila vieja en `running` no
  bloquea a nadie: se reconcilia contra `pg_stat_activity` —emparejando por
  `(pid, backend_start)`, porque Postgres reusa pids— y se sigue. Quien decide
  si se puede correr es el lock.
- **Las filas se escriben FUERA de la transacción de la migración.** Si fueran
  adentro, el `ROLLBACK` de una migración fallida se llevaría puesto el registro
  del intento, que es justo el caso que uno más necesita ver después.

La tabla vive en el mismo esquema que la de control (`dbmate` por default), así
que el `target_schema: public` del repo consumidor ya la deja fuera del diff de
psqldef. No hay que declararla en `schema.sql` ni excluirla de nada.

## `phoenix doctor`

Qué está trabando la base ahora mismo. Existe para no tener que entrar a psql a
hacer arqueología con `pg_locks` cuando algo se cuelga.

```
$ phoenix doctor
quién bloquea a quién:
  pid 138150  ← bloqueado por 138144
          psql, active, hace 00:00:04
          SELECT count(*) FROM widgets
  pid 138152  ← bloqueado por 138144

  RAÍZ pid 138144  psql, idle in transaction, hace 00:06:12
          transacción abierta hace 00:06:12
          ALTER TABLE widgets ADD COLUMN bloqueante int;

Para destrabar hay que terminar la RAÍZ, no a los bloqueados:
  SELECT pg_terminate_backend(138144);
  (se imprime, no se ejecuta: matar una sesión ajena es decisión tuya)
```

Lo importante es la palabra **RAÍZ**: en una cola de bloqueos, matar al pid
equivocado no destraba nada. Se calcula con `pg_blocking_pids()` — raíz es quien
bloquea a otros sin estar bloqueado él mismo.

Muestra además las corridas de phoenix abiertas, quién tiene el advisory lock y
las sesiones `idle in transaction`. Sale `0` si no hay nada trabado y `1` si lo
hay, así que sirve como chequeo en un script.

Es de solo lectura, no toma el lock y **nunca mata nada**.

## Drift: DDL aplicado por fuera

Cada corrida que escribe guarda una huella (un SHA-256 del export reordenado)
de cómo quedó la base. La siguiente compara: si el schema cambió y no corrió
ninguna migración en el medio, el cambio lo hizo alguien a mano.

```
! la base cambió desde la corrida #2 (2026-09-14 17:06:51) sin que corriera ninguna migración en el medio.
  Alguien aplicó DDL por fuera de phoenix. Para ver qué: phoenix diff
  (si el cambio es correcto y el que quedó viejo es database/schema.sql: phoenix export)
```

**Avisa, no aborta.** Hay razones legítimas para que el schema se mueva por
fuera (una extensión que crea objetos, otra herramienta, un fix de emergencia);
lo que no puede pasar es que nadie se entere.

Tres detalles que lo hacen confiable y que es fácil romper si se toca:

- **Se hashea el export REORDENADO**, siempre, aunque el repo tenga
  `reorderExport: false`. El reordenamiento agrupa en un orden fijo y —clave—
  descarta todo lo que cuelgue del esquema de migraciones, así que la huella no
  cambia solo porque nosotros mismos insertamos una fila en `migration_runs`.
- **Se guarda la versión de psqldef junto al hash.** Actualizar el psqldef
  vendorizado cambia cómo se renderiza el DDL y por lo tanto cambia todos los
  hashes de golpe, sin que la base se haya movido. Solo se comparan corridas
  hechas con la misma versión; si difieren, lo dice y saltea el chequeo.
- **La referencia es la última corrida que dejó huella, sin pedir que sea
  exitosa.** Una corrida que falló a mitad igual dejó la base en un estado, y ese
  es el estado contra el que hay que comparar.

Cuesta un `psqldef --export` de más al empezar (~1.5s contra una base real).
`--no-drift-check` lo saltea. El export del final se reusa para la huella, así
que no hay un tercero.

### Timeouts

Ninguna espera es infinita, que era el problema de fondo: el detector de
deadlocks de Postgres solo rompe *ciclos*, y una cola de espera no es un ciclo
— no se resuelve nunca sola.

| Variable | Default | Qué hace |
|---|---|---|
| `PHOENIX_LOCK_TIMEOUT` | `10s` | Cuánto espera una sentencia por un lock. Subirlo NO destraba nada |
| `PHOENIX_IDLE_TX_TIMEOUT` | `60s` | Cuánto tolera el servidor una transacción abierta e inactiva antes de cortarla — mata desde el servidor al proceso huérfano que dejó locks tomados |
| `PHOENIX_STATEMENT_TIMEOUT` | `0` en `migrate`, `30s` en lectura | Tope por sentencia. Sin tope al migrar porque una migración legítima puede tardar lo que tarde |

El CLI además mata a los psqldef/squawk que haya spawneado antes de salir, por
señal o por excepción: antes sobrevivían al Ctrl+C con su propia conexión
abierta, esperando locks con nadie mirando.

## Desarrollo

```bash
bun install
bun run src/cli.ts --help     # usa psqldef/squawk del PATH
bun run typecheck
```

Para un ejecutable de release:

```bash
bun run vendor linux-amd64   # compila psqldef del fork + baja squawk
bun run build linux-amd64    # los mete adentro del ejecutable
```

Los dos scripts son TypeScript con [Bun Shell](https://bun.sh/docs/runtime/shell),
no bash. Solo `git` y `go` salen a la shell: comprimir y descargar los hace el
runtime (`Bun.gzipSync`, `fetch`), así que **`gzip` y `curl` no son requisitos**
— que es exactamente el problema que este repo existe para no tener.

**Un ejecutable por plataforma, y no hay forma de evitarlo.** `bun build
--compile` cross-compila el runtime de Bun, pero los binarios embebidos son
bytes concretos: un ELF de Linux adentro de un Mach-O de macOS no sirve. Por eso
`vendor.sh` y `build.sh` toman la plataforma como argumento.

Las versiones que se vendorizan están fijas en `vendor.lock.json`.

## Qué NO lleva adentro

**dbmate.** Su trabajo —listar archivos, ver qué falta, aplicarlo en una
transacción— son unas 150 líneas, y como binario son 46MB, más que psqldef y
squawk juntos. Está reimplementado en `src/migrations/`.

**psql.** Se usa `Bun.SQL`, el cliente de Postgres del runtime. Depender de que
libpq esté instalado en la máquina destino contradice el punto de distribuir un
ejecutable: `psql` "siempre está" hasta que no está.

## El reordenamiento del export

**El split respeta el dollar quoting.** Los bloques se separan por línea en
blanco, pero una línea en blanco DENTRO de un `$$...$$` es contenido, no
separador. Sin eso, cualquier función plpgsql con un párrafo en el cuerpo
—que es lo normal— salía cortada en pedazos, y los fragmentos se clasificaban
por separado: el que arranca con `PERFORM ...` no empieza con CREATE, así que
caía en el grupo "rest" y terminaba reubicado entre dos `CREATE DOMAIN`. El
archivo quedaba sintácticamente roto: ni psqldef podía volver a leerlo, ni el
baseline —que es exactamente un archivo que se ejecuta de arriba a abajo— se
podía ejecutar. `scripts/compat-test.ts` cubre el round-trip completo.

### Cómo agrupa

`export` reordena lo que devuelve psqldef antes de escribirlo: extensiones y
tipos, después las tablas, después TODAS las FK, después las funciones y al
final los triggers. psqldef agrupa por tabla en orden alfabético, así que una
FK puede apuntar a algo definido más abajo. Da igual para el diff, que compara
por identidad de objeto; es fatal para el baseline, que es exactamente un
archivo que se ejecuta de principio a fin contra una base vacía.

`CREATE CONSTRAINT TRIGGER` cuenta como trigger acá. Parece obvio y no lo es:
no empieza con `CREATE TRIGGER`, así que un clasificador que compare ese
prefijo lo manda al grupo de las tablas, antes de la función que ejecuta. El
archivo resultante falla al primer constraint trigger contra una base vacía —
y solo se nota el día que alguien levanta una base desde cero.

## Releases

`.github/workflows/release.yml` corta un release al pushear un tag `v*` (o a
mano desde la pestaña Actions). Compila las cuatro plataformas y sube los
binarios — no hace falta ningún secreto propio, `GITHUB_TOKEN` (el que GitHub
provee automáticamente para ese repo) alcanza para crear el Release.

`linux-amd64` y `darwin-arm64` se prueban de verdad: el runner los EJECUTA
(`phoenix versions`) antes de subirlos — Apple Silicon nativo para el segundo,
sin emulación. `darwin-amd64` corre bajo Rosetta, instalada en el mismo paso.
`linux-arm64` es cross-compilado y solo se valida que el binario tenga la
forma correcta (ELF arm64): ejecutarlo de verdad necesita un runner arm64
nativo, que no se asume disponible en la organización.

`.github/workflows/ci.yml` corre en cada push/PR: typecheck + un build y smoke
test de linux-amd64, para que un cambio que rompe el vendorizado se note antes
de cortar una versión.

## Reporte de riesgo (`diff --review` / `pending`)

Un diff crudo de psqldef es una lista de sentencias sin jerarquía: un
`DROP COLUMN` se ve igual que un `CREATE INDEX`. `--review` clasifica cada
sentencia en cuatro buckets (🔴 destructivo, ⛔ destructivo-pero-omitido, 🟡
riesgoso, 🟢 seguro), agrupa por tabla, y si hay `DATABASE_URL` corre queries
de solo lectura para decir **cuántas filas existentes se ven afectadas de
verdad** — no solo "esto es riesgoso" sino "esto tira 78 filas".

```bash
phoenix diff --review                          # reporte en la terminal
phoenix diff --review --only-risky             # sin el bucket seguro/aditivo
phoenix diff --review --html=report.html       # + un HTML autocontenido (para una PR)
phoenix diff --review --md=report.md           # + Markdown (GitHub-flavored)
phoenix diff --review --fail-on-impact         # gate de CI: falla solo si de
                                                #   verdad rechazaría filas
```

`phoenix pending` es el mismo reporte y las mismas flags, pero leído de los
archivos de migración que todavía no se aplicaron en vez de un diff contra
`schema.sql` — para revisar una migración que alguien ya escribió, antes de
que `migrate` la corra.

Dos gates de CI, y no son intercambiables: `diff --check` falla ante
CUALQUIER diferencia (¿está sincronizado?); `diff --review --fail-on-impact`
falla solo si un `CHECK`/`UNIQUE`/`SET NOT NULL` nuevo de verdad rechazaría
filas existentes (¿esta migración es segura de aplicar?).
