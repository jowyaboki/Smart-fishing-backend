# RAPPORT D'AUDIT P0-02-R3

**Projet :** Smart Fishing Morocco  
**Repository :** Smart-fishing-backend  
**Mission parente :** P0-02 — UTC Time Consistency  
**Base de référence :** `704a7ae7d868f7482bc0fcc4201485fa2a7a1ed5`  
**État du workspace :** corrections P0-02-R2 présentes (commit `1945a8e`)  
**Mode :** AUDIT READ-ONLY (aucun défaut reproduit → aucune correction de code source requise)

---

## 1. SHA, branche et version

| Élément | Valeur |
|---------|--------|
| Branche | `main` |
| Commit HEAD (base + R2) | `1945a8e7af357f7c3e03b1cc8a5eb35811d224f3` |
| Message HEAD | `refactor(db): enforce millisecond precision for UTC ISO 8601 timestamps` |
| Commit de référence P0-02 | `704a7ae feat(db): implement schema v5 for UTC timestamp normalization` |
| Version SQLite | `3.49.2` (via `sqlite_version()`) |
| Version better-sqlite3 | `11.10.0` |

Working tree avant ce rapport : seul `tests/databaseMigrations.test.ts` modifié (ajout des tests de régression R3). Aucun fichier source corrigé (aucun défaut n'a été reproduit).

---

## 2. Fonctions examinées

| Fichier | Fonction / élément | Lignes |
|---------|-------------------|--------|
| `src/data/database.ts` | `buildUtcIsoSqlCheck` | 751-757 |
| `src/data/database.ts` | `buildJournalTrigger` (INSERT/UPDATE) | 1282-1316 |
| `src/data/database.ts` | `JOURNAL_TIMESTAMP_TARGETS` (champs protégés) | 1153-1159 |
| `src/utils/temporal.ts` | `isStorageUtcIso` | ~224-228 |
| `src/utils/temporal.ts` | `parseInstantUtc` | ~60-110 |
| `tests/databaseMigrations.test.ts` | nouveaux tests R3 (`P0-02-R3`) | ajouté |

`buildUtcIsoSqlCheck` actuel (après R2) :

```sql
(
    typeof(EXPR) = 'text'
    AND EXPR GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'
    AND coalesce(strftime('%Y-%m-%dT%H:%M:%S', substr(EXPR, 1, 19)) = substr(EXPR, 1, 19), 0) = 1
)
```

Le déclencheur UPDATE applique `NEW.col = OLD.col OR` (inchangé autorisé) puis `buildUtcIsoSqlCheck(NEW.col)`, suivi d'un `DELETE FROM journal_timestamp_ambiguities` quand la nouvelle valeur est UTC-Z valide.

---

## 3. Reproduction — défaut recherché : validation calendaire SQL

**Objectif :** confirmer que `buildUtcIsoSqlCheck` rejette les dates et heures calendaires invalides.

**Comportement notable de SQLite 3.49.2 :** `strftime` est **indulgent** — il *normalise* les dates invalides au lieu de les rejeter :

| Entrée `strftime` | Résultat SQLite |
|-------------------|-----------------|
| `2026-02-30T14:00:00` | `2026-03-02T14:00:00` (Feb 30 rollover) |
| `2026-04-31T14:00:00` | `2026-05-01T14:00:00` (Apr 31 rollover) |
| `2025-02-29T14:00:00` | `2025-03-01T14:00:00` (non-bissextile) |
| `2026-12-18T25:00:00` | `null` |

L'expression `coalesce(strftime(...) = substr(...), 0) = 1` compare le résultat normalisé à la **chaîne d'origine**. Comme ils diffèrent pour toute date invalide, le test vaut `false` → le déclencheur lève `ABORT`. Ainsi la normalisation indulgente de SQLite est **piégée** par le round-trip, et les dates invalides sont bien rejetées.

**Méthode :** base V5 en mémoire, INSERT et UPDATE directs SQLite (contournant `JournalService`), sur `fishing_sessions.start_time` et `catch_records.caught_at`.

---

## 4. Résultats SQL et JavaScript par cas de test

| # | Valeur testée | Statut attendu | `isStorageUtcIso` (JS) | `parseInstantUtc` (JS) | SQL INSERT | SQL UPDATE | Cohérent ? |
|---|---------------|----------------|------------------------|------------------------|------------|------------|------------|
| 1 | `2026-02-30T14:00:00.000Z` | INVALIDE | `false` | `null` | REJETÉ | REJETÉ | OUI |
| 2 | `2026-04-31T14:00:00.000Z` | INVALIDE | `false` | `null` | REJETÉ | REJETÉ | OUI |
| 3 | `2026-13-18T14:00:00.000Z` | INVALIDE | `false` | `null` | REJETÉ | REJETÉ | OUI |
| 4 | `2026-12-18T25:00:00.000Z` | INVALIDE | `false` | `null` | REJETÉ | REJETÉ | OUI |
| 5 | `2026-12-18T14:60:00.000Z` | INVALIDE | `false` | `null` | REJETÉ | REJETÉ | OUI |
| 6 | `2026-12-18T14:00:60.000Z` | INVALIDE | `false` | `null` | REJETÉ | REJETÉ | OUI |
| 7 | `2024-02-29T14:00:00.000Z` | VALIDE | `true` | `2024-02-29T14:00:00.000Z` | ACCEPTÉ | ACCEPTÉ | OUI |
| 8 | `2025-02-29T14:00:00.000Z` | INVALIDE | `false` | `null` | REJETÉ | REJETÉ | OUI |
| 9 | `2026-12-18T14:00:00.000Z` | VALIDE | `true` | `2026-12-18T14:00:00.000Z` | ACCEPTÉ | ACCEPTÉ | OUI |

**Aucune divergence SQL ↔ JavaScript.** Tous les messages de rejet sont `SQLITE_CONSTRAINT_TRIGGER` avec le libellé `…must be an ISO 8601 UTC instant with Z suffix and millisecond precision`.

Les valeurs originales `s1.start_time` et `c1.caught_at` restent inchangées après les UPDATE rejetés (pas de corruption partielle).

---

## 5. Garanties R2 préservées (vérifiées)

| Garantie R2 | Statut | Preuve |
|-------------|--------|--------|
| Champs non temporels modifiables sur ligne historique ambiguë | PASS | test R3 + tests R2 existants |
| Correction explicite UTC résout la quarantaine (`journal_timestamp_ambiguities`) | PASS | test R3 (`…000Z` supprime l'entrée) |
| Quarantaine conservée si valeur laissée ambiguë | PASS | `buildUtcIsoSqlCheck` faux sur valeur inchangée ⇒ `DELETE` ne s'applique pas |
| Rejet des formats sans ms / offset / ms incomplet | PASS | GLOB strict ms uniquement |
| Déclencheurs opérants après fermeture/réouverture | PASS | couverts par tests R2 + sqlite_master persistant |
| Rejet valeurs non-textuelles, NULL sur non-nullable | PASS | `typeof = 'text'` + garde `NOT NULL` |

---

## 6. Fichiers modifiés

| Fichier | Modification |
|---------|--------------|
| `tests/databaseMigrations.test.ts` | + bloc `describe('P0-02-R3: validation calendaire SQL des timestamps UTC')` (30 tests) : 7 cas invalides × (INSERT + UPDATE session + UPDATE catch) + 2 cas valides × (INSERT + UPDATE session + UPDATE catch) + 1 test de cohérence SQL/JS + 1 test champ non temporel + 1 test résolution quarantaine après réouverture |

**Aucun fichier source (`src/`) n'a été corrigé :** aucun défaut n'a été reproduit, `buildUtcIsoSqlCheck` est déjà conforme à l'exigence R3. Aucun `// TODO`, `FIXME`, aucune suppression de données, aucune conversion arbitraire.

---

## 7. Tests ajoutés (P0-02-R3)

Dans `tests/databaseMigrations.test.ts` :

- Pour chacune des 7 valeurs calendaires invalides : rejet en SQL direct sur `INSERT start_time`, `UPDATE start_time` (session), `UPDATE caught_at` (catch), avec vérification que la valeur originale est préservée après rejet.
- Pour chacune des 2 valeurs valides : acceptation en SQL direct sur INSERT et UPDATE session/catch, avec vérification de la valeur stockée.
- Test de cohérence : résultat SQL (accepté/rejeté) identique à `isStorageUtcIso(value)` pour les 9 cas.
- Test champ non temporel modifiable sur ligne avec timestamp valide.
- Test fermeture/réouverture : correction explicite UTC résout l'entrée `journal_timestamp_ambiguities` sur base fichier.

Total : 30 nouveaux tests.

---

## 8. Résultats complets des tests

| Commande | Résultat |
|----------|----------|
| `npx tsc --noEmit` | succès (aucune erreur) |
| `npm run build` (`tsc`) | succès |
| `npx vitest run` (suite complète) | **606 tests passés / 45 fichiers** |
| Avant R3 | 567 tests |
| Après R2 | 576 tests (+9) |
| Après R3 | 606 tests (+30) |

Aucun test supprimé ou affaibli. Les 567 tests initiaux et les 9 tests R2 restent verts.

---

## 9. Matrice PASS / FAIL / PARTIAL / NOT VERIFIED

| Vérification | Verdict | Justification |
|--------------|---------|---------------|
| SQL rejette `2026-02-30…000Z` | PASS | `SQLITE_CONSTRAINT_TRIGGER` |
| SQL rejette `2026-04-31…000Z` | PASS | `SQLITE_CONSTRAINT_TRIGGER` |
| SQL rejette `2026-13-18…000Z` | PASS | `SQLITE_CONSTRAINT_TRIGGER` |
| SQL rejette `2026-12-18T25:00…000Z` | PASS | `SQLITE_CONSTRAINT_TRIGGER` |
| SQL rejette `2026-12-18T14:60…000Z` | PASS | `SQLITE_CONSTRAINT_TRIGGER` |
| SQL rejette `2026-12-18T14:00:60…000Z` | PASS | `SQLITE_CONSTRAINT_TRIGGER` |
| SQL accepte `2024-02-29…000Z` (bissextile) | PASS | INSERT + UPDATE acceptés |
| SQL rejette `2025-02-29…000Z` (non-bissextile) | PASS | `SQLITE_CONSTRAINT_TRIGGER` |
| SQL accepte `2026-12-18T14:00:00.000Z` | PASS | INSERT + UPDATE acceptés |
| Cohérence SQL ↔ `isStorageUtcIso` | PASS | 9/9 identiques |
| Valeurs originales préservées après rejet | PASS | `s1`/`c1` inchangées |
| Garanties R2 intactes (quarantaine, non-temporel, réouverture) | PASS | tests R2 + R3 verts |
| Suite complète | PASS | 606/606 |
| `tsc --noEmit` / `npm run build` | PASS | sans erreur |

**Aucun FAIL, aucun PARTIAL, aucun NOT VERIFIED.**

---

## 10. Limites restantes

- La détection de l'invalidité calendaire repose sur le round-trip `strftime(normalisé) = chaîne_originale`. Cela fonctionne car SQLite 3.49.2 *normalise* (et ne retourne jamais inchangée) une date invalide. Si une future version de SQLite retournait une date invalide telle quelle, ce garde serait contourné — à surveiller lors d'une mise à jour de SQLite/better-sqlite3. Aucun contournement n'a été observé sur la version actuelle.
- Aucun `// TODO` ni `FIXME` n'a été introduit.

---

## 11. Verdict de sortie

**PASS**

`buildUtcIsoSqlCheck` rejette réellement toutes les dates et heures calendaires invalides (INSERT et UPDATE direct SQL, contournant `JournalService`), accepte les dates valides (y compris 29 février bissextile), et ses résultats sont parfaitement cohérents avec `isStorageUtcIso` / `parseInstantUtc`. Aucune correction de code source n'était nécessaire (aucune défaut reproduit). Trente tests de régression R3 verrouillent ce comportement.

**HARD STOP :** rapport livré, en attente de la validation CTO.
