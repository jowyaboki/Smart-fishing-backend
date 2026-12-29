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
  | { ran: false; reason: 'shutdown' | 'untracked' };

/**
 * Exécute une opération différée susceptible d'utiliser SQLite après l'envoi
 * de la réponse HTTP. Le handle d'opération est libéré dans un finally.
 *
 * Convention d'utilisation sûre :
 * - Lorsqu'un appelant attend le résultat avec `await`, les rejets de
 *   `operation()` sont propagés tels quels après la libération du handle.
 * - Pour un lancement différé sans `await` après la réponse HTTP (fire-and-forget),
 *   NE PAS écrire `void runTrackedOperation(req, op)` sans gestionnaire de rejet,
 *   sous peine de provoquer un `unhandledRejection`. Utiliser plutôt
 *   `runDetachedTrackedOperation(req, op, onError, onOutcome?)` ou attacher
 *   explicitement `.catch(onError)`.
 *
 * Comportements possibles (fail-closed) :
 * - `req.operationTracker` absent : l'opération N'EST PAS exécutée et le
 *   résultat signale explicitement l'absence de tracking disponible
 *   (`{ ran: false, reason: 'untracked' }`). Aucune exécution silencieuse
 *   sans suivi n'est possible.
 * - Le tracker est en cours de shutdown (`beginShutdown()` déjà appelé) :
 *   `beginOperation()` retourne null, l'opération N'EST PAS exécutée et le
 *   résultat signale le refus (`{ ran: false, reason: 'shutdown' }`).
 * - Tracker présent et opération admise : l'opération est exécutée sous suivi ;
 *   le handle est libéré dans un finally, y compris en cas d'erreur.
 *   Si `operation()` rejette, l'erreur d'origine est propagée telle quelle
 *   (aucune cause n'est masquée) après la libération du handle.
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
    return { ran: false, reason: 'untracked' };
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

export type DetachedCallbackSource = 'onError' | 'onOutcome';

export type DetachedCallbackErrorReporter = (
  callbackError: unknown,
  source: DetachedCallbackSource
) => unknown;

function defaultCallbackErrorReporter(
  callbackError: unknown,
  source: DetachedCallbackSource,
  label = `Secondary error in ${source} callback:`
): void {
  try {
    console.error(`[operationTracker] ${label}`, callbackError);
  } catch {
    // Best-effort terminal sink: si console.error échoue lui-même, aucune
    // garantie supplémentaire de notification n'est possible sans risque
    // d'unhandledRejection.
  }
}

async function reportSecondaryCallbackError(
  reporter: DetachedCallbackErrorReporter | undefined,
  callbackError: unknown,
  source: DetachedCallbackSource
): Promise<void> {
  if (!reporter) {
    defaultCallbackErrorReporter(callbackError, source);
    return;
  }
  try {
    await reporter(callbackError, source);
  } catch (reporterError: unknown) {
    defaultCallbackErrorReporter(callbackError, source);
    defaultCallbackErrorReporter(
      reporterError,
      source,
      `Secondary error reporter failed while reporting ${source} error:`
    );
  }
}

async function invokeCallbackSafely<A>(
  callback: ((arg: A) => unknown) | undefined,
  arg: A,
  source: DetachedCallbackSource,
  reporter: DetachedCallbackErrorReporter | undefined
): Promise<void> {
  if (!callback) {
    return;
  }
  try {
    await callback(arg);
  } catch (callbackError: unknown) {
    await reportSecondaryCallbackError(reporter, callbackError, source);
  }
}

/**
 * Lance une opération différée suivie après l'envoi de la réponse HTTP en
 * imposant un gestionnaire d'erreur explicite `onError`.
 *
 * Cycle de vie du suivi (`OperationHandle`) :
 * - Si `req.operationTracker` est absent (`'untracked'`) ou si le shutdown a
 *   déjà commencé (`'shutdown'`), `operation()` N'EST PAS exécutée (fail-closed,
 *   aucune opération DB non suivie) ; `onOutcome` (si fourni) est appelé avec
 *   `{ ran: false, reason }` et `onError` n'est pas appelé.
 * - Si un handle est acquis, le suivi reste actif pendant toute la durée de :
 *   1) `operation()`,
 *   2) `onError(error)` (si `operation()` rejette) ou `onOutcome(outcome)`
 *      (si `operation()` réussit),
 *   3) `onCallbackError(callbackError, source)` (si `onError` ou `onOutcome`
 *      échoue de manière synchrone ou asynchrone).
 *   Le handle est libéré exactement une fois dans un `finally` après la fin
 *   complète des callbacks concernés, empêchant le shutdown de fermer SQLite
 *   pendant leur exécution.
 * - Toutes les erreurs de `onError`, `onOutcome` et `onCallbackError` (throw
 *   synchrone, Promise rejetée immédiate ou différée) sont isolées et
 *   signalées via `onCallbackError` ou `console.error` best-effort, sans
 *   jamais produire d'`unhandledRejection`.
 */
export function runDetachedTrackedOperation<T = void>(
  req: Request,
  operation: () => Promise<T>,
  onError: (error: unknown) => unknown,
  onOutcome?: (outcome: TrackedOperationOutcome<T>) => unknown,
  onCallbackError?: DetachedCallbackErrorReporter
): void {
  const tracker = req.operationTracker;
  if (!tracker) {
    void invokeCallbackSafely(
      onOutcome,
      { ran: false, reason: 'untracked' },
      'onOutcome',
      onCallbackError
    );
    return;
  }

  const handle = tracker.beginOperation();
  if (!handle) {
    void invokeCallbackSafely(
      onOutcome,
      { ran: false, reason: 'shutdown' },
      'onOutcome',
      onCallbackError
    );
    return;
  }

  void (async () => {
    try {
      let result: T;
      try {
        result = await operation();
      } catch (error: unknown) {
        await invokeCallbackSafely(
          onError,
          error,
          'onError',
          onCallbackError
        );
        return;
      }
      await invokeCallbackSafely(
        onOutcome,
        { ran: true, result },
        'onOutcome',
        onCallbackError
      );
    } finally {
      handle.release();
    }
  })();
}
