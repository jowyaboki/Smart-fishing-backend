import type { Request } from 'express';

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

/**
 * Augmente l'interface Request Express pour y ajouter l'accès au tracker d'opérations
 * injecté via createApp({ operationTracker }).
 * Les routeurs et handlers peuvent ainsi appeler req.operationTracker.beginOperation()
 * pour enregistrer une opération DB différée qui restera active jusqu'à son relâchement explicite.
 */
declare global {
  namespace Express {
    interface Request {
      operationTracker?: OperationTracker;
    }
  }
}

export type TrackedOperationOutcome<T> =
  | { ran: true; result: T }
  | { ran: false; reason: 'shutdown' };

/**
 * Exécute une opération différée susceptible d'utiliser SQLite après l'envoi
 * de la réponse HTTP. Le handle d'opération est libéré dans un finally.
 * Si le tracker injecté est en cours de shutdown, l'opération est refusée
 * (sans exécution) et le résultat indique le refus.
 * Sans tracker injecté (createApp appelé sans option), l'opération s'exécute
 * sans suivi (pas de risque de fermeture prématurée de SQLite par le shutdown).
 *
 * @param req - la requête HTTP (doit contenir req.operationTracker)
 * @param operation - la fonction asynchrone à exécuter (accès SQLite, etc.)
 * @returns un résultat indiquant si l'opération a été exécutée et le résultat ou le motif du refus.
 */
export async function runTrackedOperation<T>(
  req: Request,
  operation: () => Promise<T>
): Promise<TrackedOperationOutcome<T>> {
  const tracker = req.operationTracker;
  if (!tracker) {
    return { ran: true, result: await operation() };
  }
  const handle = tracker.beginOperation();
  if (!handle) {
    return { ran: false, reason: 'shutdown' };
  }
  try {
    return { ran: true, result: await operation() };
  } finally {
    handle.release();
  }
}
