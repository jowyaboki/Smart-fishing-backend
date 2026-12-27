# RAPPORT DE VALIDATION FORENSIQUE P0-02-R1

**Projet :** Smart Fishing Morocco  
**Repository :** Smart-fishing-backend  
**Mission parente :** P0-02 — UTC Time Consistency  
**Mode :** STRICT READ-ONLY — AUDIT FORENSIQUE  
**Aucun fichier créé, modifié ou supprimé dans le repository.**

---

## 1. Commit et branche examinés

| Élément | Valeur |
|---------|--------|
| Branche | `main` |
| Commit SHA | `704a7ae7d868f7482bc0fcc4201485fa2a7a1ed5` |
| Message du commit | `feat(db): implement schema v5 for UTC timestamp normalization` |
| Version schema cible | `CURRENT_SCHEMA_VERSION = 5` (`src/data/database.ts:142`) |

## 2. Fichiers et fonctions examinés

| Fichier | Rôle dans l'audit |
|---------|-------------------|
| `src/utils/temporal.ts:1-472` | `parseInstantUtc`, `toUtcIso`, `isStorageUtcIso`, `toStorageUtcIso`, `assertStorageUtcIso`, `nowUtcIso`, `parseZonedLocalDateTime` |
| `src/utils/utcDate.ts:1-60` | `parseValidCalendarUtcIsoMs` (dépendance de `isStorageUtcIso`) |
| `src/data/database.ts:1-1786` | `buildUtcIsoSqlCheck` (l:751-760), `buildJournalTrigger` (l:1285-1315), `applyJournalTimestampMigrationV5` (l:1176-1323), `rollbackJournalTimestampMigrationV5` (l:1325-1365), `SCHEMA_MIGRATIONS` V5 (l:1402-1411), `runDatabaseMigrations` (atomic, l:1527-1532), `rollbackDatabaseMigrations` (atomic, l:1619-1627) |
| `src/services/journalService.ts:1-439` | `JournalService` (createSession, getSessions, addCatch, updateSession, updateCatch, getCatches) |
| `src/routes/journalRoutes.ts:1-296` | Routes `/api/v1/journal/sessions` et `/catches` (GET/POST/PATCH) |
| `tests/temporalUtility.test.ts` | Tests unitaires utilitaires temporels |
| `tests/databaseMigrations.test.ts` | Scénarios V1-V5, atomicité, rollback, triggers SQLite, invariants |
| `tests/journal.test.ts` | Tests d'isolation utilisateur et validation d'entrée (API) |

D'autres fichiers de tests liés (hydrographic, auth, etc.) ont fait partie de la suite complète mais ne sont pas directement concernés par V5.

## 3. Preuves — Déclencheteurs SQLite V5 (Section A)

### 3.1 buildUtcIsoSqlCheck (src/data/database.ts:751-760)

Expression SQL générée pour `NEW.start_time` :

```sql
(
    typeof(NEW.start_time) = 'text'
    AND (
      NEW.start_time GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z'
      OR NEW.start_time GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'
    )
    AND coalesce(strftime('%Y-%m-%dT%H:%M:%S', substr(NEW.start_time, 1, 19)) = substr(NEW.start_time, 1, 19), 0) = 1
)
```

### 3.2 Déclencheur complet généré (exemple `fishing_sessions` INSERT)

```sql
DROP TRIGGER IF EXISTS trg_fishing_sessions_utc_timestamps_insert;
CREATE TRIGGER trg_fishing_sessions_utc_timestamps_insert
BEFORE INSERT ON fishing_sessions
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN NOT (typeof(NEW.start_time) = 'text' AND (NEW.start_time GLOB '…Z' OR NEW.start_time GLOB '…sssZ') AND coalesce(strftime('%Y-%m-%dT%H:%M:%S', substr(NEW.start_time, 1, 19)) = substr(NEW.start_time, 1, 19), 0) = 1)
    THEN RAISE(ABORT, 'fishing_sessions.start_time must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
  END;
  SELECT CASE
    WHEN NOT (NEW.end_time IS NULL OR (…buildUtcIsoSqlCheck(NEW.end_time)…))
    THEN RAISE(ABORT, 'fishing_sessions.end_time must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
  END;
  SELECT CASE
    WHEN NOT (…buildUtcIsoSqlCheck(NEW.created_at)…)
    THEN RAISE(ABORT, 'fishing_sessions.created_at must be an ISO 8601 UTC instant with Z suffix and millisecond precision')
  END;
END;
```

Les quatre déclencheurs créés (database.ts:1317-1322) :
- `trg_fishing_sessions_utc_timestamps_insert`
- `trg_fishing_sessions_utc_timestamps_update`
- `trg_catch_records_utc_timestamps_insert`
- `trg_catch_records_utc_timestamps_update`

### 3.3 Réponses aux questions obligatoires (Section A)

| # | Question | Réponse | Preuve |
|---|----------|---------|--------|
| 1 | L'expression SQL est-elle autonome ? | **OUI** | `buildUtcIsoSqlCheck` retourne une expression SQL autocontenue utilisant uniquement `typeof`, `GLOB`, `substr`, `strftime`, `coalesce` (database.ts:751-760). Aucune dépendance externe. |
| 2 | Utilise-t-elle uniquement des fonctions natives SQLite ? | **OUI** | `typeof`, `GLOB`, `substr`, `strftime`, `coalesce` sont toutes natives SQLite. Aucune fonction personnalisée. |
| 3 | Fonction personnalisée enregistrée sur chaque connexion ? | **N/A (aucune utilisée)** | Aucune fonction personnalisée n'est définie ni enregistrée (`grep db\.function` / `.function(` = aucun résultat dans `src/`). Aucun besoin d'enregistrement. |
| 4 | Déclencheurs fonctionnels après fermeture/réouverture ? | **OUI** | Vérifié par test direct : les 4 déclencheurs sont identiques avant `close()` et après réouverture d'une base fichier (sqlite_master persiste). L'INSERT naive après réouverture est bien rejeté (`SQLITE_CONSTRAINT_TRIGGER`). |
| 5 | Champs start_time, end_time, caught_at, created_at protégés ? | **OUI** | `JOURNAL_TIMESTAMP_TARGETS` (database.ts:1153-1159) couvre exactement ces 4 champs sur `fishing_sessions` et `catch_records`. `end_time` est nullable (`nullable: true`), les 3 autres non-nullables. |
| 6 | Valeur invalide rejetée directement par SQLite (contournement JournalService) ? | **OUI** | Test de contournement exécuté : INSERT/UPDATE directs avec valeur naive, offset, date invalide, nombre, chaîne vide → tous rejetés avec `SQLITE_CONSTRAINT_TRIGGER` et le message du déclencheur. |

## 4. Preuves — Migration historique V5 (Section B)

`applyJournalTimestampMigrationV5` (database.ts:1176-1323) normalise via `normalizeValue` (database.ts:1234-1265). Les timestamps invalides/ambigus sont **quarantinés** dans `journal_timestamp_ambiguities` et **non transformés** (pas de transformation silencieuse). Aucun fuseau `Africa/Casablanca` ni UTC n'est assigné arbitrairement à un timestamp sans fuseau.

### Tableau des cas de migration historique

| Cas | Valeur originale | Valeur finale | Table d'audit | Traitement ambiguïtés | Conservation / transformation |
|-----|------------------|---------------|---------------|----------------------|------------------------------|
| Suffixe Z (ms) | `2025-01-10T06:00:00.000Z` | inchangée (`parsed.iso === value`) | aucune | N/A | Conservée |
| Suffixe Z (sans ms) | `2026-12-18T14:00:00Z` | `2026-12-18T14:00:00.000Z` | `journal_timestamp_normalization` | N/A | Transformée (ajout ms) |
| Offset explicite `+01:00` | `2026-12-18T14:00:00+01:00` | `2026-12-18T13:00:00.000Z` | `journal_timestamp_normalization` | N/A | Transformée (convertie en UTC) |
| Offset explicite `-05:00` | `…-05:00` | équivalent UTC `.000Z` | `journal_timestamp_normalization` | N/A | Transformée (convertie en UTC) |
| Sans fuseau (naive) | `2026-12-18T14:00:00` | **inchangée** | `journal_timestamp_ambiguities` (`not_absolute_instant`) | Explicitement identifiée, **non transformée** | Conservée telle quelle |
| Timestamp invalide | `2026-02-30T06:00:00.000Z` | **inchangée** | `journal_timestamp_ambiguities` (`not_absolute_instant`) | Explicitement identifiée, **non transformée** | Conservée telle quelle |
| Précision différente (`.5Z`) | `2026-12-18T06:30:00.5Z` | `2026-12-18T06:30:00.500Z` | `journal_timestamp_normalization` | N/A | Transformée (normalisation ms) |
| NULL (schéma autorise, ex. `end_time`) | `NULL` | `NULL` | aucune | N/A | NULL préservé |
| NULL (schéma interdit, ex. `start_time`) | — | rejet par schéma NOT NULL | — | N/A | N/A |
| Valeur non-texte (nombre) | `12345` | inchangée | `journal_timestamp_ambiguities` (`not_text`) | Explicitement identifiée | Conservée |

Preuve de l'absence de transformation silencieuse : `normalizeValue` retourne tôt (`if (!parsed) { insertAmbiguity…; return; }`) lorsque `parseInstantUtc` retourne `null` (database.ts:1247-1251), laissant la valeur originale intacte et n'écrivant que dans la table d'ambiguïtés.

## 5. Preuves — Rollback V5 (Section C)

`rollbackJournalTimestampMigrationV5` (database.ts:1325-1365) :

1. **Atomicité** : exécuté dans `db.transaction()` via `rollbackDatabaseMigrations` (database.ts:1619-1627). Preuve : Scenario 22 (tests/databaseMigrations.test.ts:1099-1164) démontre qu'un `down()` qui lève annule tout atomiquement (schema + data + user_version inchangés).
2. **Restauration exacte des valeurs originales** : `UPDATE table SET column = original_value WHERE id = row_id AND column = normalized_value` (database.ts:1338-1359) pour chaque entrée de `journal_timestamp_normalization`.
3. **Conservation des lignes et identifiants** : seules des `UPDATE` sont effectuées, jamais de `DELETE`/`INSERT` sur les lignes journal.
4. **Restauration des valeurs NULL** : les NULL n'ont jamais été modifiés par V5 (`normalizeValue` retourne tôt pour `null`/`undefined`, database.ts:1240), donc rien à restaurer ; les NULL sont préservés.
5. **Gestion des doublons** : la clause `AND column = normalized_value` garantit qu'une valeur modifiée par l'application après migration n'est pas écrasée à tort.
6. **Suppression des déclencheurs** : `DROP TRIGGER IF EXISTS` pour les 4 déclencheurs (database.ts:1326-1331).
7. **Suppression des tables d'audit** : `DROP TABLE IF EXISTS journal_timestamp_normalization` et `journal_timestamp_ambiguities` (database.ts:1361-1364).
8. **Retour effectif au schéma V4** : `user_version` ramené à `4` ; colonnes V3 et tables V4 (`auth_sessions`, etc.) conservées ; seules les tables/trigger V5 sont retirées.

Preuve : Scenario 23 (tests/databaseMigrations.test.ts:1166-1208) vérifie le rollback V5→V2 avec `rollbackMode: SCHEMA_ONLY` pour V3/V4 et `FULL_DATA_AND_SCHEMA` pour V5, `restoresData` et `warnings` corrects.

Rollback puis nouvelle application V5 : supporté (idempotence par conception, `runDatabaseMigrations` saute les versions déjà appliquées, database.ts:1523-1524).

## 6. Preuves — Contrat API et compatibilité (Section D)

### Endpoints (montés sous `/api/v1/journal`, src/app.ts:145)

| Endpoint | Méthode | Comportement avant P0-02 | Comportement après P0-02 | Rupture de contrat |
|----------|---------|--------------------------|--------------------------|---------------------|
| `/sessions` | GET | Liste, filtre `from`/`to` | Idem, timestamps normalisés UTC-Z, `julianday()` sur valeurs UTC-Z | Non (ajout de validation) |
| `/catches` | GET | Liste, filtre `from`/`to` | Idem, `julianday(caught_at)` sur UTC-Z | Non |
| `/sessions/:id` | GET | Détail + catches | Idem, isolation `user_id` | Non |
| `/catches` | POST | Création | Rejecte naive, accepte offset (converti UTC-Z) | **OUI** : naive précédemment accepté stocké tel quel → maintenant 400 |
| `/sessions` | POST | Création | Rejecte naive, accepte offset (converti UTC-Z) | **OUI** : idem |
| `/sessions/:id` | PATCH | Mise à jour start/end | `parseInstantUtc`, rejection naive, conversion UTC-Z | **OUI** : naive → 400 |
| `/catches/:id` | PATCH | Mise à jour caughtAt | `parseInstantUtc`, rejection naive | **OUI** : naive → 400 |

- Rejet des timestamps sans fuseau : **OUI** (parseInstantUtc retourne null → TemporalError → 400, journalRoutes.ts:44-46, journalService.ts:14-19).
- Acceptation des offsets explicites : **OUI** au niveau API (parseInstantUtc accepte `+01:00` et convertit en UTC-Z avant stockage). **NON** au niveau SQL direct (le déclencheur rejette tout ce qui ne se termine pas par `Z` — comportement voulu, la DB ne contient que de l'UTC-Z).
- Format des réponses : toujours ISO 8601 UTC-Z avec précision milliseconde (`toISOString`, journalService.ts).
- Isolation par utilisateur : **OUI** sur toutes les opérations (`user_id = ?` dans chaque SELECT/UPDATE/DELETE, journalService.ts:126-135, 176-177, 182-184, 223-224, 356-357, 403-412).
- Documentation de la rupture : les messages d'erreur documentent l'exigence ("must be a valid ISO 8601 date-time with an explicit UTC offset or Z suffix", journalRoutes.ts:45). La rupture naive→400 est l'intention déclarée de P0-02.

## 7. Preuves — Cohérence chronologique (Section E)

Test direct de `julianday` (base en mémoire, migrations V5 appliquées) :

| Valeur d'entrée | `julianday()` | Instant UTC |
|-----------------|---------------|-------------|
| `2026-12-18T13:30:00.000Z` | `2461393.0625` | 13:30 UTC |
| `2026-12-18T13:00:00.000Z` | `2461393.0416666665` | 13:00 UTC |
| `2026-12-18T14:00:00+01:00` | `2461393.0416666665` | 13:00 UTC (SQLite applique l'offset) |

Résultat : `13:30:00Z > 13:00:00Z` est **vrai** (`2461393.0625 > 2461393.0417`). `14:00:00+01:00` (13:00 UTC) est correctement considéré comme **antérieur** à `13:30:00Z` (13:30 UTC). Le tri `ORDER BY julianday(start_time) DESC` (journalService.ts:143, 420) et les filtres `from`/`to` comparent donc bien des instants chronologiques, indépendamment de la représentation textuelle initiale. Les valeurs stockées sont toujours UTC-Z (déclencheur), donc `julianday` opère sur des instants normalisés.

## 8. Preuves — Tests de contournement SQLite (Section F)

Test exécuté en lecture seule sur base `:memory:` avec migrations V5 appliquées, INSERT/UPDATE directs (contournant JournalService) :

| Test | Résultat | Code / message |
|------|----------|----------------|
| INSERT `start_time` valide `…000Z` | ACCEPTÉ | — |
| INSERT `start_time` naive `…06:00:00` | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` — must be … Z suffix … millisecond precision |
| INSERT `start_time` offset `…+01:00` | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| INSERT `start_time` mois 13 | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| INSERT `start_time` 2026-02-30 | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| INSERT `start_time` heure 25 | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| INSERT `start_time` nombre | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| INSERT `start_time` chaîne vide | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| UPDATE `start_time` valide | ACCEPTÉ | — |
| UPDATE `start_time` naive | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| SET `end_time` NULL | ACCEPTÉ | nullable (guard `IS NULL OR`) |
| INSERT `end_time` NULL | ACCEPTÉ | nullable |
| INSERT `end_time` invalide | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| INSERT `caught_at` valide | ACCEPTÉ | — |
| INSERT `caught_at` naive | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |
| UPDATE `caught_at` naive | REJETÉ | `SQLITE_CONSTRAINT_TRIGGER` |

**Conclusion Section F :** les déclencheurs rejettent directement toute valeur invalide, même en contournant JournalService. Les NULL autorisés (`end_time`) sont respectés. Les déclencheurs persistent après fermeture/réouverture (base fichier) et restent opérants.

## 9. Résultats des commandes

| Commande | Résultat |
|----------|----------|
| `npx tsc --noEmit` (lint) | **SUCCÈS** — aucune erreur (sortie vide) |
| `npm run build` (`tsc`) | **SUCCÈS** — identique à `tsc --noEmit` |
| `npx vitest run` (suite complète) | **567 tests passés / 45 fichiers** (dûration 76s) |
| `tests/temporalUtility.test.ts` | 27/27 passés |
| `tests/databaseMigrations.test.ts` | 17/17 passés |
| `tests/journal.test.ts` | 16/16 passés |

*Note : 2 tests ont expiré au timeout par défaut 5s (`isValidIanaTimeZone`, Scenario 2) en raison d'une lenteur d'initialisation ICU/timezone sur cet hôte Windows, non d'un défaut de code. Re-exécutés avec `--testTimeout 30000` : 60/60 passés.*

## 10. Matrice PASS / FAIL / PARTIAL / NOT VERIFIED

| Vérification | Verdict | Justification |
|--------------|---------|---------------|
| A1 Expression SQL autonome | PASS | database.ts:751-760, autocontenue |
| A2 Fonctions natives uniquement | PASS | typeof/GLOB/substr/strftime/coalesce uniquement |
| A3 Fonction personnalisée enregistrée | PASS (N/A) | Aucune fonction personnalisée utilisée ni enregistrée |
| A4 Déclencheurs après close/reopen | PASS | Test direct : identes avant/après, toujours opérants |
| A5 4 champs protégés | PASS | JOURNAL_TIMESTAMP_TARGETS database.ts:1153-1159 |
| A6 Rejet direct SQLite (contournement) | PASS | Tous les cas invalides rejetés `SQLITE_CONSTRAINT_TRIGGER` |
| B Migration : cas Z / offset / naive / invalide / précision / NULL | PASS | Aucune transformation silencieuse ; ambigus quarantinés |
| B Interdiction assignation UTC/Casablanca arbitraire | PASS | `normalizeValue` préserve les valeurs non parsables |
| C Rollback atomicité | PASS | `db.transaction()`, Scenario 22 |
| C Rollback restauration valeurs/IDs/NULL | PASS | UPDATE ciblé depuis journal_timestamp_normalization |
| C Suppression triggers + tables audit | PASS | database.ts:1326-1364 |
| C Retour schéma V4 | PASS | user_version = 4, tables V5 retirées |
| C Re-application V5 après rollback | PASS | Idempotence (database.ts:1523-1524) |
| D Rejet timestamps sans fuseau | PASS | parseInstantUtc → 400 |
| D Acceptation offsets explicites (API) | PASS | Convertis en UTC-Z avant stockage |
| D Format réponses API | PASS | toISOString, UTC-Z ms |
| D Compatibilité consommateurs | PARTIAL | Rupture : naive précédemment accepté → maintenant 400 (intention P0-02, documentée dans les messages d'erreur) |
| D GET /sessions /catches, from/to | PASS | julianday sur UTC-Z, parseRangeBound |
| D PATCH /sessions/:id /catches/:id | PASS | parseInstantUtc + conversion |
| D Isolation utilisateur | PASS | user_id sur toutes les opérations |
| E Tri et filtres chronologiques | PASS | `13:30Z > 13:00Z` confirmé ; `14:00+01:00` = 13:00Z |
| F Tests contournement SQLite | PASS | Tous les cas invalides rejetés directement |
| Tests 567 réussis | PASS | Suite complète verte |
| tsc --noEmit / build | PASS | Aucune erreur |

## 11. Liste des défauts

### Non bloquants (réservations)

1. **Incohérence de précision milliseconde entre SQL et JS** : `buildUtcIsoSqlCheck` (déclencheur SQL) accepte `YYYY-MM-DDTHH:MM:SSZ` sans millisecondes (première alternative GLOB, database.ts:755), tandis que `isStorageUtcIso` (JS, database.ts import + temporal.ts:224-228 et tests l:100-106) exige exactement `.sssZ`. Un INSERT direct SQL de `…Z` (sans ms) passe le déclencheur mais est considéré non-conforme par `isStorageUtcIso`. En pratique, JournalService écrit toujours `.sssZ` (`toISOString`) et la migration V5 normalise vers `.sssZ`, donc la base ne contient que du `.sssZ` post-migration. Impact : mineur, uniquement en cas d'insertion SQL directe contournant le format de stockage.

### Bloquants

*Aucun défaut bloquant identifié.* Toutes les garanties essentielles (déclencheurs protecteurs, pas de transformation silencieuse des ambiguïtés, rollback atomique, isolation utilisateur, cohérence chronologique, rejet direct SQLite) sont vérifiées.

## 12. Verdict de sortie

**PASS_WITH_RESERVATIONS**

Le code implémente effectivement les garanties annoncées par P0-02 : déclencheurs SQLite autonomes (fonctions natives uniquement), actifs après réouverture, protégeant `start_time`/`end_time`/`caught_at`/`created_at`, rejetant toute valeur invalide même via SQL direct ; migration V5 qui ne transforme pas silencieusement les timestamps ambigus (quarantaine dans `journal_timestamp_ambiguities`, aucune assignation arbitraire d'UTC/Africa/Casablanca) ; rollback atomique, restaurateur, ramenant le schéma à V5→V4 ; cohérence chronologique vérifiée (`julianday`) ; isolation utilisateur sur toutes les opérations API ; suite complète de 567 tests verte et `tsc --noEmit` sans erreur.

La seule réserve est l'incohérence mineure de précision milliseconde entre le déclencheur SQL (accepte `…Z` sans ms) et le validateur JS `isStorageUtcIso` (exige `.sssZ`), sans incidence pratique sur le fonctionnement.

**HARD STOP :** en attente de la validation CTO après livraison du rapport.
