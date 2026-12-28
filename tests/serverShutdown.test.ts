import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import http from 'http';
import {
  createGracefulShutdown,
  registerShutdownHandlers,
  ClosableServer,
  ShutdownLogger,
} from '../src/server';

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

  it('still closes SQLite and exits with 1 when server.close() calls back with an error', async () => {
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
    expect(events).toEqual(['http:close:error', 'db:close']);
    expect(logger.errorCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('still closes SQLite and exits with 1 when server.close() throws synchronously', async () => {
    let dbClosed = false;
    const exitCodes: number[] = [];
    const logger = createMockLogger();

    const fakeServer: ClosableServer = {
      listening: true,
      close: () => {
        throw new Error('sync close throw');
      },
    };

    const controller = createGracefulShutdown({
      server: fakeServer,
      closeDatabase: () => {
        dbClosed = true;
      },
      timeoutMs: 500,
      exit: (code) => exitCodes.push(code),
      logger,
    });

    const code = await controller.shutdown('SIGINT');

    expect(code).toBe(1);
    expect(dbClosed).toBe(true);
    expect(exitCodes).toEqual([1]);
    expect(logger.errorCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('forces connection closure on timeout and then closes SQLite with exit code 1', async () => {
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
    expect(events).toEqual(['http:close:hanging', 'http:forceClose', 'db:close']);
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
  });
});
