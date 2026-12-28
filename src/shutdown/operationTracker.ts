export interface OperationHandle {
  release: () => void;
}

export interface OperationTracker {
  /**
   * Enregistre une nouvelle opération applicative susceptible d'utiliser SQLite.
   * Retourne null quand le shutdown a déjà commencé (refus explicite).
   * Le handle retourné doit être relâché exactement une fois quand l'opération
   * est terminée (double appel ignoré en toute sécurité).
   */
  beginOperation(): OperationHandle | null;

  /**
   * Marque le début du shutdown : aucune nouvelle opération n'est plus admise.
   * Les opérations déjà admises doivent pouvoir se terminer.
   */
  beginShutdown(): void;

  /**
   * Attend que toutes les opérations admises soient terminées.
   * Résout 'completed' quand le compteur atteint 0, 'timeout' sinon.
   */
  waitForDrain(timeoutMs: number): Promise<'completed' | 'timeout'>;

  getActiveCount(): number;
  isShuttingDown(): boolean;
}

/**
 * Compteur explicite d'opérations applicatives susceptibles d'utiliser SQLite.
 * Utilisé par le shutdown gracieux pour décider s'il est sûr de fermer la base.
 */
export class OperationTracker implements OperationTracker {
  private active = 0;
  private shuttingDown = false;
  private waiters: Array<(value: void) => void> = [];

  beginOperation(): OperationHandle | null {
    if (this.shuttingDown) {
      return null;
    }
    this.active++;
    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.active--;
        this.resolveWaiters();
      },
    };
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  waitForDrain(timeoutMs: number): Promise<'completed' | 'timeout'> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        resolve('timeout');
      }, timeoutMs);

      const complete = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve('completed');
      };

      if (this.active === 0) {
        complete();
        return;
      }

      this.waiters.push(complete);

      // Une release peut être intervenue entre le premier check et l'enregistrement.
      if (this.active === 0) {
        complete();
      }
    });
  }

  getActiveCount(): number {
    return this.active;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  private resolveWaiters(): void {
    if (this.active !== 0) {
      return;
    }
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      waiter();
    }
  }
}
