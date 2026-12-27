# RAPPORT D'AUDIT P0-02-R2

**Projet :** Smart Fishing Morocco  
**Repository :** Smart-fishing-backend  
**Mission parente :** P0-02 — UTC Time Consistency  
**Prérequis :** rapport P0-02-R1  
**Mode :** AUDIT CIBLÉ + CORRECTIONS JUSTIFIÉES

---

## 1. Commit et branche examinés

| Élément | Valeur |
|---------|--------|
| Branche | `main` |
| Commit SHA de base | `704a7ae7d868f7482bc0fcc4201485fa2a7a1ed5` |
| Message du commit de base | `feat(db): implement schema v5 for UTC timestamp normalization` |
| Version schema cible | `CURRENT_SCHEMA_VERSION = 5` (`src/data/database.ts`) |

Les corrections ci-dessous sont apportées **au-dessus** de ce commit. Aucun commit n'est effectué (attente validation CTO).

---

## 2. Reproduction des défauts avant correction

Un script de reproduction (exécuté puis supprimé, aucun fichier résiduel) a mis en scène une base passée de V4 à V5 contenant :
- une session `fishing_sessions.start_time = '2026-12-18T14:00:00'` (sans fuseau) ;
- un catch `catch_records.caught_at = '2026-12-18T14:00:00'` (sans fuseau).

Après V5, les valeurs sont conservées et deux entrées sont créées dans `journal_timestamp_ambiguities`.

### Défaut A — Lignes historiques ambiguës

| Opération avant correction | Résultat | Attendu |
|----------------------------|----------|---------|
| UPDATE champ non temporel (`title`) sur session ambiguë | accepté | accepté |
| UPDATE `start_time` vers une valeur invalide (différente de l'existante) | **accepté** (bug) | **rejeté** |
| UPDATE `start_time` vers UTC-Z valide | accepté | accepté |
| Suppression de l'entrée `journal_timestamp_ambiguities` après correction explicite | **non effectuée** (bug) | **supprimée** |

Cause (database.ts avant correction) : la clause `ambiguityGuard` (`OR EXISTS (... journal_timestamp_ambiguities ... WHERE a.original_value = OLD.col)`) court-circuitait la validation dès qu'une entrée d'ambiguïté existait pour la ligne, autorisant toute modification du champ temporel — y compris vers une valeur invalide — et ne prévoyait aucune suppression de l'entrée quarantaine lors d'une correction explicite.

### Défaut B — Format UTC non strict

| Valeur injectée directement en SQL | Résultat avant correction | Attendu (R2) |
|------------------------------------|---------------------------|--------------|
| `2026-12-18T14:00:00Z` (sans ms) | **accepté** (bug) | rejeté |
| `2026-12-18T14:00:00.5Z` | rejeté | rejeté |
| `2026-12-18T14:00:00.000Z` | accepté | accepté |

Cause (database.ts avant correction) : `buildUtcIsoSqlCheck` acceptait deux variantes GLOB, dont une sans précision milliseconde (`…Z`), alors que `isStorageUtcIso` (JS, `src/utils/temporal.ts`) exige exactement `.sssZ`. Incohérence entre le garde SQL et le garde JavaScript.

---

## 3. Décision technique et justification

### Correction A — Champs temporels des lignes ambiguës

Modification de `buildJournalTrigger` (`src/data/database.ts:1282-1315`).

Nouvelle logique par colonne, pour chaque déclencheur :

**INSERT** (pas de `OLD`) :
```
WHEN NOT ( <nullableGuard> OR <buildUtcIsoSqlCheck(NEW.col)> )
THEN RAISE(ABORT, …)
```
Un nouvel enregistrement doit être UTC-Z strict (ou NULL si nullable). Aucune ambiguïté ne peut être créée par INSERT.

**UPDATE** :
```
WHEN NOT ( <nullableGuard> OR NEW.col = OLD.col OR <buildUtcIsoSqlCheck(NEW.col)> )
THEN RAISE(ABORT, …)
```
- `NEW.col = OLD.col` (valeur inchangée) : autorisé, même si la valeur existante est ambiguë (elle a déjà été quarantifiée lors de la migration). Cela permet les modifications de champs non temporels sur les lignes historiques ambiguës.
- `NEW.col != OLD.col` (champ temporel modifié) : la nouvelle valeur doit passer `buildUtcIsoSqlCheck` (UTC-Z strict ms). Une valeur invalide est rejetée, même sur une ligne déjà ambiguë.
- `nullableGuard` (`NEW.col IS NULL OR `) pour `end_time` uniquement (nullable).

Résolution de la quarantaine : après le `CASE`, une instruction `DELETE FROM journal_timestamp_ambiguities` supprime l'entrée pour `(table, row, field)` uniquement lorsque la nouvelle valeur est UTC-Z valide :
```
DELETE FROM journal_timestamp_ambiguities
WHERE table_name = ? AND row_id = NEW.id AND field = ?
  AND <buildUtcIsoSqlCheck(NEW.col)>;
```
Si la valeur reste ambiguë (inchangée), `buildUtcIsoSqlCheck` est faux et l'entrée est conservée. Si la correction est explicite et valide, l'entrée est retirée. Les garanties persistent après fermeture/réouverture (les données et les déclencheurs vivent dans `sqlite_master` de la base fichier).

Justification : respecte toutes les garanties obligatoires de la mission — aucune conversion arbitraire, aucun instant ambigu présenté comme UTC, modifications non temporelles autorisées, toute modification temporelle impose un UTC valide, résolution de l'audit après correction explicite, isolation utilisateur préservée (gérée par `JournalService`, inchangée), protections SQL non affaiblies pour les nouvelles lignes.

### Correction B — Format UTC strict

`buildUtcIsoSqlCheck` (`src/data/database.ts:751-759`) ne conserve plus que la variante avec précision milliseconde :

```sql
(
    typeof(expr) = 'text'
    AND expr GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'
    AND coalesce(strftime('%Y-%m-%dT%H:%M:%S', substr(expr, 1, 19)) = substr(expr, 1, 19), 0) = 1
)
```

Ceci est maintenant strictement équivalent à `isStorageUtcIso` (`src/utils/temporal.ts:224-228`) qui exige exactement `YYYY-MM-DDTHH:mm:ss.sssZ` via `STORAGE_UTC_REGEX` + `parseValidCalendarUtcIsoMs`.

Le déclencheur rejette désormais :
- `2026-12-18T14:00:00Z` (pas de ms)
- `2026-12-18T14:00:00+01:00` (offset, pas de Z)
- `2026-12-18T14:00:00.5Z` (ms incomplet)
- `2026-12-18T14:00:00.0000Z` (4 chiffres ms)
- dates/heures calendaires invalides (détectées par la normalisation `strftime` qui diffère de l'original)
- valeurs non textuelles

Aucune fonction SQLite personnalisée n'est utilisée (ni enregistrée), conformément à l'interdiction de la mission.

### Effet de bord maîtrisé

`buildUtcIsoSqlCheck` est partagé avec la validation de preuve des stations hydrographiques (`buildValidBenchmarkProofSqlCheck` → `verificationDateUtc`). Quatre fixtures de test utilisaient `verificationDateUtc: '2026-05-15T00:00:00Z'` (sans ms) comme valeur *valide*. Elles ont été mises à jour vers `'2026-05-15T00:00:00.000Z'` pour être conformes au nouveau standard strict. L'intention des tests (une preuve valide est acceptée) est préservée ; aucun test n'a été supprimé ni affaibli.

---

## 4. Fichiers modifiés

| Fichier | Modification |
|---------|--------------|
| `src/data/database.ts` | Correction A (`buildJournalTrigger` : `isUpdate`, `unchangedGuard`, `resolveAmbiguity` DELETE) et Correction B (`buildUtcIsoSqlCheck` strict ms) |
| `tests/databaseMigrations.test.ts` | + 9 tests de régression (nouveau describe `P0-02-R2`) |
| `tests/tideValidationEngine.test.ts` | 3 fixtures `verificationDateUtc` `…Z` → `…000Z` |
| `tests/hydrographicSuitabilityCharacterization.test.ts` | 1 fixture `verificationDateUtc` `…Z` → `…000Z` |

Aucun fichier créé/supprimé dans le code source (rapports d'audit à part). Aucun changement P0-03/P0-04, aucun changement Web/Android, aucun déploiement, aucun `// TODO`/`FIXME`, aucune suppression de données historiques, aucune conversion arbitraire des timestamps ambigus.

---

## 5. Tests ajoutés (`tests/databaseMigrations.test.ts`)

Nouveau bloc `describe('P0-02-R2: ambiguous historical rows & UTC strict guards')` (9 tests) :

1. conserve les valeurs historiques ambiguës et les enregistre dans `journal_timestamp_ambiguities` après V5 ;
2. autorise la mise à jour d'un champ non temporel sur une session historique ambiguë (valeur temporelle et entrée d'audit conservées) ;
3. autorise la mise à jour d'un champ non temporel sur un catch historique ambiguë ;
4. rejette la modification d'un timestamp ambigu vers une valeur invalide et conserve l'entrée d'audit ;
5. accepte la modification d'un timestamp ambigu vers un UTC-Z valide et résout (supprime) son entrée d'audit ;
6. rejette un INSERT direct SQLite sans précision milliseconde ;
7. rejette un UPDATE direct SQLite sans précision milliseconde ;
8. accepte un INSERT et un UPDATE direct SQLite avec précision milliseconde valide ;
9. préserve les gardes UTC et les entrées d'ambiguïté après fermeture/réouverture de la base.

L'isolation par utilisateur est couverte par les tests existants de `tests/journal.test.ts` (non modifiés).

---

## 6. État des données historiques

- Les timestamps ambigus (sans fuseau, invalides, non-textuels) existants avant V5 sont **conservés tels quels** après migration.
- Aucune valeur ambiguë n'est convertie arbitrairement en UTC ni en `Africa/Casablanca`.
- Chaque valeur ambiguë fait l'objet d'une entrée dans `journal_timestamp_ambiguities` (table, row, field, original_value, reason, detected_at).
- L'entrée est conservée tant que le champ temporel n'est pas corrigé explicitement vers un UTC-Z valide ; elle est alors supprimée par le déclencheur UPDATE.
- Les valeurs NULL des champs nullable (`end_time`) sont préservées.

---

## 7. Preuves que les déclencheurs restent efficaces

Vérification par exécution directe de SQL (contournant `JournalService`), sur base avec migrations V5 appliquées :

| Test SQL direct | Résultat |
|-----------------|----------|
| INSERT `start_time = '2026-12-18T14:00:00Z'` (pas de ms) | rejeté `SQLITE_CONSTRAINT_TRIGGER` |
| UPDATE `start_time = '2026-12-18T14:00:00Z'` | rejeté |
| INSERT `start_time = '2026-12-18T14:00:00.000Z'` | accepté |
| UPDATE `start_time = '2026-12-18T15:00:00.000Z'` | accepté |
| INSERT `start_time` naive | rejeté |
| UPDATE `start_time` naive sur ligne ambiguë (valeur différente) | rejeté |
| UPDATE champ non temporel sur ligne ambiguë | accepté |
| UPDATE `start_time` ambigu → UTC-Z valide | accepté + entrée d'audit supprimée |
| Persistance après close/réouverture (base fichier) | déclencheurs présents et opérants identiques |

---

## 8. Résultats des commandes

| Commande | Résultat |
|----------|----------|
| `npx tsc --noEmit` | succès (aucune erreur) |
| `npm run build` (`tsc`) | succès |
| `npx vitest run` (suite complète) | **576 tests passés / 45 fichiers** |
| `tests/temporalUtility.test.ts` | 27/27 |
| `tests/databaseMigrations.test.ts` | 26/26 (17 existants + 9 nouveaux R2) |
| `tests/journal.test.ts` | 16/16 |

*Note : la suite complète est passée de 567 à 576 tests (+9 régressions R2), tous verts.*

---

## 9. Matrice PASS / FAIL / PARTIAL / NOT VERIFIED

| Vérification | Verdict | Justification |
|--------------|---------|---------------|
| A — lignes ambiguës : valeurs conservées + quarantaine | PASS | reproduit et vérifié |
| A — modif champ non temporel sur ligne ambiguë autorisée | PASS | 2 tests (session + catch) |
| A — modif temporelle invalide rejetée | PASS | tests + SQL direct |
| A — modif temporelle vers UTC-Z valide acceptée | PASS | test + SQL direct |
| A — entrée d'audit conservée tant que non résolue | PASS | test de conservation |
| A — entrée d'audit supprimée après correction explicite | PASS | test de résolution + SQL direct |
| A — persistance après close/réouverture | PASS | test fichier DB |
| B — `buildUtcIsoSqlCheck` strict ms `YYYY-MM-DDTHH:mm:ss.sssZ` | PASS | code + `isStorageUtcIso` harmonisés |
| B — rejet `…Z` sans ms, offset, ms incomplet, 4 chiffres ms | PASS | SQL direct (4 cas) |
| B — rejet dates/heures invalides, non-textuels | PASS | SQL direct + GLOB + strftime |
| B — aucune fonction SQLite personnalisée | PASS | grep négatif |
| B — déclencheurs efficaces après réouverture | PASS | test fichier DB |
| Non-régression suite complète | PASS | 576/576 |
| tsc --noEmit / build | PASS | sans erreur |
| Isolation utilisateur | PASS | tests existants journal.test.ts inchangés, verts |

**Aucun FAIL, aucun NOT VERIFIED.**

---

## 10. Verdict de sortie

**PASS**

Les deux réserves de P0-02-R1 sont levées :
1. Les lignes historiques ambiguës sont conservées sans conversion arbitraire, les modifications de champs non temporels y sont autorisées, toute modification temporelle impose un UTC-Z valide, et l'entrée de quarantaine est supprimée uniquement après une correction explicite valide.
2. `buildUtcIsoSqlCheck` et `isStorageUtcIso` sont harmonisés sur le format canonique strict `YYYY-MM-DDTHH:mm:ss.sssZ` ; le déclencheur SQLite rejette tout format non conforme, y compris sans milliseconde.

La suite complète passe (576/576), `tsc --noEmit` et `npm run build` sont sans erreur.

**HARD STOP :** rapport livré, en attente de la validation CTO.
