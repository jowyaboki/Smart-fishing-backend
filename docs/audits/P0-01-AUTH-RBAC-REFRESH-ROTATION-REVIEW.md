# P0-01 — Audit ciblé de la correction Refresh Token

**Projet :** Smart Fishing Morocco  
**Repository :** Smart-fishing-backend  
**Ticket :** P0-01 — Cycle de vie authentification et RBAC  
**Mission :** P0-01-R3 — Audit ciblé READ-ONLY STRICT de la correction refresh token  
**Livrable :** `docs/audits/P0-01-AUTH-RBAC-REFRESH-ROTATION-REVIEW.md`  
**Date :** 2026-12-27  
**Contrainte :** READ-ONLY STRICT — aucun fichier source, test, migration, dépendance ou configuration modifié.

---

## 1. Identité du code audité et baseline

### 1.1 Fichiers examinés

| Fichier | Rôle dans l'audit |
|---------|-------------------|
| `src/services/sessionService.ts` | Création de session, rotation, révocation, détection de rejeu (corrigé) |
| `src/domain/authModels.ts` | Types `RefreshRotationResult`, `RefreshRotationStatus`, `AuthSessionRecord` |
| `src/middlewares/authMiddleware.ts` | Validation JWT, extraction `sid`, contrôle session active |
| `src/routes/authRoutes.ts` | Route `/refresh` (appelle `SessionService.rotateRefreshToken`) |
| `src/data/database.ts` | Migration V4 (création `auth_sessions`, `auth_refresh_token_history`) |
| `src/config/index.ts` | `REFRESH_REPLAY_GRACE_MS` (défaut 5000 ms) |
| `tests/authRbacIntegration.test.ts` | 18 tests d'intégration P0-01 |

### 1.2 Baseline disponible

- Rapport de réconciliation forensique : `docs/audits/P0-01-AUTH-RBAC-FORENSIC-RECONCILIATION.md` (matrice 10 PASS / 6 PARTIAL).
- Rapport d'intégration précédent : `docs/audits/P0-01-AUTH-RBAC-INTEGRATION-TESTS-REPORT.md` (concluait PASS).
- Commit d'implémentation P0-01 : `4982028` (2026-12-27 14:26:39 UTC).
- Correction appliquée : remplacement d'un `INSERT` par un `UPDATE` sur `auth_refresh_token_history` dans `src/services/sessionService.ts` (rotation).

### 1.3 Constraint respectée

Aucun fichier n'a été modifié durant cette mission d'audit. Toutes les vérifications sont en lecture seule.

---

## 2. Analyse du chemin complet de rotation

### 2.1 Création de session (`sessionService.ts:54-76`)

`SessionService.createSession(userId)` :
1. Génère `refreshToken` (`randomBytes(32).toString('base64url')`).
2. Calcule `refreshTokenHash` (SHA-256).
3. Génère `sessionId` (UUID v4), `issuedAt`, `expiresAt`.
4. Insère dans `auth_sessions` : `refresh_token_hash`, `previous_refresh_token_hash = NULL`, `previous_refresh_rotated_at = NULL`, `revoked_at = NULL`.
5. Insère dans `auth_refresh_token_history` : `refresh_token_hash`, `session_id`, `family_id`, `used_at = issuedAt`, `rotated_at = NULL`.
6. Retourne `{ sessionId, refreshToken, expiresAt }`.

**Observation :** le token initial est présent simultanément dans `auth_sessions` (token courant) et dans `auth_refresh_token_history` (avec `rotated_at = NULL`).

### 2.2 Première rotation (`sessionService.ts:78-167`)

`SessionService.rotateRefreshToken(refreshToken)` :
1. Calcule `tokenHash` (SHA-256 du token présenté).
2. Lookup `auth_sessions WHERE refresh_token_hash = tokenHash`.
3. Si absent → chemin rejet (voir § 5, fenêtre de grâce).
4. Si présent : vérifie `revoked_at` (→ `revoked`) et `expires_at` (→ `expired`).
5. Génère `nextRefreshToken` / `nextHash`, `rotatedAt`.
6. Transaction `db.transaction(() => { ... }).immediate()` :
   - `UPDATE auth_sessions SET refresh_token_hash = nextHash, previous_refresh_token_hash = current.hash, previous_refresh_rotated_at = rotatedAt, last_used_at = rotatedAt WHERE id = ? AND refresh_token_hash = current.hash AND revoked_at IS NULL AND expires_at > rotatedAt`.
   - Si `claim.changes !== 1` → retourne `{ status: 'race' }`.
   - **(Correction appliquée)** `UPDATE auth_refresh_token_history SET rotated_at = rotatedAt, used_at = rotatedAt WHERE refresh_token_hash = current.hash`.
7. Retourne `{ status: 'rotated', userId, sessionId, refreshToken: nextRefreshToken, expiresAt }`.

### 2.3 Rotations suivantes

Le même chemin est emprunté. Le token courant (ex. `token2`) est recherché dans `auth_sessions`. Après rotation vers `token3`, `auth_sessions.refresh_token_hash` = `token3`, `previous_refresh_token_hash` = `token2`.

### 2.4 Révocation

- `revokeSession(sessionId, reason)` : `UPDATE auth_sessions SET revoked_at, revoked_reason WHERE id = ? AND revoked_at IS NULL`.
- `revokeSessionsForUser(userId, reason)` : toutes les sessions non révoquées de l'utilisateur.
- `revokeSessionByRefreshToken(refreshToken, reason)` : lookup par hash dans `auth_sessions`, puis `revokeSession`.

### 2.5 Détection du rejeu (chemin hors `auth_sessions`)

Quand le token présenté n'est PAS dans `auth_sessions` (déjà roté) :
1. Lookup `auth_refresh_token_history WHERE refresh_token_hash = tokenHash`.
2. Si aucune entrée → `{ status: 'invalid' }` → 401.
3. Si entrée avec `rotated_at` non null :
   - `Date.now() - rotatedAtMs <= refreshReplayGraceMs` (5000 ms) → `{ status: 'replay_grace' }` → 401, pas de nouveau token, famille **non** révoquée.
   - Hors grâce → révocation de la famille (`revoked_reason = 'reuse_detected'`) → `{ status: 'reuse_detected' }` → 401.
4. Si entrée avec `rotated_at = NULL` → `{ status: 'invalid' }` → 401 (cas théorique, n'arrive pas en pratique car un token atteint par ce chemin a déjà été roté).

---

## 3. Analyse de l'UPDATE et de la cohérence historique

### 3.1 Avant la correction (bug)

`createSession` insère déjà le hash du token initial dans `auth_refresh_token_history` (clé primaire sur `refresh_token_hash`). Lors de la première rotation, le code original tentait un `INSERT INTO auth_refresh_token_history (...current.hash...)` — violation de la contrainte PRIMARY KEY → `UNIQUE constraint failed: auth_refresh_token_history.refresh_token_hash` → HTTP 500 sur `/refresh`.

### 3.2 Après la correction

Remplacement par :
```sql
UPDATE auth_refresh_token_history
SET rotated_at = ?, used_at = ?
WHERE refresh_token_hash = ?
```
avec `current.refresh_token_hash` (le token **ancien**, celui qui est consommé par la rotation).

### 3.3 Cohérence observée

| Événement | `auth_sessions.refresh_token_hash` | `auth_refresh_token_history` |
|-----------|------------------------------------|------------------------------|
| Création (token1) | token1 | token1, `rotated_at = NULL` |
| Rotation 1→2 | token2 | token1, `rotated_at`/`used_at` = maintenant ; **token2 absent** |
| Rotation 2→3 | token3 | token1 roté ; **token2 absent** ; **token3 absent** |

### 3.4 Constat : historique incomplet pour les tokens post-première rotation

Seul le token initial (issu de `createSession`) dispose d'une entrée dans `auth_refresh_token_history`. Les tokens rotés subséquents (token2, token3, …) ne sont **jamais insérés** dans l'historique ; ils ne figurent que dans `auth_sessions` tant qu'ils sont courants, puis disparaissent des deux tables une fois rotés.

**Conséquence fonctionnelle :** aucun faux-accept. Un token rejeté hors `auth_sessions` et absent de l'historique retourne `{ status: 'invalid' }` → 401. Le rejeu est bien refusé.

**Conséquence comportementale :** le rejeu d'un token post-première rotation (ex. token2 après rotation vers token3) retourne `invalid` plutôt que `reuse_detected`. La famille n'est **pas** révoquée (contrairement au rejeu de token1 qui, lui, est dans l'historique avec `rotated_at` renseigné et déclenche `reuse_detected` hors grâce). Les deux retournent HTTP 401, donc la propriété de sécurité (rejet du rejeu) est préservée, mais la réponse n'est pas uniforme (`invalid` vs `reuse_detected`) et la révocation de famille n'est pas systématique.

### 3.5 L'UPDATE affecte exactement l'enregistrement attendu

L'UPDATE cible `WHERE refresh_token_hash = current.hash` (l'ancien token consommé). Pour le token initial, l'enregistrement existe → 1 ligne modifiée. Pour les tokens post-première rotation, aucun enregistrement n'existe dans l'historique → 0 lignes modifiées, pas d'erreur (UPDATE sans correspondance est un no-op silencieux). Aucune entrée nécessaire à la détection du rejeu n'est écrasée ni perdue.

### 3.6 Absence d'enregistrement interprétée comme rotation réussie

Impossible. Le statut `rotated` n'est retourné que si `claim.changes === 1` sur `auth_sessions` (le token courant a bien été remplacé). Une absence d'enregistrement dans l'historique ne fait pas échouer la transaction et ne transforme pas un échec en succès. Le code ne confond pas absence d'historique et succès de rotation.

---

## 4. Analyse de la concurrence et de l'atomicité

### 4.1 Périmètre transactionnel

La rotation est enveloppée dans `db.transaction(() => { ... }).immediate()` (better-sqlite3). La transaction couvre :
1. L'`UPDATE` de `auth_sessions` (remplacement du hash courant).
2. L'`UPDATE` de `auth_refresh_token_history` (marquage de l'ancien token).

Si une erreur survient entre les deux, l'ensemble est rollbacké. Aucun état partiel n'est persistant.

### 4.2 Rotation concurrente — même refresh token

Deux requêtes concurrentes lisent toutes deux `current.hash` (le même hash courant). SQLite sérialise les écritures (`busy_timeout = 5000 ms`).

- Gagnante : son `UPDATE auth_sessions` modifie le hash (`claim.changes = 1`) → rotation réussie, nouveau token émis.
- Perdante : son `UPDATE auth_sources` porte sur `refresh_token_hash = current.hash` qui ne correspond plus (déjà remplacé) → `claim.changes = 0` → `{ status: 'race' }` → 401.

**Une seule rotation réussit.** Aucun double refresh token utilisable n'est émis. ✓

### 4.3 Absence de token retourné sans validation

Le statut `rotated` (et donc l'émission d'un nouveau token) est conditionné à `claim.changes === 1`. Si la requête perdante ne modifie aucune ligne, aucun nouveau token n'est généré pour elle. Le routeur `/refresh` (`authRoutes.ts:82-108`) retourne 401 pour tout statut différent de `rotated`. ✓

### 4.4 Cohérence entre `auth_sessions` et `auth_refresh_token_history`

La transaction garantit que les deux mises à jour (ou aucune) sont appliquées atomiquement. L'UPDATE de l'historique ne peut pas échouer par contrainte d'unicité (c'est un UPDATE, pas un INSERT). Il n'y a pas de divergence possible entre les deux tables du fait de la rotation.

### 4.5 Risque de race condition résiduel

Aucune race condition permettant une double rotation ou un faux-accept n'est identifiée. Le garde principal est la condition `WHERE ... AND refresh_token_hash = current.hash` sur `auth_sessions`, couplée à la vérification `claim.changes === 1`.

---

## 5. Analyse détaillée de la fenêtre de grâce

### 5.1 Configuration

`REFRESH_REPLAY_GRACE_MS` = `z.coerce.number().int().min(0).default(5000)` (`src/config/index.ts:141`). Valeur par défaut : 5000 ms (5 secondes).

### 5.2 Comportement réel par scénario

| Scénario | État du token | Résultat `rotateRefreshToken` | HTTP `/refresh` | Famille révoquée ? |
|----------|--------------|------------------------------|-----------------|--------------------|
| Token courant, valide | Dans `auth_sessions`, non révoqué, non expiré | `rotated` | 200 + nouveau token | Non |
| Ancien token, rejeté immédiatement après rotation | Dans l'historique, `rotated_at` ≈ maintenant | `replay_grace` (Δt ≈ 0 ≤ 5000 ms) | 401 `Invalid or expired refresh token` | **Non** |
| Ancien token, rejoué pendant les 5 s | Dans l'historique, `rotated_at` récent | `replay_grace` (Δt ≤ 5000 ms) | 401 `Invalid or expired refresh token` | **Non** |
| Ancien token, rejoué après 5 s | Dans l'historique, `rotated_at` ancien | `reuse_detected` (Δt > 5000 ms) | 401 `Invalid or expired refresh token` | **Oui** (`reuse_detected`) |
| Deux requêtes concurrentes de rejeu ancien | Toutes deux hors `auth_sessions` | 1re : `replay_grace` ou `reuse_detected` ; 2e : idem | 401 / 401 | Oui si hors grâce (1re) |
| Rejeu indépendant ultérieur | Déjà roté | `replay_grace` ou `reuse_detected` selon Δt | 401 | Oui si hors grâce |

### 5.3 Distinction rejeu malveillant / concurrence légitime / retry réseau

Le code ne distingue pas ces trois cas au niveau HTTP : tous retournent 401 `Invalid or expired refresh token`. La distinction se fait en interne par le statut (`replay_grace` vs `reuse_detected` vs `race`), qui n'est pas exposé au client.

- **Rejeu malveillant :** token ancien présenté après rotation → rejeté (401), famille révoquée si hors grâce.
- **Concurrence légitime :** deux `/refresh` simultanés avec le même token courant → l'une réussit (200), l'autre 401 (`race`). Ce n'est pas un rejeu, c'une course sur le token courant.
- **Retry réseau :** client réessaye le même token courant après une rotation déjà effectuée par une requête précédente → rejeté (401), car le token courant a été remplacé.

Ces scénarios ne sont pas équivalents et le code les traite différemment en interne, bien que la réponse HTTP soit uniforme (401 pour tout rejet).

### 5.4 Comparaison aux assertions des tests 1.2, 1.3, 1.6

- **Test 1.2** (`ancien refresh token rejeté après rotation (401)`) : effectue une rotation, puis rejoue l'ancien token. Attend 401. Le code répond `replay_grace` (Δt ≈ 0 ≤ 5 s) → 401. **Assertion satisfaite.** Aucun test ne vérifie que la famille n'est pas révoquée dans ce cas.
- **Test 1.3** (`ancien refresh token rejeté à nouveau (idempotence du rejet)`) : rejoue l'ancien token deux fois. Attend 401 deux fois. Les deux rejets interviennent dans la grâce (Δt ≈ 0) → `replay_grace` → 401 × 2. **Assertion satisfaite.** Pas de révocation de famille (dans la grâce).
- **Test 1.6** (`fenêtre de grâce : ancien token rejette immédiatement (replay_grace)`) : rejoue l'ancien token immédiatement après rotation. Attend 401 `Invalid or expired refresh token`. Le code répond `replay_grace` → 401 avec ce message exact. **Assertion satisfaite.**

### 5.5 Contradiction éventuelle avec le rapport précédent

Aucune contradiction n'est identifiée entre le rapport d'intégration précédent et le code sur la fenêtre de grâce :
- Le rapport forensique indique qu'un ancien token ne peut pas obtenir de nouveau token pendant la grâce (statut `replay_grace`, 401 sans émission) — confirmé par le code et les tests.
- Le rapport forensique indique que la session n'est pas révoquée immédiatement pendant la grâce — confirmé par le code (pas de révocation pour `replay_grace`).

Les tests 1.2, 1.3, 1.6 affirment un **rejet** (401), pas une révocation immédiate. Le code autorise une grâce mais rejette tout de même (401). Il n'y a donc pas de contradiction entre "rejet immédiat" (tests) et "grâce de 5 s" (code) : le rejet est immédiat (401), la grâce concerne seulement l'absence de révocation de famille, non testée par ces assertions.

### 5.6 Lacune de couverture

Aucun test d'intégration ne couvre le rejeu **après expiration de la grâce** (5 s) → `reuse_detected` + révocation de famille. Ce comportement est implémenté dans le code mais non exercé par les tests P0-01.

---

## 6. Vérification de la pertinence des tests

### 6.1 Utilisation réelle de deux requêtes concurrentes

- Test 2.1 : `Promise.all([request(...refresh), request(...refresh)])` avec le même token. ✓ Deux requêtes réelles et concurrentes.
- Test 2.2 : même pattern. ✓
- Test 2.3 : `Promise.all` puis inspection de la base. ✓

### 6.2 Analyse des deux réponses

- Test 2.1 : trie les statuts, attend `[200, 401]`, vérifie que la réponse 200 contient un nouveau refreshToken et que la réponse 401 a le bon format d'erreur. ✓
- Test 2.2 : identifie la réponse réussie, vérifie que le nouveau token est réutilisable (rotation suivante 200). ✓

### 6.3 Contrôle de l'état final de la base

- Test 2.3 : après rotation concurrente, vérifie que `auth_sessions` contient exactement 1 ligne rattachée au bon utilisateur. ✓ Contrôle direct de l'état SQLite.

### 6.4 Indépendance de l'ordre d'exécution

Chaque test crée son propre utilisateur (emails uniques) et sa propre base `:memory:` via `beforeEach` (`new Database(':memory:')` + `setDatabaseForTesting` + `createApp()`). Aucun test ne dépend de l'état laissé par un autre. ✓

### 6.5 Absence de mocks contournant SQLite

Les tests utilisent `supertest` contre l'application Express réelle, avec une base SQLite `:memory:` réelle. Aucun mock de `SessionService` ou de la base de données. ✓

### 6.6 Les tests échoueraient-ils si la correction INSERT→UPDATE était retirée ?

**Oui.** Sans la correction, la première rotation (`test 1.1`) tente un `INSERT` sur `auth_refresh_token_history` avec un hash déjà présent → violation de contrainte PRIMARY KEY → exception → HTTP 500. Les tests 1.1 à 1.6, 2.1, 2.2 échoueraient tous. La correction est donc effectivement validée par ces tests. ✓

---

## 7. Résultats des commandes exécutées

Toutes les commandes ci-dessous ont été exécutées **sans modifier aucun fichier**.

### 7.1 Tests ciblés P0-01

```
Commande : npx vitest run tests/authRbacIntegration.test.ts --reporter=verbose
Code de sortie : 0
Résultat : Test Files 1 passed (1), Tests 18 passed (18). Durée 31.62s.
```

### 7.2 Suite complète

```
Commande : npx vitest run --reporter=verbose
Code de sortie : 0
Résultat : Test Files 44 passed (44), Tests 540 passed (540). Durée 92.65s.
```

### 7.3 Typecheck

```
Commande : npx tsc --noEmit
Code de sortie : 0
Résultat : Aucune erreur TypeScript. PASS.
```

### 7.4 Build

```
Commande : npm run build
Code de sortie : 0
Résultat : tsc (build) réussi, dossier dist/ généré.
```

---

## 8. Risques résiduels

| # | Risque | Impact | Description |
|---|--------|--------|-------------|
| 1 | Historique incomplet des tokens rotés | Moyen | Seuls le token initial a une entrée dans `auth_refresh_token_history`. Les tokens post-première rotation (token2, token3…) n'y sont jamais insérés. Leur rejeu retourne `invalid` (401) plutôt que `reuse_detected` ; la famille n'est pas révoquée. Aucun faux-accept, mais comportement non uniforme. |
| 2 | Pas de test de `reuse_detected` / révocation de famille | Moyen | Aucun test d'intégration n'exerce le rejeu après expiration de la grâce (5 s), qui déclenche la révocation de la famille. Ce chemin est implémenté mais non couvert. |
| 3 | Pas de test de rejet de famille sur double rejeu concurrent | Faible | Deux requêtes concurrentes de rejeu d'un token déjà roté hors grâce : la première révoque la famille, la seconde trouve la famille déjà révoquée. Non couvert. |
| 4 | UPDATE de l'historique no-op pour tokens subséquents | Faible | Pour token2, token3…, l'UPDATE sur `auth_refresh_token_history` affecte 0 lignes (pas d'entrée). Sans erreur, mais aucun trace n'est laissée de leur consommation. |

---

## 9. Verdict

**PASS_WITH_RESERVATIONS**

### Faits observés
- La correction `INSERT` → `UPDATE` sur `auth_refresh_token_history` élimine l'erreur `UNIQUE constraint failed` qui faisait revenir HTTP 500 sur `/refresh`.
- Toutes les rotations (initiale, séquentielle, concurrente) fonctionnent correctement. Un seul refresh token valide est émis par rotation ; la double rotation est empêchée par la condition `WHERE refresh_token_hash = current.hash` et `claim.changes === 1`.
- Tous les rejets (ancien token, token révoqué, token expiré, token inconnu, grace) retournent HTTP 401. Aucun faux-accept.
- La fenêtre de grâce de 5 s est implémentée : rejeu dans la grâce → `replay_grace` → 401 sans révocation ; rejet hors grâce → `reuse_detected` → 401 avec révocation de famille.
- Aucun mock ne contourne SQLite ; les tests utilisent une base `:memory:` réelle via supertest.

### Tests exécutés (résultats réellement observés)
- Tests ciblés P0-01 : 18/18 passés.
- Suite complète : 540/540 passés (44 fichiers).
- `npx tsc --noEmit` : exit 0.
- `npm run build` : exit 0.

### Réservations
- Historique de `auth_refresh_token_history` incomplet pour les tokens post-première rotation (risque #1).
- Aucun test d'intégration ne couvre `reuse_detected` ni la révocation de famille après grâce (risque #2).

Ces réserves n'affectent pas la propriété de sécurité fondamentale (tous les rejets retournent 401), mais elles indiquent une couverture de tests incomplète et un comportement non uniforme entre token initial et tokens subséquents.

HARD STOP — En attente de validation CTO
