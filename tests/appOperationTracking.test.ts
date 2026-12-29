import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import http from 'http';
import Database from 'better-sqlite3';
import { createApp } from '../src/app';
import {
  createGracefulShutdown,
  ClosableServer,
  ShutdownLogger,
} from '../src/server';
import {
  OperationHandle,
  OperationTracker,
  runDetachedTrackedOperation,
  runTrackedOperation,
} from '../src/shutdown/operationTracker';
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

async function waitUntil(
  condition: () => boolean,
  timeoutMs = 5000,
  intervalMs = 10
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await delay(intervalMs);
  }
  throw new Error('waitUntil timed out');
}

function idleWorker() {
  return async () => ({ idle: true, activeJobCount: 0, jobIds: [] });
}

const notListeningServer: ClosableServer = {
  listening: false,
  close: (cb) => {
    cb?.();
  },
};

afterEach(() => {
  closeDatabase();
});

function createFreshDb(): Database {
  closeDatabase();
  const db = new Database(':memory:');
  setDatabaseForTesting(db);
  return db;
}

describe('createApp() operation tracking middleware integration (P0-03 R1)', () => {
  it('1. tracks a normal DB-backed HTTP request through the real createApp() middleware', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let activeDuringHandler = -1;
    let trackerAccessibleToHandler = false;

    const app = createApp({
      operationTracker: tracker,
      configureApp: (a) => {
        a.get('/__t/db-backed', (req, res) => {
          activeDuringHandler = tracker.getActiveCount();
          trackerAccessibleToHandler = req.operationTracker === tracker;
          const row = db.prepare('SELECT 1 as alive').get() as { alive: number };
          res.json({ alive: row.alive });
        });
      },
    });

    const res = await request(app).get('/__t/db-backed');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ alive: 1 });
    // The request-level operation is active while the handler performs SQLite work.
    expect(activeDuringHandler).toBe(1);
    // The injected tracker is exposed to route handlers.
    expect(trackerAccessibleToHandler).toBe(true);

    await waitUntil(() => tracker.getActiveCount() === 0);
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('2. refuses to close SQLite while an active request is in flight and rejects new requests with 503', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let handlerEntered = false;
    let closeDbCalled = false;
    const closeSpy = () => {
      closeDbCalled = true;
      closeDatabase();
    };
    const exitCodes: number[] = [];

    const app = createApp({
      operationTracker: tracker,
      configureApp: (a) => {
        a.get('/__t/hang', async (_req, res) => {
          handlerEntered = true;
          await gate;
          db.prepare('SELECT 1 as alive').get();
          res.json({ ok: true });
        });
      },
    });

    const responsePromise = request(app)
      .get('/__t/hang')
      .then((response) => response);

    await waitUntil(() => handlerEntered && tracker.getActiveCount() === 1);

    const controller = createGracefulShutdown({
      server: notListeningServer,
      closeDatabase: closeSpy,
      stopWorker: idleWorker(),
      timeoutMs: 5000,
      exit: (code) => exitCodes.push(code),
      logger: createMockLogger(),
      operationTracker: tracker,
    });

    const shutdownPromise = controller.shutdown('SIGTERM');
    await delay(50);

    // The in-flight request is still active: SQLite must stay open.
    expect(tracker.getActiveCount()).toBe(1);
    expect(db.open).toBe(true);
    expect(closeDbCalled).toBe(false);

    // New requests are rejected with 503 once shutdown has begun.
    const rejected = await request(app).get('/health');
    expect(rejected.status).toBe(503);
    expect(rejected.body).toEqual({ error: 'service shutting down' });

    releaseGate();
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });

    expect(await shutdownPromise).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(closeDbCalled).toBe(true);
    expect(db.open).toBe(false);
  });

  it('3. rejects new requests with 503 after beginShutdown() has been called', async () => {
    createFreshDb();
    const tracker = new OperationTracker();

    const app = createApp({
      operationTracker: tracker,
      configureApp: (a) => {
        a.get('/__t/allowed', (_req, res) => {
          res.json({ ok: true });
        });
      },
    });

    const before = await request(app).get('/__t/allowed');
    expect(before.status).toBe(200);

    tracker.beginShutdown();

    const after = await request(app).get('/__t/allowed');
    expect(after.status).toBe(503);
    expect(after.body).toEqual({ error: 'service shutting down' });
    expect(tracker.getActiveCount()).toBe(0);
    expect(tracker.beginOperation()).toBeNull();
  });

  it('4. keeps a handler that continues asynchronous work after response completion tracked until it finishes', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let workFinished = false;

    const app = createApp({
      operationTracker: tracker,
      configureApp: (a) => {
        a.get('/__t/continue', (req, res) => {
          res.json({ accepted: true });
          void runTrackedOperation(req, async () => {
            await gate;
            db.prepare('SELECT 1 as alive').get();
            workFinished = true;
          });
        });
      },
    });

    const res = await request(app).get('/__t/continue');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: true });

    // The response is complete but the deferred handler work is still tracked.
    await waitUntil(() => tracker.getActiveCount() === 1 && !workFinished);

    releaseGate();
    await waitUntil(() => workFinished && tracker.getActiveCount() === 0);
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('5. keeps a deferred DB operation tracked until completion and refuses to close SQLite before it finishes', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const outcomes: Array<{ ran: boolean; result?: unknown; reason?: string }> = [];
    let deferredCompleted!: () => void;
    const completedPromise = new Promise<void>((resolve) => {
      deferredCompleted = resolve;
    });
    let closeDbCalled = false;
    const closeSpy = () => {
      closeDbCalled = true;
      closeDatabase();
    };
    const exitCodes: number[] = [];

    const app = createApp({
      operationTracker: tracker,
      configureApp: (a) => {
        a.get('/__t/deferred-db', (req, res) => {
          res.json({ accepted: true });
          void runTrackedOperation(req, async () => {
            await gate;
            const row = db.prepare('SELECT 42 AS value').get() as { value: number };
            return row.value;
          }).then((outcome) => {
            outcomes.push(outcome as { ran: boolean; result?: unknown; reason?: string });
            deferredCompleted();
          });
        });
      },
    });

    const res = await request(app).get('/__t/deferred-db');
    expect(res.status).toBe(200);
    await waitUntil(() => tracker.getActiveCount() === 1);

    const controller = createGracefulShutdown({
      server: notListeningServer,
      closeDatabase: closeSpy,
      stopWorker: idleWorker(),
      timeoutMs: 5000,
      exit: (code) => exitCodes.push(code),
      logger: createMockLogger(),
      operationTracker: tracker,
    });

    const shutdownPromise = controller.shutdown('SIGTERM');
    await delay(50);

    // The deferred DB operation is still pending: SQLite must stay open.
    expect(tracker.getActiveCount()).toBe(1);
    expect(db.open).toBe(true);
    expect(closeDbCalled).toBe(false);

    releaseGate();
    await completedPromise;

    expect(outcomes).toEqual([{ ran: true, result: 42 }]);
    expect(await shutdownPromise).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(tracker.getActiveCount()).toBe(0);
    expect(closeDbCalled).toBe(true);
    expect(db.open).toBe(false);
  });

  it('6. does not release a still-active DB operation when the client disconnects', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let handlerEntered = false;
    let closeDbCalled = false;
    const closeSpy = () => {
      closeDbCalled = true;
      closeDatabase();
    };
    const exitCodes: number[] = [];

    const app = createApp({
      operationTracker: tracker,
      configureApp: (a) => {
        a.get('/__t/abort', (req, _res) => {
          handlerEntered = true;
          void runTrackedOperation(req, async () => {
            await gate;
            db.prepare('SELECT 1 as alive').get();
          });
          // No response is sent: the client aborts while the DB op is active.
        });
      },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Unexpected server address');
      }

      const clientReq = http.request({
        host: '127.0.0.1',
        port: address.port,
        path: '/__t/abort',
        method: 'GET',
      });
      clientReq.on('error', () => {
        /* expected after the intentional abort */
      });
      clientReq.end();

      // Request-level op (1) + deferred DB op (1).
      await waitUntil(() => handlerEntered && tracker.getActiveCount() === 2);

      clientReq.destroy();

      // The request handle is released on connection close, but the deferred DB
      // operation must remain active until it finishes on its own.
      await waitUntil(() => tracker.getActiveCount() === 1);
      expect(db.open).toBe(true);

      const controller = createGracefulShutdown({
        server,
        closeDatabase: closeSpy,
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(100);

      expect(tracker.getActiveCount()).toBe(1);
      expect(db.open).toBe(true);
      expect(closeDbCalled).toBe(false);

      releaseGate();
      expect(await shutdownPromise).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('7. does not close SQLite while a tracked operation remains active and closes after the drain', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let closeDbCalled = false;
    const closeSpy = () => {
      closeDbCalled = true;
      closeDatabase();
    };
    const exitCodes: number[] = [];

    const handle = tracker.beginOperation();
    expect(handle).not.toBeNull();
    expect(tracker.getActiveCount()).toBe(1);

    const controller = createGracefulShutdown({
      server: notListeningServer,
      closeDatabase: closeSpy,
      stopWorker: idleWorker(),
      timeoutMs: 5000,
      exit: (code) => exitCodes.push(code),
      logger: createMockLogger(),
      operationTracker: tracker,
    });

    const shutdownPromise = controller.shutdown('SIGTERM');
    await delay(50);

    expect(closeDbCalled).toBe(false);
    expect(db.open).toBe(true);

    handle!.release();
    expect(await shutdownPromise).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(closeDbCalled).toBe(true);
    expect(db.open).toBe(false);
  });

  it('8. closes SQLite normally after all operations drain', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let closeDbCalled = false;
    const closeSpy = () => {
      closeDbCalled = true;
      closeDatabase();
    };
    const exitCodes: number[] = [];

    const app = createApp({ operationTracker: tracker });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(tracker.getActiveCount()).toBe(0);

    const controller = createGracefulShutdown({
      server: notListeningServer,
      closeDatabase: closeSpy,
      stopWorker: idleWorker(),
      timeoutMs: 5000,
      exit: (code) => exitCodes.push(code),
      logger: createMockLogger(),
      operationTracker: tracker,
    });

    expect(await controller.shutdown('SIGTERM')).toBe(0);
    expect(exitCodes).toEqual([0]);
    expect(closeDbCalled).toBe(true);
    expect(db.open).toBe(false);
  });

  it('9. fails closed on a tracking exception instead of silently producing a false zero active count', async () => {
    createFreshDb();

    class ThrowingTracker extends OperationTracker {
      override beginOperation(): OperationHandle | null {
        throw new Error('tracking subsystem failure');
      }
    }

    const tracker = new ThrowingTracker();
    let handlerExecuted = false;

    const app = createApp({
      operationTracker: tracker,
      configureApp: (a) => {
        a.get('/__t/probe', (_req, res) => {
          handlerExecuted = true;
          res.json({ ok: true });
        });
      },
    });

    const res = await request(app).get('/__t/probe');

    // The request is refused; it never reaches the handler untracked.
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'operation tracking unavailable' });
    expect(handlerExecuted).toBe(false);
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('10. does not alter behavior when createApp() is called without a tracker', async () => {
    createFreshDb();
    const app = createApp();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('11. fails closed when runTrackedOperation() is called without a tracker', async () => {
    createFreshDb();
    const app = createApp();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);

    let operationExecuted = false;
    const fakeReq = {
      operationTracker: undefined,
    } as unknown as Parameters<typeof runTrackedOperation>[0];

    const result = await runTrackedOperation(fakeReq, async () => {
      operationExecuted = true;
      return 'should-not-run';
    });

    expect(operationExecuted).toBe(false);
    expect(result).toEqual({ ran: false, reason: 'untracked' });
  });

  it('12. returns a shutdown outcome without executing when the tracker is draining', async () => {
    createFreshDb();
    const tracker = new OperationTracker();
    tracker.beginShutdown();

    let operationExecuted = false;
    const fakeReq = {
      operationTracker: tracker,
    } as unknown as Parameters<typeof runTrackedOperation>[0];

    const result = await runTrackedOperation(fakeReq, async () => {
      operationExecuted = true;
      return 'should-not-run';
    });

    expect(operationExecuted).toBe(false);
    expect(result).toEqual({ ran: false, reason: 'shutdown' });
    expect(tracker.getActiveCount()).toBe(0);
  });

  it('13. releases the tracking handle and propagates the original error when the operation rejects', async () => {
    createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('deferred db failure');

    const fakeReq = {
      operationTracker: tracker,
    } as unknown as Parameters<typeof runTrackedOperation>[0];

    await expect(
      runTrackedOperation(fakeReq, async () => {
        expect(tracker.getActiveCount()).toBe(1);
        throw originalError;
      })
    ).rejects.toBe(originalError);

    expect(tracker.getActiveCount()).toBe(0);
  });

  it('14. handles post-response deferred rejection via runDetachedTrackedOperation without unhandledRejection and releases handle', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('post-response deferred failure');
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const receivedErrors: unknown[] = [];
    const receivedOutcomes: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/detached-reject', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                await gate;
                db.prepare('SELECT 1 as alive').get();
                throw originalError;
              },
              (err) => {
                receivedErrors.push(err);
              },
              (outcome) => {
                receivedOutcomes.push(outcome);
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/detached-reject');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accepted: true });

      // The deferred operation is tracked while pending after the HTTP response.
      await waitUntil(() => tracker.getActiveCount() === 1);

      releaseGate();
      await waitUntil(
        () => receivedErrors.length === 1 && tracker.getActiveCount() === 0
      );
      // Allow a macrotask tick to ensure no unhandledRejection is emitted.
      await delay(20);

      expect(receivedErrors).toEqual([originalError]);
      expect(receivedOutcomes).toEqual([]);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('15. isolates synchronous throw in onError, reports secondary error without unhandledRejection, and closes SQLite', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('operation failure');
    const secondaryError = new Error('onError sync throw');
    const receivedOriginal: unknown[] = [];
    const receivedOutcomes: unknown[] = [];
    const callbackErrors: Array<{ error: unknown; source: string }> = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/onerror-sync-throw', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                throw originalError;
              },
              (err) => {
                receivedOriginal.push(err);
                throw secondaryError;
              },
              (outcome) => {
                receivedOutcomes.push(outcome);
              },
              (cbErr, source) => {
                callbackErrors.push({ error: cbErr, source });
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/onerror-sync-throw');
      expect(res.status).toBe(200);

      await waitUntil(
        () => callbackErrors.length === 1 && tracker.getActiveCount() === 0
      );
      await delay(20);

      expect(receivedOriginal).toEqual([originalError]);
      expect(receivedOutcomes).toEqual([]);
      expect(callbackErrors).toEqual([
        { error: secondaryError, source: 'onError' },
      ]);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('16. isolates rejected Promise in onError (after delay), reports secondary error without unhandledRejection, and closes SQLite', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('operation async failure');
    const secondaryError = new Error('onError async rejection');
    const receivedOriginal: unknown[] = [];
    const receivedOutcomes: unknown[] = [];
    const callbackErrors: Array<{ error: unknown; source: string }> = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/onerror-async-reject', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                throw originalError;
              },
              async (err) => {
                receivedOriginal.push(err);
                await delay(10);
                throw secondaryError;
              },
              (outcome) => {
                receivedOutcomes.push(outcome);
              },
              (cbErr, source) => {
                callbackErrors.push({ error: cbErr, source });
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/onerror-async-reject');
      expect(res.status).toBe(200);

      await waitUntil(
        () => callbackErrors.length === 1 && tracker.getActiveCount() === 0
      );
      await delay(20);

      expect(receivedOriginal).toEqual([originalError]);
      expect(receivedOutcomes).toEqual([]);
      expect(callbackErrors).toEqual([
        { error: secondaryError, source: 'onError' },
      ]);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('17. isolates synchronous throw in onOutcome, reports secondary error without unhandledRejection, and closes SQLite', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const secondaryError = new Error('onOutcome sync throw');
    const receivedErrors: unknown[] = [];
    const callbackErrors: Array<{ error: unknown; source: string }> = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/onoutcome-sync-throw', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                const row = db
                  .prepare('SELECT 7 AS val')
                  .get() as { val: number };
                return row.val;
              },
              (err) => {
                receivedErrors.push(err);
              },
              () => {
                throw secondaryError;
              },
              (cbErr, source) => {
                callbackErrors.push({ error: cbErr, source });
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/onoutcome-sync-throw');
      expect(res.status).toBe(200);

      await waitUntil(
        () => callbackErrors.length === 1 && tracker.getActiveCount() === 0
      );
      await delay(20);

      expect(receivedErrors).toEqual([]);
      expect(callbackErrors).toEqual([
        { error: secondaryError, source: 'onOutcome' },
      ]);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('18. isolates rejected Promise in onOutcome (after delay), reports secondary error via default console.error without unhandledRejection, and closes SQLite', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const secondaryError = new Error('onOutcome async rejection');
    const receivedErrors: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const consoleErrorCalls: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrorCalls.push(args);
    };

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/onoutcome-async-reject', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                const row = db
                  .prepare('SELECT 9 AS val')
                  .get() as { val: number };
                return row.val;
              },
              (err) => {
                receivedErrors.push(err);
              },
              async () => {
                await delay(10);
                throw secondaryError;
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/onoutcome-async-reject');
      expect(res.status).toBe(200);

      await waitUntil(
        () => consoleErrorCalls.length === 1 && tracker.getActiveCount() === 0
      );
      await delay(20);

      expect(receivedErrors).toEqual([]);
      expect(consoleErrorCalls).toHaveLength(1);
      expect(consoleErrorCalls[0][0]).toContain('onOutcome');
      expect(consoleErrorCalls[0][1]).toBe(secondaryError);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      console.error = originalConsoleError;
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('19. falls back to console.error without losing initial secondary error when onCallbackError throws synchronously', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('operation failure 19');
    const secondaryError = new Error('onError failure 19');
    const reporterError = new Error('reporter sync throw 19');
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const consoleErrorCalls: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrorCalls.push(args);
    };

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/reporter-sync-throw', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                throw originalError;
              },
              () => {
                throw secondaryError;
              },
              undefined,
              () => {
                throw reporterError;
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/reporter-sync-throw');
      expect(res.status).toBe(200);

      await waitUntil(
        () => consoleErrorCalls.length === 2 && tracker.getActiveCount() === 0
      );
      await delay(20);

      expect(consoleErrorCalls).toHaveLength(2);
      expect(consoleErrorCalls[0][0]).toContain('onError');
      expect(consoleErrorCalls[0][1]).toBe(secondaryError);
      expect(consoleErrorCalls[1][0]).toContain('reporter failed');
      expect(consoleErrorCalls[1][1]).toBe(reporterError);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      console.error = originalConsoleError;
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('20. falls back to console.error without losing initial secondary error when onCallbackError returns an immediately rejected Promise', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const secondaryError = new Error('onOutcome failure 20');
    const reporterError = new Error('reporter immediate rejection 20');
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const consoleErrorCalls: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrorCalls.push(args);
    };

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/reporter-immediate-reject', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                const row = db
                  .prepare('SELECT 11 AS val')
                  .get() as { val: number };
                return row.val;
              },
              () => {},
              () => {
                throw secondaryError;
              },
              () => Promise.reject(reporterError)
            );
          });
        },
      });

      const res = await request(app).get('/__t/reporter-immediate-reject');
      expect(res.status).toBe(200);

      await waitUntil(
        () => consoleErrorCalls.length === 2 && tracker.getActiveCount() === 0
      );
      await delay(20);

      expect(consoleErrorCalls).toHaveLength(2);
      expect(consoleErrorCalls[0][0]).toContain('onOutcome');
      expect(consoleErrorCalls[0][1]).toBe(secondaryError);
      expect(consoleErrorCalls[1][0]).toContain('reporter failed');
      expect(consoleErrorCalls[1][1]).toBe(reporterError);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      console.error = originalConsoleError;
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('21. falls back to console.error without losing initial secondary error when onCallbackError rejects after await', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('operation failure 21');
    const secondaryError = new Error('onError failure 21');
    const reporterError = new Error('reporter delayed rejection 21');
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const consoleErrorCalls: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrorCalls.push(args);
    };

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/reporter-delayed-reject', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                throw originalError;
              },
              () => {
                throw secondaryError;
              },
              undefined,
              async () => {
                await delay(10);
                throw reporterError;
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/reporter-delayed-reject');
      expect(res.status).toBe(200);

      await waitUntil(
        () => consoleErrorCalls.length === 2 && tracker.getActiveCount() === 0
      );
      await delay(20);

      expect(consoleErrorCalls).toHaveLength(2);
      expect(consoleErrorCalls[0][0]).toContain('onError');
      expect(consoleErrorCalls[0][1]).toBe(secondaryError);
      expect(consoleErrorCalls[1][0]).toContain('reporter failed');
      expect(consoleErrorCalls[1][1]).toBe(reporterError);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      expect(await controller.shutdown('SIGTERM')).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      console.error = originalConsoleError;
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('22. TEST A: keeps operation tracked during async onOutcome and blocks SQLite close until onOutcome resolves', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let outcomeStarted = false;
    let outcomeFinished = false;
    const receivedOutcomes: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/detached-async-outcome', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                const row = db
                  .prepare('SELECT 15 AS val')
                  .get() as { val: number };
                return row.val;
              },
              () => {},
              async (outcome) => {
                outcomeStarted = true;
                await gate;
                receivedOutcomes.push(outcome);
                outcomeFinished = true;
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/detached-async-outcome');
      expect(res.status).toBe(200);

      await waitUntil(() => outcomeStarted && tracker.getActiveCount() === 1);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(50);

      expect(tracker.getActiveCount()).toBe(1);
      expect(outcomeFinished).toBe(false);
      expect(closeDbCalled).toBe(false);
      expect(db.open).toBe(true);

      releaseGate();
      expect(await shutdownPromise).toBe(0);
      expect(outcomeFinished).toBe(true);
      expect(receivedOutcomes).toEqual([{ ran: true, result: 15 }]);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('23. TEST B: keeps operation tracked during async onError and blocks SQLite close until onError resolves', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('operation failure 23');
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let errorStarted = false;
    let errorFinished = false;
    const receivedErrors: unknown[] = [];
    const receivedOutcomes: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/detached-async-error', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                throw originalError;
              },
              async (err) => {
                errorStarted = true;
                await gate;
                receivedErrors.push(err);
                errorFinished = true;
              },
              (outcome) => {
                receivedOutcomes.push(outcome);
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/detached-async-error');
      expect(res.status).toBe(200);

      await waitUntil(() => errorStarted && tracker.getActiveCount() === 1);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(50);

      expect(tracker.getActiveCount()).toBe(1);
      expect(errorFinished).toBe(false);
      expect(closeDbCalled).toBe(false);
      expect(db.open).toBe(true);

      releaseGate();
      expect(await shutdownPromise).toBe(0);
      expect(errorFinished).toBe(true);
      expect(receivedErrors).toEqual([originalError]);
      expect(receivedOutcomes).toEqual([]);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('24. TEST C: keeps operation tracked during async onCallbackError and blocks SQLite close until reporter resolves', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    const originalError = new Error('operation failure 24');
    const secondaryError = new Error('onError failure 24');
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let reporterStarted = false;
    let reporterFinished = false;
    const callbackErrors: Array<{ error: unknown; source: string }> = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        operationTracker: tracker,
        configureApp: (a) => {
          a.get('/__t/detached-async-reporter', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                throw originalError;
              },
              () => {
                throw secondaryError;
              },
              undefined,
              async (cbErr, source) => {
                reporterStarted = true;
                await gate;
                callbackErrors.push({ error: cbErr, source });
                reporterFinished = true;
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/detached-async-reporter');
      expect(res.status).toBe(200);

      await waitUntil(() => reporterStarted && tracker.getActiveCount() === 1);

      const exitCodes: number[] = [];
      let closeDbCalled = false;
      const controller = createGracefulShutdown({
        server: notListeningServer,
        closeDatabase: () => {
          closeDbCalled = true;
          closeDatabase();
        },
        stopWorker: idleWorker(),
        timeoutMs: 5000,
        exit: (code) => exitCodes.push(code),
        logger: createMockLogger(),
        operationTracker: tracker,
      });

      const shutdownPromise = controller.shutdown('SIGTERM');
      await delay(50);

      expect(tracker.getActiveCount()).toBe(1);
      expect(reporterFinished).toBe(false);
      expect(closeDbCalled).toBe(false);
      expect(db.open).toBe(true);

      releaseGate();
      expect(await shutdownPromise).toBe(0);
      expect(reporterFinished).toBe(true);
      expect(callbackErrors).toEqual([
        { error: secondaryError, source: 'onError' },
      ]);
      expect(unhandledRejections).toEqual([]);
      expect(tracker.getActiveCount()).toBe(0);
      expect(exitCodes).toEqual([0]);
      expect(closeDbCalled).toBe(true);
      expect(db.open).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('25. fail-closed when tracker is absent: does not execute operation, onOutcome, onError, or onCallbackError', async () => {
    const db = createFreshDb();
    let operationExecuted = false;
    let onOutcomeExecuted = false;
    let onErrorExecuted = false;
    let onCallbackErrorExecuted = false;
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const app = createApp({
        configureApp: (a) => {
          a.get('/__t/detached-untracked', (req, res) => {
            res.json({ accepted: true });
            runDetachedTrackedOperation(
              req,
              async () => {
                operationExecuted = true;
                db.prepare('SELECT 1 as alive').get();
                return 'never';
              },
              () => {
                onErrorExecuted = true;
              },
              () => {
                onOutcomeExecuted = true;
              },
              () => {
                onCallbackErrorExecuted = true;
              }
            );
          });
        },
      });

      const res = await request(app).get('/__t/detached-untracked');
      expect(res.status).toBe(200);
      await delay(30);

      expect(operationExecuted).toBe(false);
      expect(onOutcomeExecuted).toBe(false);
      expect(onErrorExecuted).toBe(false);
      expect(onCallbackErrorExecuted).toBe(false);
      expect(unhandledRejections).toEqual([]);
      expect(db.open).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('26. fail-closed when shutdown has started: does not execute operation or any callback, keeps activeCount at 0, and preserves SQLite state', async () => {
    const db = createFreshDb();
    const tracker = new OperationTracker();
    tracker.beginShutdown();

    let operationExecuted = false;
    let onOutcomeExecuted = false;
    let onErrorExecuted = false;
    let onCallbackErrorExecuted = false;
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const fakeReq = {
        operationTracker: tracker,
      } as unknown as Parameters<typeof runDetachedTrackedOperation>[0];

      runDetachedTrackedOperation(
        fakeReq,
        async () => {
          operationExecuted = true;
          db.prepare('SELECT 1 as alive').get();
          return 'never';
        },
        () => {
          onErrorExecuted = true;
        },
        () => {
          onOutcomeExecuted = true;
        },
        () => {
          onCallbackErrorExecuted = true;
        }
      );

      await delay(30);

      expect(operationExecuted).toBe(false);
      expect(onOutcomeExecuted).toBe(false);
      expect(onErrorExecuted).toBe(false);
      expect(onCallbackErrorExecuted).toBe(false);
      expect(tracker.getActiveCount()).toBe(0);
      expect(unhandledRejections).toEqual([]);
      expect(db.open).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
