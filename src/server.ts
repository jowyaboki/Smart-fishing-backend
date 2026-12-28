import { createApp } from './app';
import { config } from './config';
import { closeDatabase, getDatabase } from './data/database';
import { HydrographicRepository } from './data/hydrographicRepository';
import { ValidationJobRepository } from './data/validationJobRepository';
import { EmpiricalValidationEngine } from './services/hydrographic/empiricalValidationService';
import { HydrographicValidationJobWorker } from './services/hydrographic/validationJobWorker';

export const SHUTDOWN_TIMEOUT_MS = 10000;

export interface ClosableServer {
  listening: boolean;
  close(callback?: (err?: Error) => void): unknown;
  closeAllConnections?: () => void;
  closeIdleConnections?: () => void;
}

export interface ShutdownLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
}

export interface GracefulShutdownOptions {
  server: ClosableServer | null | undefined;
  closeDatabase: () => void;
  stopWorker?: () => Promise<void>;
  timeoutMs?: number;
  exit?: (code: number) => void;
  logger?: ShutdownLogger;
  waitForStartup?: Promise<void>;
}

export interface GracefulShutdownController {
  shutdown: (signal: string, options?: { isError?: boolean }) => Promise<number>;
  isShuttingDown: () => boolean;
}

const defaultLogger: ShutdownLogger = {
  info: (message, meta) => {
    if (meta) {
      console.info(message, meta);
      return;
    }
    console.info(message);
  },
  error: (message, meta) => {
    if (meta) {
      console.error(message, meta);
      return;
    }
    console.error(message);
  },
};

function formatSafeError(err: unknown): { name: string; message: string } {
  if (err instanceof Error) {
    return {
      name: err.name || 'Error',
      message: err.message || 'Unknown error',
    };
  }
  return {
    name: 'Error',
    message: typeof err === 'string' && err.trim() !== '' ? err : 'Unknown error',
  };
}

function waitWithTimeout(
  promise: Promise<void>,
  timeoutMs: number
): Promise<'completed' | 'timeout'> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve('timeout');
    }, timeoutMs);
    timer.unref?.();

    promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve('completed');
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve('completed');
      }
    );
  });
}

function closeHttpServer(
  server: ClosableServer,
  timeoutMs: number,
  logger: ShutdownLogger
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let hadError = false;
    let idleInterval: ReturnType<typeof setInterval> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (idleInterval !== undefined) {
        clearInterval(idleInterval);
      }
      resolve(hadError);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      hadError = true;
      logger.error('Graceful HTTP shutdown timed out; forcing connection closure', {
        timeoutMs,
      });
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch (err) {
          logger.error('Failed to force close HTTP connections', formatSafeError(err));
        }
      }
      finish();
    }, timeoutMs);
    timer.unref?.();

    const closeIdle = () => {
      if (typeof server.closeIdleConnections !== 'function') return;
      try {
        server.closeIdleConnections();
      } catch (err) {
        logger.error('Failed to close idle HTTP connections', formatSafeError(err));
      }
    };

    try {
      server.close((err?: Error) => {
        if (err) {
          hadError = true;
          logger.error('HTTP server close returned an error', formatSafeError(err));
        }
        finish();
      });

      closeIdle();
      if (typeof server.closeIdleConnections === 'function' && !settled) {
        idleInterval = setInterval(closeIdle, 100);
        idleInterval.unref?.();
      }
    } catch (err) {
      hadError = true;
      logger.error('HTTP server close threw synchronously', formatSafeError(err));
      finish();
    }
  });
}

export function createGracefulShutdown(
  options: GracefulShutdownOptions
): GracefulShutdownController {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : SHUTDOWN_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const logger = options.logger ?? defaultLogger;

  let shutdownPromise: Promise<number> | null = null;

  const shutdown = (signal: string, callOptions?: { isError?: boolean }): Promise<number> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      let hadError = callOptions?.isError === true;
      logger.info('Shutdown initiated', { signal });

      let startupTimedOut = false;
      if (options.waitForStartup) {
        const startupOutcome = await waitWithTimeout(options.waitForStartup, timeoutMs);
        if (startupOutcome === 'timeout') {
          startupTimedOut = true;
          hadError = true;
          logger.error('Timed out waiting for HTTP server startup during shutdown', {
            timeoutMs,
          });
          if (options.server && typeof options.server.closeAllConnections === 'function') {
            try {
              options.server.closeAllConnections();
            } catch (err) {
              logger.error('Failed to force close HTTP connections', formatSafeError(err));
            }
          }
        }
      }

if (!startupTimedOut && options.stopWorker) {
        try {
          await options.stopWorker();
        } catch (err) {
          hadError = true;
          logger.error('Job worker shutdown failed', formatSafeError(err));
        }
      }

      if (!startupTimedOut && options.server && options.server.listening) {
        const httpHadError = await closeHttpServer(options.server, timeoutMs, logger);
        if (httpHadError) {
          hadError = true;
        }
      }

      try {
        options.closeDatabase();
      } catch (err) {
        hadError = true;
        logger.error('SQLite database close failed', formatSafeError(err));
      }

      const exitCode = hadError ? 1 : 0;
      exit(exitCode);
      return exitCode;
    })();

    return shutdownPromise;
  };

  return {
    shutdown,
    isShuttingDown: () => shutdownPromise !== null,
  };
}

export function registerShutdownHandlers(
  shutdown: (signal: NodeJS.Signals) => Promise<number>,
  processRef: Pick<NodeJS.Process, 'on' | 'removeListener'> = process
): () => void {
  const onSigterm = () => {
    void shutdown('SIGTERM');
  };
  const onSigint = () => {
    void shutdown('SIGINT');
  };

  processRef.on('SIGTERM', onSigterm);
  processRef.on('SIGINT', onSigint);

  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    processRef.removeListener('SIGTERM', onSigterm);
    processRef.removeListener('SIGINT', onSigint);
  };
}

let activeSignalCleanup: (() => void) | null = null;

export function startServer(): {
  controller: GracefulShutdownController;
  unregisterHandlers: () => void;
} {
  if (activeSignalCleanup) {
    activeSignalCleanup();
    activeSignalCleanup = null;
  }

  const db = getDatabase();
  const repo = new HydrographicRepository(db);
  const engine = new EmpiricalValidationEngine(repo);
  const worker = new HydrographicValidationJobWorker({
    repo: new ValidationJobRepository(db),
    validationEngine: engine,
  });
  worker.start();

  const app = createApp({ jobWorker: worker });
  let resolveStartup!: () => void;
  const startupPromise = new Promise<void>((resolve) => {
    resolveStartup = resolve;
  });

  const server = app.listen(config.port);

  const controller = createGracefulShutdown({
    server,
    closeDatabase,
    stopWorker: () => worker.stop(5000),
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    waitForStartup: startupPromise,
  });

  const unregisterHandlers = registerShutdownHandlers((signal) => controller.shutdown(signal));
  activeSignalCleanup = unregisterHandlers;

  server.once('listening', () => {
    resolveStartup();
    if (!controller.isShuttingDown()) {
      console.log(`Smart Fishing Morocco backend listening on port ${config.port} [${config.nodeEnv}]`);
    }
  });

  server.once('error', (err: Error) => {
    resolveStartup();
    defaultLogger.error('HTTP server failed to start', formatSafeError(err));
    unregisterHandlers();
    if (activeSignalCleanup === unregisterHandlers) {
      activeSignalCleanup = null;
    }
    void controller.shutdown('STARTUP_ERROR', { isError: true });
  });

  return { controller, unregisterHandlers };
}

if (typeof require !== 'undefined' && require.main === module) {
  startServer();
}
