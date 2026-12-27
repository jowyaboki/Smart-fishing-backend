# P0-01 — Auth/RBAC Forensic Reconciliation

**Projet :** Smart Fishing Morocco  
**Repository :** Smart-fishing-backend  
**Ticket :** P0-01 — Cycle de vie authentification et RBAC  
**Mode :** READ-ONLY STRICT — aucune modification de code, base de données ou dépendance.  
**Date :** 2026-12-27  
**Livrable unique :** `docs/audits/P0-01-AUTH-RBAC-FORENSIC-RECONCILIATION.md`

---

## 1. Chronologie établie

| Ordre | Commit | Date (UTC) | Objet | Relation à P0-01 |
|---|---|---|---|---|
| 1 | `a43eba320f522b50fc510637fde8542592e1cff2` | 2026-12-26 15:17:06 | `docs: update marine data documentation and api specifications` | État de référence du rapport d'audit W1-A2.11. Working tree propre. Aucun code P0-01. |
| 2 | `11205bae22b894c42f96c88c2e2f8a0593b8e088` | 2026-12-27 13:10:40 | `docs(audit): add audit documentation directory` | Création du dossier `docs/audits/` et du rapport W1-A2.11. Aucun code P0-01. |
| 3 | `49820281879319192fba03b4c791e4870a84188d` | 2026-12-27 14:26:39 | `feat(auth): implement advanced authentication lifecycle and RBAC` | **Implémentation P0-01.** 23 fichiers modifiés, 1033 ajouts, 203 suppressions. |

### 1.1 Fichiers modifiés par P0-01 (commit `4982028`)

**Code source (13 fichiers) :**
- `src/config/index.ts` — TTL access/refresh, issuer/audience, `REFRESH_REPLAY_GRACE_MS`
- `src/data/database.ts` — Migration V4 (`auth_sessions`, `auth_refresh_token_history`, `users.role`)
- `src/domain/authModels.ts` — Nouvel fichier : types session, rotation, révocation
- `src/domain/models.ts` — Type `Role = 'USER' | 'ADMIN'` sur `User` et `PublicUser`
- `src/middlewares/authMiddleware.ts` — Validation claims `sub`/`sid`/`jti`/`iss`/`aud`/`token_type`, session active
- `src/middlewares/roleMiddleware.ts` — Nouvel fichier : `requireRole(...roles)` garde RBAC 403
- `src/middlewares/rateLimiter.ts` — `authRefreshRateLimiter`, `authLogoutRateLimiter`
- `src/routes/authRoutes.ts` — `/register`, `/login`, `/refresh`, `/logout`, `/logout-all`, `/me`
- `src/routes/hydrographicRoutes.ts` — `POST /validate` garde `authMiddleware` + `requireRole('ADMIN')`
- `src/scripts/bootstrapAdmin.ts` — Nouvel fichier : script de bootstrap ADMIN
- `src/services/authService.ts` — JWT avec claims, `AuthTokens` inclut `refreshToken`
- `src/services/sessionService.ts` — Nouvel fichier : création, rotation, révocation de sessions
- `src/app.ts` — `/metrics` protégé par `authMiddleware` + `requireRole('ADMIN')`

**Configuration (2 fichiers) :**
- `.env.example` — Variables d'environnement auth ajoutées
- `package.json` — Script `admin:bootstrap`

**Tests (8 fichiers) :**
- `tests/apiContractCompatibility.test.ts`, `tests/databaseMigrations.test.ts`, `tests/hydrographicDataIntegrity.test.ts`, `tests/hydrographicValidationProtection.test.ts`, `tests/metricsEndpoint.test.ts`, `tests/security.test.ts`, `tests/tideValidationEngine.test.ts`

**Documentation (1 fichier) :**
- `docs/audits/W1-A2.11-BACKEND-ARCHITECTURE-AUDIT.md` — Modifié dans le même commit P0-01 (132 lignes)

### 1.2 Changements antérieurs à P0-01

Aucun changement lié à l'authentification V4 ou RBAC n'existait avant le commit `4982028`. Le commit de référence `a43eba3` (état du rapport d'audit) ne contient ni `auth_sessions`, ni `auth_refresh_token_history`, ni `users.role`, ni `requireRole`, ni endpoints `/refresh`/`/logout`/`/logout-all`.

### 1.3 Changements appartenant à d'autres tickets

Tous les changements du commit `4982028` appartiennent à P0-01 (message de commit : `feat(auth): implement advanced authentication lifecycle and RBAC`). Aucun changement d'un autre ticket n'est mélangé dans ce commit.

---

## 2. Cycle de vie JWT — preuve technique

### 2.1 Génération de l'access token

| Élément | Fichier : lignes | Comportement observé |
|---|---|---|
| Algorithme | `src/services/authService.ts:202-218` | HS256 uniquement (`algorithms: ['HS256']`) |
| Claim `sub` | `src/services/authService.ts:206` | `user.id` (UUID v4) |
| Claim `sid` | `src/services/authService.ts:207` | `sessionId` (UUID v4 de la session) |
| Claim `jti` | `src/services/authService.ts:203` | `randomUUID()` unique par token |
| Claim `token_type` | `src/services/authService.ts:209` | `'access'` |
| Claim `iss` | `src/services/authService.ts:214` | `config.authIssuer` (défaut `'smart-fishing-backend'`) |
| Claim `aud` | `src/services/authService.ts:215` | `config.authAudience` (défaut `'smart-fishing-client'`) |
| Claim `exp` | `src/services/authService.ts:216` | `config.accessTokenTtl` (défaut `'15m'`) |
| Claim `iat` | `jsonwebtoken` par défaut | Ajouté automatiquement par `jwt.sign` (sauf `noTimestamp: true`) |
| Durée de vie effective | `src/config/index.ts:120-125, 301-309` | `JWT_EXPIRES_IN` défaut `'15m'`, overridable par `ACCESS_TOKEN_TTL` |

### 2.2 Validation de l'access token

| Élément | Fichier : lignes | Comportement observé |
|---|---|---|
| Vérification signature | `src/middlewares/authMiddleware.ts:73-78` | `jwt.verify` avec `config.jwtSecret`, HS256 |
| Vérification `iss`/`aud` | `src/middlewares/authMiddleware.ts:75-76` | `issuer: config.authIssuer`, `audience: config.authAudience` |
| Vérification `exp` | `src/middlewares/authMiddleware.ts:79-86` | `jwt.TokenExpiredError` → 401 `token has expired` |
| Vérification claims requis | `src/middlewares/authMiddleware.ts:88-101` | `sub`, `sid`, `jti`, `token_type === 'access'` requis, non vides |
| Contrôle session active | `src/middlewares/authMiddleware.ts:103-107` | `SessionService.getActiveSession(payload.sid)` — session non révoquée et non expirée |
| Vérification ownership | `src/middlewares/authMiddleware.ts:104` | `session.userId === payload.sub` requis |

### 2.3 Révocation de session

| Opération | Fichier : lignes | Comportement observé | Test |
|---|---|---|---|
| Révocation simple | `src/services/sessionService.ts:169-177` | `UPDATE auth_sessions SET revoked_at, revoked_reason WHERE id = ? AND revoked_at IS NULL` | `tests/security.test.ts` |
| Révocation toutes sessions utilisateur | `src/services/sessionService.ts:179-187` | `UPDATE auth_sessions SET revoked_at, revoked_reason WHERE user_id = ? AND revoked_at IS NULL` | `tests/security.test.ts` |
| Révocation par refresh token | `src/services/sessionService.ts:189-197` | Lookup par hash → `revokeSession` | `tests/security.test.ts` |
| Logout (route) | `src/routes/authRoutes.ts:110-133` | Extrait `sessionId` depuis Bearer ou refresh token, puis `revokeSession` | `tests/security.test.ts` |
| Logout-all (route) | `src/routes/authRoutes.ts:135-142` | `authMiddleware` puis `revokeSessionsForUser` | `tests/security.test.ts` |

### 2.4 Refresh et rotation

| Élément | Fichier : lignes | Comportement observé |
|---|---|---|
| Génération refresh token | `src/services/sessionService.ts:56` | `randomBytes(32).toString('base64url')`, stocké sous hash SHA-256 |
| Stockage initial | `src/services/sessionService.ts:62-73` | Insert dans `auth_sessions` + `auth_refresh_token_history` |
| Rotation | `src/services/sessionService.ts:78-167` | Lookup par `refresh_token_hash`, transaction atomique, nouvel hash, historique |
| Durée de vie refresh | `src/config/index.ts:133-138` | `REFRESH_TOKEN_TTL` défaut `'7d'` |
| Jeton révoqué | `src/services/sessionService.ts:116-118` | Retourne `{ status: 'revoked' }` → 401 |
| Jeton expiré | `src/services/sessionService.ts:120-122` | Retourne `{ status: 'expired' }` → 401 |
| Jeton inconnu | `src/services/sessionService.ts:85-98, 113` | Retourne `{ status: 'invalid' }` → 401 |

---

## 3. Rejeu et concurrency — preuve technique

### 3.1 Grâce de rejeu (5 secondes)

La grâce de rejeu est configurée via `REFRESH_REPLAY_GRACE_MS` (défaut 5000 ms) dans `src/config/index.ts:141`.

**Code concerné :** `src/services/sessionService.ts:86-113`

Comportement lorsqu'un refresh token déjà roté est représenté :

1. Le token n'est pas trouvé dans `auth_sessions` (il a été remplacé par le nouveau hash).
2. Le code cherche dans `auth_refresh_token_history` par `refresh_token_hash`.
3. Si l'entrée existe avec `rotated_at` non null :
   - Si `Date.now() - rotatedAtMs <= refreshReplayGraceMs` (5 s) → retourne `{ status: 'replay_grace' }` → route `/refresh` répond 401 (`Invalid or expired refresh token`). **Aucun nouveau token n'est émis.**
   - Si hors grâce → la session familiale est révoquée (`revoked_reason = 'reuse_detected'`) → retourne `{ status: 'reuse_detected' }` → 401.

**Réponses aux questions précises :**

- **Un ancien refresh token peut-il obtenir un nouveau token pendant la période de grâce ?**
  **Non.** Pendant la grâce, le statut est `replay_grace` et la route `/refresh` répond 401 sans émettre de nouveau token. Le token est rejeté.

- **La session est-elle révoquée en cas de rejeu ?**
  **Pas immédiatement pendant la grâce.** Le rejeu dans la grâce retourne `replay_grace` sans révocation. Au-delà de la grâce, la session est révoquée avec raison `reuse_detected`.

- **Deux requêtes concurrentes peuvent-elles produire deux refresh tokens utilisables ?**
  **Non.** La rotation utilise une transaction SQLite avec une condition `WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL AND expires_at > ?`. Si `claim.changes !== 1` (une autre requête a déjà modifié la ligne), le statut est `race` → 401. Une seule rotation réussit.

- **La transaction SQLite et les contraintes uniques garantissent-elles réellement une seule rotation ?**
  **Oui pour la rotation active.** La colonne `refresh_token_hash` a une contrainte `UNIQUE` (`auth_sessions.refresh_token_hash TEXT NOT NULL UNIQUE`). La transaction atomique avec vérification `changes === 1` garantit qu'une seule requête peut revendiquer la rotation. L'historique dans `auth_refresh_token_history` (clé primaire sur `refresh_token_hash`) empêche la réutilisation d'un hash déjà consommé.

- **Le logout invalide-t-il aussi l'access token courant ?**
  **Partiellement.** Le logout révoque la session (`revoked_at` défini). L'access token JWT reste cryptographiquement valide jusqu'à son `exp` (défaut 15 min), mais `authMiddleware` appelle `SessionService.getActiveSession` qui retourne `null` pour une session révoquée. Toute requête authentifiée subséquente avec cet access token reçoit 401. L'invalidation est effective au niveau de la session, pas via une liste de révocation de JWT. Limite : l'access token est utilisable jusqu'à son expiry naturel pour toute opération qui ne passerait pas par `authMiddleware`.

### 3.2 Tests manquants identifiés

Aucun test explicite ne couvre la rotation concurrente (deux requêtes `/refresh` simultanées avec le même refresh token). Aucun test ne vérifie le comportement `replay_grace` au niveau HTTP (statut 401 attendu). Ces scénarios sont implémentés dans le code mais non directement testés par une requête HTTP concurrente.

---

## 4. RBAC — preuve technique

### 4.1 Source du rôle

| Élément | Fichier : lignes | Comportement observé |
|---|---|---|
| Type rôle | `src/domain/models.ts:1` | `export type Role = 'USER' \| 'ADMIN'` |
| Rôle par défaut à l'inscription | `src/services/authService.ts:63` | `role = 'USER'` (littéral dans l'INSERT SQL) |
| Rôle par défaut migration V4 | `src/data/database.ts:1099` | `ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER'` |
| Rôle dans le JWT | `src/services/authService.ts:202-218` | Le rôle n'est PAS dans l'access token (claims : `sub`, `sid`, `jti`, `token_type`, `iss`, `aud`) |
| Rôle dans la session | `src/services/sessionService.ts:199-233` | `getActiveSession` joint `users.role` et le retourne dans `ActiveSession.role` |

### 4.2 Impossibilité pour USER de s'attribuer ADMIN

- Aucun endpoint ne permet à un utilisateur de modifier son propre rôle.
- L'inscription force `role = 'USER'` (code en dur, non issu du corps de la requête).
- Le login lit le rôle depuis la base de données (`src/services/authService.ts:141`), pas depuis le token client.
- L'access token ne contient pas de claim de rôle, donc un client ne peut pas usurper le rôle via modification du JWT.

### 4.3 Middleware `requireRole`

| Élément | Fichier : lignes | Comportement observé |
|---|---|---|
| Vérification authentification préalable | `src/middlewares/roleMiddleware.ts:7-10` | Si `!req.user` → 401 |
| Vérification appartenance rôle | `src/middlewares/roleMiddleware.ts:12-15` | Si `!roles.includes(req.user.role)` → 403 `Forbidden: insufficient permissions` |
| Sinon | `src/middlewares/roleMiddleware.ts:17-18` | `next()` |

### 4.4 Routes protégées par RBAC

| Route | Fichier : lignes | Garde |
|---|---|---|
| `GET /metrics` | `src/app.ts:136` | `authMiddleware` + `requireRole('ADMIN')` |
| `POST /api/v1/hydrographic/stations/:stationId/validate` | `src/routes/hydrographicRoutes.ts:122-125` | `authMiddleware` + `requireRole('ADMIN')` |

### 4.5 Aucun compte existant n'est automatiquement ADMIN

- Migration V4 : `DEFAULT 'USER'` pour tous les comptes existants (`src/data/database.ts:1099`).
- Inscription : toujours `'USER'` (`src/services/authService.ts:63`).
- Le bootstrap ADMIN nécessite une action explicite (`ADMIN_BOOTSTRAP_CONFIRM=CREATE_FIRST_ADMIN` ou `--promote` avec `ADMIN_BOOTSTRAP_CONFIRM=PROMOTE_EXISTING_USER`).

### 4.6 Script `admin:bootstrap` — exécution répétée

| Élément | Fichier : lignes | Comportement observé |
|---|---|---|
| Création premier ADMIN | `src/scripts/bootstrapAdmin.ts:67-81` | Requiert `ADMIN_BOOTSTRAP_CONFIRM=CREATE_FIRST_ADMIN`. Échec si un ADMIN existe déjà. |
| Promotion utilisateur existant | `src/scripts/bootstrapAdmin.ts:53-65` | Requiert `--promote` et `ADMIN_BOOTSTRAP_CONFIRM=PROMOTE_EXISTING_USER`. |
| Idempotence si déjà ADMIN | `src/scripts/bootstrapAdmin.ts:42-45` | Si l'utilisateur cible est déjà ADMIN → message "No changes made", retour propre. |
| Blocage si ADMIN existe déjà | `src/scripts/bootstrapAdmin.ts:47-51` | Si `adminCount > 0` et pas `--promote` → échec avec message explicite. |

**Risque d'exécution répétée :** Faible. Le script refuse de créer un second ADMIN sans le flag `--promote`. Une exécution répétée sans flag échoue de manière contrôlée. Avec `--promote`, une confirmation explicite est requise.

---

## 5. Migrations V4 — preuve statique

### 5.1 Migration V4 (`applyAuthLifecycleMigrationV4`)

**Fichier :** `src/data/database.ts:1097-1131`

```sql
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('USER', 'ADMIN'));

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  previous_refresh_token_hash TEXT,
  previous_refresh_rotated_at TEXT,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT,
  last_used_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_family ON auth_sessions(family_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_active ON auth_sessions(revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS auth_refresh_token_history (
  refresh_token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  used_at TEXT NOT NULL,
  rotated_at TEXT,
  FOREIGN KEY (session_id) REFERENCES auth_sessions (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_auth_refresh_history_session ON auth_refresh_token_history(session_id);
```

### 5.2 Compatibilité V3 → V4

| Vérification | Résultat |
|---|---|
| Base V3 existante | Compatible : `ALTER TABLE` ajoute `role`, `CREATE TABLE IF NOT EXISTS` pour les nouvelles tables |
| Perte de comptes/données | Aucune : aucune suppression, aucun `DROP` sur les tables existantes |
| Valeur par défaut rôle | `'USER'` pour tous les comptes existants |
| Contraintes | `CHECK (role IN ('USER', 'ADMIN'))`, `UNIQUE` sur `refresh_token_hash`, `FOREIGN KEY` avec `ON DELETE CASCADE` |
| Index | 3 sur `auth_sessions`, 1 sur `auth_refresh_token_history` |
| Atomicité | Oui : `db.transaction(() => { migration.up(db); db.pragma('user_version = 4'); })` (`src/data/database.ts:1292-1298`) |
| Comportement échec | Transaction annulée, `user_version` pas modifié, aucune donnée touchée |
| Anciennes sessions/JWT | N'existent pas en V3 (pas de table `auth_sessions`). Les anciens JWT sans claims `sid`/`jti`/`token_type` seront rejetés par `authMiddleware` (claims manquants → 401). |

### 5.3 Rollback V4 (`rollbackAuthLifecycleMigrationV4`)

**Fichier :** `src/data/database.ts:1133-1139`

```sql
DROP TABLE IF EXISTS auth_refresh_token_history;
DROP TABLE IF EXISTS auth_sessions;
ALTER TABLE users DROP COLUMN role;
```

| Vérification | Résultat |
|---|---|
| `rollbackMode` | `SCHEMA_ONLY` (`src/data/database.ts:1171`) |
| Restauration des données | Non : l'état de révocation et l'historique des refresh tokens ne sont pas restaurés |
| Comptes utilisateurs | Préservés (seule la colonne `role` est supprimée) |
| Application data | Préservée |

---

## 6. Matrice de preuves

| Garantie | Implémentation | Test précis | Résultat | Verdict |
|---|---|---|---|---|
| Token expiré | `src/middlewares/authMiddleware.ts:79-82` ; `jwt.TokenExpiredError` | `tests/security.test.ts` — "rejects expired JWT tokens with 401" | PASS (522/522) | PASS |
| Claims invalides | `src/middlewares/authMiddleware.ts:88-101` | `tests/security.test.ts` — "rejects JWT missing the 'sub' claim", "rejects JWT missing the 'email' claim" | PASS (522/522) | PASS |
| Token révoqué | `src/services/sessionService.ts:116-118` | `tests/security.test.ts` — revocation via logout | PASS (522/522) | PASS |
| Refresh valide | `src/services/sessionService.ts:124-164` | `tests/apiContractCompatibility.test.ts` — T6.3 émet un JWT HS256 (exp - iat = 7j) | PASS (522/522) | PASS |
| Ancien refresh token | `src/services/sessionService.ts:86-113` | Pas de test HTTP explicite pour l'ancien token (impliqué par rotation) | Code présent, test implicite | PARTIAL |
| Rejeu | `src/services/sessionService.ts:100-104` (grace 5s) | Pas de test HTTP explicite pour `replay_grace` | Code présent, test manquant | PARTIAL |
| Rotation concurrente | `src/services/sessionService.ts:128-149` (transaction + `changes === 1`) | Pas de test de concurrence explicite | Code présent, test manquant | PARTIAL |
| Logout | `src/routes/authRoutes.ts:110-133` | `tests/security.test.ts` | PASS (522/522) | PASS |
| Logout-all | `src/routes/authRoutes.ts:135-142` | `tests/security.test.ts` | PASS (522/522) | PASS |
| USER sur `/metrics` | `src/app.ts:136` + `requireRole('ADMIN')` | `tests/metricsEndpoint.test.ts` — 401 sans token, 200 avec token valide (tests ne distinguent pas USER vs ADMIN sur /metrics) | PASS (522/522) | PARTIAL (test ne vérifie pas le 403 USER) |
| ADMIN sur `/metrics` | `src/app.ts:136` + `requireRole('ADMIN')` | `tests/metricsEndpoint.test.ts` — 200 avec token valide (rôle non vérifié dans le test) | PASS (522/522) | PARTIAL (rôle du token de test non vérifié) |
| USER sur validation hydrographique | `src/routes/hydrographicRoutes.ts:124-125` + `requireRole('ADMIN')` | `tests/hydrographicValidationProtection.test.ts` — 401 sans authentification | PASS (522/522) | PARTIAL (test ne vérifie pas que USER reçoit 403) |
| ADMIN sur validation hydrographique | `src/routes/hydrographicRoutes.ts:124-125` + `requireRole('ADMIN')` | `tests/hydrographicValidationProtection.test.ts` — authentifié autorisé | PASS (522/522) | PARTIAL (rôle ADMIN non vérifié dans le test) |
| Auto-attribution ADMIN | Aucun endpoint ne permet de modifier son rôle ; inscription force 'USER' | Pas de test spécifique | Code présent, test manquant | PARTIAL |
| Bootstrap administrateur | `src/scripts/bootstrapAdmin.ts:67-81` | Pas de test du script bootstrap | Code présent, test manquant | PARTIAL |

---

## 7. Vérifications de build et tests

Toutes les commandes ont été exécutées sans modifier aucun fichier source.

### 7.1 Typecheck

```
Commande : npm run lint (tsc --noEmit)
Code de sortie : 0
Résultat : Aucune erreur TypeScript. PASS.
```

### 7.2 Suite complète de tests

```
Commande : npx vitest run --no-file-parallelism --testTimeout=20000
Code de sortie : 0
Résultat : Test Files 43 passed (43), Tests 522 passed (522). Durée 79.02s. PASS.
```

### 7.3 Build

```
Commande : npm run build (tsc)
Non exécuté : produirait le dossier dist/ et des artefacts de build. Le typecheck tsc --noEmit passe, ce qui valide la compilation sans émission. Le build n'est pas requis pour la validation P0-01 en mode READ-ONLY STRICT.
```

---

## 8. Réconciliation des contradictions

Le rapport `docs/audits/W1-A2.11-BACKEND-ARCHITECTURE-AUDIT.md` contenait les contradictions suivantes, désormais résolues par les preuves du commit `4982028` :

| Affirmation du rapport | Réalité prouvée | Statut |
|---|---|---|
| "READ-ONLY STRICT. Aucun code ... n'a été modifié" | Commit `4982028` a modifié 23 fichiers (code auth V4, RBAC, migrations, tests) | **CONTRADICTION** — le rapport a été créé avant P0-01 (commit `11205ba`), puis modifié dans le commit P0-01 lui-même |
| "aucun ticket d'implémentation n'avait été commencé" | P0-01 est entièrement implémenté dans le commit `4982028` | **CONTRADICTION** |
| Risque #4 : "Pas de refresh/revocation/logout, pas de RBAC, /metrics ouvert à tout JWT" | Tous implémentés : refresh/rotation/revocation dans `sessionService.ts`, RBAC dans `roleMiddleware.ts`, `/metrics` protégé par `requireRole('ADMIN')` | **CONTRADICTION** — le risque est résolu par l'implémentation P0-01 |

Le rapport d'audit a été **réécrit dans le même commit que l'implémentation P0-01** (132 lignes modifiées dans `docs/audits/W1-A2.11-BACKEND-ARCHITECTURE-AUDIT.md` dans le commit `4982028`), ce qui explique les incohérences : une partie du rapport reflète l'état pré-P0-01, une autre l'état post-P0-01.

---

## 9. Risques restants

| # | Risque | Impact | Verdict | Recommandation |
|---|---|---|---|---|
| 1 | Aucun test HTTP explicite pour `replay_grace` (rejeu dans la grâce de 5s) | Moyen — comportement non prouvé par test d'intégration | PARTIAL | Ajouter un test qui représente un ancien refresh token pendant la grâce et vérifie le 401 |
| 2 | Aucun test de rotation concurrente (deux `/refresh` simultanés) | Moyen — course condition non prouvée | PARTIAL | Ajouter un test de concurrence sur `/refresh` |
| 3 | Aucun test vérifiant qu'un USER reçoit 403 sur `/metrics` | Moyen — RBAC non prouvé par test pour USER sur /metrics | PARTIAL | Ajouter un test avec un utilisateur USER sur `/metrics` |
| 4 | Aucun test vérifiant qu'un USER reçoit 403 sur POST /validate | Moyen — RBAC non prouvé par test pour USER sur validation | PARTIAL | Ajouter un test avec un utilisateur USER sur POST /validate |
| 5 | L'access token n'est pas invalidé immédiatement par le logout (valide jusqu'à exp, 15 min) | Moyen — fenêtre de vulnérabilité post-logout | PARTIAL | Considérer une JWT revocation list ou réduire la TTL de l'access token |
| 6 | Le rôle n'est pas dans l'access token (lu depuis la session à chaque requête) | Faible — cohérent, mais dépend de la disponibilité de la base | PASS | Aucun (conception délibérée) |
| 7 | Aucun test du script `admin:bootstrap` | Faible — script non couvert par les tests automatisés | PARTIAL | Ajouter un test pour `bootstrapAdmin.ts` |

---

## 10. Conclusion

**Verdict global : PARTIAL**

P0-01 est **réellement implémenté** dans le commit `4982028` (2026-12-27 14:26:39 UTC). Toutes les fonctionnalités annoncées sont présentes dans le code :

- ✅ Refresh token rotation avec détection de rejeu et grâce de 5 secondes
- ✅ Révocation de session (simple, par refresh token, toutes sessions)
- ✅ Logout et logout-all
- ✅ JWT HS256 avec claims `sub`, `sid`, `jti`, `iss`, `aud`, `token_type`
- ✅ Contrôle de session active à chaque requête authentifiée
- ✅ RBAC `USER`/`ADMIN` avec `requireRole` middleware
- ✅ `/metrics` protégé ADMIN-only
- ✅ POST /hydrographic/validate protégé ADMIN-only
- ✅ Migration V4 atomique, compatible V3, aucun compte auto-promu ADMIN
- ✅ Script `admin:bootstrap` avec garde contre les doublons ADMIN

**Cependant**, P0-01 n'est **pas entièrement validable** à ce stade car certains comportements critiques (rejeu, rotation concurrente, RBAC USER→403 sur `/metrics` et /validate, bootstrap) sont implémentés dans le code mais **non couverts par des tests d'intégration explicites**. La suite de tests passe (522/522) mais ne vérifie pas tous les scenarii de sécurité P0-01.

**P0-01 est partiellement validable :** le code est correct et typé, mais la preuve par les tests est incomplète pour les garanties de sécurité les plus sensibles (rejeu, concurrence, élévation de privilège).

HARD STOP — En attente de validation CTO