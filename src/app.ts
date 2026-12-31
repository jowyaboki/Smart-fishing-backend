import express, { Express } from 'express';
import cors, { CorsOptions } from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { getDatabase, checkDatabaseReadiness } from './data/database';
import { config } from './config';
import { HydrographicValidationJobWorker } from './services/hydrographic/validationJobWorker';
import authRoutes from './routes/authRoutes';
import marineRoutes from './routes/marineRoutes';
import fishingRoutes from './routes/fishingRoutes';
import journalRoutes from './routes/journalRoutes';
import aiRoutes from './routes/aiRoutes';
import encyclopediaRoutes from './routes/encyclopediaRoutes';
import { createEncyclopediaAdminRouter } from './routes/encyclopediaAdminRoutes';
import { TaxonomyDiscoveryService } from './services/encyclopedia/taxonomyDiscoveryService';
import { createHydrographicRouter } from './routes/hydrographicRoutes';
import { errorHandler } from './middlewares/errorHandler';
import { requestIdMiddleware } from './middlewares/requestId';
import { metricsMiddleware } from './middlewares/metricsMiddleware';
import { metricsService } from './services/observability/metricsService';
import { authMiddleware } from './middlewares/authMiddleware';
import { requireRole } from './middlewares/roleMiddleware';
import { OperationTracker, type OperationHandle } from './shutdown/operationTracker';

// Define custom Morgan tokens for request correlation and query param sanitization
morgan.token('id', (req: express.Request) => req.id || '-');
morgan.token('sanitized-url', (req: express.Request) => {
  const url = req.originalUrl || req.url || '';
  return url
    .replace(/([?&](?:key|token|api_key|apiKey|password|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]');
});

export const MORGAN_LOG_FORMAT = '[:id] :method :sanitized-url :status :response-time ms - :res[content-length]';

export function configureCors(corsOrigin: string = config.corsOrigin): CorsOptions {
  return {
    origin: (origin, callback) => {
      // Allow requests with no origin (like native Android mobile apps, curl, server-to-server)
      if (!origin) {
        return callback(null, true);
      }

      // If set to wildcard '*' in non-production, allow all
      if (corsOrigin === '*') {
        return callback(null, true);
      }

      // Split comma-separated origins if multiple configured
      const allowedOrigins = corsOrigin
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  };
}

export interface CreateAppOptions {
  morganStream?: { write: (message: string) => void };
  enableMorganInTest?: boolean;
  jobWorker?: HydrographicValidationJobWorker | null;
  operationTracker?: OperationTracker;
  taxonomyDiscoveryService?: TaxonomyDiscoveryService;
  /**
   * Optional hook invoked after the standard route registrations and before the
   * 404 handler. Integration tests use it to register routes that exercise the
   * real tracking middleware without changing the production route table.
   */
  configureApp?: (app: Express) => void;
}

export function createApp(options?: CreateAppOptions): Express {
  // Ensure database initialization
  getDatabase();

  const app = express();
  const jobWorker = options?.jobWorker ?? null;
  const operationTracker = options?.operationTracker ?? null;

  // 1. Request ID Middleware - first in pipeline to assign unique ID to every incoming request
  app.use(requestIdMiddleware);

  // Trust proxy configuration (only enable when explicitly configured, e.g. behind Nginx)
  if (config.trustProxy !== false) {
    app.set('trust proxy', config.trustProxy);
  } else {
    app.set('trust proxy', false);
  }

  // 2. HTTP Logging Middleware (Morgan) - placed immediately after Request ID and before any filters or parsers
  // to ensure all requests, including those failing in Helmet, CORS (403), JSON limit (413), or malformed JSON (400),
  // are observed and logged with their corresponding X-Request-ID.
  if (config.nodeEnv !== 'test' || options?.enableMorganInTest) {
    const morganOptions = options?.morganStream ? { stream: options.morganStream } : undefined;
    app.use(morgan(MORGAN_LOG_FORMAT, morganOptions));
  }

  // 3. HTTP Metrics Middleware - records completed requests, status codes, and latency buckets
  app.use(metricsMiddleware);

  // 4. Security headers with Helmet
  app.use(helmet());

  // 5. CORS configuration
  app.use(cors(configureCors()));

  // 6. Payload limitation
  app.use(express.json({ limit: '1mb' }));

  // Suivi du cycle de vie des requêtes HTTP pour le shutdown sécurisé de SQLite.
  // Chaque requête ouverte est comptabilisée jusqu'à la fermeture de la réponse.
  // Un handler qui poursuit un traitement asynchrone après avoir envoyé la réponse
  // doit enregistrer sa propre opération DB via runTrackedOperation(req, ...)
  // (accès au tracker injecté via req.operationTracker) et la libérer dans le finally.
  if (operationTracker) {
    app.use((req, res, next) => {
      let handle: OperationHandle | null;
      try {
        handle = operationTracker.beginOperation();
      } catch {
        // Un échec du suivi ne doit jamais laisser la requête s'exécuter sans
        // comptage : on refuse la requête.
        res.status(503).json({ error: 'operation tracking unavailable' });
        return;
      }
      if (!handle) {
        res.status(503).json({ error: 'service shutting down' });
        return;
      }
      // Expose le tracker injecté à la requête pour les handlers qui doivent
      // enregistrer des opérations différées (voir runTrackedOperation).
      req.operationTracker = operationTracker;
      const release = handle.release;
      const onResponseEnd = () => {
        release();
      };
      res.on('close', onResponseEnd);
      res.on('finish', onResponseEnd);
      next();
    });
  }

  // Health check (Liveness) - indicates that the Express process is running
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'smart-fishing-backend',
      timestamp: new Date().toISOString(),
    });
  });

  // Readiness check - verifies that the SQLite connection is available and operational
  app.get('/ready', (_req, res) => {
    const readiness = checkDatabaseReadiness();
    const timestamp = new Date().toISOString();

    if (readiness.isReady) {
      res.status(200).json({
        status: 'ready',
        checks: {
          database: 'ok',
        },
        timestamp,
      });
    } else {
      res.status(503).json({
        status: 'not_ready',
        checks: {
          database: 'unavailable',
        },
        timestamp,
      });
    }
  });

  // Internal metrics snapshot endpoint - protected by authMiddleware to prevent unauthorized exposure
  app.get('/metrics', authMiddleware, requireRole('ADMIN'), (_req, res) => {
    const snapshot = metricsService.getMetricsSnapshot();
    res.status(200).json(snapshot);
  });

  // API v1 Routes
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/marine', marineRoutes);
  app.use('/api/v1/fishing', fishingRoutes);
  app.use('/api/v1/journal', journalRoutes);
  app.use('/api/v1/ai', aiRoutes);
  const taxonomyDiscoveryService = options?.taxonomyDiscoveryService ?? new TaxonomyDiscoveryService();
  metricsService.setWormsMetricsReader(taxonomyDiscoveryService.getPassiveWormsMetricsReader());
  app.use(
    '/api/v1/encyclopedia/admin',
    createEncyclopediaAdminRouter({
      discoveryService: taxonomyDiscoveryService,
    })
  );
  app.use('/api/v1/encyclopedia', encyclopediaRoutes);
  app.use('/api/v1/hydrographic', createHydrographicRouter({ jobWorker }));

  // Hook optionnel pour l'enregistrement de routes supplémentaires (ex. tests
  // d'intégration) avant le handler 404, afin qu'elles traversent le pipeline
  // complet du middleware de suivi.
  if (options?.configureApp) {
    options.configureApp(app);
  }

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
  });

  // Global Error Handler
  app.use(errorHandler);

  return app;
}
