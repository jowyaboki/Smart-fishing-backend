# MARINE-TIDES-01 — Audit scientifique et spécification de fiabilité des marées

**Ticket :** `MARINE-TIDES-01` (correctif documentaire `MARINE-TIDES-01-CORR`, Issue GitHub `#40`)  
**Dépôt :** `jowyaboki/Smart-fishing-backend`  
**Branche de base :** `main`  
**Baseline initiale :** `82209d91630735d88d2af67a24075c6403073364` | **Commit audité :** `c684b8cf54d0a24bf3f6fc0ddaec98e115bed399`  
**Nature du livrable :** Audit scientifique et spécification technique Backend (lecture seule sur le code applicatif ; aucune modification de code, de schéma SQLite, de constantes ou de configuration).  
**Statut de validation empirique du moteur :** `EMPIRICAL_VALIDATION_STATUS = 'NOT_VERIFIED'` | `isCalibrationEnabled = false`

---

## 1. Synthèse exécutive et contradiction critique identifiée

Le moteur de prédiction des marées actuellement en production dans `Smart-fishing-backend` repose sur deux implémentations purement algorithmiques sans aucune série temporelle marégraphique observée ni jeu officiel de constantes harmoniques multi-composantes :

1. `MoroccanHarmonicTideProvider` (`src/services/marine/tides/harmonicTideProvider.ts`) : **approximation périodique basée sur la période de $M_2$** (`12.4206 h`), sans synthèse harmonique de Fourier, adossée à 5 stations théoriques statiques (`MOROCCAN_TIDE_STATIONS` dans `src/services/marine/tides/moroccanTideStations.ts`).
2. `SimulatedTideProvider` (`src/services/marine/providers/simulatedTideProvider.ts`) : générateur heuristique de repli utilisé lorsque la distance Haversine au plus proche des 5 ports de référence dépasse `250 km`.

### Contradiction explicite dans `src/services/marineService.ts:34` *(fait établi dans le code)*

À la ligne 34 de `src/services/marineService.ts`, le commentaire de câblage du provider par défaut affirme :

```ts
// Calibrated Moroccan Harmonic Tide engine as default tide provider
private static tideProvider: ITidePredictionProvider = new MoroccanHarmonicTideProvider();
```

Cette affirmation **contredit frontalement l'état réel du code, des contrats de provenance et de la couche hydrographique** :

- `src/services/marine/tides/moroccanTideStations.ts:2-4,26-28,43-100` déclare explicitement `parameterOrigin: 'STATIC_THEORETICAL_REFERENCE'` et `isEmpiricallyCalibrated: false` pour les 5 stations, en précisant que les paramètres sont des approximations statiques non calibrées empiriquement.
- `src/services/marine/tides/harmonicTideProvider.ts:16-17,162-166` omet délibérément `confidenceScore`, expose `isEmpiricallyCalibrated: false`, et avertit que les calculs ne sont ni calibrés empiriquement ni vérifiés par marégraphe physique.
- `src/data/hydrographicRepository.ts:755-779` initialise les 5 mêmes stations avec `status: 'INACTIVE'`, `provenanceType: 'THEORETICAL_REFERENCE'`, `datumVerificationStatus: 'CONFIGURED'`, `isReferenceOffsetVerified: false`, `isSensorVerified: false` et `isEmpiricallyValidated: false`.
- `src/services/hydrographic/empiricalValidationService.ts:622,637` et `src/domain/hydrographicModels.ts:269` verrouillent `status = 'NOT_VERIFIED'` et `isCalibrationEnabled = false`.

**Conclusion immédiate :** Le moteur par défaut n'est **ni calibré** (aucun ajustement sur observations marégraphiques ni constantes hydrographiques certifiées), **ni un modèle harmonique multi-composantes** au sens océanographique du terme : il s'agit d'une **approximation périodique basée sur la période de $M_2$**, dont le commentaire de `src/services/marineService.ts:34` est trompeur et devra être rectifié dans un futur ticket dédié.

---

## 2. Cartographie bout-en-bout du moteur actuel (API -> Provider)

### 2.1 Chaîne d'appel HTTP publique (`GET /api/v1/marine/tides`) *(faits établis dans le code)*

```text
Client (Android / Web / API)
  │
  ▼ GET /api/v1/marine/tides?latitude=...&longitude=...&date=...
src/app.ts:191
  │ Monte marineRoutes sur '/api/v1/marine'
  ▼
src/routes/marineRoutes.ts:60-73
  ├─ 1. marineTidesRateLimiter (src/middlewares/rateLimiter.ts:135-137,212-222 : 60 req/min/IP)
  ├─ 2. validateQuery(tidesQuerySchema) (lines 27-36 : latitude [-90,90], longitude [-180,180],
  │     date optionnelle YYYY-MM-DD ou ISO 8601 UTC terminée par 'Z' via isValidCalendarUtcIso)
  └─ 3. MarineService.getTides(latitude, longitude, date)
        │
        ▼
src/services/marineService.ts:187-226
  ├─ 4. targetDate = dateStr ? new Date(dateStr) : new Date()
  ├─ 5. cacheKey = getTidesCacheKey(lat, lon, targetDate, this.tideProvider.providerId)
  │     (src/services/marine/cache/cacheKey.ts:21-38 -> `tides:<providerId>:<lat>:<lon>:<ISO>`)
  ├─ 6. Lecture BoundedMarineCache (max 500 entrées, clone structuré ; src/services/marine/cache/marineCache.ts)
  │     └─ Si hit : réécrit location & provenance.coordinates, retourne DTO
  ├─ 7. RequestDeduplicator.execute(cacheKey, ...) (src/services/marine/cache/requestDeduplicator.ts)
  │     └─ Re-vérifie le cache, puis appelle this.tideProvider.getTidePrediction(...)
  └─ 8. mapTidesToResponse(normalizedTides) (src/domain/marineModels.ts:344-354)
        ├─ TTL = 60s (SIMULATED_MS) si provenance.quality === 'simulated'
        └─ TTL = 12h (TIDES_MS) sinon
```

### 2.2 Routage interne du provider et repli géographique *(faits établis dans le code)*

```text
MoroccanHarmonicTideProvider.getTidePrediction(params)
  │ (src/services/marine/tides/harmonicTideProvider.ts:31-168)
  ├─ 1. Validation coordonnées isValidCoordinate(latitude, longitude) (lines 34-38)
  ├─ 2. findNearestTideStation(latitude, longitude)
  │     (src/services/marine/tides/moroccanTideStations.ts:130-150)
  │     └─ Haversine (R = 6371 km, arrondi à 0.1 km) sur 5 stations statiques
  ├─ 3. Si minDistance > 250 km (isWithinMoroccanWaters === false) :
  │     └─ Délégation intégrale -> SimulatedTideProvider.getTidePrediction(params) (lines 45-47)
  │        (quality='simulated', isSimulatedFallback=true, confidenceScore=0.3, TTL 60s)
  └─ 4. Si minDistance <= 250 km :
        ├─ Calcul d'éphéméride synodique à targetMidnightUtc (00:00:00Z)
        ├─ Modulation cosinusoïdale sur phase synodique entre neapRangeMeters et springRangeMeters
        ├─ Génération de 4 événements (Low/High alternés) espacés de 6.2103 h
        ├─ Détermination currentTide par interpolation linéaire + seuils plats aux bornes
        ├─ SolunarRating (phase lunaire calculée à 00:00Z, périodes majeures/mineures codées en dur)
        └─ Provenance : quality='astronomical_forecast', parameterOrigin='STATIC_THEORETICAL_REFERENCE',
           isEmpiricallyCalibrated=false, confidenceScore=undefined (omis)
```

### 2.3 Consommateurs secondaires dans le backend *(faits établis dans le code)*

1. **Moteur de validation hydrographique (`src/services/hydrographic/empiricalValidationService.ts:138,412,593`) :**
   - `EmpiricalValidationEngine` instancie directement `new MoroccanHarmonicTideProvider()`.
   - À la ligne 412, il interroge `getTidePrediction` pour chaque observation valide afin de calculer les résidus $e_i = \hat{y}_i - y_i$.
   - Aux lignes 587–612, il interroge `getTidePrediction` sur une grille temporelle indépendante (par défaut toutes les 10 minutes) pour détecter les extrema prédits et calculer les métriques de pics (`PeakValidationMetrics`).
   - Ce couplage implique que tout défaut géométrique ou de continuité de `MoroccanHarmonicTideProvider` (saut à minuit UTC, plateaux plats aux bornes, inversion `High`/`Low`) contamine directement la série prédictive servant à évaluer la précision du moteur.
2. **Moteur de scoring pêche (`src/domain/scoringEngine.ts:44-45,126-151`) :**
   - `POST /api/v1/fishing/score` (`src/routes/fishingRoutes.ts`) reçoit explicitement `tideType` (`'Rising' | 'High' | 'Falling' | 'Low'`) et `solunarRating` (`0..100`) fournis par le client.
   - `evaluateTide` pondère `tideType` à **20 %** du score final (`Rising=95`, `High=85`, `Falling=65`, `Low=45`, plus bonus/malus d'espèce `+15/-10` dans `evaluateSpecies` à 15 %).
   - Une inversion `High <-> Low` ou `Rising <-> Falling` dans `MoroccanHarmonicTideProvider` inverse donc directement le score halieutique calculé en aval.

---

## 3. Audit scientifique et algorithmique détaillé

### 3.1 Formules astronomiques, constante $M_2$ et limites du modèle mono-périodique

| Élément | Implémentation actuelle (`fichier:ligne`) | Analyse physique, mathématique et confrontation aux sources |
| :--- | :--- | :--- |
| **Époque de nouvelle lune** | `harmonicTideProvider.ts:51` : `2000-01-06T18:14:00Z` ; `simulatedTideProvider.ts:13` : `Date.UTC(2000, 0, 6, 18, 14, 0, 0)` | **Constante historique vérifiée** : le catalogue NASA GSFC (*Phases of the Moon: 1901 to 2000*) indique exactement `2000 Jan 6 18:14` UT pour la première nouvelle lune de 2000. **Limite d'implémentation** : une progression uniforme depuis cette origine ignore les perturbations orbitales solaires et lunaires qui font varier la durée réelle d'un mois synodique de `29.26` à `29.80` jours (NASA `phasecat.html`). |
| **Mois synodique moyen** | `harmonicTideProvider.ts:52` : `29.530588` jours ; `simulatedTideProvider.ts:14` : `29.53058770576` jours | **Constante théorique vérifiée** : NASA GSFC (`phasecat.html` / `phases2001.html`, basé sur Meeus, 1998) donne explicitement `29.530588 days (= 29d 12h 44m 03s)` pour l'an 2000. **Écart mineur d'implémentation** : deux constantes légèrement différentes coexistent dans les deux providers. |
| **Échantillonnage de phase à 00:00 UTC** | `harmonicTideProvider.ts:53-55` : `normalizedPhase` calculé uniquement sur `targetMidnightUtc` (`${isoDate}T00:00:00Z`) | **Défaut d'implémentation** : l'amplitude vives-eaux/mortes-eaux et la phase lunaire solunaire demeurent figées pendant toute la journée UTC au lieu d'évoluer continûment avec `targetDate.getTime()`. Sur 24 h, le cycle synodique moyen avance de $1 / 29.530588 \approx 0.03386$ cycle ($\approx 12.19^\circ$), créant une marche discrète à `00:00:00Z`. |
| **Absence de synthèse harmonique multi-composantes** | `harmonicTideProvider.ts:57-66` | **Écart architectural majeur** : contrairement au nom `MoroccanHarmonicTideProvider`, le code **n'effectue aucune synthèse harmonique** $h = H_0 + \sum f H \cos[at + (V_0 + u) - K]$ (NOAA `about_harmonic_constituents.html`, `NOS CO-OPS 3`). Il s'agit d'une **approximation périodique basée sur la période de $M_2$**, qui ignore : (1) la superposition des composantes semi-diurnes ($S_2, N_2, K_2$), (2) les composantes diurnes ($K_1, O_1, P_1, Q_1$) responsables de l'inégalité diurne, (3) les composantes de petits fonds ($M_4, MS_4$, asymétrie flot/jusant, `NOS CO-OPS 3` pp. 2, 11, 58–60), (4) les facteurs nodaux $(f, u)$ sur 18,6 ans (`NOS CO-OPS 3` Fig. 2.18, pp. 41–42), et (5) les effets météorologiques/barométriques. |
| **Période semi-diurne fixe** | `harmonicTideProvider.ts:58-59` : `12.4206 h` (demi-période `6.2103 h`) | **Constante théorique vérifiée** : `NOS CO-OPS 3` (Sec. 3.1, p. 83 ; Table A.2, p. 339) confirme exactement `12.4206 hours` pour la période de $M_2$ (vitesse angulaire $28.9841042^\circ/\text{h}$, fréquence $1.9323\text{ cpd}$). **Limite d'implémentation** : fixer un espacement constant de `6.2103 h` entre toutes les pleines et basses mers ignore le décalage périodique produit par la superposition $M_2 + S_2$ et les autres composantes (variation des intervalles de marée autour de la période moyenne de $M_2$). |
| **Modulation vives-eaux / mortes-eaux** | `harmonicTideProvider.ts:63-65` : `springNeapFactor = (1 + Math.cos(normalizedPhase * 4 * Math.PI)) / 2` | **Modèle heuristique non vérifié** : la formule force le maximum exact de vives-eaux à `normalizedPhase = 0` (nouvelle lune) et `0.5` (pleine lune), ce qui suppose un **âge de la marée nul**. Or `NOS CO-OPS 3` (Sec. 2.1.3, pp. 47–48) rappelle que l'amplitude de vives-eaux/mortes-eaux dépend des amplitudes et différences d'époque entre $M_2$ et $S_2$ (Doodson & Warburg, 1941 ; Zetler, 1959) et présente en général un décalage de phase (*age of the tide* / *age of phase inequality*). *(Hypothèse océanographique non vérifiée dans cet audit : un retard typique de l'ordre de 1 à 2,5 jours est fréquemment évoqué pour l'Atlantique Nord-Est, mais aucune valeur chiffrée pour les côtes marocaines n'a été vérifiée dans une source primaire consultée ; cet élément reste classé `NOT VERIFIED` et devra être mesuré empiriquement sur marégraphes.)* |

### 3.2 Décalage lunaire, intervalles lunaires et anomalie critique d'inversion de phase (`t0`)

Les lignes 70 à 86 de `src/services/marine/tides/harmonicTideProvider.ts` exécutent la logique suivante :

```ts
const daysSinceEpoch = Math.floor((targetMidnightUtc - knownNewMoonMs) / (86400 * 1000));
const dailyLunarLagHours = (daysSinceEpoch * 0.84) % semiDiurnalPeriodHours;
const firstHighWaterHours = (station.lunitidalIntervalHours + dailyLunarLagHours) % semiDiurnalPeriodHours;

let t0 = firstHighWaterHours - halfPeriodHours;
while (t0 < 0) t0 += halfPeriodHours;
t0 = t0 % halfPeriodHours;

let currentEventHour = t0;
let currentType: TideType = 'Low';
```

Trois défauts mathématiques et algorithmiques sont démontrés dans ce bloc :

1. **Bug critique d'inversion Pleine Mer / Basse Mer (`180°` de déphasage sur ~50 % des jours) :** *(conséquence démontrée du code)*
   - Lorsque `firstHighWaterHours >= halfPeriodHours` (soit $\in [6.2103, 12.4206)\text{ h}$), `t0 = firstHighWaterHours - 6.2103` est positif et représente correctement l'heure de la Basse Mer précédente : `currentType = 'Low'` en `t0` place ensuite la Pleine Mer à `t0 + 6.2103 = firstHighWaterHours`.
   - **Lorsque `firstHighWaterHours < halfPeriodHours` (soit $\in [0, 6.2103)\text{ h}$, environ 50 % des jours)**, `firstHighWaterHours - halfPeriodHours` est négatif ; la boucle `while (t0 < 0) t0 += halfPeriodHours` ramène donc **`t0` exactement à `firstHighWaterHours`**. Comme la ligne 83 force inconditionnellement `currentType = 'Low'`, **le code étiquette l'heure exacte calculée pour la première Pleine Mer (`firstHighWaterHours`) comme une Basse Mer (`'Low'`)**, inversant `High` et `Low` sur toute la journée (déphasage de `6.2103 h`, soit `180°` du cycle `12.4206 h`).
   - **Reproduction directe sur le provider pour `casablanca-port` (`33.6, -7.6`) autour du `2026-11-07T00:00:00Z` :**
     Il convient de distinguer rigoureusement les **événements générés sur deux fenêtres journalières distinctes (`tideEvents`)** et l'**état instantané (`currentTide`)** évalué à 1 milliseconde d'intervalle :
     - **A. Comparaison des `tideEvents` générés pour deux requêtes calendaires consécutives :**
       - Requête `2026-11-06T23:59:59.999Z` (`daysSinceEpoch = 9800`, `dailyLunarLagHours = 9.5628 h`, `firstHighWaterHours = 11.6628 h >= 6.2103 h`, `t0 = 5.4525 h`, `springNeapFactor = 0.452494`, `currentAmplitude = 1.2751 m`) $\implies$ `High = 3.38 m`, `Low = 0.82 m` ; le 4e événement généré (`tideEvents[3]`, qui déborde après minuit UTC) est **`2026-11-07T00:05:00.240Z` (`type: 'High'`, `heightMeters: 3.38`)**.
       - Requête `2026-11-07T00:00:00.000Z` (`daysSinceEpoch = 9801`, `dailyLunarLagHours = 10.4028 h`, `firstHighWaterHours = 0.0822 h < 6.2103 h`, `t0 = 0.0822 h` forcé `'Low'`, `springNeapFactor = 0.662202`, `currentAmplitude = 1.4953 m`) $\implies$ `High = 3.60 m`, `Low = 0.60 m` ; le 1er événement généré (`tideEvents[0]`) est **`2026-11-07T00:04:55.920Z` (`type: 'Low'`, `heightMeters: 0.60`)**.
       - Ces deux `tideEvents` sont **deux événements discrets issus de deux journées UTC consécutives** (`J` débordant sur `J+1` vs `J+1`), distants de **`4,32 secondes`** mais de **polarités opposées (`High` vs `Low`)**, avec un écart total de **`-2,78 m`** (`0.60 m - 3.38 m`).
       - **Décomposition causale contrôlée de l'écart de `-2,78 m` :**
         1. *Effet isolé de l'inversion `High -> Low` (à amplitude maintenue constante sur celle du 6 nov., `currentAmplitude = 1.2751 m`) :* `Low (6 nov.) - High (6 nov.) = 0.82 m - 3.38 m =` **`-2,56 m`** (`92,1 %` de l'écart total).
         2. *Effet isolé de l'évolution journalière d'amplitude (`springNeapFactor` passant de `0.452494` à `0.662202`, à polarité maintenue constante) :* `High (7 nov.) - High (6 nov.) = 3.60 m - 3.38 m = +0,22 m` et `Low (7 nov.) - Low (6 nov.) = 0.60 m - 0.82 m =` **`-0,22 m`** (`7,9 %` de l'écart total).
         3. *Identité additive :* `-2.78 m = -2.56 m` (inversion `High -> Low`) `+ (-0.22 m)` (hausse de l'amplitude entre le 6 et le 7 nov.). L'écart de `2,78 m` ne doit donc pas être attribué globalement au facteur vives-eaux.
     - **B. Discontinuité de l'état instantané `currentTide` à la frontière de minuit UTC (`1 ms` d'écart) :**
       - À `2026-11-06T23:59:59.999Z`, l'exécution du code retourne `currentTide = { type: 'Rising', heightMeters: 3.35 }` (interpolation linéaire vers `tideEvents[3]` = `High 3.38 m`, soit `0,03 m` sous le sommet du 6 nov.).
       - À `2026-11-07T00:00:00.000Z` (`1 ms` plus tard), l'exécution du code retourne `currentTide = { type: 'Falling', heightMeters: 0.60 }` (clamping plat sur `tideEvents[0]` = `Low 0.60 m` du 7 nov.), puis à `2026-11-07T00:05:00.000Z`, `currentTide = { type: 'Rising', heightMeters: 0.60 }`.
       - La série instantanée `currentTide(t)` subit donc à `00:00:00.000Z` une **discontinuité réelle de `-2,75 m` et un renversement instantané `Rising -> Falling` en `1 ms`** (résultant de l'inversion `High -> Low` de `-2,56 m`, de la variation d'amplitude de `-0,22 m` et du passage d'une valeur interpolée `0,03 m` sous la pleine mer au plateau figé sur la basse mer), et l'inversion `High <-> Low` persiste sur toute la séquence `2026-11-07` $\to$ `2026-11-14` jusqu'au repassage de `firstHighWaterHours` au-dessus de `6.2103 h` le `2026-11-15` (`6.8022 h`).

2. **Dérive systématique de `0.84 h/j` et effet exact de `Math.floor` avec l'époque `18:14:00Z` :** *(conséquence démontrée du code)*
   - Avec la période `12.4206 h` utilisée dans le code (`2 * 12.4206 - 24 = 0.8412 h/j`, ou `0.8412024 h/j` pour $M_2$ à `12.4206012 h`), la constante tronquée `0.84` introduit une erreur systématique de **`-0.0012 h/jour`**, soit environ **`4,4 heures` de dérive cumulée par décennie** (`11,76 heures` cumulées après `daysSinceEpoch = 9800` le `2026-11-06`, correspondant modulo `12.4206 h` à un déphasage résiduel de `~0.66 h`, soit `~40 min` à cette date précise tout en dérivant continuellement à travers tout le cycle).
   - Par ailleurs, `knownNewMoonMs` étant fixé à `2000-01-06T18:14:00Z` et `targetMidnightUtc` étant toujours `00:00:00Z`, le quotient `(targetMidnightUtc - knownNewMoonMs) / 86400000` vaut pour chaque date UTC **`k + 0.240278` jour** (car le reste fractionnaire constant vaut `(24h - 18h14m) / 24h = 5h46m / 24h ≈ 0.240278 j`, ex. `9800.240278` le `2026-11-06` et `9801.240278` le `2026-11-07`). L'appel `Math.floor(...)` produit donc deux effets distincts :
     - *(a) Décalage initial constant :* la suppression systématique du reste fixe de `0.240278 j` (`5 h 46 min`) décale uniformément le calcul d'environ `0.240278 × 0.84 = 0.2018 h` ($\approx 12,1\text{ min}$) par rapport à la formule continue utilisant l'époque réelle `18:14:00Z`.
     - *(b) Quantification journalière discrète :* `dailyLunarLagHours` progresse par **sauts discrets de `+0.84 h` à `00:00:00Z`** au lieu de varier continûment avec `targetDate` (ce qui explique le décalage de `4,32 s` entre `2026-11-07T00:05:00.240Z` et `2026-11-07T00:04:55.920Z` : `0.84 h - (12.4206 h - 12 h) = 0.84 - 0.8412 = -0.0012 h = -4.32 s`).

3. **Absence de référence méridienne et de définition physique de l'intervalle lunaire :** *(fait établi dans le code)*
   - `station.lunitidalIntervalHours` (`moroccanTideStations.ts:23-24`) est défini comme « high water lunitidal interval in decimal hours », mais `harmonicTideProvider.ts:70-72` l'additionne directement à un décalage calculé depuis l'époque de nouvelle lune à Greenwich (`18:14:00Z`) sans prise en compte du **méridien local** (la longitude variant de `-5.50°` à Tanger-Med jusqu'à `-15.93°` à Dakhla, soit de `+22 min` à `+64 min` d'écart solaire moyen avec Greenwich) ni de l'instant réel du passage de la Lune au méridien local.

### 3.3 Génération des événements, bornes de hauteur et interpolations

- **Plancher artificiel à `0.2 m` (`harmonicTideProvider.ts:90`) :** `Math.max(0.2, ...)` empêche toute hauteur de basse mer inférieure à `0.20 m`. Bien que les 5 stations statiques actuelles produisent en vives-eaux des minima théoriques compris entre `0.25 m` (Casablanca) et `0.425 m` (Tanger-Med), ce plancher tronquerait artificiellement toute basse mer négative ou décote barométrique alors même que `MOROCCAN_WATER_LEVEL_BOUNDS.MIN_METERS` dans `hydrographicModels.ts:278` prévoit jusqu'à `-2.0 m`.
- **Nombre fixe de 4 événements et débordement sur `J+1` (`lines 85-101`) :** Le moteur génère exactement 4 extrema espacés de `6.2103 h`, couvrant `18.6309 h` à partir de `t0`. Dès que `t0 > 5.3691 h`, le 4e événement déborde sur **le lendemain UTC (`J+1`)** (vérifié le `2026-11-06` : `tideEvents[3]` = `2026-11-07T00:05:00.240Z`). Inversement, un jour calendaire réel pouvant comporter 3 ou 5 extrema selon la période semi-diurne, un tableau fixe de 4 événements ne reflète pas toujours le calendrier civil.
- **Interpolation linéaire de la hauteur d'eau (`lines 126-135`) :**
  Entre deux extrema consécutifs $(t_1, h_1)$ et $(t_2, h_2)$, la hauteur est interpolée linéairement : $L(u) = u$ avec $u = \frac{t - t_1}{t_2 - t_1} \in [0, 1]$. Pour une onde semi-diurne sinusoïdale idéale $C(u) = \frac{1 - \cos(\pi u)}{2}$, l'écart normalisé $f(u) = u - \frac{1 - \cos(\pi u)}{2}$ atteint son maximum analytique exact là où $f'(u) = 1 - \frac{\pi}{2}\sin(\pi u) = 0$, soit en :
  $$u_1 = \frac{\arcsin(2/\pi)}{\pi} \approx 0.219668 \quad \text{et} \quad u_2 = 1 - u_1 \approx 0.780332$$
  La valeur maximale absolue de cet écart vaut :
  $$\max_{u \in [0, 1]} \left| u - \frac{1 - \cos(\pi u)}{2} \right| = 0.105257 \quad (\mathbf{10{,}53\,\%\text{ du marnage}})$$
  Sur le marnage de vives-eaux déclaré pour `casablanca-port` (`springRangeMeters = 3.70 m`), cette approximation linéaire produit donc une **erreur purement géométrique pouvant atteindre $\pm 0{,}3895\text{ m}$ ($\approx \pm 0{,}39\text{ m}$)**, indépendamment de toute calibration des constantes de port, tout en créant une dérivée discontinue aux extrema (pointes triangulaires au lieu d'étales arrondies ; `NOS CO-OPS 3`, Sec. 9.3.1, p. 299 rappelle d'ailleurs l'usage de schémas cosinusoïdaux entre extrema).
- **Blocage plat (*clamping*) aux extrémités de journée (`lines 115-124`) :**
  - Pour tout `targetDate` antérieur à `eventsRaw[0].timeMs` (ex. `00:00Z`–`05:27Z` le `2026-11-06`), `currentHeightMeters` est figé à `eventsRaw[0].height`.
  - Pour tout `targetDate` postérieur à `eventsRaw[3].timeMs` (ex. `18:42Z`–`23:59Z` le `2026-11-07`), `currentHeightMeters` est figé à `eventsRaw[3].height`.
  - **Impact sur la validation empirique :** lorsque `EmpiricalValidationEngine` échantillonne `getTidePrediction` toutes les 10 minutes (`empiricalValidationService.ts:587-612`), ces segments constants de plusieurs heures puis les sauts verticaux à `00:00Z` déclenchent la logique de détection de plateaux de `detectLocalExtrema` (`validationStatistics.ts:241-265`), faussant l'identification des extrema prédits et les métriques de timing.

### 3.4 Module solunaire (`calculateSolunar`) *(faits établis dans le code)*

Dans `harmonicTideProvider.ts:170-211` (et de façon identique pour les plages horaires dans `simulatedTideProvider.ts:120-163`) :
- L'illumination lunaire (`((1 - cos(phaseRatio * 2 * PI)) / 2) * 100`) et l'étiquette de phase dérivent uniquement du mois synodique moyen évalué à `00:00:00Z` (pour `MoroccanHarmonicTideProvider`) ou à `targetDate` (pour `SimulatedTideProvider`).
- Les fenêtres **`majorPeriods` (`['06:15 - 08:15', '18:45 - 20:45']`) et `minorPeriods` (`['00:30 - 01:30', '12:30 - 13:30']`) sont strictement codées en dur**, totalement indépendantes de la date et des coordonnées géographiques. Elles n'ont donc aucun fondement astronomique (les transits, levers et couchers lunaires réels avancent d'environ 50 minutes par jour et varient avec la latitude et la longitude).

---

## 4. Audit des paramètres des stations, limites géographiques et fallback simulé

### 4.1 Inventaire et incohérences des 5 stations (`moroccanTideStations.ts`)

| Station ID | Région déclarée | Coordonnées | `meanLevelMeters` | `meanAmplitudeMeters` *(non utilisé)* | `springRangeMeters` | `neapRangeMeters` | `lunitidalIntervalHours` |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `tanger-med` | `Mediterranean` | `35.89, -5.50` | `1.10` | `0.50` | `1.35` | `0.70` | `1.25` |
| `casablanca-port` | `Atlantic Central` | `33.60, -7.60` | `2.10` | `1.40` | `3.70` | `1.60` | `2.10` |
| `essaouira-bay` | `Atlantic Central` | `31.51, -9.77` | `2.00` | `1.30` | `3.40` | `1.50` | `2.30` |
| `agadir-port` | `Atlantic South` | `30.42, -9.62` | `1.95` | `1.20` | `3.20` | `1.40` | `2.45` |
| `dakhla-bay` | `Sahara` | `23.72, -15.93` | `1.70` | `1.00` | `2.70` | `1.20` | `2.80` |

Observations critiques vérifiées dans le code :
1. **Champ mort `meanAmplitudeMeters` :** Déclaré sur `MoroccanTideStation` (`moroccanTideStations.ts:18`), il n'est **jamais lu** par `harmonicTideProvider.ts`, qui calcule `currentAmplitude = currentRangeMeters / 2` entre `neapRangeMeters` et `springRangeMeters`. De plus, `2 * meanAmplitudeMeters` diffère de `(springRangeMeters + neapRangeMeters) / 2` sur toutes les stations (ex. Tanger : `1.00` vs `1.025` ; Casablanca : `2.80` vs `2.65` ; Dakhla : `2.00` vs `1.95`).
2. **Progression artificielle des valeurs `lunitidalIntervalHours` et hypothèse non vérifiée sur Dakhla vs Casablanca :**
   - *Fait établi dans le code :* Les 5 valeurs `lunitidalIntervalHours` augmentent monotonement du nord vers le sud (`1.25 -> 2.10 -> 2.30 -> 2.45 -> 2.80`), sans aucune source hydrographique associée (`STATIC_THEORETICAL_REFERENCE`) ni distinction entre intervalle moyen de haute mer (*MHWI*) et fuseau/méridien de référence.
   - *Hypothèse océanographique externe non vérifiée directement (`NOT VERIFIED`) :* Des résumés secondaires attribués aux fiches nautiques de l'Agence Nationale des Ports (ANP) suggèrent que le port de Dakhla serait rattaché à Casablanca avec une avance horaire d'environ `1 h 35` et un marnage usuel de `0,25 m` à `2,50 m` (jusqu'à `3 m`). **Toutefois, lors de la vérification directe dans le cadre de cet audit, les pages `anp.org.ma` et `maree.shom.fr` se sont révélées être des applications JavaScript client (*SPA*) ne livrant aucune donnée marégraphique exploitable en HTML brut.** Cette avance de `1 h 35` et ces marnages ne peuvent donc pas être présentés comme vérifiés à la source ; l'ensemble des constantes des 5 stations (`MOROCCAN_TIDE_STATIONS`) demeure **`NOT VERIFIED`** jusqu'à confrontation avec des tables officielles ANP/SHOM/SHOMAR ou des séries marégraphiques réelles.
3. **Absence de datum vertical typé sur `MoroccanTideStation` :** Le commentaire (`line 15`) mentionne « relative to reference datum » sans préciser s'il s'agit de `ZH` (Zéro Hydrographique), `LAT`, `CD` ou `MSL`. C'est uniquement lors du seed dans `hydrographicRepository.ts:761` que `'ZH'` est affecté avec `datumVerificationStatus: 'CONFIGURED'`.

### 4.2 Limites géographiques (`250 km` vs `isMoroccanCoastalRegion`) et zones aveugles

La sélection géographique (`moroccanTideStations.ts:130-149`) calcule la distance Haversine ($R = 6371\text{ km}$, arrondi à `0.1 km`) vers les 5 stations et bascule vers `SimulatedTideProvider` dès que `minDistance > 250 km`. Or, dans `src/domain/marineModels.ts:267-273`, l'enveloppe côtière `isMoroccanCoastalRegion` couvre `latitude ∈ [20.0, 36.5]`, `longitude ∈ [-18.0, -1.0]`.

Calculs Haversine exacts exécutés sur la fonction `calculateDistanceKm` réelle pour des localités côtières marocaines représentatives :

| Localité côtière marocaine | Coordonnées | Station la plus proche | Distance exacte | Couvert (`<= 250 km`) ? | Observations physiques et de couverture |
| :--- | :---: | :--- | :---: | :---: | :--- |
| **Saïdia (Méditerranée Est)** | `35.09, -2.23` | `tanger-med` | **`309.1 km`** | **Non (Simulated)** | Littoral méditerranéen oriental basculé sur le fallback simulé générique. |
| **Nador / Beni Enzar (Méditerranée)** | `35.27, -2.93` | `tanger-med` | `242.4 km` | Oui | Rattaché au régime du détroit de Gibraltar (`tanger-med`, `1.35 m` vives-eaux déclarées). |
| **Al Hoceïma (Méditerranée)** | `35.25, -3.93` | `tanger-med` | `158.8 km` | Oui | Même rattachement au détroit de Gibraltar faute de station méditerranéenne dédiée. |
| **Rabat (Atlantique Nord)** | `34.03, -6.84` | `casablanca-port` | `84.9 km` | Oui | Aucune station n'existe pour `'Atlantic North'` malgré la présence de cette valeur dans le type `region`. |
| **Sidi Ifni (Atlantique Sud)** | `29.38, -10.17` | `agadir-port` | `127.2 km` | Oui | Littoral sud rattaché à Agadir. |
| **Tan-Tan Plage / El Ouatia** | `28.50, -11.33` | `agadir-port` | **`270.2 km`** | **Non (Simulated)** | Angle mort côtier marocain. |
| **Tarfaya** | `27.94, -12.92` | `agadir-port` | **`422.7 km`** | **Non (Simulated)** | Angle mort majeur (~660 km de façade entre Agadir et Dakhla non couverts). |
| **Laâyoune / El Marsa** | `27.10, -13.42` | `dakhla-bay` | **`452.5 km`** | **Non (Simulated)** | Port majeur du littoral saharien renvoyé vers `SimulatedTideProvider`. |
| **Boujdour** | `26.13, -14.49` | `dakhla-bay` | **`304.8 km`** | **Non (Simulated)** | Angle mort côtier marocain. |
| **Lagouira / Cap Blanc** | `20.83, -17.09` | `dakhla-bay` | **`342.8 km`** | **Non (Simulated)** | Extrême sud de `isMoroccanCoastalRegion` renvoyé vers `SimulatedTideProvider`. |

### 4.3 Comportement du fallback simulé (`SimulatedTideProvider`) et cache (`MarineService`) *(faits établis dans le code)*

- **`SimulatedTideProvider` (`src/services/marine/providers/simulatedTideProvider.ts`) :**
  - `baseHour = Math.abs(Math.sin(day)) * 4 + 1` (`line 52`) : dépend **uniquement du quantième du mois (`1..31`)**. Un même jour du mois produit exactement les mêmes heures de marée et les mêmes hauteurs fixes (`0.65 m`, `2.85 m`, `0.72 m`, `2.90 m`) en toute année et en tout lieu.
  - `currentTide` (`lines 81-91`) dépend exclusivement de `targetDate.getUTCHours()` selon 4 plages horaires statiques (`4..8 Rising 2.1`, `9..12 High 2.8`, `13..17 Falling 1.5`, sinon `Low 0.7`), totalement **décorrélé** des `tideEvents` du jour.
  - `confidenceScore: 0.3` (`line 112`) est arbitraire (aucune validation statistique), même si `provenance.quality === 'simulated'` et `isSimulatedFallback === true` assurent la transparence contractuelle et limitent le TTL cache à `60 s`.
- **Comportement du cache `MarineService.getTides` (`src/services/marineService.ts:187-226`) :**
  - La clé `tides:<providerId>:<lat>:<lon>:<ISO>` (`cacheKey.ts:37`) utilise les coordonnées et l'horodatage exacts à la milliseconde près (évite les collisions d'arrondi, mais limite la réutilisation entre requêtes voisines à 500 entrées LRU).

---

## 5. Matrice de provenance scientifique et classification de vérification

Règle stricte appliquée dans ce tableau :
1. Aucune constante n'est classée `VERIFIED` sur la seule foi de sa réputation générale : chaque statut `VERIFIED` ou `PARTIALLY VERIFIED` est justifié par une source externe **effectivement ouverte et lue** (détaillée en Section 8).
2. La **validité théorique d'une constante** est explicitement séparée de la **validité de son implémentation dans le code**.
3. Tout élément insuffisamment sourcé ou dont la source primaire s'est révélée techniquement inaccessible/illisible reste classé **`NOT VERIFIED`**.

| Élément audité | Valeur / Formule dans le code | Sources effectivement consultées | Classification | Justification (constante théorique vs implémentation) |
| :--- | :--- | :--- | :---: | :--- |
| **Mois synodique moyen** | `29.530588 j` (`harmonicTideProvider.ts:52`) / `29.53058770576 j` (`simulatedTideProvider.ts:14`) | NASA GSFC (`phasecat.html`, `phases2001.html`, d'après Meeus 1998) | **`VERIFIED`** *(constante)* / **`PARTIALLY VERIFIED`** *(usage)* | La constante `29.530588 j` est exactement confirmée par NASA GSFC pour J2000. Toutefois, le code ignore les variations réelles (`29.26–29.80 j` selon NASA), fige la phase à `00:00:00Z` et utilise deux flottants distincts entre providers. |
| **Époque Nouvelle Lune** | `2000-01-06T18:14:00Z` (`harmonicTideProvider.ts:51`, `simulatedTideProvider.ts:13`) | NASA GSFC (`phases1901.html`, ligne `2000 Jan 6 18:14` UT) | **`VERIFIED`** *(constante)* / **`NOT VERIFIED`** *(usage horaire)* | L'instant `2000-01-06 18:14 UT` est directement vérifié dans la table NASA GSFC. En revanche, son usage via `Math.floor((targetMidnightUtc - knownNewMoonMs)/86400000)` supprime un reste constant de `0.2403 j` (`5h 46m`) et quantifie le décalage par sauts journaliers à `00:00Z`. |
| **Période semi-diurne $M_2$** | `12.4206 h` (`harmonicTideProvider.ts:58`) | NOAA `NOS CO-OPS 3` (Sec. 3.1 p. 83 ; Table A.2 p. 339) | **`VERIFIED`** *(constante)* / **`NOT VERIFIED`** *(modèle mono-périodique)* | La période `12.4206 h` (vitesse `28.9841042°/h`) est directement vérifiée dans NOAA `NOS CO-OPS 3`. Mais réduire la marée à une période fixe `12.4206 h` sans $S_2, N_2, K_1, O_1, M_4$ ni facteurs nodaux ne constitue pas une prédiction harmonique valide. |
| **Rayon terrestre Haversine** | `R = 6371 km` (`moroccanTideStations.ts:108`) | IAG / IUGG — Moritz, *Geodetic Reference System 1980* (Sec. 4, pp. 131–132) | **`VERIFIED`** | Arrondi exact au kilomètre des rayons sphériques moyens GRS80 ($R_1 = 6\,371.009\text{ km}$, $R_2 = 6\,371.007\text{ km}$, $R_3 = 6\,371.001\text{ km}$). L'approximation sphérique vs ellipsoïde reste marginale devant le seuil de `250 km`. |
| **Avance journalière lunaire** | `0.84 h/j` (`harmonicTideProvider.ts:71`) | NOAA `about_harmonic_constituents.html` (~50 min/j) ; dérivée de `12.4206 h` dans NOAA `NOS CO-OPS 3` | **`PARTIALLY VERIFIED`** | Cohérent en ordre de grandeur avec l'allongement moyen du jour lunaire ($2 \times 12.4206 - 24 = 0.8412\text{ h/j}$, ~50,5 min/j), mais la troncature à `0.84` introduit une dérive de `-0.0012 h/j` (`~4,4 h`/décennie, `11,76 h` cumulés après `9 800` j) combinée au saut discret à `00:00Z`. |
| **Modulation vives-eaux / mortes-eaux** | `(1 + cos(phase * 4 * PI)) / 2` linéaire (`harmonicTideProvider.ts:63-65`) | NOAA `NOS CO-OPS 3` (Sec. 2.1.3, pp. 47–48) | **`NOT VERIFIED`** | `NOS CO-OPS 3` montre que les marnages de vives/mortes-eaux dépendent de $M_2, S_2$ et d'un âge de phase non nul. Le modèle suppose à tort un âge de marée nul et un couplage cosinusoïdal pur sur la phase moyenne. *(L'hypothèse spécifique d'un âge de la marée de `1 à 2,5 jours` au Maroc n'est pas vérifiée dans une source ouverte.)* |
| **Calcul de `t0` et séquence `High/Low`** | `t0 = (firstHW - 6.2103) mod 6.2103` + `Low` forcé (`harmonicTideProvider.ts:75-86`) | Inspection du code et exécution reproductible (`npx tsx`) | **`NOT VERIFIED`** *(défaut prouvé)* | Défaut algorithmique démontré : inverse `High` et `Low` de `180°` (`6.2103 h`) dès que `firstHighWaterHours < 6.2103 h` (~50 % des jours), et provoque une discontinuité sur `currentTide` à `00:00:00Z` (`-2.75 m` en `1 ms` le `2026-11-07`). |
| **Interpolation linéaire & clamping bornes** | Droite linéaire + valeurs figées aux bornes (`harmonicTideProvider.ts:115-136`) | Calcul analytique exact ; NOAA `NOS CO-OPS 3` (Sec. 9.3.1, p. 299 sur interpolation cosinusoïdale) | **`NOT VERIFIED`** | Erreur géométrique analytique maximale de `10,53 %` du marnage en $u \approx 0.2197$ et $0.7803$ (`±0,3895 m` sur `3,70 m`) et plateaux artificiels aux bornes de journée UTC. |
| **Plancher basse mer `>= 0.2 m`** | `Math.max(0.2, ...)` (`harmonicTideProvider.ts:90`) | `MOROCCAN_WATER_LEVEL_BOUNDS` (`-2.0m..+12.0m`) ; aucune norme externe ne l'étaye | **`NOT VERIFIED`** | Seuil arbitraire non sourcé contredisant les basses mers ou décotes pouvant descendre sous `0.20 m` voire sous `0.0 m` (ZH). |
| **Périodes solunaires majeures/mineures** | `['06:15 - 08:15', '18:45 - 20:45']`, `['00:30 - 01:30', '12:30 - 13:30']` (`harmonicTideProvider.ts:208-209`) | Inspection directe du code | **`NOT VERIFIED`** | Chaînes statiques codées en dur, indépendantes de la date, de la longitude et de la déclinaison lunaire. |
| **Constantes des 5 stations (`MOROCCAN_TIDE_STATIONS`)** | `meanLevel`, `springRange`, `neapRange`, `lunitidalIntervalHours` (`moroccanTideStations.ts:31-102`) | Vérification de `anp.org.ma` et `maree.shom.fr` (SPA JS sans texte exploitable) | **`NOT VERIFIED`** | Valeurs statiques non sourcées (`STATIC_THEORETICAL_REFERENCE`), champ mort `meanAmplitudeMeters` incohérent, datum vertical non typé sur `MoroccanTideStation`, et aucune donnée primaire ANP/SHOM directement extractible pour vérifier les marnages ni l'hypothèse d'une avance de `1h35` à Dakhla. |
| **Seuil `<= 250 km` / couverture nationale** | Rayon `250 km` (`moroccanTideStations.ts:143`) vs `isMoroccanCoastalRegion` (`marineModels.ts:267-273`) | Calcul géodésique Haversine exact sur littoral marocain | **`NOT VERIFIED`** | Exclut Saïdia (`309.1 km`), Tan-Tan (`270.2 km`), Tarfaya (`422.7 km`), Laâyoune (`452.5 km`), Boujdour (`304.8 km`) et Lagouira (`342.8 km`) vers le fallback simulé ; rattache Nador (`242.4 km`) et Al Hoceïma (`158.8 km`) au détroit de Gibraltar. |
| **Fallback simulé (`SimulatedTideProvider`)** | `sin(day)`, paliers `getUTCHours()`, `confidenceScore=0.3` (`simulatedTideProvider.ts`) | Inspection directe du code | **`NOT VERIFIED`** | Générateur synthétique de secours sans valeur physique/locale (`currentTide` décorrélé des `tideEvents`), mais honnêtement signalé par `quality: 'simulated'`. |
| **Moteur statistique (`validationStatistics.ts`)** | Bias, MAE, RMSE, StdDev, extrema 3 pts, règle $\Delta t_{\text{obs}} \le 15\text{ min}$ | Inspection directe de `validationStatistics.ts` et `docs/P2.4_STATISTICAL_METHODOLOGY.md` | **`PARTIALLY VERIFIED`** *(formules mathématiques internes)* / **`NOT VERIFIED`** *(seuil `15 min` comme norme externe)* | Les définitions algébriques de Bias, MAE, RMSE et StdDev (`lines 15-157`) sont exactes par analyse mathématique ; en revanche, la règle d'échantillonnage $\le 15\text{ min}$ et la détection 3 points avec gestion de plateaux relèvent de règles internes P2.4 (non rattachées à une norme NOAA/SHOM ouverte ici) et souffrent en amont des plateaux de `MoroccanHarmonicTideProvider`. |
| **Critères de durée `720 obs / 29.53 j`** | `CALIBRATION_REQUIREMENTS` (`hydrographicModels.ts:285-288`) | NOAA `about_harmonic_constituents.html` ; NOAA `NOS CO-OPS 3` (Sec. 3.1–3.3, pp. 83–86) | **`PARTIALLY VERIFIED`** | NOAA confirme qu'un minimum de **30 jours** (~`29.53 j`) permet d'observer la majorité des cycles lunaires/solaires et de séparer $M_2/S_2$ (`14.765 j`), $K_1/O_1$ (`13.66 j`) et $M_2/N_2$ (`27.560 j`), mais **1 an complet** (`365 j` en moindres carrés, ou `369 j` selon Schureman 1958 cité p. 85) est nécessaire pour observer directement tous les constituants (ex. $K_1/P_1$ `182.6 j`, $S_2/K_2$ ~6 mois, $P_1/S_1$ `365.243 j`). |
| **Allégation « Calibrated » (`marineService.ts:34`)** | Commentaire `// Calibrated Moroccan Harmonic Tide engine...` | Audit du code (`moroccanTideStations.ts`, `harmonicTideProvider.ts`, `empiricalValidationService.ts`) | **`NOT VERIFIED`** *(Faux)* | Contredit explicitement `isEmpiricallyCalibrated: false` et `EMPIRICAL_VALIDATION_STATUS = 'NOT_VERIFIED'`. |

---

## 6. Stratégie de validation empirique et spécification de fiabilisation par station

L'infrastructure P2.2/P2.4 existante (`HydrographicRepository`, `CsvIngestionEngine`, `EmpiricalValidationEngine`, `validationStatistics.ts`) fournit déjà les mécanismes de persistance SQLite WAL, d'audit de complétude horaire et de calcul statistique, mais **elle ne dispose ni d'endpoint HTTP d'ingestion ni de séries marégraphiques réelles certifiées**.

### 6.1 Exigences de données et de références verticales (par station)

1. **Sources officielles cibles (à acquérir lors des campagnes `MARINE-TIDES-05/06`) :**
   - Données marégraphiques physiques certifiées issues des réseaux institutionnels (**ANP**, **DPDPM**, **DMN**, **SHOMAR**) ou d'archives hydrographiques internationales reconnues (**SHOM**, **UHSLC / GLOSS**, **IHM** pour la zone du détroit).
   - Aucune série issue de modèle numérique ou de repli simulé ne doit entrer dans la validation (`qualityTier === 'observed'`, `dataStatus === 'observation'`, `isSimulatedFallback === false`, contrôle déjà codé dans `empiricalValidationService.ts:396-409`).
2. **Référentiel vertical obligatoire et nivellement (`ZH` / `LAT` / `CD` / `MSL`) :**
   - Chaque station physique doit disposer d'un datum vertical déclaré et relié au **Nivellement Général du Maroc (NGM)** ou au **Zéro Hydrographique (ZH)** local via `referenceOffsetMeters` et un `DatumVerificationBenchmarkProof` complet à 5 champs (`tideValidationModels.ts:34-40`).
   - Tant que `datumVerificationStatus !== 'INDEPENDENTLY_VERIFIED'`, la classification de jeu de données reste plafonnée à `MARGINAL` (règle déjà implémentée dans `empiricalValidationService.ts:859,901-911`) et **aucune calibration ne peut être activée**.
   - Les stations marocaines devront distinguer explicitement leur bassin hydrodynamique réel : `Mediterranean` (Nador / Al Hoceïma), `Strait / Gibraltar` (Tanger-Med / Tanger), `Atlantic North` (Kénitra / Rabat-Salé), `Atlantic Central` (Casablanca / El Jadida / Safi / Essaouira), `Atlantic South` (Agadir / Sidi Ifni / Tan-Tan), `Sahara` (Tarfaya / Laâyoune / Boujdour / Dakhla / Lagouira).

### 6.2 Exigences de couverture temporelle et de résolution

Il faut distinguer **deux niveaux d'exigence** en cohérence avec les durées documentées par NOAA (`about_harmonic_constituents.html` et `NOS CO-OPS 3`, Sec. 3.1–3.3, pp. 83–86) :

| Niveau | Durée minimale | Résolution temporelle | Complétude | Fondement vérifié vs cible d'ingénierie |
| :--- | :--- | :--- | :--- | :--- |
| **Niveau A — Audit court-terme (existant P2.4)** | $\ge 29.53\text{ j}$ (`CALIBRATION_REQUIREMENTS.MIN_SPAN_DAYS`, $\ge 720$ paires) | $\le 15\text{ min}$ pour les heures d'étale (`validationStatistics.ts:345`, *règle interne P2.4*) ; $60\text{ min}$ pour niveaux horaires | $\ge 85.0\%$ de créneaux horaires couverts (`empiricalValidationService.ts:850`, *règle interne P2.4*) | **Durée NOAA vérifiée pour analyse courte :** NOAA (`about_harmonic_constituents.html` ; `NOS CO-OPS 3` pp. 83–86) confirme qu'un mois (~`29.53–30 j`) résout $M_2/S_2$ (`14.765 j`), $M_2/N_2$ (`27.560 j`) et $K_1/O_1$ (`13.66 j`), mais laisse $K_1$ affecté par $P_1$ (`182.6 j`) et $S_2$ par $K_2$ (~6 mois) sans inférence. |
| **Niveau B — Calibration harmonique opérationnelle (cible future)** | $\ge 365\text{ j}$ (moindres carrés) à $369\text{ j}$ (standard historique de Schureman) | $\le 10\text{ min}$ ou $6\text{ min}$ *(cible d'ingénierie proposée)* | $\ge 90.0\%$ mensuel et aucune lacune continue $> 72\text{ h}$ *(cible d'ingénierie proposée)* | **Durée annuelle vérifiée par NOAA :** `about_harmonic_constituents.html` indique qu'**1 an de données est nécessaire pour observer directement les 37 constituants** ; `NOS CO-OPS 3` (Sec. 3.3, p. 85) cite `369 j` (Schureman 1958) et précise qu'en moindres carrés `365 j` conviennent. Les seuils `90 %` / `72 h` / `6–10 min` sont des **cibles d'ingénierie internes** *(NOT VERIFIED en tant que norme externe unique)*. |

*Note critique sur l'infrastructure actuelle :* Le garde-fou `MAX_PREDICTION_POINTS = 50_000` (`validationWorkload.ts:6`) permet au maximum $50\,000 \times 10\text{ min} \approx 347,2\text{ jours}$ à résolution `10 min`, ce qui est **inférieur à `365–369` jours** (`369 j` à pas de `10 min` = `53 136` points). Une validation annuelle à résolution `10 min` exigera donc un découpage fenêtré ou un relèvement maîtrisé de ce plafond dans le ticket dédié.

### 6.3 Protocole statistique et cibles d'acceptation internes proposées (distinguées des normes externes)

1. **Métriques déjà calculées par le moteur (`validationStatistics.ts`) :**
   - Niveaux ($e_i = \hat{y}_i - y_i$) : `biasMeters`, `maeMeters`, `rmseMeters`, `standardDeviationMeters`, `maxAbsoluteErrorMeters`, `minAbsoluteErrorMeters`.
   - Extrema (`High` / `Low` dans $\pm 180\text{ min}$) : `meanPeakHeightErrorMeters`, `peakHeightRmseMeters`, `meanPeakTimingErrorMinutes`, `peakTimingRmseMinutes`, `unmatchedObservedPeaks`, `unmatchedPredictedPeaks`, `isTimingResolutionScientificallyDefensible` ($\Delta t_{\text{obs}} \le 15\text{ min}$).
   - Traçabilité stricte des rejets : 9 compteurs mutuellement exclusifs (`DATUM_MISMATCH`, `DATUM_NOT_VERIFIED`, `INVALID_PROVENANCE`, `INVALID_UNIT`, `INVALID_COORDINATES`, `INVALID_TIMESTAMP`, `DUPLICATE_TIMESTAMP`, `OUT_OF_BOUNDS`, `INSUFFICIENT_COVERAGE`).
2. **Objectifs d'ingénierie internes proposés *(non présents dans le code et NON issus d'un standard NOAA/SHOM consulté — classés `NOT VERIFIED` comme normes externes, à ratifier avant activation)*** :
   - **Validation hors-échantillon obligatoire (*out-of-sample*) :** séparation stricte entre période de calibration ($\ge 365\text{–}369\text{ j}$) et période de test indépendante (couvrant au minimum une syzygie d'équinoxe et une quadrature).
   - **Seuils d'acceptation cibles par station côtière ouverte (objectifs d'ingénierie internes à confirmer selon le bruit météorologique local) :**
     - Biais résiduel $|\text{Bias}| \le 0.05\text{ m}$ (contrôle de cohérence de datum `ZH`/`MSL`).
     - RMSE global des niveaux d'eau (sur signal astronomique ou hors surcote météorologique majeure documentée) : $\text{RMSE} \le 0.15\text{ m}$ en façade atlantique, $\le 0.08\text{ m}$ en Méditerranée micro-tidale.
     - Erreur de hauteur aux pleines/basses mers : $|\Delta h| \le 0.20\text{ m}$ sur $\ge 90\%$ des extrema appariés (`peakHeightRmseMeters` $\le 0.15\text{ m}$).
     - Erreur temporelle aux pleines/basses mers (si $\Delta t_{\text{obs}} \le 15\text{ min}$) : `peakTimingRmseMinutes` $\le 15\text{ min}$, `|meanPeakTimingErrorMinutes|` $\le 10\text{ min}$, et `unmatchedObservedPeaks === 0` sur série continue.
     - Taux d'exclusion observé (hors épisodes météorologiques extrêmes documentés) $< 2\%$ sur les séries certifiées.
   - **Gouvernance de promotion :** tant qu'une station ne satisfait pas les seuils ratifiés sur jeu de test indépendant avec `suitability.classification === 'SUITABLE'` et `datumVerificationStatus === 'INDEPENDENTLY_VERIFIED'`, `isEmpiricallyCalibrated` doit rester `false` et `EMPIRICAL_VALIDATION_STATUS` à `'NOT_VERIFIED'`.

---

## 7. Découpage atomique et ordonné des futurs tickets Backend

Les tickets ci-dessous sont strictement atomiques, non chevauchants, bornés au Backend et ordonnés par dépendances techniques :

| Ordre | Ticket proposé | Périmètre exact et livrables | Dépendances | Critère de sortie |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **`MARINE-TIDES-02` — Correction critique des défauts mathématiques du provider actuel** | Corriger `marineService.ts:34` (commentaire mensonger) ; corriger le bug d'inversion `t0` / `High↔Low` (`harmonicTideProvider.ts:75-86`) ; remplacer l'interpolation linéaire + clamping plat aux bornes par une courbe sinusoïdale continue sur fenêtre élargie `[J-1, J+1]` ; corriger la constante `0.84` vers le taux exact du jour lunaire moyen et évaluer continûment avec `targetDate` (suppression du reste tronqué à `00:00Z`) ; supprimer le plancher arbitraire `Math.max(0.2, ...)` ; nettoyer le champ mort `meanAmplitudeMeters` ; remplacer les périodes solunaires codées en dur par un calcul astronomique réel ou un contrat explicite sans casser le DTO Android. | Aucune (`MARINE-TIDES-01`) | Zéro discontinuité à `00:00Z`, zéro inversion `High/Low`, `currentTide` cohérent avec les `tideEvents`, tests unitaires de continuité sur 365 jours. |
| **2** | **`MARINE-TIDES-03` — Couverture côtière marocaine, bassins hydrodynamiques et normalisation des stations** | Ajouter le `verticalDatum` explicite sur `MoroccanTideStation` ; ajouter les stations de référence manquantes (`Atlantic North` : Rabat/Kénitra ; `Mediterranean` : Al Hoceïma/Nador ; `Sahara` : Tarfaya/Laâyoune/Boujdour) et corriger la cohérence géographique des intervalles lunaires (notamment Dakhla vs Casablanca après vérification ANP/SHOM) ; réviser le rayon/algorithme d'affectation côtière pour éviter le basculement des ports marocains dans `SimulatedTideProvider`. | `MARINE-TIDES-02` | Couverture complète de `isMoroccanCoastalRegion` le long du littoral sans bascule involontaire sur `SimulatedTideProvider`, schéma DTO Android inchangé. |
| **3** | **`MARINE-TIDES-04` — Moteur harmonique multi-composantes réel (synthèse de Fourier + facteurs nodaux)** | Remplacer l'approximation mono-périodique ($M_2$) par un véritable synthétiseur harmonique ($H_0, M_2, S_2, N_2, K_2, K_1, O_1, P_1, Q_1, M_4, MS_4$ + arguments d'équilibre $(V_0+u)$ + facteurs nodaux $f$). Conserver `parameterOrigin: 'STATIC_THEORETICAL_REFERENCE'` / `isEmpiricallyCalibrated: false` tant que les constantes ne sont pas validées empiriquement. | `MARINE-TIDES-02`, `MARINE-TIDES-03` | Synthèse harmonique multi-composantes vérifiable sur jeux de référence analytiques, interface `ITidePredictionProvider` inchangée. |
| **4** | **`MARINE-TIDES-05` — Pipeline d'ingestion ADMIN sécurisé et gestion des preuves hydrographiques** | Exposer des endpoints ADMIN sécurisés (RBAC + rate-limit + validation Zod) autour de `CsvIngestionEngine` (`POST /api/v1/hydrographic/stations/:stationId/observations/import`), de l'enregistrement de `DatumVerificationBenchmarkProof` et de la consultation des lots (`GET /batches/:batchId`) ; ajuster si nécessaire le fenêtrage ou la limite `MAX_PREDICTION_POINTS` pour autoriser des validations sur 365–369 jours à pas de 10 min. | Aucune bloquante (parallélisable après `01`, conseillé avant `06`) | Ingestion CSV authentifiée, traçabilité `ingestion_batches`, preuve de datum enregistrable et vérifiable, zéro régression P2.4. |
| **5** | **`MARINE-TIDES-06` — Campagne d'ingestion et validation empirique par station (ANP / SHOM / UHSLC)** | Ingérer les séries historiques certifiées ($\ge 365\text{–}369\text{ j}$ par station prioritaire, pas $\le 15\text{ min}$, datum `ZH` vérifié) ; exécuter les campagnes de validation `EmpiricalValidationEngine` en mode hors-échantillon ; analyser Bias, MAE, RMSE et PeakTimingRMSE par port et produire le rapport de conformité empirique. | `MARINE-TIDES-04`, `MARINE-TIDES-05` | Jeux `SUITABLE` persistés pour les stations cibles, métriques empiriques documentées, écarts résiduels quantifiés. |
| **6** | **`MARINE-TIDES-07` — Porte de gouvernance et activation contrôlée de la calibration par station** | Implémenter un registre de jeux harmoniques versionnés par station conditionnant le passage à `parameterOrigin: 'EMPIRICALLY_CALIBRATED'`, `isEmpiricallyCalibrated: true` et `EMPIRICAL_VALIDATION_STATUS = 'EMPIRICALLY_VALIDATED'` uniquement lorsqu'un run `SUITABLE` vérifié hors-échantillon respecte tous les seuils hydrographiques ratifiés ; calculer un `confidenceScore` corrélé au RMSE validé (et le laisser omis pour toute station non certifiée). | `MARINE-TIDES-06` | Promotion par station traçable et réversible, rétrogradation automatique vers statut non vérifié en cas de dérive ou d'absence de preuve. |

---

## 8. Traçabilité des références scientifiques externes

### 8.1 Sources effectivement consultées et vérifiées directement

1. **NASA Goddard Space Flight Center (Fred Espenak) — *Phases of the Moon: 1901 to 2000***
   - **Organisme / Auteur :** NASA GSFC / Fred Espenak (calculs basés sur Jean Meeus, *Astronomical Algorithms*, Willmann-Bell, Inc., Richmond, 1998).
   - **URL directe :** `https://eclipse.gsfc.nasa.gov/phase/phases1901.html`
   - **Édition / Date :** Table séculaire 1901–2000 (sans date de mise à jour affichée dans l'en-tête HTML ; page sœur `phases2001.html` datée `Last-Modified: 2026-08-06`).
   - **Passage pertinent :** Ligne `2000 Jan 6 18:14` (temps universel UT, colonne Nouvelle Lune).
   - **Affirmation soutenue :** Vérifie l'exactitude historique de la constante `2000-01-06T18:14:00Z` utilisée comme origine dans `harmonicTideProvider.ts:51` et `simulatedTideProvider.ts:13`.
   - **Limites d'accès / vérification :** Ne justifie pas la propagation uniforme sans perturbations orbitales utilisée ensuite dans le code.

2. **NASA Goddard Space Flight Center (Fred Espenak) — *Six Millennium Catalog of Phases of the Moon* & *Moon Phases: 2001 to 2100***
   - **Organisme / Auteur :** NASA GSFC, Planetary Systems Laboratory / Fred Espenak (d'après Jean Meeus, *Astronomical Algorithms*, 1998).
   - **URL directes :** `https://eclipse.gsfc.nasa.gov/phase/phasecat.html` et `https://eclipse.gsfc.nasa.gov/phase/phases2001.html`
   - **Édition / Date :** Catalogue 6000 ans (`-1999` à `+4000`) ; `phases2001.html` (`Last-Modified: 2026-08-06`).
   - **Passage pertinent :** Introduction textuelle (*« For the year 2000, the length of the mean synodic month (New Moon to New Moon) is 29.530588 days (=29d12h44m03s). However, the length of any one synodic month can vary from 29.26 to 29.80 days due to the perturbing effects of the Sun's gravity on the Moon's eccentric orbit. »*).
   - **Affirmation soutenue :** Vérifie la valeur moyenne `29.530588 j` pour l'an 2000 et prouve l'existence d'une variabilité réelle de `29.26` à `29.80 j` ignorée par le modèle.
   - **Limites d'accès / vérification :** Page d'éphémérides astronomiques ; ne traite pas des marées océaniques.

3. **NOAA CO-OPS — *What are Harmonic Constituents?* (`About Harmonic Constituents - NOAA Tides & Currents`)**
   - **Organisme :** National Oceanic and Atmospheric Administration (NOAA) / National Ocean Service (NOS) / Center for Operational Oceanographic Products and Services (CO-OPS).
   - **URL directe :** `https://tidesandcurrents.noaa.gov/about_harmonic_constituents.html`
   - **Édition / Date :** Page institutionnelle en ligne (aucune date de publication affichée dans la page HTML).
   - **Passages pertinents :** Sections *« What are Harmonic Constituents? »*, *« How are Harmonic Constants generated? »* et *« How are Harmonic Constants used to calculate tide predictions? »* (formule $h = H_0 + \sum \{ f H \cos[at + (V_0 + u) - K] \}$, 37 constituants, $M_2$ à 2 pics par `24 hours and 50 minutes`, et mention : *« A minimum of 30 days of data is used in order to observe the majority of the lunar and solar cycles. A year of data is necessary to directly observe all of the 37 tidal harmonic constituents. »*).
   - **Affirmation soutenue :** Vérifie la structure exacte d'une prédiction harmonique standard, le retard lunaire moyen d'environ `50 min/j`, la durée minimale de `30 jours` pour les cycles principaux et la nécessité d'**1 an** pour observer directement l'ensemble des 37 constituants.
   - **Limites d'accès / vérification :** Document de vulgarisation technique sans référence spécifique aux côtes marocaines ni seuils de RMSE acceptables.

4. **Bruce B. Parker (NOAA CO-OPS) — *Tidal Analysis and Prediction* (`NOAA Special Publication NOS CO-OPS 3`)**
   - **Organisme / Auteur :** Bruce B. Parker, U.S. Department of Commerce / National Oceanic and Atmospheric Administration (NOAA) / National Ocean Service (NOS) / Center for Operational Oceanographic Products and Services (CO-OPS), Silver Spring, MD.
   - **Titre exact et série :** *Tidal Analysis and Prediction* — `NOAA Special Publication NOS CO-OPS 3`.
   - **Date de publication :** Juillet 2007 (378 pages numérotées).
   - **URLs institutionnelles et exemplaire consulté :**
     - Dépôt institutionnel NOAA (fiche) : `https://repository.library.noaa.gov/view/noaa/50576`
     - PDF du dépôt institutionnel NOAA : `https://repository.library.noaa.gov/view/noaa/50576/noaa_50576_DS1.pdf`
     - Exemplaire PDF officiel téléchargé et lu directement : `https://tidesandcurrents.noaa.gov/publications/Tidal_Analysis_and_Predictions.pdf`
   - **Distinction métadonnées vs lecture effective :** L'identification complète de l'auteur (Bruce B. Parker) et de la date de publication (juillet 2007) provient des métadonnées du dépôt institutionnel NOAA (`repository.library.noaa.gov/view/noaa/50576`). Les deux URL `repository.library.noaa.gov` ont renvoyé un code `HTTP 403` lors des requêtes directes depuis l'environnement d'audit ; en revanche, l'intégralité des passages techniques cités ci-dessous a été extraite et vérifiée directement dans le PDF officiel `Tidal_Analysis_and_Predictions.pdf` hébergé sur `tidesandcurrents.noaa.gov` (`HTTP 200`).
   - **Sections / Pages pertinentes effectivement lues :**
     - Sec. 1 & 2 (pp. 2, 11, 58–60) : distorsions non linéaires en petits fonds ($M_4, MS_4$).
     - Sec. 2.2 (Fig. 2.18, pp. 41–42) : cycle nodal de `18.6 years` et facteurs nodaux.
     - Sec. 2.1.3 (pp. 47–48) : formules d'âge d'inégalité et formules approchées des marnages ($2(M_2+S_2)$, $2(M_2-S_2)$ d'après Doodson & Warburg 1941, p. 95, et Zetler 1959).
     - Sec. 3.1–3.3 (pp. 83–86, reproduisant Table 39 de Schureman 1958) : période exacte de $M_2$ (`12.4206 hours`), périodes synodiques ($M_2/S_2 = 14.765\text{ j}$ et `29.53 j`, $M_2/N_2 = 27.560\text{ j}$, $K_1/O_1 = 13.66\text{ j}$, $K_1/P_1 = 182.621\text{ j}$, $P_1/S_1 = 365.243\text{ j}$), règle de `369 days` de Schureman (Fourier) vs `365 days` en moindres carrés, et caveats sur le critère de Rayleigh (Munk & Hasselman 1964 ; Pugh 1987).
     - Sec. 9.3.1 (p. 299) : interpolation cosinusoïdale entre extrema.
     - Table A.2 (pp. 339–345) : `M2` = période `12.4206 h`, fréquence `1.9323 cpd`, vitesse angulaire `28.9841042°/h` ; `S2` = `12.0000 h`, `30.0000000°/h`.
   - **Affirmation soutenue :** Vérifie rigoureusement la période et la vitesse angulaire de $M_2$, la nécessité d'environ 1 an (`365–369 j`) pour séparer les paires proches sans inférence, l'insuffisance de `29.53 j` pour $S_2/K_2$ et $K_1/P_1$, le rôle du cycle nodal 18,6 ans et la dépendance vives/mortes-eaux envers $M_2$ et $S_2$.
   - **Limites d'accès / vérification :** Les pages `repository.library.noaa.gov` n'ont pas pu être relues directement (`HTTP 403`) ; par ailleurs, dans le PDF `tidesandcurrents.noaa.gov` extrait via Ghostscript, certaines équations encadrées ou symboles spéciaux de la page 47 (formule d'âge de phase $S_2^\circ - M_2^\circ$) n'ont pas été décodés intégralement, et ce manuel ne contient aucune constante ni seuil de validation spécifique au littoral marocain.

5. **IAG / IUGG (Helmut Moritz) — *Geodetic Reference System 1980***
   - **Organisme / Auteur :** International Union of Geodesy and Geophysics (IUGG, Résolution n° 7, XVIIe Assemblée générale, Canberra, décembre 1979) / International Association of Geodesy (IAG) / Helmut Moritz.
   - **URL directe :** `https://ciencias.ulisboa.pt/sites/default/files/fcul/dep/dqb/doc/GRS80_Moritz.pdf`
   - **Édition / Date :** Tiré à part d'après *The Geodesist's Handbook* (`Bulletin Géodésique`, Vol. 62, n° 3, 1988 corrigendum mentionné en p. 128).
   - **Section / Pages pertinentes :** Sec. 4 *« Numerical Values »*, pp. 131–132 (*Derived Geometric Constants*).
   - **Passage pertinent :** $R_1 = (2a+b)/3 = 6\,371\,008.7714\text{ m}$ (*mean radius*), $R_2 = 6\,371\,007.1810\text{ m}$ (*radius of sphere of same surface*), $R_3 = (a^2 b)^{1/3} = 6\,371\,000.7900\text{ m}$ (*radius of sphere of same volume*).
   - **Affirmation soutenue :** Vérifie que `R = 6371 km` (`moroccanTideStations.ts:108`) correspond à l'arrondi kilométrique des rayons moyens sphériques standard IUGG/GRS80.
   - **Limites d'accès / vérification :** Référentiel géodésique sphérique/ellipsoïdal ; ne valide ni la couverture à `250 km` ni l'écart entre distance sphérique et géodésique ellipsoïdale (négligeable ici).

### 8.2 Sources vérifiées mais techniquement inexploitables en texte brut dans ce périmètre *(aucune affirmation soutenue)*

- **`https://www.anp.org.ma/fr/port/dakhla/page/ConditionNautique` et `/casablanca/page/ConditionNautique` :** retournent un squelette HTML Angular client (`~3,1 Ko`, `<app-root></app-root>`, `fr/main.js?v=5`) sans données marégraphiques rendues côté serveur.
- **`https://maree.shom.fr/harbor/DAKHLA` et `/CASABLANCA` :** retournent un squelette HTML SPA (`3 967 octets`) sans tables horaires ni constantes harmoniques accessibles en HTTP brut.
- **`https://tidesandcurrents.noaa.gov/publications/SpecialPubNo98.pdf` (Paul Schureman) et `https://psmsl.org/train_and_info/training/reading/canadian_manual/chapter3.pdf` :** fichiers PDF numérisés sans couche texte OCR (`0` ligne extraite par `gs txtwrite`). Les références à Schureman (1958) présentes dans ce document proviennent exclusivement des citations et tables reproduites dans `NOAA Special Publication NOS CO-OPS 3`, qui a été lu directement.

---

## 9. Contraintes de non-modification et périmètre vérifié

- **Périmètre fichier :** Seul `docs/MARINE_TIDE_RELIABILITY_AUDIT.md` a été créé/corrigé. Aucun fichier source (`src/`), de test (`tests/`), de migration SQLite ou de configuration (`package.json`, `metadata.json`) n'a été modifié.
- **Verrous de production préservés :** `isCalibrationEnabled` demeure verrouillé à `false` dans `src/domain/hydrographicModels.ts:269`, `src/domain/tideValidationModels.ts:219` et `src/services/hydrographic/empiricalValidationService.ts:637` ; le statut empirique demeure `'NOT_VERIFIED'`.
- **Tests applicatifs :** Aucune exécution de la suite de tests applicatifs n'est revendiquée dans le cadre de ce correctif documentaire.
