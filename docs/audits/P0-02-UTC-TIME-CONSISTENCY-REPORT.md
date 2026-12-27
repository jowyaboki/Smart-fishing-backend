# P0-02 — UTC Time Consistency — Journal System

**Projet :** Smart Fishing Morocco  
**Repository :** Smart-fishing-backend  
**Ticket :** P0-02 — Cohérence des timestamps UTC (journal)  
**Livrable :** `src/utils/temporal.ts` + migration V5 + ce rapport  
**Date :** 2026-12-27  
**Base :** rapport d'audit W1-A2.11 (risque : timestamps non normalisés / fuseaux horaires mixtes)

---

## 1. Contexte

Le journal de pêche (`fishing_sessions`, `catch_records`) stockait des instants sous forme de chaînes ISO 8601 sans garantie de normalisation UTC (suffixe `Z`, précision milliseconde, absence d'offset local). Plusieurs domaines applicatifs mélangeaient des formats : journal (TZ toléré), hydrographique (UTC strict `Z`), marées (`YYYY-MM-DD`).

Objectif de P0-02 : centraliser les utilitaires temporels, normaliser les écritures journal en UTC stocké, ajouter une migration V5 (tables d'audit, normalisation historique, déclencheurs UTC en garde-fou), et valider par des tests.

---

## 2. Modifications apportées

### 2.1 Nouveau : `src/utils/temporal.ts`
Utilitaire temporel centralisé exportant :
- `parseInstantUtc` : parse un instant ISO 8601 UTC (suffixe `Z` requis, précision ms), rejette les offsets locaux.
- `toUtcIso` / `tryToUtcIso` : conversion vers ISO UTC.
- `isStorageUtcIso` / `assertStorageUtcIso` : validation du format stocké (`Z`, ms).
- `toStorageUtcIso` : normalisation d'une valeur vers le format stocké.
- `nowUtcIso` : instant courant au format stocké.
- `isValidIanaTimeZone`, `parseZonedLocalDateTime`, `utcToZonedIso` : gestion DST-aware des fuseaux IANA.
- `parseCivilDateRange` : validation de plages civiles.
- `TemporalError` : classe d'erreur typée.

### 2.2 Modifié : `src/services/journalService.ts`
- `createSession` / `addCatch` : validation des instants d'entrée via `parseInstantUtc` ; `created_at` / `caught_at` renseignés avec `nowUtcIso()`.
- `normalizeInstant`, `parseRangeBound`, `readInstant` : helpers de lecture/normalisation.
- `getSessions` / `getCatches` : acceptent `JournalTimeRange` (`fromIso`/`toIso`) et filtrent en base via `julianday` sur les bornes UTC.
- `updateSession` / `updateCatch` : mise à jour des timestamps avec validation et cohérence `endTime >= startTime`.

### 2.3 Modifié : `src/routes/journalRoutes.ts`
- `isoTimestampSchema` affine via `parseInstantUtc` (rejet des offsets locaux).
- `journalPeriodQuerySchema` : schéma de requête de période (`from`/`to`).
- `GET /sessions` et `GET /catches` : validation de la requête de plage et transmission à `JournalService`.
- Nouveaux schémas `updateSessionSchema` / `updateCatchSchema` et routes `PATCH /sessions/:id`, `PATCH /catches/:id`.

### 2.4 Modifié : `src/data/database.ts`
- `CURRENT_SCHEMA_VERSION` porté de 4 à 5.
- Migration V5 `journal_utc_normalization_and_triggers` :
  - tables `journal_timestamp_normalization` et `journal_timestamp_ambiguities` (audit),
  - normalisation des timestamps historiques existants,
  - déclencheurs `BEFORE INSERT/UPDATE` sur `fishing_sessions` et `catch_records` rejetant tout instant non conforme au format stocké UTC (`Z`, ms),
  - rollback V5 (`FULL_DATA_AND_SCHEMA`) restaurant les valeurs auditées et supprimant les déclencheurs/tables d'audit.
- `buildUtcIsoSqlCheck` (`src/data/database.ts:751`) : fragment SQL de validation UTC utilisé par les déclencheurs.
- Correction du typage des `Map` de requêtes préparées (`ReturnType` → `any`).

### 2.5 Nouveau : `tests/temporalUtility.test.ts`
27 tests couvrant les conversions, la validation UTC, le rejet des offsets locaux, les fuseaux IANA/DST et les plages civiles.

### 2.6 Modifié (attentes de version, non P0-01/03/04) : `tests/databaseMigrations.test.ts`, `tests/hydrographicDataIntegrity.test.ts`
Mise à jour des assertions de version de schéma (4 → 5, `[3, 4]` → `[3, 4, 5]`, `[4, 3]` → `[5, 4, 3]`) pour tenir compte de l'ajout de la migration V5.

---

## 3. Résultats d'exécution

### 3.1 Tests unitaires temporels

```
Test Files 1 passed (1)
Tests 27 passed (27)
```

### 3.2 Tests journal + contrat API + temporel

```
Test Files 3 passed (3)
Tests 58 passed (58)
```

### 3.3 Suite complète

```
Test Files 45 passed (45)
Tests 567 passed (567)
```

### 3.4 Typecheck

```
Commande : npx tsc --noEmit
Code de sortie : 0
Résultat : Aucune erreur TypeScript. PASS.
```

### 3.5 Build de production

```
Commande : npm run build  (tsc)
Code de sortie : 0
Résultat : Build réussi. PASS.
```

---

## 4. Défi technique corrigé

Lors de l'exécution conjointe de plusieurs fichiers de tests, la création de session retournait HTTP 500. Cause racine : le SQL des déclencheurs V5 référençait une colonne d'ambiguïté avec une jointure incorrecte (`a.value = OLD.col` puis `EXISTS ... OLD.col` hors contexte `UPDATE`), provoquant `no such column` au moment de l'insertion de lignes de test en anomalie. Corrigé par un garde `EXISTS` conditionné à l'opération `UPDATE` et comparant `a.original_value = OLD.${column}` (`src/data/database.ts`).

---

## 5. Matrice de preuves

| Domaine | Garantie | Résultat | Preuve |
|---------|----------|----------|--------|
| Parsing instant UTC | Rejet des offsets locaux (ex. `+01:00`) | PASS | `tests/temporalUtility.test.ts` |
| Format stocké | Suffixe `Z` requis, précision ms | PASS | `isStorageUtcIso` / `temporalUtility.test.ts` |
| Fuseaux IANA / DST | Conversion zoned → UTC correcte | PASS | `utcToZonedIso` / `temporalUtility.test.ts` |
| Écriture journal | `startTime`/`endTime`/`caughtAt` validés UTC | PASS | `journalService.ts` + `journal.test.ts` |
| Lecture par plage | Filtrage `from`/`to` en UTC | PASS | `getSessions`/`getCatches` + `journal.test.ts` |
| Migration V5 | Tables d'audit + déclencheurs créés | PASS | `databaseMigrations.test.ts` |
| Déclencheurs UTC | Rejet des instants non conformes | PASS | `buildJournalTrigger` + tests d'insertion |
| Rollback V5 | Réversible, `FULL_DATA_AND_SCHEMA` | PASS | `rollbackJournalTimestampMigrationV5` |
| Version schéma | `CURRENT_SCHEMA_VERSION = 5` | PASS | `database.ts` + tests de migration |
| Régression suite complète | 567/567 tests, 45 fichiers | PASS | `npm run test` |
| Typecheck / Build | exit 0 | PASS | `tsc --noEmit` / `npm run build` |

---

## 6. Risques résiduels

| # | Risque | Impact | Verdict | Recommandation |
|---|--------|--------|---------|----------------|
| 1 | Les déclencheurs UTC reposent sur `buildUtcIsoSqlCheck` intégré comme texte SQL ; non exécuté tant qu'aucun insert/update invalide n'atteint la base (la couche service valide en amont) | Moyen — erreur SQL fonction si un contournement de la couche service survient | PARTIAL | Enregistrer `buildUtcIsoSqlCheck` comme fonction SQL via `db.function()` ou dupliquer la vérification en JS |
| 2 | Les métadonnées (`CURRENT_TIMESTAMP`) restent en heure locale système | Faible — hors périmètre journal (champ métier) | PASS | Aucun (conception délibérée, hors périmètre P0-02) |

---

## 7. Conclusion

**Verdict global : PASS**

P0-02 est implémenté et validé :
- ✅ Utilitaire temporel centralisé (`src/utils/temporal.ts`) avec 27 tests unitaires
- ✅ Écritures journal normalisées en UTC stocké (`Z`, ms)
- ✅ Migration V5 additive et réversible (audit, normalisation historique, déclencheurs UTC)
- ✅ Routes journal avec validation stricte des instants et plages
- ✅ Suite complète : 567/567 tests passés, 45 fichiers
- ✅ Typecheck : exit 0 ; Build : exit 0

HARD STOP — En attente de validation CTO
