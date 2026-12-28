import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import http from 'http';
import Database from 'better-sqlite3';
import {
  createGracefulShutdown,
  registerShutdownHandlers,
  ClosableServer,
  ShutdownLogger,
} from '../src/server';
import { OperationTracker } from '../src/shutdown/operationTracker';
import { closeDatabase, setDatabaseForTesting } from '../src/data/database';

function createMockLogger(): ShutdownLogger & {
  infoCalls: Array<[string, Record<string, unknown>?]>;
  errorCalls: Array<[string, Record<string, unknown>?]>;
} {
  const infoCalls: Array<[string, Record<string, unknown>?]> = [];
  const errorCalls: Array<[string, Record<string, unknown>?]> = [];
  return {
    infoCalls,
    errorCalls,
    info: (message, meta) => {
      infoCalls.push([message, meta]);
    },
    error: (message, meta) => {
      errorCalls.push([message, meta]);
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  closeDatabase();
});

function createFreshDb(): Database {
  closeDatabase();
  const db = new Database(':memory:');
  setDatabaseForTesting(db);
  return db;
}

describe('Graceful Shutdown Lifecycle (P2.13-T7)', () => {
  it('closes HTTP server before closing SQLite and exits with 0', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        events.push('http:close:start');
        setTimeout(() => {
          events.push('http:close:end');
          cb?.();
        }, 25);
      },
      closeIdleConnections: () => {
        events.push('http:closeIdle');
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(events).toEqual(['http:close:start', 'http:closeIdle', 'http:close:end', 'db:close']);
    expect(logger.errorCalls).toHaveLength(0);
  });

  it('stops the worker before HTTP and closes SQLite only when the worker is idle', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        events.push('http:close:start');
        setTimeout(() => {
          events.push('http:close:end');
          cb?.();
        }, 25);
      },
      closeIdleConnections: () => {
        events.push('http:closeIdle');
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      stopWorker: async () => {
        events.push('worker:stop:start');
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push('worker:stop:end');
        return { idle: true, activeJobCount: 0, jobIds: [] };
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(events).toEqual([
      'worker:stop:start',
      'worker:stop:end',
      'http:close:start',
      'http:closeIdle',
      'http:close:end',
      'db:close',
    ]);
    expect(logger.errorCalls).toHaveLength(0);
  });

  it('refuses to close SQLite and exits 1 when the worker is not idle', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        events.push('http:close');
        cb?.();
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      stopWorker: async () => ({
        idle: false,
        activeJobCount: 2,
        jobIds: ['job-1', 'job-2'],
      }),
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(1);
    expect(exitCodes).toEqual([1]);
    expect(events).toEqual(['http:close']);
    expect(events).not.toContain('db:close');
    expect(logger.errorCalls.some(([message]) => message.includes('did not reach idle'))).toBe(true);
  });

  it('refuses to close SQLite and exits 1 when worker shutdown throws', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        events.push('http:close');
        cb?.();
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      stopWorker: async () => {
        throw new Error('worker stop failed');
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(1);
    expect(exitCodes).toEqual([1]);
    expect(events).toEqual(['http:close']);
    expect(events).not.toContain('db:close');
    expect(logger.errorCalls.some(([message]) => message.includes('worker shutdown failed'))).toBe(true);
  });

  it('is idempotent when multiple shutdown signals arrive concurrently', async () => {
    let httpCloseCount = 0;
    let dbCloseCount = 0;
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        httpCloseCount++;
        setTimeout(() => cb?.(), 20);
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        dbCloseCount++;
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const [c1, c2, c3] = await Promise.all([
      controller.shutdown('SIGTERM'),
      controller.shutdown('SIGINT'),
      controller.shutdown('SIGTERM'),
    ]);

    expect(c1).toBe(0);
    expect(c2).toBe(0);
    expect(c3).toBe(0);
    expect(httpCloseCount).toBe(1);
    expect(dbCloseCount).toBe(1);
    expect(exitCodes).toEqual([0]);
  });

  it('refuses to close SQLite and exits 1 when server.close() calls back with an error', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        events.push('http:close:error');
        cb?.(new Error('HTTP close failed'));
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(1);
    expect(exitCodes).toEqual([1]);
    expect(events).toEqual(['http:close:error']);
    expect(events).not.toContain('db:close');
    expect(logger.errorCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('refuses to close SQLite and exits 1 when server.close() throws synchronously', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: () => {
        events.push('http:close:throw');
        throw new Error('sync close throw');
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGINT');

    expect(code).toBe(1);
    expect(events).toEqual(['http:close:throw']);
    expect(events).not.toContain('db:close');
    expect(exitCodes).toEqual([1]);
    expect(logger.errorCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('refuses to close SQLite on HTTP timeout and exits 1', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: () => {
        events.push('http:close:hanging');
        // Never invokes callback to simulate stuck keep-alive / active request
      },
      closeAllConnections: () => {
        events.push('http:forceClose');
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      timeoutMs: 40,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(1);
    expect(exitCodes).toEqual([1]);
    expect(events).toEqual(['http:close:hanging', 'http:forceClose']);
    expect(events).not.toContain('db:close');
    expect(logger.errorCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('closes SQLite cleanly when the HTTP server is not listening or null', async () => {
    let dbClosed = false;
    let closeCalled = false;
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const notListeningServer: ClosableServer = {
      listening: false,
      close: () => {
        closeCalled = true;
      },
    };

    const controller = createGracefulShutdown({
      server: notListeningServer,
      closeDatabase: () => {
        dbClosed = true;
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(0);
    expect(closeCalled).toBe(false);
    expect(dbClosed).toBe(true);
    expect(exitCodes).toEqual([0]);

    let nullServerDbClosed = false;
    const nullController = createGracefulShutdown({
      server: null,
      closeDatabase: () => {
        nullServerDbClosed = true;
      },
      exit: () => undefined,
      logger: createMockLogger(),
    });
    expect(await nullController.shutdown('SIGINT')).toBe(0);
    expect(nullServerDbClosed).toBe(true);
  });

  it('logs SQLite close failures safely and exits with code 1 after attempting close', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        events.push('http:closed');
        cb?.();
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close:attempt');
        throw new Error('disk I/O error during close');
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGTERM');

    expect(code).toBe(1);
    expect(events).toEqual(['http:closed', 'db:close:attempt']);
    expect(exitCodes).toEqual([1]);
    expect(logger.errorCalls).toEqual([
      [
        'SQLite database close failed',
        { name: 'Error', message: 'disk I/O error during close' },
      ],
    ]);
  });

  it('handles shutdown signal received while startup is still pending', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    let resolveStartup!: () => void;
    const waitForStartup = new Promise<void>((resolve) => {
      resolveStartup = resolve;
    });

    const fakeServer: ClosableServer = {
      listening: false,
      close: (cb) => {
        events.push('http:close');
        fakeServer.listening = false;
        cb?.();
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        events.push('db:close');
      },
      timeoutMs: 500,
      waitForStartup,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const shutdownPromise = controller.shutdown('SIGTERM');
    expect(controller.isShuttingDown()).toBe(true);
    expect(events).toEqual([]);

    // Startup finishes after signal arrived
    fakeServer.listening = true;
    resolveStartup();

    const code = await shutdownPromise;
    expect(code).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(events).toEqual(['http:close', 'db:close']);
  });

  it('registers SIGTERM and SIGINT handlers once and cleanly removes them', async () => {
    const fakeProcess = new EventEmitter();
    const received: string[] = [];
    const shutdown = vi.fn(async (signal: NodeJS.Signals) => {
      received.push(signal);
      return 0;
    });

    const unregister = registerShutdownHandlers(
      shutdown,
      fakeProcess as unknown as Pick<NodeJS.Process, 'on' | 'removeListener'>
    );

    expect(fakeProcess.listenerCount('SIGTERM')).toBe(1);
    expect(fakeProcess.listenerCount('SIGINT')).toBe(1);

    fakeProcess.emit('SIGTERM');
    fakeProcess.emit('SIGINT');
    await Promise.resolve();

    expect(received).toEqual(['SIGTERM', 'SIGINT']);

    unregister();
    unregister();
    expect(fakeProcess.listenerCount('SIGTERM')).toBe(0);
    expect(fakeProcess.listenerCount('SIGINT')).toBe(0);
  });

  it('drains a real in-flight HTTP request before closing SQLite', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });

    const server = http.createServer((_req, res) => {
      events.push('request:received');
      void responseGate.then(() => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        events.push('request:responded');
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Unexpected server address');
    }

    const controller = createGracefulShutdown({
      server,
      closeDatabase: () => {
        events.push('db:close');
      },
      timeoutMs: 2000,
      exit: (code) => exitCodes.push(code),
      logger: createMockLogger(),
    });

    const responsePromise = fetch(`http://127.0.0.1:${address.port}/slow`).then((r) => r.text());

    // Wait until server has accepted the request
    await new Promise((resolve) => setTimeout(resolve, 25));
    const shutdownPromise = controller.shutdown('SIGTERM');

    // Database must NOT close while request is still in flight
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual(['request:received']);

    releaseResponse();
    expect(await responsePromise).toBe('ok');
    expect(await shutdownPromise).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(events).toEqual(['request:received', 'request:responded', 'db:close']);

    server.close(() => undefined);
  });

  // ----- Operation tracker integration tests -----

  function createRealServer(
    tracker: OperationTracker,
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>
  ): Promise<{ server: http.Server; port: number }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        res.setHeader('Connection', 'close');
        try {
          await handler(req, res);
        } catch {
          if (!res.writableEnded) {
            try {
              res.writeHead(500).end();
            } catch {
              /* ignored */
            }
          }
        }
      });
      server.listen(0, '127.0.0.1', (err) => {
        if (err) {
          reject(err);
          return;
        }
        const addr = server.address();
        const port = typeof addr === 'string' ? 0 : addr.port;
        resolve({ server, port });
      });
    });
  }

  it('ferme SQLite après la fin normale d\'un handler HTTP actif', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let opRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      opRelease = resolve;
    });
    let respondResolve!: () => void;
    const responded = new Promise<void>((resolve) => {
      respondResolve = resolve;
    });

    const { server, port } = await createRealServer(tracker, async (req, res) => {
      const op = tracker.beginOperation();
      if (!op) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      respondResolve();
      await releaseGate;
      op.release();
    });

    try {
      const responsePromise = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      await responded;
      await delay(50);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 5000,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(50);
      // L'opération du handler est encore active : SQLite doit rester ouverte.
      expect(db.open).toBe(true);

      opRelease();
      expect(await responsePromise).toBe('ok');
      expect(await shutdownPromise).toBe(0);
      expect(db.open).toBe(false);
    } finally {
      server.close(() => undefined);
    }
  });

  it('garde SQLite ouverte pendant qu\'un handler asynchrone continue après un await', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let opRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      opRelease = resolve;
    });
    let respondResolve!: () => void;
    const responded = new Promise<void>((resolve) => {
      respondResolve = resolve;
    });

    const { server, port } = await createRealServer(tracker, async (req, res) => {
      const op = tracker.beginOperation();
      if (!op) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      respondResolve();
      // Le handler poursuit un traitement asynchrone après avoir envoyé la réponse.
      await releaseGate;
      op.release();
    });

    try {
      const responsePromise = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.text());
      await responded;
      await delay(50);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 5000,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(100);
      // SQLite doit rester ouverte tant que le handler exécute encore du code.
      expect(db.open).toBe(true);

      opRelease();
      expect(await responsePromise).toBe('ok');
      expect(await shutdownPromise).toBe(0);
      expect(db.open).toBe(false);
    } finally {
      server.close(() => undefined);
    }
  });

  it('ne ferme pas SQLite prématurément quand le client se déconnecte pendant un traitement DB', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let opRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      opRelease = resolve;
    });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });

    const { server, port } = await createRealServer(tracker, async (req, res) => {
      const op = tracker.beginOperation();
      if (!op) {
        res.writeHead(503).end();
        return;
      }
      try {
        enteredResolve();
        // Le client s'est déconnecté mais le handler poursuit son travail DB.
        await releaseGate;
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('ok');
        }
      } finally {
        op.release();
      }
    });

    try {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/', method: 'GET' },
        (res) => {
          res.resume();
        }
      );
      req.on('error', () => {
        /* client disconnected intentionally */
      });
      req.end();
      await entered;
      await delay(25);
      // Déconnexion client pendant que le handler continue.
      req.destroy();
      await delay(50);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 5000,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(100);
      // SQLite doit rester ouverte malgré la déconnexion du client.
      expect(db.open).toBe(true);

      opRelease();
      const code = await shutdownPromise;
      expect(code).toBe(0);
      expect(db.open).toBe(false);
    } finally {
      server.close(() => undefined);
    }
  });

  it('ferme SQLite seulement après la fin de plusieurs requêtes actives simultanément', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const concurrency = 5;
    const releaseOps: Array<() => void> = [];
    let responded = 0;
    const allResponded = new Promise<void>((resolve) => {
      const markResponded = () => {
        if (++responded >= concurrency) {
          resolve();
        }
      };
      for (let i = 0; i < concurrency; i++) {
        releaseOps.push(markResponded);
      }
    });

    const { server, port } = await createRealServer(tracker, async (req, res) => {
      const op = tracker.beginOperation();
      if (!op) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      releaseOps[0]?.();
      // Chaque requête garde son opération active jusqu'à libération explicite.
      await new Promise<void>((resolve) => {
        releaseOps.push(resolve);
      });
      op.release();
    });

    try {
      const requests = Array.from({ length: concurrency }, (_, i) =>
        fetch(`http://127.0.0.1:${port}/concurrent/${i}`).then((r) => r.text())
      );
      await allResponded;
      await delay(50);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 5000,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(100);
      expect(db.open).toBe(true);

      // Libérer les opérations en attente (les `markResponded` doivent être ignorés,
      // seules les libérations d'opération décrémentent le compteur).
      const opReleases = releaseOps.slice(concurrency);
      for (const release of opReleases) {
        release();
      }
      await Promise.all(requests);
      expect(await shutdownPromise).toBe(0);
      expect(db.open).toBe(false);
    } finally {
      server.close(() => undefined);
    }
  });

  it('garde SQLite ouverte en cas de timeout HTTP avec handler actif', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let opRelease!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      opRelease = resolve;
    });

    const { server, port } = await createRealServer(tracker, async (_req, res) => {
      const op = tracker.beginOperation();
      if (!op) {
        res.writeHead(503).end();
        return;
      }
      // Le handler ne répond jamais : la connexion reste ouverte.
      await holdGate;
      op.release();
      try {
        if (!res.writableEnded) {
          res.writeHead(200).end();
        }
      } catch {
        /* client already gone */
      }
    });

    try {
      const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, () => undefined);
      req.on('error', () => {
        /* connection kept open intentionally until shutdown forces it closed */
      });
      req.end();
      await delay(50);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 150,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const code = await controller.shutdown('SIGTERM');
      expect(code).toBe(1);
      // SQLite doit rester ouverte : le drainage HTTP a échoué.
      expect(db.open).toBe(true);

      opRelease();
    } finally {
      server.close(() => undefined);
    }
  });

  it('garde SQLite ouverte en cas de timeout du drainage DB', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const holdGate = new Promise<void>(() => {
      /* opération jamais libérée */
    });
    let opRelease!: () => void;
    const neverRelease = new Promise<void>((resolve) => {
      opRelease = resolve;
    });
    // `neverRelease` n'est jamais résolu pour simuler une opération DB bloquée.
    const _holdGate = holdGate;

    const { server, port } = await createRealServer(tracker, async (req, res) => {
      const op = tracker.beginOperation();
      if (!op) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      // Opération DB bloquée, jamais relâchée.
      await neverRelease;
      op.release();
    });

    try {
      const responsePromise = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      await responsePromise;
      await delay(50);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 150,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const code = await controller.shutdown('SIGTERM');
      expect(code).toBe(1);
      expect(db.open).toBe(true);

      // Nettoyer l'opération bloquée pour ne pas laisser le handler pendre.
      opRelease();
    } finally {
      server.close(() => undefined);
      void _holdGate;
    }
  });

  it('garde SQLite ouverte quand server.close() retourne une erreur', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();

    const fakeServer: ClosableServer = {
      listening: true,
      close: (cb) => {
        cb?.(new Error('HTTP close failed'));
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase,
      stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
      timeoutMs: 500,
      exit: (code) => undefined,
      logger: createMockLogger(),
      operationTracker: tracker,
    });

    const code = await controller.shutdown('SIGTERM');
    expect(code).toBe(1);
    expect(db.open).toBe(true);
  });

  it('libère correctement le compteur d\'opérations quand un handler échoue', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let opRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      opRelease = resolve;
    });

    const { server, port } = await createRealServer(tracker, async (req, res) => {
      const op = tracker.beginOperation();
      if (!op) {
        res.writeHead(503).end();
        return;
      }
      // Le handler lève une erreur mais doit libérer son opération dans un finally.
      try {
        throw new Error('handler failure');
      } finally {
        op.release();
      }
    });

    try {
      let fetchError: unknown = null;
      try {
        await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      } catch (err) {
        fetchError = err;
      }
      expect(fetchError).toBeNull();

      await delay(50);
      expect(tracker.getActiveCount()).toBe(0);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 5000,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(db.open).toBe(false);
    } finally {
      server.close(() => undefined);
    }
  });

  it('ferme SQLite normalement quand aucun handler ni opération n\'est actif', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();

    const { server, port } = await createRealServer(tracker, async (_req, res) => {
      res.writeHead(200).end('ok');
    });

    try {
      await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      await delay(50);

      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 5000,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(db.open).toBe(false);
    } finally {
      server.close(() => undefined);
    }
  });

  it('interdit la fermeture SQLite quand le worker n\'est pas idle', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();

    const { server, port } = await createRealServer(tracker, async (_req, res) => {
      res.writeHead(200).end('ok');
    });

    try {
      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({
          idle: false,
          activeJobCount: 3,
          jobIds: ['job-1', 'job-2', 'job-3'],
        }),
        timeoutMs: 5000,
        exit: (code) => undefined,
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(1);
      expect(db.open).toBe(true);
    } finally {
      server.close(() => undefined);
    }
  });

  it('est idempotent quand les signaux SIGTERM et SIGINT arrivent en concurrence', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const exitCodes: number[] = [];

    const { server, port } = await createRealServer(tracker, async (_req, res) => {
      res.writeHead(200).end('ok');
    });

    try {
      const controller = createGracefulShutdown({
        server,
        closeDatabase,
        stopWorker: async () => ({ idle: true, activeJobCount: 0, jobIds: [] }),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const [c1, c2, c3] = await Promise.all([
        controller.shutdown('SIGTERM'),
        controller.shutdown('SIGINT'),
        controller.shutdown('SIGTERM'),
      ]);

      expect(c1).toBe(0);
      expect(c2).toBe(0);
      expect(c3).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(db.open).toBe(false);
    } finally {
      server.close(() => undefined);
    }
  });

  it('refuse toute nouvelle opération après le début du shutdown', () => {
    const tracker = new OperationTracker();
    const op = tracker.beginOperation();
    expect(op).not.toBeNull();
    expect(tracker.getActiveCount()).toBe(1);

    tracker.beginShutdown();
    expect(tracker.isShuttingDown()).toBe(true);
    expect(tracker.beginOperation()).toBeNull();
    expect(tracker.getActiveCount()).toBe(1);

    op!.release();
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('résout le drain immédiatement quand aucune opération n\'est active', async () => {
    const tracker = new OperationTracker();
    tracker.beginShutdown();
    expect(await tracker.waitForDrain(100)).toBe('completed');
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('attend la libération des opérations avant de considérer le drain terminé', async () => {
    const tracker = new OperationTracker();
    const op = tracker.beginOperation();
    expect(op).not.toBeNull();

    const drainPromise = tracker.waitForDrain(1000);
    await delay(25);
    // Drain pas encore terminé car l'opération est active.
    expect(tracker.getActiveCount()).toBe(1);

    op.release();
    expect(await drainPromise).toBe('completed');
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('respecte le timeout du drain et laisse le compteur actif', async () => {
    const tracker = new OperationTracker();
    const op = tracker.beginOperation();
    expect(op).not.toBeNull();

    const outcome = await tracker.waitForDrain(30);
    expect(outcome).toBe('timeout');
    expect(tracker.getActiveCount()).toBe(1);

    op.release();
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('ignore les doubles libérations d\'un même handle d\'opération', () => {
    const tracker = new OperationTracker();
    const op = tracker.beginOperation();
    expect(op).not.toBeNull();
    expect(tracker.getActiveCount()).toBe(1);

    op.release();
    expect(tracker.getActiveCount()).toBe(0);
    op.release();
    op.release();
    expect(tracker.getActiveCount()).toBe(0);
  });
});
