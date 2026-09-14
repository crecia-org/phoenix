/**
 * Registro de los procesos que el CLI spawnea (psqldef, squawk).
 *
 * Existe por una razón concreta: `Bun.spawn` no ata la vida del hijo a la del
 * padre. Cuando el CLI moría —Ctrl+C, terminal cerrada, kill— el psqldef que
 * había lanzado seguía vivo, con su PROPIA conexión abierta a la base,
 * esperando por locks que ya nadie iba a soltar. Eso es el proceso huérfano
 * que hay que ir a matar a mano.
 *
 * Con esto, cualquier salida del padre —normal, por excepción o por señal—
 * pasa por `killAll()`.
 */

const alive = new Set<Bun.Subprocess>();

export function track<T extends Bun.Subprocess>(proc: T): T {
  alive.add(proc);
  void proc.exited.then(() => alive.delete(proc));
  return proc;
}

export function killAll(signal: NodeJS.Signals = "SIGTERM"): void {
  for (const proc of alive) {
    try {
      proc.kill(signal);
    } catch {
      // Ya estaba muerto. Es el caso feliz.
    }
  }
  alive.clear();
}

export function aliveCount(): number {
  return alive.size;
}
