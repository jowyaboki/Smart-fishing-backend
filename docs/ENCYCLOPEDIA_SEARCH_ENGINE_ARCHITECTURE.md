# ENC-01 — Architecture & Spécification Technique du Moteur de Recherche Scientifique Multilingue de l'Encyclopédie Smart Fishing

| Métadonnée | Valeur |
| :--- | :--- |
| **Mission** | ENC-01 — Smart Fish Encyclopedia Search Engine (avec correctifs ENC-01-R1) |
| **Type** | Documentation uniquement — Architecture & spécification technique |
| **Repository** | `jowyaboki/Smart-fishing-backend` |
| **Branche de référence** | `main` *(déviation de processus : le document ENC-01 a été publié directement sur main sans PR préalable rattachée à l'Issue #35 ; le présent document applique les corrections ENC-01-R1)* |
| **Baseline exacte** | `e04601947cbca7014fb0af92d4f23906eb6872ba` *(fournie par le brief ; non vérifiée par `git rev-parse` en raison de l'absence de répertoire `.git` local)* |
| **Issue associée** | https://github.com/jowyaboki/Smart-fishing-backend/issues/35 |
| **Version de schéma SQLite actuelle** | `CURRENT_SCHEMA_VERSION = 7` (`src/data/database.ts:142`) |
| **Date d'audit documentaire** | 2026-12-29 (révision correctrice ENC-01-R1 : 2026-12-31) |
| **Statut** | Proposition architecturale — **aucune implémentation réalisée dans ENC-01 / ENC-01-R1** |

---

## Sommaire

1. [Audit de l'existant](#1-audit-de-lexistant)
2. [Modèle de données proposé](#2-modèle-de-données-proposé)
3. [Séparation stricte taxonomie / profil de pêche](#3-séparation-stricte-taxonomie--profil-de-pêche)
4. [Recherche multilingue et normalisation](#4-recherche-multilingue-et-normalisation)
5. [Évaluation des sources externes](#5-évaluation-des-sources-externes)
6. [Matching explicable et score de confiance](#6-matching-explicable-et-score-de-confiance)
7. [Workflow humain de curation et publication](#7-workflow-humain-de-curation-et-publication)
8. [Contrats API proposés](#8-contrats-api-proposés)
9. [Sécurité, confidentialité et résilience](#9-sécurité-confidentialité-et-résilience)
10. [Migrations SQLite et compatibilité](#10-migrations-sqlite-et-compatibilité)
11. [Découpage des tickets ENC-02 à ENC-07](#11-découpage-des-tickets-enc-02-à-enc-07)
12. [Références vérifiées](#12-références-vérifiées)

---

## 1. Audit de l'existant

### 1.1 Pipeline HTTP et montage des routes

**Faits vérifiés dans `src/app.ts` :**
- `createApp()` initialise SQLite via `getDatabase()` (`src/app.ts:78`).
- Ordre exact des middlewares transversaux :
  1. `requestIdMiddleware` (`src/app.ts:85`) — génère `X-Request-ID` côté serveur.
  2. `morgan(MORGAN_LOG_FORMAT, morganOptions)` (`src/app.ts:97-100`) — jeton `sanitized-url` masquant `key`, `token`, `api_key`, `apiKey`, `password`, `secret` et `Bearer ...` (`src/app.ts:25-30`). Actif hors `NODE_ENV === 'test'` (sauf `enableMorganInTest`).
  3. `metricsMiddleware` (`src/app.ts:103`).
  4. `helmet()` (`src/app.ts:106`).
  5. `cors(configureCors())` (`src/app.ts:109`).
  6. `express.json({ limit: '1mb' })` (`src/app.ts:112`).
  7. Suivi optionnel du cycle de vie des requêtes via `operationTracker` pour l'arrêt gracieux SQLite (`src/app.ts:119-145`).
- Le routeur encyclopédie est monté à `/api/v1/encyclopedia` (`src/app.ts:192`).
- Les routes système incluent `GET /health` (`src/app.ts:148`), `GET /ready` (`src/app.ts:157`) et `GET /metrics` protégé par `authMiddleware` **et** `requireRole('ADMIN')` (`src/app.ts:181`).
- Les routes inconnues retournent `404 { "error": "Endpoint not found" }` (`src/app.ts:203-205`).

### 1.2 Routes existantes de l'encyclopédie (`src/routes/encyclopediaRoutes.ts`)

| Méthode & Chemin | Auth / RBAC | Rate limiter | Validation | Service appelé | Statuts vérifiés |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GET /api/v1/encyclopedia/species` | Public | Aucun | `validateQuery(listSpeciesQuerySchema)` (`category` optionnel parmi `'rock' \| 'beach' \| 'pelagic' \| 'deep_sea'`, mode Zod `strip`) | `EncyclopediaService.getAllSpecies(category)` | `200`, `400` |
| `GET /api/v1/encyclopedia/species/:id` | Public | Aucun | Aucune | `EncyclopediaService.getSpeciesById(req.params.id)` | `200`, `404` |
| `GET /api/v1/encyclopedia/knots` | Public | Aucun | Aucune | `EncyclopediaService.getAllKnots()` | `200` |
| `GET /api/v1/encyclopedia/knots/:id` | Public | Aucun | Aucune | `EncyclopediaService.getKnotById(req.params.id)` | `200`, `404` |

### 1.3 Service et modèles (`src/services/encyclopediaService.ts`, `src/domain/models.ts`, `src/data/seedData.ts`)

- **`EncyclopediaService`** (`src/services/encyclopediaService.ts:80-121`) expose 4 méthodes statiques synchrones (`better-sqlite3`) : `getAllSpecies(category?)`, `getSpeciesById(id)`, `getAllKnots()`, `getKnotById(id)`.
- Il lit directement les tables `fish_species` et `fishing_knots` via `getDatabase()` avec requêtes paramétrées et tri déterministe (`ORDER BY common_name ASC`, `ORDER BY name ASC`).
- Les champs JSON persistés `fish_species.preferred_bait` et `fishing_knots.instructions` sont parsés par `parseEncyclopediaStringList()` qui s'appuie sur `parsePersistedJson()` / `PersistedDataCorruptionError` (`src/utils/persistedJson.ts:6-77`), garantissant qu'un JSON corrompu lève une erreur contrôlée `500` sans exposer la charge brute.
- Nullabilité API (`mapSpeciesRow`, `src/services/encyclopediaService.ts:52-67`) :
  - `moroccan_name` : `r.moroccan_name || undefined` (omis du JSON si `NULL` ou chaîne vide).
  - `min_legal_size_cm` : `r.min_legal_size_cm !== null ? r.min_legal_size_cm : undefined` (omis du JSON si `NULL` ; `0` serait préservé).
- **Modèles de domaine (`src/domain/models.ts`)** :
  - `Role = 'USER' | 'ADMIN'` (`src/domain/models.ts:1`).
  - `FishSpecies` (`src/domain/models.ts:51-64`) : `id`, `commonName`, `scientificName`, `moroccanName?`, `category` (`'rock' | 'beach' | 'pelagic' | 'deep_sea'`), `preferredBait: string[]`, `optimalTide: string`, `optimalWaterTempMin: number`, `optimalWaterTempMax: number`, `optimalWindMaxKmh: number`, `description: string`, `minLegalSizeCm?: number`.
  - `FishingKnot` (`src/domain/models.ts:66-73`).
- **Données initiales (`src/data/seedData.ts`)** :
  - `SEED_SPECIES` contient **5 espèces** (`sea-bass`, `gilt-head-bream`, `white-seabream`, `atlantic-bonito`, `meagre`).
  - `SEED_KNOTS` contient **3 nœuds** (`palomar-knot`, `fg-knot`, `clinch-knot`).
  - Constat de qualité multilingue sur `SEED_SPECIES` : `moroccanName` mélange translittération Darija et français dans un champ texte unique (ex. `'Loubina (Loup de mer)'`, `'Dorade Royale'`, `'Sar'`, `'Balamit'`, `'Courbine'`). Aucun champ arabe (`ar` / `ary-Arab`) ni français structuré distinct n'existe dans `fish_species`.

### 1.4 Base de données, migrations et contraintes (`src/data/database.ts`)

- **Moteur et dépendances (`package.json`)** : `better-sqlite3` `^11.9.1`, `zod` `^3.24.2`, `express` `^4.21.2`, `express-rate-limit` `^8.7.3`, `helmet` `^8.0.0`, `jsonwebtoken` `^9.0.2`, `morgan` `^1.10.0`. Aucune dépendance Parquet/DuckDB/recherche floue/HTTP client externe n'est installée à ce jour.
- **Pragmas appliqués à l'ouverture (`src/data/database.ts:1799-1801`)** : `busy_timeout = 5000`, `journal_mode = WAL`, `foreign_keys = ON`.
- **Versionnement (`src/data/database.ts:141-142, 1477-1538`)** : `INITIAL_SCHEMA_VERSION = 1`, `CURRENT_SCHEMA_VERSION = 7` via `PRAGMA user_version`.

| Version | Nom de migration | Tables / colonnes / triggers principaux | `rollbackMode` |
| :--- | :--- | :--- | :--- |
| V1 | `baseline_schema` | `users`, `fishing_sessions`, `catch_records`, `fish_species`, `fishing_knots`, `hydrographic_stations`, `ingestion_batches`, `hydrographic_observations`, `tide_validation_runs` | `NONE` |
| V2 | `schema_invariant_triggers` | Triggers `BEFORE INSERT/UPDATE` sur `users`, `fishing_sessions`, `catch_records`, `fishing_knots`, `hydrographic_stations`, `hydrographic_observations`, `ingestion_batches`, `tide_validation_runs` | `NONE` |
| V3 | `hydrographic_station_provenance_integrity` | 8 colonnes de provenance/vérification sur `hydrographic_stations` + triggers V3 | `SCHEMA_ONLY` |
| V4 | `auth_lifecycle_rbac` | Colonne `users.role` (`CHECK (role IN ('USER', 'ADMIN'))`), tables `auth_sessions`, `auth_refresh_token_history` | `SCHEMA_ONLY` |
| V5 | `journal_utc_normalization_and_triggers` | Normalisation UTC ISO millisecondes `Z`, tables `journal_timestamp_normalization`, `journal_timestamp_ambiguities`, triggers UTC sur `fishing_sessions` et `catch_records` | `FULL_DATA_AND_SCHEMA` |
| V6 | `hydrographic_async_validation_jobs` | Table `hydrographic_validation_jobs` + index + triggers UTC/statut | `SCHEMA_ONLY` |
| V7 | `journal_idempotency` | Table `idempotency_keys` (`UNIQUE (user_id, operation, idempotency_key)`) + index `idx_idempotency_expires` | `FULL_DATA_AND_SCHEMA` |

- **État exact de `fish_species` (`src/data/database.ts:280-293, 1881-1911`)** :
  - Colonnes : `id TEXT PRIMARY KEY`, `common_name TEXT NOT NULL`, `scientific_name TEXT NOT NULL`, `moroccan_name TEXT`, `category TEXT NOT NULL`, `preferred_bait TEXT NOT NULL`, `optimal_tide TEXT NOT NULL`, `optimal_water_temp_min REAL NOT NULL`, `optimal_water_temp_max REAL NOT NULL`, `optimal_wind_max_kmh REAL NOT NULL`, `description TEXT NOT NULL`, `min_legal_size_cm REAL`.
  - Colonnes vérifiées en adoption de schéma legacy (`BASELINE_TABLE_REQUIRED_COLUMNS.fish_species`, `src/data/database.ts:204`) : `['id', 'common_name', 'scientific_name', 'category', 'preferred_bait']`.
  - **Absence vérifiée** de contrainte `UNIQUE` sur `scientific_name`, de `CHECK` sur `category`, d'index secondaire et de triggers V2 sur `fish_species`.
  - `seedInitialData()` n'insère `SEED_SPECIES` que si `COUNT(*) === 0` (`src/data/database.ts:1882-1883`).
- **Mécanisme atomique des migrations (`src/data/database.ts:1601-1788`)** :
  - Séquence strictement contiguë `1..N`.
  - Chaque migration `up` s'exécute dans une transaction atomique avec mise à jour de `PRAGMA user_version`.
  - `rollbackDatabaseMigrations()` effectue un preflight complet avant toute mutation, puis exécute le plan `down` dans une transaction unique en propageant `rollbackMode` et `warnings`.
- **Utilitaires réutilisables vérifiés** :
  - `src/utils/temporal.ts` : `nowUtcIso()`, `isStorageUtcIso()`, `parseInstantUtc()` (format canonique de stockage `YYYY-MM-DDTHH:mm:ss.sssZ`).
  - `src/utils/persistedJson.ts` : `parsePersistedJson()`, `parseNullablePersistedJson()`, `PersistedDataCorruptionError`, `isPlainObject()`.

### 1.5 Middlewares de validation, authentification, RBAC et rate limiting

- **`src/middlewares/validationMiddleware.ts`** : `validateBody(schema)` et `validateQuery(schema)` appellent `schema.parse(...)` et retournent en cas de `ZodError` :
  ```json
  { "error": "Validation failed", "details": [{ "field": "...", "message": "..." }] }
  ```
  avec HTTP `400`.
- **`src/middlewares/authMiddleware.ts`** :
  - Vérifie l'en-tête `Authorization: Bearer <token>`.
  - Vérifie la signature JWT `HS256`, `issuer`, `audience`, `clockTolerance: 0`.
  - Exige des claims `sub`, `sid`, `jti` (chaînes non vides) et `token_type === 'access'`.
  - Vérifie la session active en base via `SessionService.getActiveSession(payload.sid)` et l'égalité `session.userId === payload.sub`.
  - Hydrate `req.user = { id, email, role, sessionId }`.
  - Messages `401` distincts : `'Unauthorized: missing or invalid authorization header'`, `'Unauthorized: token has expired'`, `'Unauthorized: invalid or expired token'`, `'Unauthorized: invalid token claims'`.
- **`src/middlewares/roleMiddleware.ts`** :
  - `requireRole(...roles: Role[])` retourne `401` si `!req.user`, `403 { "error": "Forbidden: insufficient permissions" }` si `!roles.includes(req.user.role)`.
- **`src/middlewares/rateLimiter.ts`** :
  - `express-rate-limit` avec `standardHeaders: true`, `legacyHeaders: false`, gestion de clé par IP (`ipKeyGenerator`) ou par utilisateur authentifié (`user:<id>` pour `hydrographicValidationRateLimiter`).
  - Limiteurs publics existants : `marineForecastRateLimiter` (`30 req/min/IP`), `marineTidesRateLimiter` (`60 req/min/IP`), `fishingScoreRateLimiter` (`60 req/min/IP`), `hydrographicReadRateLimiter` (`60 req/min/IP`), `aiAssistantRateLimiter` (`10 req/15min/IP`).
- **`src/config/index.ts`** :
  - Validation fail-closed de la configuration par Zod (`loadConfig()`), `NODE_ENV` par défaut `'production'`, rejet des secrets JWT faibles en production, `CORS_ORIGIN: '*'` interdit en production et en test.

### 1.6 Tests existants couvrant l'encyclopédie et les migrations

- **`tests/api.test.ts:351-404`** : vérifie `GET /species` (`count >= 5`, `species[0].moroccanName` défini), `GET /knots` (`count >= 3`), `GET /species/sea-bass` (`200`, `commonName === 'European Seabass'`), `GET /species/non-existent-fish` (`404`), filtrage sur les 4 catégories valides, rejet `400` sur `category=unknown`, `category=`, `category=%20`, `category=%20rock%20`, `category=Rock`, `category=rock&category=beach`.
- **`tests/apiContractCompatibility.test.ts:126-153, 694-745, 927-930`** : vérifie les formes exactes `FishSpecies` et `FishingKnot`, la présence de `X-Request-ID` UUID v4, `404 'Species not found'`, `404 'Knot not found'`, et `400 'Validation failed'` sur `category=freshwater`.
- **`tests/databaseMigrations.test.ts`** : vérifie la montée de version jusqu'à `CURRENT_SCHEMA_VERSION` (`7`), l'adoption de schémas legacy `user_version = 0`, le rejet des versions futures/négatives/incomplètes, l'atomicité des `up` et `down`, les contraintes FK (`foreign_keys = ON`, `CASCADE`, `SET NULL`), la préservation de `EncyclopediaService.getAllSpecies()` / `getAllKnots()` et le rollback `V7 -> V2`.
- **Autres fichiers de tests référençant `fish_species` / `EncyclopediaService` (détectés par `grep`)** :
  - `tests/persistedJson.test.ts` (vérifie `PersistedDataCorruptionError` et le découplage entre `EncyclopediaService` et `hydrographicRepository`).
  - `tests/database.test.ts` (itération sur `fish_species`).
  - `tests/healthReadiness.test.ts` (vérification d'absence de mutation de `fish_species` sur `/ready`).

### 1.7 Contrats gelés à ne jamais casser

1. `GET /api/v1/encyclopedia/species` : reste public, renvoie `{ count, species }`, `count === species.length`, trié par `common_name ASC`, ne retourne **jamais** de candidats non publiés.
2. `GET /api/v1/encyclopedia/species?category=<val>` : conserve l'enum exact `['rock', 'beach', 'pelagic', 'deep_sea']` et le rejet `400` sur chaîne vide, espaces, majuscules ou paramètre répété.
3. `GET /api/v1/encyclopedia/species/:id` : retourne l'objet `FishSpecies` exact (`moroccanName` et `minLegalSizeCm` omis si `NULL`, jamais `null`), ou `404 { "error": "Species not found" }`.
4. `GET /api/v1/encyclopedia/knots` et `GET /api/v1/encyclopedia/knots/:id` : inchangés (`{ count, knots }`, `404 { "error": "Knot not found" }`).
5. `fish_species` : conservation intégrale des 12 colonnes existantes, compatibilité avec `BASELINE_TABLE_REQUIRED_COLUMNS.fish_species` et les semences `SEED_SPECIES` (5 espèces).
6. Découplage strict entre `EncyclopediaService` et `hydrographicRepository`.
7. En-tête `X-Request-ID` généré côté serveur sur toutes les réponses ; format d'erreur global `{ "error": string }` et Zod `{ "error": "Validation failed", "details": [{ "field", "message" }] }`.
8. Compatibilité des migrations V1–V7 et atomicité transactionnelle des `up`/`down`.

### 1.8 Écarts documentaires constatés entre `docs/P2.14_T3_*.md` et le code réel

Ces documents (`docs/P2.14_T3_API_REQUEST_SCHEMAS.md` et `docs/P2.14_T3_API_RESPONSE_SCHEMAS.md`) datent d'une révision antérieure aux changements P0-01 / P0-03 / V7 présents dans le workspace :

- `GET /metrics` est documenté sans RBAC dans `P2.14_T3`, alors que `src/app.ts:181` exige désormais `requireRole('ADMIN')`.
- `authMiddleware` est documenté dans `P2.14_T3` comme validant les claims `sub` et `email`, alors que `src/middlewares/authMiddleware.ts:32-42, 88-107` exige `sub`, `sid`, `jti`, `token_type === 'access'` et une session active via `SessionService.getActiveSession()`.
- `POST /api/v1/hydrographic/stations/:stationId/validate` est documenté `200` synchrone dans `P2.14_T3`, alors que `tests/apiContractCompatibility.test.ts:812` vérifie désormais `202` asynchrone (`jobId`, `statusUrl`).
- Les numéros de ligne cités dans `P2.14_T3` pour `src/app.ts` et `src/domain/models.ts` sont décalés par rapport aux fichiers actuels.

### 1.9 Distinction Faits vérifiés / Hypothèses / Points non vérifiés

| Catégorie | Élément | Statut |
| :--- | :--- | :--- |
| **Fait vérifié** | Structure des 4 routes encyclopédie, `EncyclopediaService`, `FishSpecies`, `SEED_SPECIES`, `CURRENT_SCHEMA_VERSION = 7`, `authMiddleware` + `requireRole`, `rateLimiter`, `validationMiddleware` | `VERIFIED` (lecture directe des sources) |
| **Fait vérifié** | Disponibilité SQLite FTS5 dans le runtime local Node/`better-sqlite3` (`sqlite_version: 3.49.2`, `ENABLE_FTS5` présent, `CREATE VIRTUAL TABLE t USING fts5(x)` OK) | `VERIFIED` (exécution locale en mémoire) |
| **Fait vérifié** | Aucune dépendance Parquet/DuckDB ou SDK taxonomique dans `package.json` | `VERIFIED` (lecture `package.json`) |
| **Hypothèse de conception** | La table `fish_species` restera la table officielle de lecture publique des espèces publiées pour tous les clients web/Android | Hypothèse architecturale |
| **Hypothèse de conception** | Un administrateur humain (`role = 'ADMIN'`) assure la revue scientifique/éditoriale avant toute publication | Hypothèse organisationnelle |
| **Hypothèse de conception** | Un fichier CSV ASFIS pourra être importé via un outil/tâche batch hors chemin critique HTTP | Hypothèse opérationnelle |
| **Point non vérifié** | Branche git active, `HEAD` SHA exact (`e04601947cbca7014fb0af92d4f23906eb6872ba`) et diff git local | `NOT VERIFIED` (répertoire `.git` absent dans le workspace) |
| **Point non vérifié** | Disponibilité de SQLite FTS5 sur la cible de déploiement production (OS/build natif différent possible) | `NOT VERIFIED` |
| **Point non vérifié** | Contenu exact des en-têtes CSV du fichier `ASFIS_sp.zip` actuel et éventuelles clauses de licence spécifiques au jeu ASFIS | `PARTIALLY VERIFIED` (voir section 5) |
| **Point non vérifié** | Caractère commercial ou non commercial de l'exploitation finale de Smart Fishing (bloquant pour la licence FishBase `CC-BY-NC`) | `NOT VERIFIED` |
| **Point non vérifié** | Références réglementaires marocaines officielles en vigueur pour `minLegalSizeCm` par zone (Atlantique/Méditerranée) | `NOT VERIFIED` |
| **Point non vérifié** | Résultat des tests applicatifs `vitest` / `npm run build` | `NOT VERIFIED` (aucun test applicatif exécuté conformément au mandat ENC-01) |

---

## 2. Modèle de données proposé

### 2.1 Principe de ségrégation stricte

- **`fish_species` reste intacte** comme catalogue officiel public et rétrocompatible.
- Aucun candidat découvert dans une source externe n'est inséré, fusionné ou mis à jour automatiquement dans `fish_species`.
- Toute découverte passe par `taxonomy_candidates` avec le statut initial `PENDING_REVIEW`.
- Le seul lien entre le catalogue officiel et les candidats est une référence optionnelle explicite `taxonomy_candidates.published_species_id -> fish_species.id`, renseignée **uniquement** lors d'une action humaine `ADMIN` de publication contrôlée (état `PUBLISHED`) ou de rapprochement explicite (`DUPLICATE`).

### 2.2 Diagramme relationnel (ER)

```mermaid
erDiagram
    fish_species ||--o{ taxonomy_candidates : "published_species_id (0..1 active)"
    fish_species ||--o{ taxonomy_candidates : "duplicate_of_species_id"
    taxonomy_candidates ||--o{ taxonomy_candidates : "duplicate_of_candidate_id"
    taxonomy_candidates ||--|{ taxonomy_candidate_names : "possede"
    taxonomy_candidates ||--o{ taxonomy_source_records : "agregation"
    taxonomy_sources ||--|{ taxonomy_source_records : "fournit"
    taxonomy_candidates ||--|{ taxonomy_review_events : "historique immuable"
    users ||--o{ taxonomy_review_events : "actor_user_id"
    taxonomy_candidates ||--o{ taxonomy_candidate_names : "source_record_id (optionnel)"
```

### 2.3 Conventions transversales SQLite (alignées sur V5–V7)

- Horodatages stockés en **ISO 8601 UTC millisecondes suffixe `Z`** (`YYYY-MM-DDTHH:mm:ss.sssZ`, ex. `2026-12-29T16:58:40.000Z`), validés par triggers SQLite réutilisant le motif `GLOB` + `strftime` de `src/data/database.ts:751-757`.
- Booléens stockés en `INTEGER NOT NULL CHECK (col IN (0, 1))`.
- Colonnes JSON validées par `CHECK (json_valid(col) = 1)` et `json_type(col)`.
- Identifiants primaires : UUID v4 préfixés ou clés déterministes pour `taxonomy_sources` (ex. `'worms'`, `'fao-asfis'`, `'fishbase'`).
- Toutes les FK supposent `PRAGMA foreign_keys = ON` (déjà garanti par `getDatabase()`).

---

### 2.4 Entité 1 : `taxonomy_sources`

Référentiel des sources taxonomiques déclarées, de leur mode d'accès, de leur licence et de leur politique de fraîcheur.

| Champ | Type SQLite | Null | Défaut | Contraintes / Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | NON | — | **PK** (`'worms'`, `'fao-asfis'`, `'fishbase'`) — `length(trim(id)) > 0` |
| `display_name` | `TEXT` | NON | — | Nom institutionnel (ex. `'World Register of Marine Species'`) |
| `provider_kind` | `TEXT` | NON | — | `CHECK (provider_kind IN ('REST_API', 'BATCH_CSV', 'BATCH_PARQUET'))` |
| `base_url` | `TEXT` | OUI | `NULL` | URL HTTPS officielle autorisée (ex. `'https://www.marinespecies.org/rest'`), `NULL` si import fichier local |
| `documentation_url` | `TEXT` | NON | — | URL institutionnelle vérifiée |
| `license_identifier` | `TEXT` | NON | — | Ex. `'CC-BY'` (sans inventer de version non vérifiée), `'CC-BY-4.0'`, `'CC-BY-NC-4.0'` |
| `commercial_use_allowed` | `INTEGER` | NON | `0` | `CHECK (IN (0, 1))` — **0** pour FishBase tant que non autorisé par écrit |
| `redistribution_policy` | `TEXT` | NON | — | Résumé contraignant (ex. interdiction dump intégral WoRMS sans accord) |
| `attribution_template` | `TEXT` | NON | — | Gabarit d'attribution obligatoire |
| `is_enabled` | `INTEGER` | NON | `0` | `CHECK (IN (0, 1))` — activation explicite côté serveur (FishBase désactivé par défaut) |
| `cache_ttl_seconds` | `INTEGER` | NON | `604800` | `CHECK (cache_ttl_seconds >= 0)` (défaut 7 jours) |
| `last_snapshot_version` | `TEXT` | OUI | `NULL` | Ex. `'2026.1'` pour FAO ASFIS |
| `last_synced_at_utc` | `TEXT` | OUI | `NULL` | Horodatage UTC `Z` de la dernière synchronisation batch réussie |
| `created_at_utc` | `TEXT` | NON | — | Horodatage UTC `Z` |
| `updated_at_utc` | `TEXT` | NON | — | Horodatage UTC `Z` |

- **Clé primaire** : `id`.
- **Contraintes UNIQUE** : `PRIMARY KEY (id)`.
- **Index** : `idx_taxonomy_sources_enabled (is_enabled, provider_kind)`.
- **Conservation & historique** : table de configuration durable ; ne jamais supprimer physiquement une source référencée par `taxonomy_source_records` (`ON DELETE RESTRICT`). Désactiver via `is_enabled = 0`.

---

### 2.5 Entité 2 : `taxonomy_candidates`

Représente une entité taxonomique candidate soumise à examen humain avant toute éventuelle publication dans `fish_species`.

| Champ | Type SQLite | Null | Défaut | Contraintes / Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | NON | — | **PK** (ex. `'tc-<UUID v4>'`) |
| `status` | `TEXT` | NON | `'PENDING_REVIEW'` | `CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DUPLICATE', 'PUBLISHED', 'WITHDRAWN'))` |
| `canonical_scientific_name` | `TEXT` | NON | — | Nom scientifique binomial/uninomial affiché (hors auteur) |
| `scientific_name_key` | `TEXT` | NON | — | Clé normalisée en minuscules (section 4) — **non unique** afin de permettre les conflits/homonymies et révisions |
| `scientific_authority` | `TEXT` | OUI | `NULL` | Auteur/année séparé (ex. `'(Linnaeus, 1758)'`) |
| `taxonomic_rank` | `TEXT` | OUI | `NULL` | Ex. `'Species'`, `'Subspecies'`, `'Genus'` |
| `taxonomic_status` | `TEXT` | NON | `'UNKNOWN'` | `CHECK (taxonomic_status IN ('ACCEPTED', 'SYNONYM', 'UNACCEPTED', 'TAXON_INQUIRENDUM', 'UNKNOWN'))` |
| `accepted_scientific_name` | `TEXT` | OUI | `NULL` | Nom accepté si le candidat a été découvert sous un synonyme |
| `primary_source_id` | `TEXT` | OUI | `NULL` | **FK** `taxonomy_sources(id) ON DELETE RESTRICT` |
| `primary_external_id` | `TEXT` | OUI | `NULL` | Identifiant externe principal (ex. `AphiaID` sous forme texte) |
| `classification_json` | `TEXT` | OUI | `NULL` | `CHECK (classification_json IS NULL OR (json_valid(classification_json) = 1 AND json_type(classification_json) = 'object'))` — `{ kingdom, phylum, class, order, family, genus }` |
| `environment_flags_json` | `TEXT` | OUI | `NULL` | `CHECK (environment_flags_json IS NULL OR (json_valid(...) = 1 AND json_type(...) = 'object'))` — `{ isMarine, isBrackish, isFreshwater, isTerrestrial, isExtinct }` |
| `match_score` | `REAL` | NON | `0` | `CHECK (match_score >= 0 AND match_score <= 100)` — score explicable de tri uniquement |
| `match_breakdown_json` | `TEXT` | NON | `'{}'` | `CHECK (json_valid(...) = 1 AND json_type(...) = 'object')` — détail par critère (section 6) |
| `has_provider_conflict` | `INTEGER` | NON | `0` | `CHECK (IN (0, 1))` |
| `conflict_flags_json` | `TEXT` | NON | `'[]'` | `CHECK (json_valid(...) = 1 AND json_type(...) = 'array')` — codes de conflit inter-sources |
| `editorial_draft_json` | `TEXT` | OUI | `NULL` | Brouillon éditorial optionnel du profil de pêche (jamais auto-rempli depuis les APIs externes ; voir section 3) |
| `published_species_id` | `TEXT` | OUI | `NULL` | **FK** `fish_species(id) ON DELETE RESTRICT` *(durci en migration forward-only V9, remplaçant `ON DELETE SET NULL` de V8 ; protégé en outre par trigger `BEFORE UPDATE`)* — renseigné uniquement lors de la première publication (`PUBLISHED`), conservé définitivement après retrait/réouverture ; empêche toute suppression de l'espèce référencée et toute seconde publication |
| `duplicate_of_candidate_id` | `TEXT` | OUI | `NULL` | **FK** `taxonomy_candidates(id) ON DELETE RESTRICT` — requis (XOR `duplicate_of_species_id`) si `status = 'DUPLICATE'` |
| `duplicate_of_species_id` | `TEXT` | OUI | `NULL` | **FK** `fish_species(id) ON DELETE RESTRICT` — requis (XOR `duplicate_of_candidate_id`) si `status = 'DUPLICATE'` |
| `decision_reason_code` | `TEXT` | OUI | `NULL` | Code motif de la dernière décision (`REJECTED`, `DUPLICATE`, `WITHDRAWN`, etc.) |
| `decision_note` | `TEXT` | OUI | `NULL` | Justification humaine de la dernière décision |
| `decided_by_user_id` | `TEXT` | OUI | `NULL` | **FK** `users(id) ON DELETE SET NULL` |
| `decided_at_utc` | `TEXT` | OUI | `NULL` | Horodatage UTC `Z` de la dernière décision |
| `published_at_utc` | `TEXT` | OUI | `NULL` | Horodatage UTC `Z` de publication explicite |
| `withdrawn_at_utc` | `TEXT` | OUI | `NULL` | Horodatage UTC `Z` de retrait |
| `row_version` | `INTEGER` | NON | `1` | `CHECK (row_version >= 1)` — verrou optimiste incrémenté à chaque mutation de statut |
| `created_at_utc` | `TEXT` | NON | — | Horodatage UTC `Z` |
| `updated_at_utc` | `TEXT` | NON | — | Horodatage UTC `Z` |

- **Clé primaire** : `id`.
- **Clés étrangères** : `primary_source_id`, `published_species_id`, `duplicate_of_candidate_id`, `duplicate_of_species_id`, `decided_by_user_id`.
- **Contraintes d'intégrité (`CHECK` / triggers)** :
  - `duplicate_of_candidate_id != id` (pas d'auto-doublon).
  - Si `status = 'DUPLICATE'` : exactement **un** des deux champs `duplicate_of_candidate_id` ou `duplicate_of_species_id` est non `NULL`.
  - Si `status = 'PUBLISHED'` : `published_species_id IS NOT NULL` et `published_at_utc IS NOT NULL`.
  - Si `status = 'WITHDRAWN'` : `withdrawn_at_utc IS NOT NULL`.
  - `UNIQUE` partiel empêchant la double publication active :
    `CREATE UNIQUE INDEX uq_taxonomy_candidates_active_published_species ON taxonomy_candidates(published_species_id) WHERE status = 'PUBLISHED' AND published_species_id IS NOT NULL;`
  - `UNIQUE` partiel pour déduplication technique stricte par source/ID sur les candidats non rejetés/non doublons (optionnel si l'on veut éviter deux fiches concurrentes pour le même `AphiaID`) :
    `CREATE UNIQUE INDEX uq_taxonomy_candidates_primary_ext ON taxonomy_candidates(primary_source_id, primary_external_id) WHERE primary_source_id IS NOT NULL AND primary_external_id IS NOT NULL AND status NOT IN ('REJECTED', 'DUPLICATE', 'WITHDRAWN');`
- **Index** :
  - `idx_taxonomy_candidates_review_queue (status, has_provider_conflict DESC, match_score DESC, updated_at_utc DESC)`
  - `idx_taxonomy_candidates_sci_key (scientific_name_key)`
  - `idx_taxonomy_candidates_ext (primary_source_id, primary_external_id)`
  - `idx_taxonomy_candidates_published_species (published_species_id)`
- **Conservation & historique** : aucune suppression physique (`DELETE` bloqué applicativement et idéalement par trigger sauf purge contrôlée RGPD non applicable ici car donnée scientifique). Les candidats `REJECTED`, `DUPLICATE` et `WITHDRAWN` sont conservés pour traçabilité et prévention des ré-imports aveugles.

---

### 2.6 Entité 3 : `taxonomy_candidate_names`

Stocke tous les noms associés à un candidat (noms scientifiques acceptés, synonymes, noms vernaculaires multilingues français, anglais, arabe standard, Darija en script arabe et Darija translittérée en caractères latins).

| Champ | Type SQLite | Null | Défaut | Contraintes / Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | NON | — | **PK** (`'tcn-<UUID v4>'`) |
| `candidate_id` | `TEXT` | NON | — | **FK** `taxonomy_candidates(id) ON DELETE CASCADE` |
| `source_record_id` | `TEXT` | OUI | `NULL` | **FK** `taxonomy_source_records(id) ON DELETE SET NULL` (`NULL` si saisie éditoriale humaine) |
| `name_type` | `TEXT` | NON | — | `CHECK (name_type IN ('SCIENTIFIC_ACCEPTED', 'SCIENTIFIC_SYNONYM', 'SCIENTIFIC_OTHER', 'VERNACULAR'))` |
| `language_tag` | `TEXT` | NON | — | Code structuré : `'fr'`, `'en'`, `'ar'`, `'ary-Arab'`, `'ary-Latn'`, `'la-x-taxon'`, `'es'`, `'und'` (regex BCP 47 simplifié validée par Zod) |
| `script` | `TEXT` | NON | — | `CHECK (script IN ('LATN', 'ARAB', 'MIXED', 'OTHER'))` |
| `region_scope` | `TEXT` | OUI | `NULL` | Ex. `'MA'`, `'MA-ATL'`, `'MA-MED'`, `'GLOBAL'` |
| `raw_name` | `TEXT` | NON | — | Forme originale NFC pour affichage (non altérée sémantiquement) |
| `normalized_name` | `TEXT` | NON | — | Forme normalisée Unicode (section 4) |
| `search_key` | `TEXT` | NON | — | Clé de recherche agressive sans diacritiques/harakāt/ponctuation (section 4) |
| `translit_key` | `TEXT` | OUI | `NULL` | Clé phonétique secondaire pour Arabizi/Darija translittérée (section 4.3) |
| `is_preferred` | `INTEGER` | NON | `0` | `CHECK (IN (0, 1))` — nom préféré pour le couple `(candidate_id, language_tag)` |
| `provenance_origin` | `TEXT` | NON | — | `CHECK (provenance_origin IN ('EXTERNAL_SOURCE', 'EDITORIAL_CURATED'))` |
| `created_at_utc` | `TEXT` | NON | — | Horodatage UTC `Z` |

- **Clé primaire** : `id`.
- **Contraintes UNIQUE** :
  - `UNIQUE (candidate_id, name_type, language_tag, normalized_name, provenance_origin)` — empêche la duplication exacte d'un même nom dans la même langue/type/origine pour un même candidat, tout en permettant à plusieurs candidats différents de partager un nom vernaculaire ambigu (ex. « Sar »).
- **Index** :
  - `idx_tcn_candidate (candidate_id)`
  - `idx_tcn_search_key (search_key, language_tag)`
  - `idx_tcn_translit_key (translit_key)` *(index partiel `WHERE translit_key IS NOT NULL`)*
  - `idx_tcn_normalized_name (normalized_name)`
  - `idx_tcn_source_record (source_record_id)`
- **Conservation & historique** : rattachée au cycle de vie du candidat (`ON DELETE CASCADE`). Les noms provenant de sources externes ne sont jamais écrasés par un nom éditorial : `provenance_origin` les distingue explicitement.

---

### 2.7 Entité 4 : `taxonomy_source_records`

Cliché traçable et cache persistant de chaque enregistrement reçu d'un fournisseur externe (API ou import batch).

| Champ | Type SQLite | Null | Défaut | Contraintes / Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | NON | — | **PK** (`'tsr-<UUID v4>'`) |
| `source_id` | `TEXT` | NON | — | **FK** `taxonomy_sources(id) ON DELETE RESTRICT` |
| `candidate_id` | `TEXT` | OUI | `NULL` | **FK** `taxonomy_candidates(id) ON DELETE SET NULL` (`NULL` si simple résultat de cache non encore rattaché) |
| `external_id` | `TEXT` | NON | — | Identifiant dans la source (`AphiaID`, `3A_Code`, `SpecCode`) |
| `external_lsid_or_uri` | `TEXT` | OUI | `NULL` | Ex. `urn:lsid:marinespecies.org:taxname:126975` |
| `valid_external_id` | `TEXT` | OUI | `NULL` | Ex. `valid_AphiaID` lorsque l'entrée est un synonyme |
| `external_status` | `TEXT` | OUI | `NULL` | Statut brut renvoyé par le fournisseur (`accepted`, `unaccepted`, etc.) |
| `external_scientific_name` | `TEXT` | NON | — | Nom scientifique retourné par la source |
| `external_authority` | `TEXT` | OUI | `NULL` | Auteur taxonomique brut |
| `source_modified_at` | `TEXT` | OUI | `NULL` | Date de modification déclarée par la source (ex. `modified` WoRMS), conservée telle quelle si format incertain |
| `snapshot_version` | `TEXT` | OUI | `NULL` | Version batch (ex. `'2026.1'` pour ASFIS) |
| `normalized_payload_json` | `TEXT` | NON | — | `CHECK (json_valid(...) = 1 AND json_type(...) = 'object')` — sous-ensemble strict validé par Zod (jamais de HTML brut ni de réponse non bornée) |
| `payload_sha256` | `TEXT` | NON | — | Empreinte SHA-256 hex (64 car.) du `normalized_payload_json` canonique pour détecter les évolutions taxonomiques |
| `attribution_text` | `TEXT` | NON | — | Citation générée pour ce record précis |
| `fetched_at_utc` | `TEXT` | NON | — | Horodatage UTC `Z` de récupération |
| `expires_at_utc` | `TEXT` | OUI | `NULL` | Horodatage UTC `Z` d'expiration du cache |
| `is_stale` | `INTEGER` | NON | `0` | `CHECK (IN (0, 1))` — marqué `1` si servi au-delà d'expiration en mode dégradé |

- **Clé primaire** : `id`.
- **Contraintes UNIQUE** :
  - `UNIQUE (source_id, external_id, payload_sha256)` — déduplication idempotente des clichés identiques tout en conservant un nouvel enregistrement historique si la taxonomie de la source change (`payload_sha256` différent).
- **Index** :
  - `idx_tsr_source_ext_fetched (source_id, external_id, fetched_at_utc DESC)`
  - `idx_tsr_candidate (candidate_id)`
  - `idx_tsr_expires (expires_at_utc)`
  - `idx_tsr_valid_ext (source_id, valid_external_id)`
- **Conservation & historique** : les enregistrements liés à une décision ou une espèce publiée sont **conservés** (preuve d'origine et d'attribution). Seuls les clichés purement orphelins (`candidate_id IS NULL`) et expirés au-delà d'une fenêtre de rétention (ex. 90 jours) pourront être purgés par un futur job de maintenance.

---

### 2.8 Entité 5 : `taxonomy_review_events`

Journal d'audit **strictement append-only et immuable** de toutes les décisions humaines et transitions du cycle de vie d'un candidat.

| Champ | Type SQLite | Null | Défaut | Contraintes / Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | NON | — | **PK** (`'tre-<UUID v4>'`) |
| `candidate_id` | `TEXT` | NON | — | **FK** `taxonomy_candidates(id) ON DELETE RESTRICT` |
| `event_type` | `TEXT` | NON | — | `CHECK (event_type IN ('CREATED', 'SOURCE_REFRESHED', 'RESCORED', 'APPROVED', 'REJECTED', 'MARKED_DUPLICATE', 'PUBLISHED', 'WITHDRAWN', 'REOPENED_FOR_REVIEW', 'EDITORIAL_DRAFT_UPDATED'))` |
| `from_status` | `TEXT` | OUI | `NULL` | `NULL` uniquement pour `'CREATED'` |
| `to_status` | `TEXT` | NON | — | État après l'événement (parmi les 6 états du workflow) |
| `actor_type` | `TEXT` | NON | — | `CHECK (actor_type IN ('ADMIN_USER', 'SYSTEM_INGEST'))` |
| `actor_user_id` | `TEXT` | OUI | `NULL` | **FK** `users(id) ON DELETE SET NULL` — **obligatoire** si `actor_type = 'ADMIN_USER'` |
| `actor_role_snapshot` | `TEXT` | OUI | `NULL` | Rôle vérifié au moment de l'événement (ex. `'ADMIN'`) — ne dépend pas d'une modification ultérieure de `users.role` |
| `reason_code` | `TEXT` | OUI | `NULL` | Code motif normalisé (requis pour `REJECTED`, `MARKED_DUPLICATE`, `WITHDRAWN`) |
| `note` | `TEXT` | OUI | `NULL` | Commentaire éditorial / scientifique |
| `published_species_id` | `TEXT` | OUI | `NULL` | Référence snapshot vers `fish_species.id` lors de `PUBLISHED`/`WITHDRAWN` (sans cascade destructive) |
| `duplicate_target_id` | `TEXT` | OUI | `NULL` | ID de la cible doublon (candidat ou espèce) |
| `metadata_json` | `TEXT` | NON | `'{}'` | `CHECK (json_valid(...) = 1 AND json_type(...) = 'object')` — snapshot du score/conflits/payload éditorial validé |
| `request_id` | `TEXT` | OUI | `NULL` | `X-Request-ID` HTTP de corrélation (UUID v4) |
| `created_at_utc` | `TEXT` | NON | — | Horodatage UTC `Z` |

- **Clé primaire** : `id`.
- **Contraintes UNIQUE** : `PRIMARY KEY (id)`.
- **Contraintes d'immuabilité (triggers SQLite obligatoires en V8)** :
  - `BEFORE UPDATE ON taxonomy_review_events` → `RAISE(ABORT, 'taxonomy_review_events is immutable and cannot be updated')`
  - `BEFORE DELETE ON taxonomy_review_events` → `RAISE(ABORT, 'taxonomy_review_events is immutable and cannot be deleted')`
- **Index** :
  - `idx_tre_candidate_created (candidate_id, created_at_utc ASC, id ASC)`
  - `idx_tre_actor (actor_user_id, created_at_utc DESC)`
  - `idx_tre_event_type (event_type, created_at_utc DESC)`
- **Règles de conservation** : rétention permanente tant que le candidat existe ; `ON DELETE RESTRICT` empêche toute suppression accidentelle du candidat parent. `actor_user_id` est `ON DELETE SET NULL` pour respecter l'éventuelle suppression d'un compte utilisateur tout en préservant l'événement d'audit (avec `actor_role_snapshot`). *Remarque technique* : SQLite déclenchant `BEFORE UPDATE` lors d'un `ON DELETE SET NULL` sur une table enfant si la FK met à jour la colonne, le trigger `BEFORE UPDATE` devra **autoriser uniquement** la mise à `NULL` de `actor_user_id` quand toutes les autres colonnes sont strictement inchangées (et bloquer toute autre modification). Ce cas limite devra être couvert par test en ENC-02.

---

## 3. Séparation stricte taxonomie / profil de pêche

### 3.1 Principe directeur

Les bases taxonomiques scientifiques (WoRMS, FAO ASFIS, FishBase) décrivent la **nomenclature et la classification biologique** (et éventuellement des traits biologiques globaux). Elles **ne définissent pas** les pratiques de pêche sportive marocaine, les fenêtres météo-marines locales, ni les tailles minimales légales de capture au Maroc.

**Interdiction absolue** : aucune pipeline d'ingestion, de matching ou de publication ne doit générer, inférer ou pré-remplir automatiquement les champs opérationnels de pêche ou réglementaires à partir d'une source scientifique externe.

### 3.2 Matrice de provenance et de validation par champ

| Domaine | Champ cible (`FishSpecies` / modèle candidat) | Origine externe autorisée ? | Validation humaine / éditoriale obligatoire avant `PUBLISHED` ? | Notes critiques |
| :--- | :--- | :--- | :--- | :--- |
| **Taxonomie** | `scientificName` (`canonical_scientific_name`) | Oui (WoRMS / ASFIS) | **Oui** (revue `ADMIN`) | Doit refléter un taxon vérifié et non un résultat brut de similarité |
| **Taxonomie** | `scientific_authority`, `taxonomic_rank`, `taxonomic_status`, `classification_json` | Oui (WoRMS / ASFIS) | **Oui** (revue `ADMIN`) | Stockés côté `taxonomy_candidates`, pas dans `fish_species` V1–V7 |
| **Noms multilingues** | `commonName` (AN/EN dans `fish_species`) | Suggestion possible (ASFIS / WoRMS) | **Oui** (choix éditorial `ADMIN`) | Plusieurs noms vernaculaires peuvent exister pour une même espèce |
| **Noms multilingues** | `moroccanName` | **Non** (ASFIS/WoRMS n'ont pas de Darija marocaine fiable) | **Oui** (saisie/validation éditoriale `ADMIN`) | Optionnel (`undefined` si non confirmé) |
| **Profil de pêche** | `category` (`'rock' \| 'beach' \| 'pelagic' \| 'deep_sea'`) | **Interdit** (ne pas inférer de `isMarine`/`habitat` externe) | **Oui** (saisie obligatoire `ADMIN`) | Enum métier de pêche Smart Fishing |
| **Profil de pêche** | `preferredBait` (`string[]`) | **Interdit** | **Oui** (saisie obligatoire `ADMIN`, >= 1 élément non vide) | Connaissance empirique halieutique locale |
| **Profil de pêche** | `optimalTide` (`'Rising' \| 'High' \| 'Falling' \| 'Low'` ou texte compatible existant) | **Interdit** | **Oui** (saisie obligatoire `ADMIN`) | Dépend du spot/côte et non de la taxonomie |
| **Profil de pêche** | `optimalWaterTempMin` / `optimalWaterTempMax` | **Interdit** *(ne pas copier une plage thermique biogéographique globale)* | **Oui** (saisie obligatoire `ADMIN`, `min <= max`, finis, bornes raisonnables ex. `[-2, 40]`) | Utilisés directement par `POST /api/v1/fishing/score` |
| **Profil de pêche** | `optimalWindMaxKmh` | **Interdit** | **Oui** (saisie obligatoire `ADMIN`, fini `>= 0` et `<= 200`) | Critère opérationnel/sécurité de pêche côtière |
| **Éditorial** | `description` | **Interdit** de copier-coller automatiquement un résumé externe | **Oui** (rédaction/validation `ADMIN`) | Respect du droit d'auteur/licence et adaptation au contexte marocain |
| **Réglementation** | `minLegalSizeCm` | **Interdit** *(ne jamais substituer `L50` / maturité biologique / taille max)* | **Oui** (optionnel — laissé `NULL`/`undefined` si aucune référence réglementaire marocaine vérifiée n'est fournie) | Doit être accompagné dans `metadata_json` de l'événement `PUBLISHED` d'une référence réglementaire datée si renseigné |

---

## 4. Recherche multilingue et normalisation

### 4.1 Objectifs linguistiques et codes normalisés

| Langue / Variété | `language_tag` | `script` | Exemples représentatifs |
| :--- | :--- | :--- | :--- |
| Français | `fr` | `LATN` | *Bar européen*, *Loup de mer*, *Dorade royale*, *Sar commun*, *Courbine* |
| Anglais | `en` | `LATN` | *European seabass*, *Gilt-head bream*, *White seabream*, *Meagre* |
| Arabe standard (MSA) | `ar` | `ARAB` | *القاروص الأوروبي*, *الدنيس الذهبي*, *الشرغو*, *القرب* |
| Darija (alphabet arabe) | `ary-Arab` | `ARAB` | *لوبينة*, *دوراد*, *سرغو*, *كوربينة*, *بلاميط* |
| Darija (translittérée en latin / Arabizi) | `ary-Latn` | `LATN` | *loubina*, *lobina*, *l0bina* (saisie bruitée), *sergho*, *sarghou*, *sargo*, *courbina*, *korbina*, *balamit*, *balamite* |
| Nom scientifique & synonymes | `la-x-taxon` | `LATN` | *Dicentrarchus labrax*, *Morone labrax* (synonyme), *Sparus aurata*, *Diplodus sargus*, *Argyrosomus regius* |

### 4.2 Pipeline déterministe de normalisation Unicode

Toute chaîne conservée suit **trois représentations** distinctes afin de ne jamais perdre la graphie exacte pour l'affichage tout en permettant un rappel maîtrisé :

1. **`raw_name` (affichage)** :
   - Application `String.prototype.normalize('NFC')`, `trim()`.
   - Rejet/suppression des caractères de contrôle ASCII (`U+0000..U+001F`, `U+007F`).
   - Conservation intégrale des accents, de l'article, de la casse botanique/zoologique et des diacritiques arabes éventuellement fournis.
2. **`normalized_name` (indexation précise & unicité logique)** :
   - `NFKC` + suppression des marques bidirectionnelles et invisibles (`U+200B..U+200F`, `U+202A..U+202E`, `U+2066..U+2069`, `U+061C`, `U+FEFF`).
   - Conversion des chiffres arabes-indiens (`٠..٩`, `U+0660..U+0669`) et persans (`۰..۹`) en chiffres ASCII (`0..9`) **uniquement** pour `normalized_name` / `search_key`.
   - Passage en minuscules locales-indépendantes (`toLowerCase()`).
   - Remplacement de la ponctuation faible (`-`, `_`, `/`, `.`, `,`, `’`, `'`, `(`, `)`) par un espace unique puis effondrement `\s+ -> ' '` et `trim()`.
   - Pour l'arabe (`script = 'ARAB'`) : suppression des harakāt/tashkīl (`U+064B..U+065F`, `U+0670`) et du tatwīl (`U+0640`).
3. **`search_key` (recherche insensible aux variantes orthographiques bénignes)** :
   - **Couche latine (`fr`, `en`, `ary-Latn`, `la-x-taxon`)** :
     - Expansion des ligatures (`œ -> oe`, `æ -> ae`, `ß -> ss`).
     - Décomposition `NFD` puis suppression des marques diacritiques `\p{M}` (`é/è/ê/ë -> e`, `ç -> c`, `à/â -> a`, `î/ï -> i`, `ô -> o`, `ù/û -> u`).
     - Remplacement `hyphen/slash/apostrophe -> espace` (ex. `gilt-head` → `gilt head`, `l'abadèche` → `l abadeche`).
   - **Couche arabe (`ar`, `ary-Arab`)** :
     - Suppression harakāt/tashkīl (`U+064B..U+065F`, `U+0670`) et tatwīl (`U+0640`).
     - Unification alef : `أ`, `إ`, `آ`, `ٱ` → `ا`.
     - Unification ya / alef maqsura : `ى` → `ي`.
     - Unification ta marbuta en fin de mot (clé de recherche uniquement) : `ة` → `ه`.
     - Unification hamza porteuse (clé de recherche uniquement) : `ؤ` → `و`, `ئ` → `ي` ; suppression éventuelle de `ء` isolée **sans** écraser `normalized_name`.
     - Option de correspondance sans article défini `ال` (uniquement en **variante secondaire** avec pénalité de classement, jamais comme égalité exacte).

### 4.3 Règles de translittération pour la Darija en caractères latins (`ary-Latn`)

La Darija translittérée (incluant l'Arabizi) ne dispose pas d'orthographe standardisée. Le moteur calcule une clé secondaire **`translit_key`** (sans jamais écraser `raw_name` ni `normalized_name`) :

| Motif d'entrée | Transformation `translit_key` | Exemple | Ambiguïté documentée |
| :--- | :--- | :--- | :--- |
| Chiffres Arabizi isolés/internes | `2 -> '`, `3 -> a`, `5 -> kh`, `7 -> h`, `8 -> gh`, `9 -> q` | `sr7ou` → `srhou`, `9orb` → `qorb` | `3` peut représenter `a`/`e`/`ɛ` ; `9` parfois `k`/`g` |
| Digrammes de consonnes | `ch` / `sh` → `sh` ; `dj` / `j` → `j` ; `gh` → `gh` ; `kh` → `kh` ; `ph` → `f` | `chergo` → `shergo`, `sergho` → `sergho` | `gh` parfois écrit `r` en graphie francisante (`sergho`/`serro`) |
| Consonnes géminées | Réduction des consonnes répétées (`ll -> l`, `ss -> s`, `tt -> t`, `bb -> b`, `rr -> r`) | `sarghou` / `sarrghou` → `sarghu` | Peut confondre deux mots distincts courts |
| Voyelles souples | `ou` → `u`, `oo` → `u`, `ee` / `ie` → `i`, `é/è/ê` → `e`, `q`/`k`/`c` (devant `a/o/u`) → `k` en clé phonétique **tertiaire** | `loubina` / `lubina` → `lubina`, `courbine` / `kourbina` → `kurbina` | Risque de faux positifs élevé : **jamais** utilisé seul pour valider une correspondance |
| Terminaison muette / genre | `-e` final non accentué ignoré uniquement en comparaison de rappel élargi | `courbine` vs `courbina` | Doit être classé sous la correspondance exacte |

- Les correspondances via `translit_key` produisent un `matchKind: 'TRANSLITERATION'` explicitement étiqueté et classé **en dessous** des correspondances exactes (`EXACT_SCIENTIFIC`, `EXACT_VERNACULAR`, `EXACT_SYNONYM`).

### 4.4 Normalisation des noms scientifiques et synonymes

1. Séparation stricte **nom binomial/uninomial** vs **autorité** :
   - Exemple : `"Dicentrarchus labrax (Linnaeus, 1758)"` → `canonical_scientific_name = "Dicentrarchus labrax"`, `scientific_authority = "(Linnaeus, 1758)"`, `scientific_name_key = "dicentrarchus labrax"`.
2. Détection et mise à part des qualificatifs de nomenclature ouverte :
   - `sp.`, `spp.`, `cf.`, `aff.`, `nr.`, `var.`, `subsp.`, `f.`, `×` (hybride).
   - Un nom contenant `sp.` ou `spp.` ne doit **jamais** être rattaché automatiquement à une espèce unique précise.
3. Les synonymes (ex. `Morone labrax` → `valid_AphiaID` de `Dicentrarchus labrax`) sont stockés en `name_type = 'SCIENTIFIC_SYNONYM'` et rattachés uniquement sur la base d'un lien taxonomique **explicite** provenant d'une source institutionnelle (`valid_AphiaID`, table de synonymes WoRMS) ou d'une décision `ADMIN`.

### 4.5 Gestion des ambiguïtés et interdiction de fusion automatique

- **Homonymies vernaculaires régionales** : un nom comme « Sar » peut désigner *Diplodus sargus* mais aussi être utilisé génériquement pour plusieurs sparidés (*Diplodus vulgaris*, *Diplodus puntazzo*, etc.). La recherche locale doit pouvoir retourner **tous** les résultats correspondants classés par pertinence, avec un indicateur `ambiguous: true` lorsque plusieurs espèces partagent la même `search_key`.
- **Variantes intra-langue / inter-langues** : « Dorade » désigne couramment plusieurs espèces (*Sparus aurata*, *Pagellus* spp., *Dentex* spp.). Aucune résolution silencieuse vers une seule espèce.
- **Règle impérative** : **deux noms ou deux candidats ne doivent JAMAIS être fusionnés automatiquement sur la base d'une similarité textuelle** (Levenshtein, Jaro-Winkler, trigrammes, SOUNDEX, ou `translit_key`). La similarité textuelle sert exclusivement au **rappel** et au **classement** pour revue humaine.

---

## 5. Évaluation des sources externes

### 5.1 Synthèse comparative et niveaux de vérification

Chaque information est classée : **`VERIFIED`** (confirmée par documentation institutionnelle ou source consultée), **`PARTIALLY VERIFIED`** (cadre confirmé mais détail exact à vérifier à l'implémentation sur fichier/réponse réelle), ou **`NOT VERIFIED`** (non documenté / non confirmé — interdit de supposer).

| Critère | WoRMS | FishBase | FAO ASFIS |
| :--- | :--- | :--- | :--- |
| **Rôle recommandé** | **Source primaire en ligne** (taxonomie marine, statut accepté/synonyme, classification, `AphiaID`, vernaculaires) | **Source secondaire différée (désactivée par défaut)** jusqu'à clarification licence commerciale | **Source de référence batch** (codes `3A_Code`, `ISSCAAP`, noms multilingues officiels dont `Arabic_name` MSA et `French_name`) |
| **Mode d'accès documenté** | API REST JSON publique (`https://www.marinespecies.org/rest`), OpenAPI YAML (`https://www.marinespecies.org/rest/api-docs/openapi.yaml`) — `VERIFIED` | **Ancienne API Ruby `fishbase.ropensci.org` dépréciée** (`VERIFIED`). Snapshots **Parquet** S3/Source Cooperative : `https://fishbase.ropensci.org/fishbase` et `.../sealifebase` (`VERIFIED`) | **Fichiers batch statiques ZIP (CSV UTF-8 + XLSX)** : `https://www.fao.org/fishery/static/ASFIS/ASFIS_sp.zip`, versionné ex. `ASFIS_sp_2026.1.zip` (`VERIFIED`). **Pas d'API REST ASFIS documentée** (`NOT VERIFIED`) |
| **Endpoints vérifiés** | `GET /AphiaRecordsByName/{ScientificName}?like=...&marine_only=...&extant_only=...`, `GET /AphiaRecordByAphiaID/{ID}`, `GET /AphiaVernacularsByAphiaID/{ID}`, `GET /AphiaRecordsByVernacular/{Vernacular}`, `GET /AphiaClassificationByAphiaID/{ID}`, `GET /AphiaSynonymsByAphiaID/{ID}`, `GET /AphiaRecordsByNames` — `VERIFIED` | Lecture de fichiers Parquet (ex. `species.parquet`, `comnames.parquet`) via DuckDB / Arrow / client S3 — `VERIFIED` *(pas d'endpoint REST actif)* | Téléchargement périodique de `ASFIS_sp.zip` depuis `https://www.fao.org/fishery/static/ASFIS/` — `VERIFIED` |
| **Identifiants externes** | `AphiaID`, `valid_AphiaID`, `lsid` (`urn:lsid:marinespecies.org:taxname:...`), `parentNameUsageID` — `VERIFIED` | `SpecCode` (clé primaire numérique inter-tables) — `VERIFIED` | `3A_Code` (code 3 lettres), `Taxocode` (hiérarchique), groupe `ISSCAAP` — `VERIFIED` *(casse exacte des colonnes CSV à vérifier sur l'archive téléchargée : `PARTIALLY VERIFIED`)* |
| **Champs récupérables** | `AphiaRecord`: `scientificname`, `authority`, `status`, `unacceptreason`, `rank`, `taxonRankID`, `valid_AphiaID`, `valid_name`, `valid_authority`, `kingdom`, `phylum`, `class`, `order`, `family`, `genus`, `citation`, `isMarine`, `isBrackish`, `isFreshwater`, `isTerrestrial`, `isExtinct`, `match_type`, `modified`, `url` — `VERIFIED` | Tables `species` et `comnames` (`SpecCode`, `ComName`, `Language`, `C_Code`, `StockCode`, `Transliteration`, `ComNamesRefNo`) — `PARTIALLY VERIFIED` *(schéma exact dépendant de la version de snapshot Parquet)* | ~13 000+ entrées : codes 3-alpha, `Taxocode`, `ISSCAAP`, nom scientifique, auteur/famille, noms communs en `EN`, `FR`, `ES`, `AR`, `ZH`, `RU` — `VERIFIED` *(pas de Darija marocaine)* |
| **Attribution** | Obligation de citer WoRMS (`WoRMS Editorial Board. World Register of Marine Species. Available from https://www.marinespecies.org at VLIZ. Accessed [Date].` + `AphiaID` / champ `citation`) — `VERIFIED` | Attribution obligatoire à l'équipe FishBase / version de snapshot — `VERIFIED` | Attribution obligatoire à la FAO comme source — `VERIFIED` |
| **Licence & redistribution** | **Open Access CC-BY** (`VERIFIED` ; version numérique exacte ex. `4.0` : `PARTIALLY VERIFIED`). **Redistribution intégrale de toute la base interdite sans accord écrit préalable** (`VERIFIED`) | **CC-BY-NC 4.0 (Non-Commercial — `PARTIALLY VERIFIED` : cadre non-commercial général identifié mais conditions de version exacte des snapshots Parquet à confirmer par l'équipe FishBase / service juridique)** : réutilisation commerciale restreinte ; autorisation écrite requise auprès de l'équipe FishBase (`PARTIALLY VERIFIED`) | **Politique FAO DB Terms of Use** (`https://www.fao.org/contact-us/terms/db-terms-of-use`) : **CC BY 4.0** par défaut + interdiction d'usage promotionnel/trompeur et de dé-anonymisation (`VERIFIED` pour le cadre général ; `PARTIALLY VERIFIED` pour absence d'exception spécifique dans le ZIP ASFIS) |
| **Auth / limites d'accès** | Aucune clé API requise ; **aucun rate-limit numérique officiel publié ni en-têtes `X-RateLimit-*`** (`VERIFIED`). Politique de politesse recommandée (pause 200–1000 ms, batching, cache). Gestion `204 No Content` / `400` (`VERIFIED`) | Pas d'API temps réel à interroger par requête utilisateur. Dépendance absente dans `package.json` (`VERIFIED`) | Mise à jour annuelle/périodique par fichier ZIP statique (`VERIFIED`). Taille exacte de l'archive et support `ETag`/`If-Modified-Since` : `NOT VERIFIED` |
| **Stratégie de cache & actualisation** | Cache persistant `taxonomy_source_records` (TTL par défaut `7j` pour `AphiaRecord`, `30j` pour classification/vernaculaires), single-flight mémoire, actualisation à la demande `ADMIN` | Si activée après validation juridique : ingestion hors-ligne versionnée par snapshot Parquet, pas d'appel HTTP par requête | Import batch versionné (`snapshot_version`), diff sur `payload_sha256`, rafraîchissement manuel/planifié (trimestriel ou annuel selon nouvelle release FAO) |

### 5.2 Points de vigilance critiques

1. **FishBase (`CC-BY-NC 4.0` / `PARTIALLY VERIFIED`)** : `taxonomy_sources.is_enabled` **doit** rester à `0` et `commercial_use_allowed = 0` tant que les termes exacts de licence du dataset et le statut commercial de Smart Fishing ne sont pas formellement clarifiés par écrit avec l'équipe FishBase. Aucune requête runtime vers `fishbase.ropensci.org` ne doit être ajoutée tant que cet arbitrage n'est pas clos.
2. **WoRMS redistribution** : ne **pas** implémenter de miroir complet/aspirateur de toute la base WoRMS ; interroger uniquement à la demande pour la curation humaine et mettre en cache les seuls taxons consultés/examinés.
3. **WoRMS `204 No Content`** : contrairement à de nombreuses API JSON, WoRMS peut renvoyer `204` sans corps sur une recherche infructueuse — le client devra traiter `204` comme une liste vide `[]` et non comme une erreur de parsing JSON.
4. **FAO ASFIS** : vérifier à la première exécution d'import (ENC-04) les en-têtes CSV exacts, l'encodage UTF-8 (présence éventuelle de BOM), le fichier `README`/métadonnées de licence inclus dans le ZIP, et la compatibilité des noms arabes MSA (ne pas étiqueter `Arabic_name` comme `ary-Arab` — il s'agit bien de `ar`).
5. **Absence d'invention d'endpoints** : aucun endpoint REST non vérifié n'est spécifié pour FishBase ou FAO ASFIS.

---

## 6. Matching explicable et score de confiance

### 6.1 Rôle du score

Le score de matching `match_score` (sur `100` points) est un **outil d'aide au tri et de transparence** dans la file de révision humaine.

> **Invariant absolu : un score élevé (y compris `100/100`) ne constitue JAMAIS une validation scientifique automatique et ne peut déclencher ni `APPROVED`, ni `PUBLISHED`, ni une fusion.**

### 6.2 Décomposition pondérée (100 points)

Chaque composante est persistée dans `taxonomy_candidates.match_breakdown_json` afin d'être intégralement explicable devant un examinateur `ADMIN` :

| Composante | Poids max | Règle de calcul (déterministe, sans boîte noire) |
| :--- | :---: | :--- |
| **`external_id_match`** | **30** | `+30` si un identifiant externe fort (`AphiaID`, `valid_AphiaID`, `3A_Code`) correspond exactement à une entrée vérifiée ; `0` sinon. |
| **`scientific_name_match`** | **25** | `+25` égalité exacte `scientific_name_key` (binomial complet) ; `+18` correspondance via synonyme officiel relié (`valid_AphiaID`) ; `+10` correspondance de genre seul (taxon ouvert `sp.`) ; `+0` si divergence. |
| **`taxonomic_status_score`** | **10** | `+10` `ACCEPTED` ; `+6` `SYNONYM` / `UNACCEPTED` avec lien explicite vers taxon valide ; `+2` `TAXON_INQUIRENDUM` ; `0` `UNKNOWN`. |
| **`classification_match`** | **15** | Concordance hiérarchique entre sources (ou avec une référence déjà validée) : `kingdom/phylum/class` (`+5`), `order` (`+4`), `family` (`+4`), `genus` (`+2`). `0` si non comparable (une seule source). |
| **`vernacular_match`** | **10** | `+10` exact sur `normalized_name` même langue/script ; `+7` exact sur `search_key` (sans accents/harakāt) ; `+4` correspondance via `translit_key` (Darija latine) ; plafonné à `10`. |
| **`cross_source_concordance`** | **10** | `+10` concordance sur nom scientifique accepté + famille entre ≥ 2 sources indépendantes (ex. WoRMS + FAO ASFIS) ; `+5` concordance partielle (synonyme ↔ accepté cohérent) ; `0` si source unique ou conflit. |

- **Pénalités explicites (bornées à plancher `0`)** :
  - `CONFLICT_TAXONOMIC_STATUS` : `-15` (ex. accepté dans une source, rejeté/non résolu sans lien dans une autre).
  - `CONFLICT_CLASSIFICATION_FAMILY` : `-20` (familles incompatibles entre deux fournisseurs).
  - `CONFLICT_SCIENTIFIC_NAME` : `-15` (même identifiant/synonymie déclarée pointant vers des binomiaux différents non expliqués).
  - `NON_MARINE_OR_EXTINCT_FLAG` : `-10` (`isMarine === 0 && isBrackish === 0` ou `isExtinct === 1` — alerte utile pour Smart Fishing Maroc, sans rejet silencieux).
  - `AMBIGUOUS_VERNACULAR_COLLISION` : `-10` (plusieurs espèces distinctes partagent la même `search_key` vernaculaire).

### 6.3 Structure de `match_breakdown_json`

```json
{
  "scoreVersion": "1.0.0",
  "rawTotal": 85,
  "penaltiesTotal": 0,
  "finalScore": 85,
  "components": {
    "externalIdMatch": { "score": 30, "max": 30, "reason": "Exact AphiaID 126975" },
    "scientificNameMatch": { "score": 25, "max": 25, "reason": "Exact normalized binomial" },
    "taxonomicStatus": { "score": 10, "max": 10, "reason": "ACCEPTED in WoRMS" },
    "classificationMatch": { "score": 15, "max": 15, "reason": "Matching class/order/family/genus across WoRMS and ASFIS" },
    "vernacularMatch": { "score": 0, "max": 10, "reason": "No vernacular query term" },
    "crossSourceConcordance": { "score": 5, "max": 10, "reason": "Scientific name & family agree; status mapping partial" }
  },
  "penalties": []
}
```

### 6.4 Tranches de tri (file d'examen uniquement)

- **`85 – 100`** (`HIGH_ALIGNMENT`) : priorité haute d'examen humain ; reste `PENDING_REVIEW`.
- **`50 – 84`** (`PARTIAL_ALIGNMENT`) : examen approfondi recommandé (ex. synonyme à résoudre ou source unique).
- **`0 – 49`** (`LOW_ALIGNMENT`) : forte incertitude ou conflit ; examen manuel obligatoire, aucun rapprochement suggéré comme fiable.

### 6.5 Conflits entre fournisseurs (`conflict_flags_json`)

Lorsqu'au moins un code ci-dessous est détecté, `has_provider_conflict = 1` est forcé et la UI/API d'administration doit l'afficher explicitement :

- `STATUS_DISAGREEMENT` : divergence accepté / unaccepted / synonyme entre fournisseurs.
- `SYNONYM_CHAIN_MISMATCH` : un synonyme pointe vers deux noms acceptés différents.
- `CLASSIFICATION_DIVERGENCE` : divergence sur `order`, `family` ou `genus`.
- `AUTHORITY_MISMATCH` : auteur/année significativement différent pour le même binomial.
- `ENVIRONMENT_FLAG_CONFLICT` : marine/saumâtre vs strictement eau douce/éteint.
- `VERNACULAR_HOMONYM_CONFLICT` : le nom vernaculaire arabe/français est attaché à un autre taxon dans une seconde source.
- `STALE_SOURCE_RECORD` : au moins une source utilisée dans l'agrégation est marquée `is_stale = 1`.

**Résolution** : aucun fournisseur ne gagne silencieusement. La décision de résolution est prise par un `ADMIN` lors de `APPROVED` et tracée dans `taxonomy_review_events` (`note` obligatoire si `has_provider_conflict === 1`).

---

## 7. Workflow humain de curation et publication

### 7.1 États du cycle de vie (6 états exactement)

| État | Signification métier | Visibilité catalogue public (`fish_species` / endpoints) |
| :--- | :--- | :--- |
| `PENDING_REVIEW` | Candidat découvert ou ré-ouvert, en attente d'examen humain | **Non** (candidat de curation interne) |
| `APPROVED` | Taxonomie vérifiée et approuvée par un `ADMIN` ; **NON publié** | **Non** (`APPROVED ≠ PUBLISHED`) |
| `REJECTED` | Candidat écarté (hors périmètre, non valide, erreur de correspondance) | **Non** (écarté de la curation) |
| `DUPLICATE` | Candidat déclaré doublon d'un autre candidat ou d'une espèce existante | **Non** (doublon de curation) |
| `PUBLISHED` | Espèce explicitement publiée dans `fish_species` avec profil de pêche validé | **Oui** (via `fish_species` et endpoints `/species`, `/species/:id`) |
| `WITHDRAWN` | Espèce précédemment `PUBLISHED`, retirée du workflow de curation active | **Oui** (la ligne `fish_species` reste présente et accessible via `GET /species` et `GET /species/:id` — voir note 7.3.6) |

### 7.2 Diagramme et matrice des transitions autorisées

```mermaid
stateDiagram-v2
    [*] --> PENDING_REVIEW : Découverte / Import
    PENDING_REVIEW --> APPROVED : approve (ADMIN)
    PENDING_REVIEW --> REJECTED : reject (ADMIN)
    PENDING_REVIEW --> DUPLICATE : duplicate (ADMIN)
    APPROVED --> PUBLISHED : publish (ADMIN + profil pêche validé)
    APPROVED --> PENDING_REVIEW : reopen (ADMIN, nouvelle preuve/conflit)
    APPROVED --> REJECTED : reject (ADMIN)
    APPROVED --> DUPLICATE : duplicate (ADMIN)
    REJECTED --> PENDING_REVIEW : reopen (ADMIN, motif obligatoire)
    DUPLICATE --> PENDING_REVIEW : reopen (ADMIN, motif obligatoire)
    PUBLISHED --> WITHDRAWN : withdraw (ADMIN, motif obligatoire)
    WITHDRAWN --> PENDING_REVIEW : reopen (ADMIN, ré-examen complet)
```

| De \ Vers | `PENDING_REVIEW` | `APPROVED` | `REJECTED` | `DUPLICATE` | `PUBLISHED` | `WITHDRAWN` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `PENDING_REVIEW` | — | **Oui** (`ADMIN`) | **Oui** (`ADMIN`, motif) | **Oui** (`ADMIN`, cible XOR + motif) | **Non** *(doit passer par `APPROVED`)* | **Non** |
| `APPROVED` | **Oui** (`ADMIN`, motif) | — | **Oui** (`ADMIN`, motif) | **Oui** (`ADMIN`, cible XOR + motif) | **Oui** (`ADMIN`, profil pêche complet + confirmation explicite) | **Non** |
| `REJECTED` | **Oui** (`ADMIN`, motif) | **Non** | — | **Non** | **Non** | **Non** |
| `DUPLICATE` | **Oui** (`ADMIN`, motif) | **Non** | **Non** | — | **Non** | **Non** |
| `PUBLISHED` | **Non** | **Non** | **Non** | **Non** | — | **Oui** (`ADMIN`, motif) |
| `WITHDRAWN` | **Oui** (`ADMIN`, motif) | **Non** | **Non** | **Non** | **Non** | — |

### 7.3 Invariants de sécurité du workflow

1. **`APPROVED` ne signifie JAMAIS `PUBLISHED`** : approuver une taxonomie n'insère aucune ligne dans `fish_species` et n'expose pas le candidat aux utilisateurs finaux.
2. **Contrôle `ADMIN` systématique** : toutes les lectures et transitions de curation passent par `authMiddleware` + `requireRole('ADMIN')`. L'identité de l'auteur provient exclusivement de `req.user.id` (jamais du corps JSON).
3. **Immuabilité de l'historique** : chaque transition écrit de manière atomique une ligne dans `taxonomy_review_events` dans la **même transaction SQLite** que l'`UPDATE` sur `taxonomy_candidates` (et l'`INSERT` sur `fish_species` lors de `PUBLISHED`).
4. **Concurrence optimiste** : toute commande de transition exige `expectedVersion` (entier `>= 1`). L'`UPDATE` utilise `WHERE id = ? AND status = ? AND row_version = ?` et incrémente `row_version = row_version + 1`. Si `changes === 0`, la réponse est `409 Conflict` (jamais d'écrasement silencieux).
5. **Conflits non résolus** : si `has_provider_conflict === 1`, l'approbation exige un champ `conflictResolutionNote` non vide (min 15 caractères).
6. **Sémantique exclusive de `WITHDRAWN` (Retrait du workflow de curation)** :
   - Dans le cadre de la mission ENC-01, le statut `WITHDRAWN` représente **exclusivement le retrait d'un candidat du workflow de curation** (par exemple suite à une correction éditoriale, une réévaluation taxonomique ou un rejet tardif d'un candidat publié).
   - **Absence d'effet de masquage public** : Le passage de `PUBLISHED` à `WITHDRAWN` dans `taxonomy_candidates` :
     - **conserve** la ligne correspondante dans la table officielle `fish_species` ;
     - **conserve** son identifiant historique (`fish_species.id`) ;
     - **ne supprime aucune donnée** de journal (`journal`) ni de capture (`catch_records`) ;
     - **ne prétend pas masquer** l'espèce dans les endpoints publics existants (`GET /api/v1/encyclopedia/species` et `GET /api/v1/encyclopedia/species/:id`), lesquels conservent strictement leur comportement d'origine et servent l'intégralité du catalogue officiel.
   - **Retrait effectif de publication publique** : Tout retrait définitif ou masquage public d'une espèce du catalogue officiel constitue une **fonctionnalité distincte** nécessitant une décision métier formalisée, une évolution du schéma de `fish_species` et un **ticket ultérieur dédié**, hors périmètre d'ENC-01.
   - **Publication unique définitive (`ENC-04-R2`)** : `published_species_id` est conservé définitivement après la première publication. La transition `WITHDRAWN → PENDING_REVIEW` permet une nouvelle revue éditoriale, mais **jamais** une nouvelle publication. Toute tentative de republication d'un candidat possédant déjà un `published_species_id` est refusée atomiquement dans la transaction SQLite avec HTTP `409 Conflict` (sans modifier `fish_species`, `published_species_id`, `row_version` ni créer d'événement `PUBLISHED`). Toute correction ultérieure d'une espèce déjà publiée nécessitera un mécanisme éditorial distinct, explicitement conçu et audité.
7. **Idempotence** : les transitions d'écriture (`publish`, `approve`, `reject`, `duplicate`, `withdraw`) doivent supporter l'en-tête optionnel `Idempotency-Key` en réutilisant la table `idempotency_keys` existante (migration V7) avec `operation` dédiée (ex. `'encyclopedia.candidate.publish'`).

---

## 8. Contrats API proposés

> **Statut** : spécification de conception uniquement. **Aucune de ces routes n'est implémentée dans ENC-01.**

### 8.1 Conventions communes

- Préfixe : `/api/v1/encyclopedia`.
- Validation Zod : **tous** les nouveaux schémas (`query`, `params`, `body`) utilisent **`.strict()`** (rejet `400` sur toute propriété inconnue) afin d'éviter les divergences historiques `strip` vs `strict` documentées dans `P2.14`.
- Formats d'erreur alignés sur `src/middlewares/errorHandler.ts` et `src/middlewares/validationMiddleware.ts` :
  - `400` Zod : `{ "error": "Validation failed", "details": [{ "field": "...", "message": "..." }] }`
  - `401` Auth : messages exacts de `authMiddleware`
  - `403` RBAC : `{ "error": "Forbidden: insufficient permissions" }`
  - `404` Introuvable : `{ "error": "Candidate not found" }` (ou ressource précise)
  - `409` Conflit de transition / version optimiste / doublon / espèce déjà existante : `{ "error": "<message explicite>" }`
  - `429` Rate limit : en-têtes `RateLimit-*` + `{ "error": "<message>" }`
  - `502` / `503` : uniquement si **aucun** fournisseur ni cache utilisable ne répond lors d'une recherche externe explicitement demandée.
- Corrélation : `X-Request-ID` généré côté serveur sur chaque réponse.
- Nullabilité JSON : `undefined` omis pour les champs optionnels ; `null` utilisé uniquement lorsqu'une absence sémantique est explicitement modélisée (ex. `classification`, `publishedSpeciesId` avant publication).

### 8.2 Récapitulatif des endpoints proposés

| # | Méthode & Chemin | Accès | Rate limiter proposé | Rôle |
| :---: | :--- | :--- | :--- | :--- |
| 1 | `GET /api/v1/encyclopedia/search` | Public | `60 req / 1 min / IP` | Recherche locale multilingue sur espèces publiées uniquement |
| 2 | `POST /api/v1/encyclopedia/admin/discovery/search` | `ADMIN` | `10 req / 1 min / user:<id>` | Recherche externe contrôlée + agrégation/persistance optionnelle en `PENDING_REVIEW` |
| 3 | `GET /api/v1/encyclopedia/admin/candidates` | `ADMIN` | `60 req / 1 min / user:<id>` | Liste paginée filtrable des candidats à examiner |
| 4 | `GET /api/v1/encyclopedia/admin/candidates/:candidateId` | `ADMIN` | `60 req / 1 min / user:<id>` | Consultation détaillée d'un candidat, de ses noms, clichés sources et historique |
| 5 | `POST /api/v1/encyclopedia/admin/candidates/:candidateId/approve` | `ADMIN` | `30 req / 1 min / user:<id>` | Transition `PENDING_REVIEW -> APPROVED` (sans publication) |
| 6 | `POST /api/v1/encyclopedia/admin/candidates/:candidateId/reject` | `ADMIN` | `30 req / 1 min / user:<id>` | Transition `PENDING_REVIEW \| APPROVED -> REJECTED` |
| 7 | `POST /api/v1/encyclopedia/admin/candidates/:candidateId/duplicate` | `ADMIN` | `30 req / 1 min / user:<id>` | Transition `PENDING_REVIEW \| APPROVED -> DUPLICATE` |
| 8 | `POST /api/v1/encyclopedia/admin/candidates/:candidateId/publish` | `ADMIN` | `15 req / 1 min / user:<id>` | Publication contrôlée `APPROVED -> PUBLISHED` + création atomique dans `fish_species` |
| 9 *(complémentaire)* | `POST /api/v1/encyclopedia/admin/candidates/:candidateId/withdraw` | `ADMIN` | `15 req / 1 min / user:<id>` | Retrait `PUBLISHED -> WITHDRAWN` (couvre le 6e état du workflow) |

---

### 8.3 Spécification détaillée par endpoint

#### 8.3.1 `GET /api/v1/encyclopedia/search` *(Recherche locale)*
- **Périmètre** : espèces publiées uniquement (`fish_species`, jamais `taxonomy_candidates` non publiés).
- **Query Zod `.strict()`** :
  - `q`: `z.string().trim().min(1).max(120)` (obligatoire)
  - `lang`: `z.enum(['all', 'fr', 'en', 'ar', 'ary-Arab', 'ary-Latn', 'la-x-taxon']).default('all')` (optionnel)
  - `category`: `z.enum(['rock', 'beach', 'pelagic', 'deep_sea']).optional()`
  - `limit`: `z.coerce.number().int().min(1).max(50).default(20)`
- **Réponse `200 OK`** :
  ```json
  {
    "query": "loubina",
    "normalizedQuery": "loubina",
    "searchBackend": "indexed_sql",
    "count": 1,
    "ambiguous": false,
    "results": [
      {
        "species": {
          "id": "sea-bass",
          "commonName": "European Seabass",
          "scientificName": "Dicentrarchus labrax",
          "moroccanName": "Loubina (Loup de mer)",
          "category": "rock",
          "preferredBait": ["Live sardine"],
          "optimalTide": "Rising",
          "optimalWaterTempMin": 14,
          "optimalWaterTempMax": 21,
          "optimalWindMaxKmh": 28,
          "description": "...",
          "minLegalSizeCm": 36
        },
        "match": {
          "kind": "EXACT_VERNACULAR",
          "matchedField": "moroccanName",
          "languageTag": "ary-Latn",
          "rank": 1
        }
      }
    ]
  }
  ```
- **Erreurs** : `400` (Zod), `429` (rate limit).

#### 8.3.2 `POST /api/v1/encyclopedia/admin/discovery/search` *(Recherche externe)*
- *Justification du verbe `POST`* : la persistance éventuelle de candidats `PENDING_REVIEW` / clichés cache n'est pas idempotente en lecture ; `POST` empêche toute mutation accidentelle via `GET`.
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Body Zod `.strict()`** :
  - `query`: `z.string().trim().min(2).max(120)`
  - `queryType`: `z.enum(['scientific_name', 'vernacular', 'external_id']).default('scientific_name')`
  - `sources`: `z.array(z.enum(['worms', 'fao-asfis'])).min(1).max(2).default(['worms', 'fao-asfis'])` *(Note : `'fishbase'` exclu tant que non activé dans `taxonomy_sources`)*
  - `externalSource`: `z.enum(['worms', 'fao-asfis']).optional()` *(requis si `queryType === 'external_id'`)*
  - `marineOnly`: `z.boolean().default(true)`
  - `persistCandidates`: `z.boolean().default(false)` *(en mode `false`, retourne uniquement un aperçu sans créer de candidat en `PENDING_REVIEW`)*
  - `limit`: `z.number().int().min(1).max(25).default(10)`
- **Réponse `200 OK`** :
  ```json
  {
    "query": "Dicentrarchus labrax",
    "persisted": false,
    "providerStatuses": [
      { "sourceId": "worms", "status": "OK", "fromCache": false, "isStale": false, "latencyMs": 312 },
      { "sourceId": "fao-asfis", "status": "OK", "fromCache": true, "isStale": false, "latencyMs": 4 }
    ],
    "results": [
      {
        "candidateId": null,
        "status": "PENDING_REVIEW",
        "canonicalScientificName": "Dicentrarchus labrax",
        "scientificAuthority": "(Linnaeus, 1758)",
        "taxonomicStatus": "ACCEPTED",
        "matchScore": 85,
        "hasProviderConflict": false,
        "conflictFlags": [],
        "matchBreakdown": { "scoreVersion": "1.0.0", "finalScore": 85 },
        "sourceRefs": [{ "sourceId": "worms", "externalId": "126975", "attribution": "..." }]
      }
    ]
  }
  ```
- **Erreurs** : `400`, `401`, `403`, `429`, `503` (si tous les fournisseurs demandés échouent sans cache).

#### 8.3.3 `GET /api/v1/encyclopedia/admin/candidates` *(Liste des candidats à examiner)*
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Query Zod `.strict()`** :
  - `status`: `z.enum(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DUPLICATE', 'PUBLISHED', 'WITHDRAWN']).optional()`
  - `hasConflict`: `z.enum(['true', 'false']).optional()`
  - `minScore`: `z.coerce.number().min(0).max(100).optional()`
  - `sourceId`: `z.enum(['worms', 'fao-asfis', 'fishbase']).optional()`
  - `q`: `z.string().trim().min(1).max(120).optional()`
  - `limit`: `z.coerce.number().int().min(1).max(100).default(25)`
  - `offset`: `z.coerce.number().int().min(0).max(10000).default(0)`
- **Réponse `200 OK`** : `{ total, limit, offset, count, candidates: [...] }` (tri par défaut : `has_provider_conflict DESC, match_score DESC, updated_at_utc DESC`).
- **Erreurs** : `400`, `401`, `403`, `429`.

#### 8.3.4 `GET /api/v1/encyclopedia/admin/candidates/:candidateId` *(Consultation d'un candidat)*
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Params Zod `.strict()`** : `candidateId` (`z.string().regex(/^tc-[0-9a-f-]{36}$/i)`).
- **Réponse `200 OK`** : objet détaillé contenant `candidate` (`rowVersion`, `status`, `matchScore`, `matchBreakdown`, `conflictFlags`, `classification`, `editorialDraft`, `publishedSpeciesId`, etc.), `names: [...]`, `sourceRecords: [...]`, `reviewEvents: [...]` (triés chronologiquement).
- **Erreurs** : `400`, `401`, `403`, `404 { "error": "Candidate not found" }`, `429`.

#### 8.3.5 `POST /api/v1/encyclopedia/admin/candidates/:candidateId/approve` *(Approbation sans publication)*
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Headers** : `Idempotency-Key` optionnel (max 128 car.).
- **Body Zod `.strict()`** :
  - `expectedVersion`: `z.number().int().min(1)`
  - `note`: `z.string().trim().max(2000).optional()`
  - `conflictResolutionNote`: `z.string().trim().min(15).max(2000).optional()` *(obligatoire si `has_provider_conflict === 1`)*
  - `editorialDraft`: objet optionnel validé (non obligatoire à l'approbation taxonomique).
- **Effet** : `PENDING_REVIEW -> APPROVED`. **Aucune écriture dans `fish_species`.**
- **Réponse `200 OK`** : `{ candidate, event }`.
- **Erreurs** : `400`, `401`, `403`, `404`, `409` (mauvais état, `expectedVersion` périmé, conflit non justifié), `429`.

#### 8.3.6 `POST /api/v1/encyclopedia/admin/candidates/:candidateId/reject` *(Rejet)*
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Body Zod `.strict()`** :
  - `expectedVersion`: `z.number().int().min(1)`
  - `reasonCode`: `z.enum(['OUT_OF_SCOPE', 'NON_MARINE', 'INVALID_TAXON', 'INSUFFICIENT_EVIDENCE', 'SOURCE_ERROR', 'OTHER'])`
  - `note`: `z.string().trim().min(5).max(2000)`
- **Effet** : `PENDING_REVIEW | APPROVED -> REJECTED`.
- **Réponse `200 OK`** : `{ candidate, event }`.
- **Erreurs** : `400`, `401`, `403`, `404`, `409`, `429`.

#### 8.3.7 `POST /api/v1/encyclopedia/admin/candidates/:candidateId/duplicate` *(Déclaration de doublon)*
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Body Zod `.strict()` + `superRefine` XOR** :
  - `expectedVersion`: `z.number().int().min(1)`
  - `duplicateOfCandidateId`: `z.string().trim().min(1).max(128).optional()`
  - `duplicateOfSpeciesId`: `z.string().trim().min(1).max(128).optional()`
  - `note`: `z.string().trim().min(5).max(2000)`
  - *Invariant `superRefine`* : exactement **un** des deux champs cible doit être fourni, et `duplicateOfCandidateId !== candidateId`.
- **Effet** : `PENDING_REVIEW | APPROVED -> DUPLICATE` après vérification d'existence de la cible.
- **Réponse `200 OK`** : `{ candidate, event }`.
- **Erreurs** : `400`, `401`, `403`, `404` (candidat ou cible introuvable), `409`, `429`.

#### 8.3.8 `POST /api/v1/encyclopedia/admin/candidates/:candidateId/publish` *(Publication contrôlée)*
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Headers** : `Idempotency-Key` fortement recommandé.
- **Body Zod `.strict()` + `superRefine`** :
  - `expectedVersion`: `z.number().int().min(1)`
  - `speciesId`: `z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).min(2).max(80)` *(slug unique dans `fish_species.id`)*
  - `fishingProfile`: `.strict()` :
    - `commonName`: `z.string().trim().min(2).max(120)`
    - `moroccanName`: `z.string().trim().min(1).max(120).optional()`
    - `category`: `z.enum(['rock', 'beach', 'pelagic', 'deep_sea'])`
    - `preferredBait`: `z.array(z.string().trim().min(1).max(80)).min(1).max(20)`
    - `optimalTide`: `z.enum(['Rising', 'High', 'Falling', 'Low'])`
    - `optimalWaterTempMin`: `z.number().finite().min(-2).max(40)`
    - `optimalWaterTempMax`: `z.number().finite().min(-2).max(40)` *(avec `min <= max`)*
    - `optimalWindMaxKmh`: `z.number().finite().min(0).max(200)`
    - `description`: `z.string().trim().min(20).max(2000)`
    - `minLegalSizeCm`: `z.number().finite().positive().max(500).optional()`
    - `minLegalSizeReference`: `z.string().trim().min(5).max(300).optional()` *(obligatoire si `minLegalSizeCm` est fourni)*
  - `editorialConfirmation`: `z.literal(true)`
  - `note`: `z.string().trim().max(2000).optional()`
- **Précondition** : `candidate.status === 'APPROVED'` et `candidate.published_species_id IS NULL` (sinon `409 Conflict` ; le rejeu légitime avec la même `Idempotency-Key` initiale retourne toujours `201`).
- **Transaction atomique (`BEGIN IMMEDIATE`)** — systématiquement ouverte à la racine **avec ou sans** `Idempotency-Key`, avant toute lecture ou écriture de publication (via `runIdempotent(..., { transactionMode: 'immediate' })` avec clé, ou `TaxonomyRepository.runInImmediateTransaction(...)` sans clé) :
  1. Vérifier `expectedVersion`, `status === 'APPROVED'`, `published_species_id IS NULL` (un candidat déjà publié ne peut jamais être republié, même après `WITHDRAWN → PENDING_REVIEW → APPROVED`) et l'absence de `fish_species.id === speciesId`.
  2. Insérer la nouvelle ligne dans `fish_species` (le `scientific_name` provient exclusivement de `candidate.canonical_scientific_name`, non écrasable ici).
  3. Mettre à jour `taxonomy_candidates` (`status = 'PUBLISHED'`, `published_species_id = speciesId`, `published_at_utc`, `row_version + 1`) avec condition `WHERE id = ? AND status = 'APPROVED' AND row_version = ? AND published_species_id IS NULL`.
  4. Insérer `PUBLISHED` dans `taxonomy_review_events` (incluant `minLegalSizeReference` dans `metadata_json`).
- **Réponse `201 Created`** : `{ species, candidate, event }`.
- **Erreurs** : `400`, `401`, `403`, `404`, `409` (non `APPROVED`, `speciesId` déjà existant, `expectedVersion` périmé), `429`.

#### 8.3.9 `POST /api/v1/encyclopedia/admin/candidates/:candidateId/withdraw` *(Retrait)*
- **Auth & RBAC** : `authMiddleware`, `requireRole('ADMIN')`.
- **Body Zod `.strict()`** : `expectedVersion`, `reasonCode` (`'TAXONOMIC_ERROR' | 'EDITORIAL_CORRECTION' | 'LICENSE_ISSUE' | 'OTHER'`), `note` (min 10 car.).
- **Effet** : `PUBLISHED -> WITHDRAWN`, `withdrawn_at_utc` renseigné, événement `WITHDRAWN` immuable.
- **Réponse `200 OK`** : `{ candidate, event }`.
- **Erreurs** : `400`, `401`, `403`, `404`, `409`, `429`.

---

## 9. Sécurité, confidentialité et résilience

### 9.1 Protection SSRF et contrôle strict des appels sortants

1. **Allowlist d'hôtes explicite** : seuls les appels HTTPS vers `www.marinespecies.org` (chemin préfixé `/rest/`) sont autorisés à l'exécution HTTP. Toute URL provenant d'un champ de requête utilisateur ou d'un champ `url` renvoyé par une API tierce n'est **jamais** appelée par le serveur.
2. **Validation de protocole et de port** : `https:` uniquement, port par défaut (`443`), absence de `username:password` dans l'URL.
3. **Redirections bloquées** : `fetch(url, { redirect: 'error' })` (ou vérification stricte de chaque hop contre l'allowlist et interdiction de résolution vers des plages IP privées/loopback/link-local RFC1918, `127.0.0.0/8`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`).
4. **Encodage d'URL sûr** : `encodeURIComponent()` systématique sur `{ScientificName}` et `{Vernacular}` après rejet de `/`, `\`, `..` et caractères de contrôle.
5. **Import batch ASFIS** : vérification optionnelle de la provenance HTTPS `https://www.fao.org/fishery/static/ASFIS/`, extraction ZIP protégée contre **Zip Slip** (aucun chemin relatif `..` ni lien symbolique) et **Zip Bomb** (plafond de taille décompressée, ex. `50 Mo`, ratio maximal).

### 9.2 Timeouts, `AbortSignal` et limites de taille

- **Timeout strict par fournisseur** : ex. `4000 ms` par appel WoRMS (configurable par variable d'environnement dédiée en ENC-04).
- **`AbortSignal`** : création d'un `AbortController` dédié lié au timeout ET à la fermeture éventuelle de la requête client (`res.on('close', ...)`), proprement nettoyé en `finally` (`clearTimeout`).
- **Plafond de réponse en streaming** : lecture du flux `response.body` avec compteur d'octets avant `JSON.parse()` (ex. `1 MiB` max par réponse REST JSON WoRMS ; rejet immédiat et annulation du flux au-delà).
- **Concurrence et politesse sortante** : file de limitation côté serveur (`maxConcurrency <= 2` vers WoRMS, espacement minimum configurable ex. `250 ms` entre requêtes non mises en cache) pour respecter l'infrastructure VLIZ malgré l'absence de rate-limit officiel.

### 9.3 Validation stricte des réponses externes

- Vérification de `Content-Type: application/json` (hors `204 No Content` traité comme `[]`).
- Parsing sécurisé suivi de validation **Zod** spécifique à chaque endpoint fournisseur (`AphiaRecordSchema`, `AphiaVernacularSchema`, etc.).
- Rejet des champs inattendus dangereux, troncature/rejet des chaînes dépassant une taille raisonnable (ex. `512` caractères pour noms/citations), refus de tout contenu HTML injecté dans les noms affichés.

### 9.4 Cache, déduplication et gestion des pannes

- **Cache multi-niveaux** :
  - L1 mémoire borné (LRU / taille max ex. `500` entrées, éviction TTL) pour absorber les rafales.
  - L2 persistant dans `taxonomy_source_records` (`fetched_at_utc`, `expires_at_utc`, `payload_sha256`).
- **Déduplication in-flight (single-flight)** : `Map<string, Promise<...>>` par clé canonique `(sourceId, endpoint, normalizedParams)` afin que N requêtes concurrentes identiques ne déclenchent qu'**un seul** appel réseau sortant.
- **Circuit breaker par fournisseur** : réutiliser le patron d'observabilité de `metricsService.circuitBreakers` (`open-meteo` / `gemini` existants dans `docs/P2.14_T3_API_RESPONSE_SCHEMAS.md:62-65`). Par exemple : ouverture après 5 échecs consécutifs, période de cooldown `60 s`, état `HALF_OPEN`.
- **Dégradation maîtrisée** :
  - **Jamais de fabrication ou fallback simulé** pour des données taxonomiques scientifiques (à la différence de `SimulatedMarineProvider` pour la météo).
  - Si un fournisseur est indisponible et qu'un cliché expiré existe en L2 : retour possible avec `isStale: true`, drapeau de conflit `STALE_SOURCE_RECORD` et `providerStatuses` explicite.
  - Si aucun cliché n'existe et qu'un autre fournisseur répond : réponse partielle avec statut exact de chaque source (`OK` | `TIMEOUT` | `ERROR` | `CIRCUIT_OPEN` | `DISABLED`).
  - Si toutes les sources échouent sans cache : `503 Service Unavailable`.

### 9.5 Journalisation sans secrets et conservation minimale des requêtes utilisateurs

- **Logs** : ne jamais journaliser `Authorization`, tokens JWT, cookies, secrets d'environnement, ni payloads JSON bruts volumineux. Conserver le format `MORGAN_LOG_FORMAT` (`sanitized-url`) et étendre si besoin le masquage au query parameter `q` si jugé sensible.
- **Erreurs** : ne jamais inclure le contenu brut d'un JSON corrompu dans `PersistedDataCorruptionError` ni exposer de stack trace en production.
- **Conservation minimale des requêtes** :
  - Les recherches publiques (`GET /api/v1/encyclopedia/search`) ne doivent **pas** être archivées avec l'IP, l'identité utilisateur ou le texte brut en base SQLite.
  - Les compteurs de métriques éventuels agrègent uniquement des catégories non identifiantes (latence, `2xx`/`4xx`, `cache_hit`/`cache_miss`, `searchBackend`).
  - Seules les actions d'administration authentifiées (`taxonomy_review_events`) enregistrent `actor_user_id` et `request_id` pour traçabilité d'audit.

---

## 10. Migrations SQLite et compatibilité

> **État actuel du schéma dans `src/data/database.ts`** : `CURRENT_SCHEMA_VERSION = 9` (`V1` à `V9` dans `SCHEMA_MIGRATIONS`). La migration V8 a introduit les tables taxonomiques ; la migration V9 (`ENC-04-CORR`) a ensuite durci par reconstruction la contrainte référentielle et le trigger de `taxonomy_candidates.published_species_id`.

### 10.1 Stratégie de migration V8 additive (historique ENC-02)

- Introduite lors d'**ENC-02** dans `SCHEMA_MIGRATIONS` (`src/data/database.ts`) :
  - `version: 8`
  - `name: 'encyclopedia_taxonomy_discovery'`
  - A fait passer historiquement le schéma de `7` à `8` (avant l'ajout ultérieur de V9, cf. §10.3).
- **Contenu V8 strictement additif** :
  1. `CREATE TABLE IF NOT EXISTS` pour les 5 tables :
     - `taxonomy_sources`
     - `taxonomy_candidates` *(créée en V8 avec `published_species_id REFERENCES fish_species(id) ON DELETE SET NULL`, durcie ensuite en V9 vers `ON DELETE RESTRICT`)*
     - `taxonomy_candidate_names`
     - `taxonomy_source_records`
     - `taxonomy_review_events`
  2. Création des index (y compris les 2 index `UNIQUE` partiels sur `taxonomy_candidates` et les 4 index secondaires sur `fish_species` pour la recherche locale indexée).
  3. Création des triggers `BEFORE INSERT/UPDATE` (validation horodatages UTC `Z`, non-vacuité des identifiants, XOR `duplicate_of_*`, cohérence `PUBLISHED`/`WITHDRAWN`, finitude de `match_score`) et des triggers d'immuabilité sur `taxonomy_review_events` (`BEFORE UPDATE` / `BEFORE DELETE`, avec l'exception contrôlée `ON DELETE SET NULL` sur `actor_user_id`).
  4. Insertion idempotente (`INSERT OR IGNORE`) des 3 entrées de référence dans `taxonomy_sources` :
     - `'worms'` (`provider_kind = 'REST_API'`, `is_enabled = 0` par défaut en base, `commercial_use_allowed = 1` avec restriction dump intégral documentée)
     - `'fao-asfis'` (`provider_kind = 'BATCH_CSV'`, `is_enabled = 0` tant qu'aucun snapshot n'est activé, `commercial_use_allowed = 1` sous réserves clauses FAO)
     - `'fishbase'` (`provider_kind = 'BATCH_PARQUET'`, **`is_enabled = 0`**, **`commercial_use_allowed = 0`**)
- **Zéro modification de structure** des tables existantes (`fish_species`, `fishing_knots`, `users`, `fishing_sessions`, `catch_records`, `hydrographic_*`, `tide_validation_runs`, `auth_*`, `idempotency_keys`) en V8.

### 10.2 Stratégie et risques de rollback (`V8 -> V7`, historique et portée actuelle)

- **`rollbackMode` déclaré sur V8** : `'SCHEMA_ONLY'` (et **non** `'FULL_DATA_AND_SCHEMA'`), avec un `rollbackWarning` explicite suivant la convention de V3, V4 et V6 dans `src/data/database.ts`, car `rollbackEncyclopediaTaxonomyMigrationV8` supprime les 5 tables `taxonomy_*`, leurs triggers et leurs index :
  - **Risque majeur 1 — Perte irréversible d'audit et de curation** : tous les candidats (`PENDING_REVIEW`, `APPROVED`, `REJECTED`, `DUPLICATE`, `PUBLISHED`, `WITHDRAWN`), clichés `taxonomy_source_records`, noms multilingues et événements immuables `taxonomy_review_events` sont définitivement perdus.
  - **Risque majeur 2 — Désolidarisation des espèces déjà publiées** : les lignes déjà publiées dans `fish_species` sont **conservées** (compatibilité préservée), mais perdent leur lien vers la preuve taxonomique et l'attribution source tant qu'une sauvegarde pré-rollback n'est pas restaurée.
  - **Risque majeur 3 — Ordre de suppression FK** : le `down` V8 supprime les triggers, les index et les tables dans l'ordre inverse des dépendances FK : `taxonomy_review_events` → `taxonomy_candidate_names` → `taxonomy_source_records` → `taxonomy_candidates` → `taxonomy_sources` (plus les 4 index `idx_fish_species_*`).
- **Réconciliation avec V9 (`CURRENT_SCHEMA_VERSION = 9`)** :
  - Depuis l'ajout de la migration **V9** (`rollbackMode: 'NONE'`, strictement *forward-only*, cf. §10.3), **une base migrée en V9 ne peut plus exécuter de rollback vers V8 ni vers V7** via `rollbackDatabaseMigrations()` : la phase de preflight bloque toute descente traversant V9 avec `DatabaseMigrationError`.
  - La stratégie `V8 -> V7` ne reste exécutable que sur une base encore arrêtée en V8 (ou dans les tests isolant le sous-ensemble `SCHEMA_MIGRATIONS.slice(0, 8)`). En production après passage en V9, toute marche arrière passe exclusivement par la restauration d'une sauvegarde SQLite cohérente prise avant migration.

### 10.3 Migration V9 — Durcissement de l'ancrage historique `published_species_id` (`ENC-04-CORR`)

- **Identité et nature de la migration (`src/data/database.ts`)** :
  - `version: 9`
  - `name: 'taxonomy_published_species_fk_restrict'`
  - `CURRENT_SCHEMA_VERSION` passe de `8` à **`9`**.
  - **Migration non additive** (*table rebuild* de `taxonomy_candidates`), la V8 déjà appliquée restant strictement inchangée.
- **Objectif et protections introduites (`applyPublishedSpeciesFkRestrictMigrationV9`)** :
  - Préserver définitivement l'ancrage historique `taxonomy_candidates.published_species_id` afin qu'aucune suppression d'espèce officielle ni aucune mise à jour SQL ne puisse effacer la preuve qu'un candidat a déjà été publié.
  - **Nouvelle contrainte de clé étrangère** : `published_species_id TEXT REFERENCES fish_species(id) ON DELETE RESTRICT` (remplaçant `ON DELETE SET NULL` de V8). Les autres clés étrangères de `taxonomy_candidates` restent inchangées (`decided_by_user_id` conserve `ON DELETE SET NULL` ; `primary_source_id`, `duplicate_of_candidate_id` et `duplicate_of_species_id` conservent `ON DELETE RESTRICT`). Sous SQLite / `better-sqlite3`, une suppression bloquée par `ON DELETE RESTRICT` lève l'erreur `SQLITE_CONSTRAINT_TRIGGER` avec le message `'FOREIGN KEY constraint failed'`.
  - **Trigger d'immuabilité de `published_species_id`** : `trg_taxonomy_candidates_validate_update` (`BEFORE UPDATE ON taxonomy_candidates`) ajoute le garde :
    `WHEN OLD.published_species_id IS NOT NULL AND NEW.published_species_id IS NOT OLD.published_species_id THEN RAISE(ABORT, 'taxonomy_candidates.published_species_id is permanent once set and cannot be cleared or replaced')`, bloquant tout effacement (`NULL`) ou remplacement d'un `published_species_id` déjà renseigné.
- **Mécanisme d'exécution et préservation de l'intégrité (`runDatabaseMigrations`)** :
  - La migration V9 déclare `requiresForeignKeysDisabled: true`.
  - Avant la transaction atomique, `runDatabaseMigrations()` mémorise les valeurs courantes de `PRAGMA foreign_keys` et `PRAGMA legacy_alter_table`, puis applique temporairement :
    1. `PRAGMA foreign_keys = OFF` (évite tout déclenchement de cascade ou blocage FK lors du `DROP TABLE taxonomy_candidates` intermédiaire).
    2. `PRAGMA legacy_alter_table = ON` (empêche SQLite de réécrire automatiquement les clauses `REFERENCES taxonomy_candidates(id)` des tables enfants ou de l'auto-référence vers la table temporaire `taxonomy_candidates_v9` lors du `ALTER TABLE ... RENAME TO taxonomy_candidates`).
  - À l'intérieur d'une **transaction atomique** :
    1. Création de `taxonomy_candidates_v9` avec la nouvelle contrainte `ON DELETE RESTRICT` sur `published_species_id` et l'ensemble des `CHECK` existants.
    2. Copie intégrale des 29 colonnes (`INSERT INTO taxonomy_candidates_v9 (...) SELECT ... FROM taxonomy_candidates`), puis `DROP TABLE taxonomy_candidates` et `ALTER TABLE taxonomy_candidates_v9 RENAME TO taxonomy_candidates`.
    3. Recréation des 6 index de `taxonomy_candidates` (`uq_taxonomy_candidates_active_published_species`, `uq_taxonomy_candidates_primary_ext`, `idx_taxonomy_candidates_review_queue`, `idx_taxonomy_candidates_sci_key`, `idx_taxonomy_candidates_ext`, `idx_taxonomy_candidates_published_species`) et des 2 triggers (`trg_taxonomy_candidates_validate_insert`, `trg_taxonomy_candidates_validate_update`).
    4. Exécution de **`PRAGMA foreign_key_check`** avant validation : en cas de violation (`length > 0`), `DatabaseMigrationError` est levée et annule intégralement la transaction sans modifier `user_version`.
    5. Mise à jour atomique de `PRAGMA user_version = 9`.
  - **Bloc `finally` systématique** : restauration inconditionnelle de `PRAGMA legacy_alter_table` puis de `PRAGMA foreign_keys` à leurs valeurs initiales (`ON` / `OFF`), y compris si la migration échoue.
  - **Préservation garantie** : toutes les lignes existantes (`PUBLISHED`, `WITHDRAWN`, `DUPLICATE`, etc.) ainsi que les références des tables enfants (`taxonomy_source_records`, `taxonomy_candidate_names`, `taxonomy_review_events` et l'auto-référence `duplicate_of_candidate_id`) restent intactes et continuent de pointer vers `taxonomy_candidates` dans `sqlite_master` (vérifié dans `tests/databaseMigrations.test.ts`).
- **Stratégie de rollback (`rollbackMode: 'NONE'`)** :
  - V9 déclare explicitement `rollbackMode: 'NONE'` et ne fournit aucune fonction `down`.
  - La migration est strictement **forward-only**.
  - Tout appel à `rollbackDatabaseMigrations(db, 8)` (ou vers toute version `< 9`) sur une base en V9 est refusé dès le preflight par `DatabaseMigrationError` (`Migration version 9 does not support reversible rollback`), en laissant `user_version = 9`.
  - Toute récupération nécessitant un retour à un état antérieur doit suivre une **procédure de restauration cohérente d'une sauvegarde** effectuée avant le passage en V9, et jamais une migration descendante improvisée.
- **Conséquences fonctionnelles** :
  - **Protection contre la suppression d'espèce** : une ligne de `fish_species` référencée par `taxonomy_candidates.published_species_id` ne peut pas être supprimée physiquement tant que son candidat conserve cette référence (qu'il soit `PUBLISHED`, `WITHDRAWN`, rouvert en `PENDING_REVIEW` ou réapprouvé en `APPROVED`). Les espèces non référencées restent supprimables.
  - **Immutabilité de l'ancrage lors du cycle éditorial** : le retrait (`PUBLISHED → WITHDRAWN`) et la réouverture (`WITHDRAWN → PENDING_REVIEW`) conservent `published_species_id` intact ; toute tentative SQL directe de le vider ou de le remplacer est rejetée par trigger.
  - **Interdiction de seconde publication** : un candidat ayant déjà un `published_species_id` ne peut jamais être republié (`HTTP 409 Conflict`, sans création d'une seconde espèce ni d'un second événement `PUBLISHED`).
  - **Compatibilité avec la suppression de compte `ADMIN`** : `DELETE FROM users` continue de réussir en passant `decided_by_user_id` (`taxonomy_candidates`) et `actor_user_id` (`taxonomy_review_events`) à `NULL` via `ON DELETE SET NULL`, tout en **conservant** `published_species_id`, les candidats et l'historique d'audit.

### 10.4 Disponibilité et stratégie SQLite FTS5

- **Résultat de vérification empirique locale reproductible (2026-12-31)** :
  - **Environnement d'exécution** : Conteneur Linux (`appuser@container`), Node.js `v22.24.0`, `better-sqlite3` v11.10.0.
  - **Commande exacte exécutée** :
    ```bash
    node -e "const Database = require('better-sqlite3'); const db = new Database(':memory:'); console.log('Node version:', process.version); console.log('better-sqlite3 version:', require('better-sqlite3/package.json').version); console.log('SQLite version:', db.prepare('SELECT sqlite_version() AS v').get().v); console.log('compile_options:', db.pragma('compile_options', { simple: true })); db.prepare('CREATE VIRTUAL TABLE t USING fts5(x)').run(); console.log('FTS5 supported!');"
    ```
  - **Sortie empirique obtenue** :
    - Node version: `v22.24.0`
    - better-sqlite3 version: `11.10.0`
    - SQLite version: `3.49.2`
    - `compile_options`: `ATOMIC_INTRINSICS=1` (avec module FTS5 compilé et actif)
    - Résultat de `CREATE VIRTUAL TABLE t USING fts5(x)` : Succès (`FTS5 supported!`).
  - **Statut de classification** :
    - **`VERIFIED`** pour l'environnement de développement local (`better-sqlite3` embarquant SQLite 3.49.2 avec FTS5 activé).
    - **`NOT VERIFIED`** pour l'environnement cible de production (selon les distributions d'OS, binaires système ou environnements hébergés, les options de compilation SQLite peuvent varier).
- **Décision d'architecture prudente** :
  - Ne **pas** rendre une table virtuelle `FTS5` obligatoire dans la migration V8 pour éviter tout échec de démarrage sur un binaire SQLite de production dépourvu de FTS5.
  - En ENC-03, la recherche locale repose sur des requêtes SQL paramétrées indexées (`normalized_name`, `search_key`, `translit_key`, préfixe `LIKE 'term%'` sécurisé) garantissant 100 % de compatibilité sur tous les environnements SQLite.
  - L'activation d'un index FTS5 optionnel (table virtuelle synchronisée en mode *external content*) pourra être introduite ultérieurement comme optimisation incrémentale sur les environnements validés.

---

## 11. Découpage des tickets ENC-02 à ENC-07

### 11.1 Vue d'ensemble et dépendances

```text
ENC-02 (Schéma V8 + Modèles + Repositories)
  ├──► ENC-03 (Normalisation multilingue + Recherche locale)
  └──► ENC-04 (Adaptateurs WoRMS + Batch ASFIS + ADR FishBase)
           └──► ENC-05 (Matching explicable + Conflits + Discovery Search)
                    └──► ENC-06 (Workflow ADMIN + Publication contrôlée)
                             └──► ENC-07 (Sécurité/Observabilité + Contrats P2.14 + Tests E2E)
```

*Aucun chevauchement de responsabilité entre tickets : chaque fichier fonctionnel possède un ticket propriétaire principal.*

---

### ENC-02 — Schéma SQLite V8, modèles taxonomiques et repositories

- **Objectif** : Implémenter la migration additive V8 (`taxonomy_sources`, `taxonomy_candidates`, `taxonomy_candidate_names`, `taxonomy_source_records`, `taxonomy_review_events`), les triggers d'invariants et d'immuabilité, les types de domaine TypeScript et la couche repository.
- **Fichiers prévisibles** :
  - Modifié : `src/data/database.ts` (`CURRENT_SCHEMA_VERSION = 8`, migration V8 + `down` `SCHEMA_ONLY` + triggers + seed idempotent `taxonomy_sources`)
  - Nouveau : `src/domain/taxonomyModels.ts`
  - Nouveau : `src/data/taxonomyRepository.ts`
  - Nouveau : `tests/taxonomyRepository.test.ts`
  - Modifié : `tests/databaseMigrations.test.ts` (tests V8 atomicité, rollback `SCHEMA_ONLY`, préservation `fish_species`, immuabilité `taxonomy_review_events` + cas `ON DELETE SET NULL` sur `actor_user_id`)
- **Dépendances** : ENC-01 approuvé.
- **Hors périmètre** : normalisation linguistique avancée, appels réseau, scoring, nouvelles routes HTTP, modification de `fish_species` ou de `EncyclopediaService`.
- **Critères d'acceptation** :
  - Migration V7 → V8 atomique, idempotente, `rollbackMode: 'SCHEMA_ONLY'` fonctionnel avec `rollbackWarning` explicite.
  - Les 5 tables, contraintes `UNIQUE`, FK, index partiels et triggers rejettent toute donnée invalide ou tentative d'`UPDATE`/`DELETE` sur `taxonomy_review_events`.
  - Les 3 entrées `taxonomy_sources` sont présentes (`fishbase` avec `is_enabled = 0` et `commercial_use_allowed = 0`).
  - `fish_species` et les tests existants restent 100 % compatibles.

---

### ENC-03 — Normalisation multilingue et recherche locale publique

- **Objectif** : Implémenter le moteur déterministe de normalisation (français, anglais, arabe, Darija arabe, Darija latine/Arabizi, noms scientifiques/synonymes) et exposer `GET /api/v1/encyclopedia/search` sur les espèces publiées uniquement.
- **Fichiers prévisibles** :
  - Nouveau : `src/services/encyclopedia/nameNormalization.ts`
  - Nouveau : `src/services/encyclopedia/localSearchService.ts`
  - Modifié : `src/routes/encyclopediaRoutes.ts` (ajout de `GET /search` uniquement, Zod `.strict()`)
  - Modifié : `src/middlewares/rateLimiter.ts` (ajout `encyclopediaSearchRateLimiter`)
  - Nouveau : `tests/nameNormalization.test.ts`
  - Nouveau : `tests/encyclopediaLocalSearch.test.ts`
- **Dépendances** : ENC-02 (pour réutiliser les types de domaine et la structure de données taxonomiques partagées).
- **Hors périmètre** : appels externes (WoRMS/ASFIS/FishBase), création de candidats, routes `/admin/*`, modification des 4 endpoints encyclopédie existants, activation obligatoire de FTS5.
- **Critères d'acceptation** :
  - Jeux de tests couvrant FR/EN accents/ligatures, AR tashkīl/alef/ya/ta marbuta, Darija arabe et latine (`loubina`/`lubina`, `sergho`/`sarghou`/`7`/`3`/`9`), noms scientifiques avec auteur/sp./spp.
  - Détection d'ambiguïté (`ambiguous: true`) sans aucune fusion automatique.
  - `GET /api/v1/encyclopedia/search` retourne `200`/`400`/`429`, jamais de candidat non publié, zéro régression sur `/species`, `/species/:id`, `/knots`, `/knots/:id`.
  - Aucune persistance des requêtes brutes utilisateurs en base.

---

### ENC-04 — Adaptateurs externes sécurisés (WoRMS REST, batch FAO ASFIS) et cadrage FishBase

- **Objectif** : Implémenter le client WoRMS REST durci (SSRF, timeout, `AbortSignal`, streaming limit, Zod, single-flight, cache L1/L2, circuit breaker, `204 No Content`), l'importeur CLI/batch sécurisé FAO ASFIS (CSV UTF-8 / protection Zip Slip & Zip Bomb), et documenter formellement la non-activation de FishBase (`CC-BY-NC 4.0`).
- **Fichiers prévisibles** :
  - Nouveau : `src/services/encyclopedia/providers/taxonomyProviderTypes.ts`
  - Nouveau : `src/services/encyclopedia/providers/wormsProvider.ts`
  - Nouveau : `src/services/encyclopedia/providers/faoAsfisImporter.ts`
  - Nouveau : `src/scripts/importFaoAsfis.ts`
  - Modifié : `src/config/index.ts` (variables env optionnelles timeout/limites WoRMS/ASFIS)
  - Nouveau : `tests/wormsProvider.test.ts` (fetch mocké uniquement, zéro appel réseau réel)
  - Nouveau : `tests/faoAsfisImporter.test.ts` (fixtures CSV/ZIP minimales)
- **Dépendances** : ENC-02.
- **Hors périmètre** : calcul du score de matching, routes HTTP, workflow humain, ingestion active de FishBase Parquet, tout appel réseau réel dans les tests.
- **Critères d'acceptation** :
  - Protection SSRF vérifiée (rejet schémas non HTTPS, hôtes hors allowlist, IP privées, redirections).
  - Timeout + `AbortSignal` + limite d'octets en streaming + gestion `204` + validation Zod stricte testés.
  - Cache L1/L2 et déduplication single-flight réduisent N appels identiques à 1 seul `fetch`.
  - `importFaoAsfis` vérifie les en-têtes CSV réels, protège contre Zip Slip/Zip Bomb, stocke `Arabic_name` sous `ar` (jamais `ary-Arab`) et enregistre `snapshot_version` + `payload_sha256`.
  - Aucune dépendance non justifiée ajoutée sans ADR préalable ; FishBase reste `is_enabled = 0`.

---

### ENC-05 — Moteur de matching explicable, détection de conflits et découverte contrôlée

- **Objectif** : Implémenter le calcul déterministe de `match_score` + `match_breakdown_json`, la détection des conflits inter-fournisseurs (`conflict_flags_json`, `has_provider_conflict`), et exposer `POST /api/v1/encyclopedia/admin/discovery/search`.
- **Fichiers prévisibles** :
  - Nouveau : `src/services/encyclopedia/taxonomyMatcher.ts`
  - Nouveau : `src/services/encyclopedia/taxonomyDiscoveryService.ts`
  - Nouveau : `src/routes/encyclopediaAdminRoutes.ts` (uniquement `POST /discovery/search` à ce stade, monté sous `/api/v1/encyclopedia/admin`)
  - Modifié : `src/app.ts` (ou `src/routes/encyclopediaRoutes.ts` pour montage du sous-routeur admin — un seul point d'attache)
  - Nouveau : `tests/taxonomyMatcher.test.ts`
  - Nouveau : `tests/taxonomyDiscoveryApi.test.ts`
- **Dépendances** : ENC-02, ENC-03, ENC-04.
- **Hors périmètre** : approbation, rejet, déclaration de doublon, publication vers `fish_species`, écriture automatique des champs de pêche.
- **Critères d'acceptation** :
  - Score décomposé déterministe reproductible avec pénalités et drapeaux de conflit explicites.
  - Mode `persistCandidates: false` ne crée aucun candidat ; `persistCandidates: true` crée uniquement des `PENDING_REVIEW` de façon idempotente.
  - `POST /api/v1/encyclopedia/admin/discovery/search` exige `ADMIN` (`401`/`403`), gère les pannes partielles sans fabriquer de données et respecte `503` si tout échoue sans cache.

---

### ENC-06 — Workflow humain d'administration et publication contrôlée

- **Objectif** : Implémenter la machine à états des 6 statuts, le contrôle de concurrence optimiste, la validation éditoriale du profil de pêche, la publication atomique vers `fish_species` et les endpoints `GET /candidates`, `GET /candidates/:id`, `POST /approve`, `/reject`, `/duplicate`, `/publish`, `/withdraw`.
- **Fichiers prévisibles** :
  - Nouveau : `src/services/encyclopedia/taxonomyReviewService.ts`
  - Modifié : `src/routes/encyclopediaAdminRoutes.ts` (ajout des endpoints de consultation et de transition)
  - Nouveau : `tests/taxonomyReviewWorkflow.test.ts`
- **Dépendances** : ENC-02, ENC-05 (et réutilisation de `idempotencyService` / `idempotency_keys` existant).
- **Hors périmètre** : appels externes réseau, modification du moteur de scoring, modification des clients web/Android.
- **Critères d'acceptation** :
  - Toutes les transitions autorisées/interdites de la matrice 7.2 sont testées.
  - `APPROVED` ne crée aucune ligne dans `fish_species` ; seul `publish` (avec `editorialConfirmation: true`, profil pêche complet et `minLegalSizeReference` si taille légale fournie) insère dans `fish_species` de manière atomique.
  - `expectedVersion` bloque les conflits concurrents avec `409`.
  - Chaque décision écrit un événement immuable dans `taxonomy_review_events` avec `actor_user_id`, `actor_role_snapshot` et `request_id`.
  - Rejeu avec même `Idempotency-Key` sur `/publish` ne crée jamais de doublon dans `fish_species`.

---

### ENC-07 — Observabilité, durcissement final, contrats P2.14 et tests E2E

- **Objectif** : Exposer les compteurs de circuit breakers / cache / latence de la découverte taxonomique dans `metricsService` (`GET /metrics` déjà protégé `ADMIN`), exécuter une campagne de tests E2E sans réseau réel, vérifier la non-régression complète et mettre à jour la documentation contractuelle du dépôt.
- **Fichiers prévisibles** :
  - Modifié : `src/services/observability/metricsService.ts` (ajout métriques/circuit breaker `worms`)
  - Modifié : `tests/apiContractCompatibility.test.ts` (contrôle de non-régression des 4 routes encyclopédie existantes + nouveaux contrats `search` / `admin`)
  - Nouveau : `tests/encyclopediaSecurityE2E.test.ts` (SSRF, RBAC `USER` vs `ADMIN`, fuites logs, conservation minimale requêtes, scénario complet découverte → revue → approbation → publication → retrait)
  - Modifié : `docs/P2.14_T3_API_REQUEST_SCHEMAS.md`, `docs/P2.14_T3_API_RESPONSE_SCHEMAS.md` (réconciliation des nouveaux endpoints + écarts signalés en 1.8)
  - Modifié : `docs/ENVIRONMENT_CONFIGURATION.md` et `.env.example` (nouvelles variables optionnelles sans secret)
- **Dépendances** : ENC-03, ENC-04, ENC-05, ENC-06.
- **Hors périmètre** : nouvelles fonctionnalités métier, modification du schéma V8, activation commerciale de FishBase.
- **Critères d'acceptation** :
  - Aucun secret ni requête brute sensible dans les logs ou réponses d'erreur.
  - Tous les contrats gelés (section 1.7) vérifiés intacts.
  - Documentation `P2.14_T3_*` et `ENVIRONMENT_CONFIGURATION.md` synchronisée avec le code.
  - Rapport de vérification FTS5 sur la cible de déploiement documenté avant activation éventuelle.

### 11.2 Matrice de non-chevauchement des tickets

| Ticket | Schéma SQLite / Repo | Normalisation / Search local | Clients externes / Batch | Matching / Discovery API | Workflow ADMIN / Publication | Observabilité / Docs P2.14 / E2E |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **ENC-02** | **Propriétaire** | — | — | — | — | — |
| **ENC-03** | — | **Propriétaire** | — | — | — | — |
| **ENC-04** | — | — | **Propriétaire** | — | — | — |
| **ENC-05** | — | — | — | **Propriétaire** | — | — |
| **ENC-06** | — | — | — | — | **Propriétaire** | — |
| **ENC-07** | — | — | — | — | — | **Propriétaire** |

---

## 12. Références vérifiées

- **WoRMS (World Register of Marine Species — VLIZ)** :
  - Documentation REST API / OpenAPI : `https://www.marinespecies.org/rest/` et `https://www.marinespecies.org/rest/api-docs/openapi.yaml` (`VERIFIED`)
  - Citation institutionnelle recommandée : *WoRMS Editorial Board. World Register of Marine Species. Available from https://www.marinespecies.org at VLIZ.* (`VERIFIED`)
  - Licence / conditions d'utilisation : CC-BY ; interdiction de redistribution complète de la base sans accord écrit (`VERIFIED` ; numéro de version exact CC-BY à re-vérifier : `PARTIALLY VERIFIED`).
- **FishBase / rOpenSci Parquet** :
  - Dépréciation de l'API Ruby et distribution Parquet S3 (`https://fishbase.ropensci.org/fishbase`, `https://fishbase.ropensci.org/sealifebase`) (`VERIFIED`)
  - Source Cooperative & licence FishBase **CC-BY-NC 4.0** (usage non commercial sauf accord écrit) (`VERIFIED`)
- **FAO ASFIS** :
  - Page officielle : `https://www.fao.org/fishery/collection/asfis/en` (`VERIFIED`)
  - Archive batch ZIP/CSV/XLSX : `https://www.fao.org/fishery/static/ASFIS/ASFIS_sp.zip` et répertoire `https://www.fao.org/fishery/static/ASFIS/` (`VERIFIED`)
  - Conditions d'utilisation des bases statistiques FAO : `https://www.fao.org/contact-us/terms/db-terms-of-use` — CC BY 4.0 par défaut avec clauses additionnelles de non-promotion et d'attribution (`VERIFIED` pour la politique générale ; absence d'exception dataset à confirmer dans l'archive ZIP : `PARTIALLY VERIFIED`).
- **Codebase Smart Fishing Backend (auditée dans ce workspace)** :
  - `src/routes/encyclopediaRoutes.ts`, `src/services/encyclopediaService.ts`, `src/domain/models.ts`, `src/data/seedData.ts`, `src/data/database.ts`, `src/app.ts`, `src/config/index.ts`, `src/middlewares/validationMiddleware.ts`, `src/middlewares/authMiddleware.ts`, `src/middlewares/roleMiddleware.ts`, `src/middlewares/rateLimiter.ts`, `src/utils/persistedJson.ts`, `src/utils/temporal.ts`, `package.json`.
  - `tests/api.test.ts`, `tests/apiContractCompatibility.test.ts`, `tests/databaseMigrations.test.ts`.
  - `docs/P2.14_T3_API_REQUEST_SCHEMAS.md`, `docs/P2.14_T3_API_RESPONSE_SCHEMAS.md`.
