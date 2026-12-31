# MARINE-TIDES-01 — Audit scientifique et spécification de fiabilité des marées

**Ticket :** `MARINE-TIDES-01` (Issue GitHub `#40`)  
**Dépôt :** `jowyaboki/Smart-fishing-backend`  
**Branche de base :** `main`  
**Baseline de référence :** `82209d91630735d88d2af67a24075c6403073364`  
**Nature du livrable :** Audit scientifique et spécification technique Backend (lecture seule sur le code applicatif ; aucune modification de code, de schéma SQLite, de constantes ou de configuration).  
**Statut de validation empirique du moteur :** `EMPIRICAL_VALIDATION_STATUS = 'NOT_VERIFIED'` | `isCalibrationEnabled = false`

---

## 1. Synthèse exécutive et contradiction critique identifiée

Le moteur de prédiction des marées actuellement en production dans `Smart-fishing-backend` repose sur deux implémentations purement algorithmiques sans aucune série temporelle observée ni jeu officiel de constantes harmoniques multi-composantes :

1. `MoroccanHarmonicTideProvider` (`src/services/marine/tides/harmonicTideProvider.ts`) : modèle mono-périodique semi-diurne simplifié ($M_2$ seul) adossé à 5 stations théoriques statiques (`MOROCCAN_TIDE_STATIONS` dans `src/services/marine/tides/moroccanTideStations.ts`).
2. `SimulatedTideProvider` (`src/services/marine/providers/simulatedTideProvider.ts`) : modèle de repli purement heuristique utilisé lorsque la distance au plus proche des 5 ports de référence dépasse `250 km`.

### Contradiction explicite dans `src/services/marineService.ts:34`

À la ligne 34 de `src/services/marineService.ts`, le commentaire de câblage du provider par défaut affirme :

```ts
// Calibrated Moroccan Harmonic Tide engine as default tide provider
private static tideProvider: ITidePredictionProvider = new MoroccanHarmonicTideProvider();
```

Cette affirmation **contredit frontalement l'état réel du code, des contrats de provenance et de la couche hydrographique** :

- `src/services/marine/tides/moroccanTideStations.ts:2-4,26-28,43-100` déclare explicitement `parameterOrigin: 'STATIC_THEORETICAL_REFERENCE'` et `isEmpiricallyCalibrated: false` pour les 5 stations, en précisant que les paramètres sont des approximations statiques non calibrées empiriquement.
- `src/services/marine/tides/harmonicTideProvider.ts:16-17,162-166` omet délibérément `confidenceScore`, expose `isEmpiricallyCalibrated: false`, et avertit que les calculs ne sont ni calibrés empiriquement ni vérifiés par marégraphe physique.
- `src/data/hydrographicRepository.ts:755-779` initialise les 5 mêmes stations avec `status: 'INACTIVE'`, `provenanceType: 'THEORETICAL_REFERENCE'`, `datumVerificationStatus: 'CONFIGURED'`, `isReferenceOffsetVerified: false`, `isSensorVerified: false` et `isEmpiricallyValidated: false`.
- `src/services/hydrographic/empiricalValidationService.ts:622,637` verrouille `status = 'NOT_VERIFIED'` et `isCalibrationEnabled = false`.

**Conclusion immédiate :** Le moteur par défaut n'est **ni calibré** (aucun ajustement sur observations marégraphiques ni constantes SHOM/ANP/SHOMAR certifiées), **ni harmonique multi-composantes** au sens océanographique du terme. Le commentaire de `src/services/marineService.ts:34` est trompeur et doit être corrigé dans un futur ticket dédié.

---

## 2. Cartographie bout-en-bout du moteur actuel (API -> Provider)

### 2.1 Chaîne d'appel HTTP publique (`GET /api/v1/marine/tides`)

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

### 2.2 Routage interne du provider et repli géographique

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
        ├─ Calcul éphéméride synodique à targetMidnightUtc (00:00:00Z)
        ├─ Modulation linéaire spring/neap entre neapRangeMeters et springRangeMeters
        ├─ Génération de 4 événements (Low/High alternés) espacés de 6.2103 h
        ├─ Détermination currentTide par interpolation linéaire + seuils plats aux bornes
        ├─ SolunarRating (phase lunaire calculée, périodes majeures/mineures codées en dur)
        └─ Provenance : quality='astronomical_forecast', parameterOrigin='STATIC_THEORETICAL_REFERENCE',
           isEmpiricallyCalibrated=false, confidenceScore=undefined (omis)
```

### 2.3 Consommateurs secondaires dans le backend

1. **Moteur de validation hydrographique (`src/services/hydrographic/empiricalValidationService.ts:138,412,593`) :**
   - `EmpiricalValidationEngine` instancie directement `new MoroccanHarmonicTideProvider()`.
   - À la ligne 412, il interroge `getTidePrediction` pour chaque observation valide afin de calculer les résidus $e_i = \hat{y}_i - y_i$.
   - Aux lignes 587-612, il interroge `getTidePrediction` sur une grille indépendante (par défaut toutes les 10 minutes) pour détecter les extrema prédits et calculer les métriques de pics (`PeakValidationMetrics`).
   - Ce couplage signifie que tout défaut géométrique ou de continuité de `MoroccanHarmonicTideProvider` (saut à minuit UTC, plateaux plats aux bornes, inversion de phase) contamine directement les séries prédictives utilisées pour évaluer la précision du modèle.
2. **Moteur de scoring pêche (`src/domain/scoringEngine.ts:44-45,126-151`) :**
   - `POST /api/v1/fishing/score` (`src/routes/fishingRoutes.ts`) reçoit explicitement `tideType` (`'Rising' | 'High' | 'Falling' | 'Low'`) et `solunarRating` (`0..100`) fournis par le client (qui s'appuie côté Android sur `GET /api/v1/marine/tides`).
   - `evaluateTide` pondère `tideType` à **20 %** du score final (`Rising=95`, `High=85`, `Falling=65`, `Low=45`, et bonus/malus d'espèce `+15/-10` dans `evaluateSpecies` à 15 %).
   - Une inversion `High <-> Low` ou `Rising <-> Falling` dans `MoroccanHarmonicTideProvider` inverse donc directement le score halieutique retourné à l'utilisateur final.

---

## 3. Audit scientifique et algorithmique détaillé

### 3.1 Formules astronomiques et éphémérides lunaires

| Élément | Implémentation actuelle (`fichier:ligne`) | Analyse physique et mathématique |
| :--- | :--- | :--- |
| **Époque de nouvelle lune** | `harmonicTideProvider.ts:51` : `2000-01-06T18:14:00Z` ; `simulatedTideProvider.ts:13` : `Date.UTC(2000, 0, 6, 18, 14, 0, 0)` | Correspond à la Lunaison 0 ($LN=0$) de Jean Meeus (première nouvelle lune de janvier 2000). Référence moyenne valide pour l'âge moyen de la lune, mais sans termes perturbatifs d'excentricité orbitale (anomalie solaire et lunaire pouvant décaler une syzygie réelle de $\pm 12$ à $\pm 15$ heures). |
| **Mois synodique moyen** | `harmonicTideProvider.ts:52` : `29.530588` jours ; `simulatedTideProvider.ts:14` : `29.53058770576` jours | Conforme à la valeur moyenne astronomique du mois synodique (Meeus / NASA, ~29,530588853 j à J2000). Note mineure : légère divergence de constante entre les deux providers (`29.530588` vs `29.53058770576`). |
| **Échantillonnage de phase à 00:00 UTC** | `harmonicTideProvider.ts:53-55` : `normalizedPhase` calculé uniquement sur `targetMidnightUtc` (`${isoDate}T00:00:00Z`) | L'amplitude vives-eaux/mortes-eaux et la phase lunaire solunaire restent figées sur toute la journée UTC au lieu d'évoluer continûment avec `targetDate.getTime()`. Sur 24 h, la phase lunaire avance de $1/29.53 \approx 0.0339$ cycle ($\approx 12.2^\circ$). |
| **Absence de synthèse harmonique multi-composantes** | `harmonicTideProvider.ts:57-66` | **Écart architectural majeur :** malgré le nom `MoroccanHarmonicTideProvider`, **aucune série harmonique de Fourier** $h(t) = Z_0 + \sum_k f_k H_k \cos(\omega_k t + (V_0 + u)_k - g_k)$ n'est calculée. Le modèle ignore totalement : (1) la séparation $M_2 / S_2 / N_2 / K_2$ (inégalités de parallaxe périgée/apogée), (2) les composantes diurnes $K_1, O_1, P_1, Q_1$ (inégalité diurne entre deux marées consécutives), (3) les composantes quart-diurnes/petits fonds $M_4, MS_4$ (asymétrie flot/jusant dans les baies peu profondes comme Dakhla), (4) les corrections nodales $(f, u)$ sur 18,61 ans, (5) les effets météorologiques/barométriques. |
| **Période semi-diurne fixe** | `harmonicTideProvider.ts:58-59` : `12.4206 h` (demi-période `6.2103 h`) | `12.4206 h` correspond exactement à la demi-période du jour lunaire moyen ($M_2 = 24.8412 / 2\text{ h}$, vitesse angulaire $28.9841042^\circ/\text{h}$). En réalité, l'intervalle entre deux pleines mers varie continuellement autour de 12h25m (entre ~11h50m et ~13h00m selon la quadrature/syzygie et le rapport $S_2/M_2$, phénomène d'*établissement variable* / *priming and lagging*). |
| **Modulation vives-eaux / mortes-eaux** | `harmonicTideProvider.ts:63-65` : `springNeapFactor = (1 + Math.cos(normalizedPhase * 4 * Math.PI)) / 2` | **Défaut physique majeur : âge de la marée nul.** La formule impose le maximum exact de vives-eaux à `normalizedPhase = 0` (nouvelle lune) et `0.5` (pleine lune). Or en océanographie physique (Pugh, Schureman), la réponse hydrodynamique de l'Atlantique Nord-Est présente un **âge de la marée** (*age of the tide*, retard de phase $g_{S_2} - g_{M_2}$) typiquement de **1 à 2,5 jours** après la syzygie. De plus, l'interpolation linéaire entre `neapRangeMeters` et `springRangeMeters` ne restitue pas la superposition vectorielle $\sqrt{H_{M_2}^2 + H_{S_2}^2 + 2 H_{M_2} H_{S_2} \cos(\Delta\phi)}$ ni l'influence elliptique lunaire ($N_2$). |

### 3.2 Décalage lunaire, intervalles lunaires et anomalie critique d'inversion de phase (`t0`)

Les lignes 70 à 86 de `src/services/marine/tides/harmonicTideProvider.ts` implémentent la séquence suivante :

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

Trois anomalies mathématiques majeures sont démontrées dans ce bloc :

1. **Bug critique d'inversion Pleine Mer / Basse Mer (180° de déphasage sur ~50 % des jours) :**
   - Lorsque `firstHighWaterHours >= halfPeriodHours` (soit $\in [6.2103, 12.4206)\text{ h}$), `t0 = firstHighWaterHours - 6.2103` est positif et représente correctement l'heure de la Basse Mer précédente, donc `currentType = 'Low'` en `t0` place la Pleine Mer à `t0 + 6.2103 = firstHighWaterHours`.
   - **En revanche, lorsque `firstHighWaterHours < halfPeriodHours` (soit $\in [0, 6.2103)\text{ h}$, ce qui survient environ 50 % du temps)**, `firstHighWaterHours - halfPeriodHours` est négatif, si bien que `while (t0 < 0) t0 += halfPeriodHours` **ramène `t0` exactement à `firstHighWaterHours`**. Comme la ligne 83 force inconditionnellement `currentType = 'Low'`, **l'engine étiquette l'heure exacte de la première Pleine Mer (`firstHighWaterHours`) comme étant une Basse Mer (`'Low'`)**, et décale toutes les marées de la journée de **6 h 12 min (180°)** !
   - **Vérification numérique directe sur la formule pour `casablanca-port` :**
     - `2026-11-06` : `firstHighWaterHours = 11.663 h` $\implies$ `t0 = 5.452 h (Low)`, `High` à `11.663 h` (`11:39:46Z`), `Low` à `17.873 h`, puis le 4e événement est `High` le **`2026-11-07T00:05:00.240Z`** à **`3.38 m`**.
     - `2026-11-07` : `firstHighWaterHours = 0.082 h` (< `6.2103`) $\implies$ `t0 = 0.082 h` mais étiqueté **`Low`** au lieu de **`High`** ! Le 1er événement est **`2026-11-07T00:04:55.920Z`** en **`Low` (`0.60 m`)**.
     - À 4,3 secondes d'intervalle autour de minuit UTC, la prédiction pour le même instant passe brutalement d'une Pleine Mer de **`3.38 m`** (requête datée du 6 nov.) à une Basse Mer de **`0.60 m`** (requête datée du 7 nov.), soit une **discontinuité physique de 2,78 m** qui perdure sur toute la fenêtre `2026-11-07` -> `2026-11-14` jusqu'au prochain franchissement de `6.2103 h` le `2026-11-15`.
2. **Dérive systématique de l'approximation `0.84` h/jour et troncature `Math.floor` :**
   - Le retard moyen d'un jour lunaire est $24.8412 - 24 = 0.84120\text{ h/jour}$ (pour le cycle $M_2$ pur : $2 \times 12.4206012 - 24 = 0.8412024\text{ h/jour}$). L'utilisation de `0.84` introduit une dérive de `-0.0012 h/jour`, soit **~4,4 heures cumulées sur 10 ans** (`2000` -> `2026` $\approx 9800$ jours $\implies \sim 11,76\text{ heures}$ de décalage accumulé par rapport à $M_2$ moyen !).
   - En outre, `knownNewMoonMs` est fixé à `18:14:00Z` mais `targetMidnightUtc` est à `00:00:00Z` ; l'usage de `Math.floor((targetMidnightUtc - knownNewMoonMs) / 86400000)` attribue à l'instant `00:00Z` un nombre entier de jours écoulés depuis `18:14Z` avec une discontinuité de $0.76\text{ j}$ par rapport au passage réel du méridien.
3. **Absence de référence méridienne et de définition de l'intervalle lunaire :**
   - `station.lunitidalIntervalHours` est défini comme « high water lunitidal interval in decimal hours » (`moroccanTideStations.ts:23-24`), mais le code l'additionne directement à un décalage depuis `knownNewMoonMs` à Greenwich (`18:14Z`) sans prise en compte de la **longitude locale** de la station (qui décale le transit lunaire local de $+22\text{ min}$ à Tanger $-5.5^\circ$ jusqu'à $+64\text{ min}$ à Dakhla $-15.93^\circ$) ni de l'instant du transit réel de la Lune.

### 3.3 Génération des événements, bornes de hauteur et interpolations

- **Plancher artificiel à `0.2 m` (`harmonicTideProvider.ts:90`) :** `Math.max(0.2, ...)` empêche toute hauteur de basse mer sous `0.20 m`. Même si les 5 stations actuelles donnent théoriquement des minima en vives-eaux de `0.25 m` (Casablanca) à `0.425 m` (Tanger-Med), ce plancher fausse physiquement les très grandes vives-eaux ou décotes barométriques négatives (alors que `MOROCCAN_WATER_LEVEL_BOUNDS.MIN_METERS` dans `hydrographicModels.ts:278` prévoit jusqu'à `-2.0 m` au-dessous du zéro).
- **Nombre fixe de 4 événements et débordement sur `J+1` (`lines 85-101`) :** Le modèle génère exactement 4 extrema espacés de `6.2103 h`, couvrant `18.6309 h` après `t0`. Dès que `t0 > 5.3691 h`, le 4e événement tombe **le lendemain UTC (`J+1`)** (observé sur `2026-11-06` : 4e événement à `2026-11-07T00:05:00.240Z`). Inversement, si un jour calendaire contient réellement 3 ou 5 extrema (période semi-diurne de 12h25m), le format fixe à 4 événements ne capture pas la réalité calendaire.
- **Interpolation linéaire de la hauteur d'eau (`lines 126-135`) :** Entre deux extrema $(t_1, h_1)$ et $(t_2, h_2)$, la hauteur est calculée par droite linéaire $h(t) = h_1 + (h_2 - h_1)\frac{t - t_1}{t_2 - t_1}$. Physiquement, une marée semi-diurne suit une courbe sinusoïdale $h(t) = h_1 + \frac{h_2 - h_1}{2}\left(1 - \cos\left(\pi \frac{t - t_1}{t_2 - t_1}\right)\right)$ (d'où la règle hydrographique des douzièmes : $1/12, 2/12, 3/12, 3/12, 2/12, 1/12$). L'interpolation linéaire crée une erreur systématique maximale à $1/4$ et $3/4$ de demi-cycle ($\frac{1}{\pi} - \frac{1}{4} \approx 6.8\%$? Plus exactement $|\frac{1}{4} - \frac{1-\cos(\pi/4)}{2}| = |0.25 - 0.1464| = 10.36\%$ du marnage ! Sur un marnage de `3.70 m` à Casablanca, cela représente **$\pm 0.38\text{ m}$ d'erreur purement géométrique**, indépendamment de toute calibration), et rend la dérivée discontinue (pointes triangulaires au lieu d'étales arrondies).
- **Blocage plat aux extrémités de journée (`lines 115-124`) :**
  - Pour tout `targetDate` antérieur à `eventsRaw[0].timeMs` (jusqu'à `6h 12m` en début de journée, ex. `00:00Z`–`05:27Z` le `2026-11-06`), `currentHeightMeters` est figé à `eventsRaw[0].height`.
  - Pour tout `targetDate` postérieur à `eventsRaw[3].timeMs` (jusqu'à `5h 22m` en fin de journée, ex. `18:42Z`–`23:59Z` le `2026-11-07`), `currentHeightMeters` est figé à `eventsRaw[3].height`.
  - **Conséquence grave sur la validation empirique :** Lorsque `EmpiricalValidationEngine` génère sa série prédictive indépendante toutes les 10 minutes (`empiricalValidationService.ts:587-612`), ces segments plats de plusieurs heures créent des plateaux constants suivis de sauts verticaux à `00:00Z` sur lesquels `detectLocalExtrema` applique des règles de plateau (`validationStatistics.ts:241-265`), faussant la détection des pics prédits et les métriques de timing.

### 3.4 Module solunaire (`calculateSolunar`)

Dans `harmonicTideProvider.ts:170-211` (et à l'identique pour les périodes dans `simulatedTideProvider.ts:120-163`) :
- L'illumination lunaire (`((1 - cos(phaseRatio * 2 * PI)) / 2) * 100`) et la qualification de phase (`New Moon`, ..., `Waning Crescent`) dérivent du mois synodique moyen à `00:00Z` (pour `MoroccanHarmonicTideProvider`) ou à l'instant courant (pour `SimulatedTideProvider`).
- Les fenêtres **`majorPeriods` (`['06:15 - 08:15', '18:45 - 20:45']`) et `minorPeriods` (`['00:30 - 01:30', '12:30 - 13:30']`) sont strictement codées en dur**. Astronomiquement, les périodes solunaires majeures sont centrées sur les transits lunaires supérieur et inférieur (qui avancent d'environ ~50 min/jour et dépendent de la longitude), et les périodes mineures sur le lever et le coucher de la Lune. Des chaînes fixes invariantes dans le temps et l'espace sont scientifiquement fausses.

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

Observations critiques :
1. **Champ mort `meanAmplitudeMeters` :** Déclaré sur `MoroccanTideStation` (`moroccanTideStations.ts:18`), il n'est **jamais lu** par `harmonicTideProvider.ts`, qui calcule `currentAmplitude = currentRangeMeters / 2` à partir de `neapRangeMeters` et `springRangeMeters`. De plus, pour plusieurs stations, `2 * meanAmplitudeMeters` ne correspond même pas à la moyenne `(springRange + neapRange) / 2` (ex. Tanger : `2 * 0.50 = 1.00` vs `(1.35 + 0.70)/2 = 1.025` ; Dakhla : `2 * 1.00 = 2.00` vs `(2.70 + 1.20)/2 = 1.95`).
2. **Incohérence de phase géographique sur Dakhla vs Casablanca :** Les valeurs `lunitidalIntervalHours` croissent artificiellement du nord au sud (`1.25 -> 2.10 -> 2.30 -> 2.45 -> 2.80`). Or les fiches portuaires publiques de l'Agence Nationale des Ports (ANP) indiquent que **le port de Dakhla est rattaché à Casablanca avec une avance horaire d'environ `1h35` sur Casablanca** (propagation de l'onde de marée atlantique du sud vers le nord le long de la côte nord-ouest africaine), et un marnage usuel de `0,25 m` à `2,50 m` (jusqu'à `3 m` en grandes marées). Le modèle actuel place donc Dakhla **en retard** (+42 min sur `lunitidalIntervalHours`) alors que la marée réelle y est en avance.
3. **Absence de datum vertical typé sur `MoroccanTideStation` :** Le commentaire (`line 15`) mentionne « relative to reference datum » sans préciser s'il s'agit de `ZH` (Zéro Hydrographique), `LAT`, `CD` ou `MSL`. C'est seulement lors du seed dans `hydrographicRepository.ts:761` que `'ZH'` est attribué sans preuve de nivellement (`CONFIGURED`).

### 4.2 Limites géographiques (`250 km` vs `isMoroccanCoastalRegion`) et zones aveugles

La sélection géographique (`moroccanTideStations.ts:130-149`) calcule la distance orthodromique Haversine ($R = 6371\text{ km}$, arrondi à `0.1 km`) vers les 5 stations et bascule vers `SimulatedTideProvider` si `minDistance > 250 km`. Or, dans `src/domain/marineModels.ts:267-273`, la boîte englobante `isMoroccanCoastalRegion` couvre `latitude ∈ [20.0, 36.5]`, `longitude ∈ [-18.0, -1.0]`.

Calculs Haversine exacts (exécutés sur la fonction `calculateDistanceKm` réelle) pour des ports et zones côtières marocaines représentatives :

| Localité côtière marocaine | Coordonnées | Station la plus proche | Distance exacte | Couvert (`<= 250 km`) ? | Observations physiques |
| :--- | :---: | :--- | :---: | :---: | :--- |
| **Saïdia (Méditerranée Est)** | `35.09, -2.23` | `tanger-med` | **`309.1 km`** | **Non (Simulated)** | Côtes méditerranéennes marocaines basculées sur le fallback simulé à marnage atlantique (`~2.2 m`) ! |
| **Nador / Beni Enzar (Méditerranée)** | `35.27, -2.93` | `tanger-med` | `242.4 km` | Oui | Rattaché au détroit de Gibraltar (`1.35 m` vives-eaux), alors que Nador est en régime micro-tidal méditerranéen (`< 0.5 m`). |
| **Al Hoceïma (Méditerranée)** | `35.25, -3.93` | `tanger-med` | `158.8 km` | Oui | Même biais de régime détroit vs Méditerranée occidentale. |
| **Rabat (Atlantique Nord)** | `34.03, -6.84` | `casablanca-port` | `84.9 km` | Oui | Aucune station n'existe pour `'Atlantic North'` malgré la présence de cette valeur dans le type `region`. |
| **Sidi Ifni (Atlantique Sud)** | `29.38, -10.17` | `agadir-port` | `127.2 km` | Oui | Zone côtière sud rattachée à Agadir. |
| **Tan-Tan Plage / El Ouatia** | `28.50, -11.33` | `agadir-port` | **`270.2 km`** | **Non (Simulated)** | Angle mort côtier marocain. |
| **Tarfaya** | `27.94, -12.92` | `agadir-port` | **`422.7 km`** | **Non (Simulated)** | Angle mort majeur (~660 km de façade Agadir–Dakhla non couverte). |
| **Laâyoune / El Marsa** | `27.10, -13.42` | `dakhla-bay` | **`452.5 km`** | **Non (Simulated)** | Port majeur du littoral saharien renvoyé vers `SimulatedTideProvider`. |
| **Boujdour** | `26.13, -14.49` | `dakhla-bay` | **`304.8 km`** | **Non (Simulated)** | Angle mort côtier marocain. |
| **Lagouira / Cap Blanc** | `20.83, -17.09` | `dakhla-bay` | **`342.8 km`** | **Non (Simulated)** | Extrême sud de la zone côtière marocaine renvoyé vers `SimulatedTideProvider`. |

### 4.3 Comportement du fallback simulé (`SimulatedTideProvider`) et cache (`MarineService`)

- **`SimulatedTideProvider` (`src/services/marine/providers/simulatedTideProvider.ts`) :**
  - `baseHour = Math.abs(Math.sin(day)) * 4 + 1` (`line 52`) : dépend **uniquement du quantième du mois (`1..31`)** ! Le `8` de n'importe quel mois et de n'importe quelle année produit exactement les mêmes heures de marée (`04:15`, `10:28`, `16:40`, `22:55` UTC) et les mêmes hauteurs fixes (`0.65 m`, `2.85 m`, `0.72 m`, `2.90 m`) partout sur Terre (y compris en Méditerranée micro-tidale).
  - `currentTide` (`lines 81-91`) dépend exclusivement de `targetDate.getUTCHours()` selon 4 plages horaires statiques (`4..8 Rising 2.1`, `9..12 High 2.8`, `13..17 Falling 1.5`, sinon `Low 0.7`), complètement **décorrélé** des `tideEvents` du jour !
  - `confidenceScore: 0.3` (`line 112`) est arbitraire (aucune méthode statistique ne le fonde), bien que `provenance.quality === 'simulated'` et `isSimulatedFallback === true` assurent la transparence contractuelle et limitent le cache à `60 s`.
- **Comportement du cache `MarineService.getTides` (`src/services/marineService.ts:187-226`) :**
  - La clé `tides:<providerId>:<lat>:<lon>:<ISO>` (`cacheKey.ts:37`) utilise les coordonnées et l'instant exacts à la milliseconde près (évite les collisions d'arrondi, mais limite la réutilisation entre requêtes voisines à 500 entrées LRU).
  - Note de conception : si le cache est servi, l'objet cloné voit `cached.location` et `cached.provenance.coordinates` réassignés, ce qui est sans effet tant que la clé contient déjà `lat`/`lon` exacts.

---

## 5. Matrice de provenance scientifique et classification de vérification

Règle stricte : seules les sources effectivement consultées dans le dépôt ou via recherche documentaire vérifiée dans le cadre de cet audit sont citées ci-dessous.

| Élément audité | Valeur / Formule dans le code | Sources consultées | Classification | Justification détaillée |
| :--- | :--- | :--- | :---: | :--- |
| **Mois synodique moyen** | `29.530588 j` (`harmonicTideProvider.ts:52`) / `29.53058770576 j` (`simulatedTideProvider.ts:14`) | Meeus (*Astronomical Algorithms*) / NASA Eclipse Web Site / NOAA | **`VERIFIED`** | Valeur moyenne astronomique reconnue du mois synodique à J2000 (~29,530588853 j). |
| **Époque Nouvelle Lune** | `2000-01-06T18:14:00Z` (`harmonicTideProvider.ts:51`, `simulatedTideProvider.ts:13`) | Ephemerides / Meeus Lunation 0 (`LN=0`) | **`VERIFIED`** | Instant historique exact de la première nouvelle lune de 2000 utilisé comme origine de lunaison. |
| **Période semi-diurne $M_2$** | `12.4206 h` (`harmonicTideProvider.ts:58`) | NOAA CO-OPS / Tidal harmonic theory ($24.8412 / 2\text{ h}$) | **`VERIFIED`** | Période exacte à 4 décimales de la composante lunaire semi-diurne principale $M_2$ (`12.4206012 h`). |
| **Rayon terrestre Haversine** | `R = 6371 km` (`moroccanTideStations.ts:108`) | IUGG (*International Union of Geodesy and Geophysics*) | **`VERIFIED`** | Rayon moyen volumique/surfacique standard IUGG pour calculs orthodromiques sphériques. |
| **Avance journalière lunaire** | `0.84 h/j` (`harmonicTideProvider.ts:71`) | Dérivée du jour lunaire moyen ($0.8412\text{ h/j}$) | **`PARTIALLY VERIFIED`** | Ordre de grandeur correct (~50,4 min vs 50,47 min/j), mais troncature causant une dérive de ~4,4 h par décennie et évaluation uniquement à 00:00Z. |
| **Modulation vives-eaux / mortes-eaux** | `(1 + cos(phase * 4 * PI)) / 2` linéaire (`harmonicTideProvider.ts:63-65`) | Pugh (*Tides, Surges and Mean Sea-Level*), Schureman (NOAA *SP 98*) | **`NOT VERIFIED`** | Modèle heuristique ignorant l'âge de la marée (retard syzygie -> vives-eaux) et la synthèse vectorielle $M_2+S_2+N_2$. |
| **Calcul de `t0` et séquence `High/Low`** | `t0 = (firstHW - 6.2103) mod 6.2103` + `Low` forcé (`harmonicTideProvider.ts:75-86`) | Analyse mathématique directe du code | **`NOT VERIFIED`** | Défaut algorithmique prouvé : inverse `High` et `Low` de 180° (~6,21 h) lorsque `firstHighWaterHours < 6.2103` (~50 % des jours). |
| **Interpolation linéaire & clamping bornes** | Interpolation droite + valeurs figées aux bornes (`harmonicTideProvider.ts:115-136`) | Hydrographie standard (courbe sinusoïdale / règle des douzièmes) | **`NOT VERIFIED`** | Erreur géométrique jusqu'à ~10,4 % du marnage (~0,38 m à Casablanca) et plateaux artificiels aux bornes de la journée UTC. |
| **Plancher basse mer `>= 0.2 m`** | `Math.max(0.2, ...)` (`harmonicTideProvider.ts:90`) | `MOROCCAN_WATER_LEVEL_BOUNDS` (`-2.0m..+12.0m`) ; SHOM/ANP | **`NOT VERIFIED`** | Seuil arbitraire non sourcé contredisant les décotes possibles sous le zéro. |
| **Périodes solunaires majeures/mineures** | `['06:15 - 08:15', '18:45 - 20:45']`, `['00:30 - 01:30', '12:30 - 13:30']` (`harmonicTideProvider.ts:208-209`) | Astronomie sphérique (transits/levers/couchers lunaires) | **`NOT VERIFIED`** | Chaînes statiques codées en dur, totalement indépendantes de la date et des coordonnées. |
| **Constantes des 5 stations (`MOROCCAN_TIDE_STATIONS`)** | `meanLevel`, `springRange`, `neapRange`, `lunitidalIntervalHours` (`moroccanTideStations.ts:31-102`) | Documentation publique ANP (Casablanca, Dakhla, Agadir, Tanger), SHOM, UHSLC/GLOSS | **`NOT VERIFIED`** | Valeurs statiques non sourcées (`STATIC_THEORETICAL_REFERENCE`) ; `lunitidalIntervalHours` à Dakhla (`2.80` > `2.10` Casablanca) contredit l'avance d'1h35 documentée par l'ANP ; marnages proches de l'ordre de grandeur régional mais non certifiés par station ni rattachés à un datum vérifié. |
| **Seuil `<= 250 km` / couverture nationale** | Rayon `250 km` (`moroccanTideStations.ts:143`) vs `isMoroccanCoastalRegion` (`marineModels.ts:267-273`) | Calcul géodésique Haversine exact sur littoral marocain | **`NOT VERIFIED`** | Exclut Tan-Tan, Tarfaya, Laâyoune, Boujdour, Lagouira et Saïdia vers le fallback simulé ; assimile Nador/Al Hoceïma au détroit de Gibraltar. |
| **Fallback simulé (`SimulatedTideProvider`)** | `sin(day)`, paliers `getUTCHours()`, `confidenceScore=0.3` (`simulatedTideProvider.ts`) | Analyse directe du code | **`NOT VERIFIED`** | Générateur synthétique de secours (sans valeur physique/locale) ; correctement étiqueté `quality: 'simulated'`. |
| **Moteur de validation statistique (`validationStatistics.ts`)** | Bias, MAE, RMSE, StdDev, extrema 3 pts, règle $\Delta t_{\text{obs}} \le 15\text{ min}$ | NOAA CO-OPS, `docs/P2.4_STATISTICAL_METHODOLOGY.md` | **`VERIFIED`** *(formules mathématiques)* | Formules statistiques exactes et conformes aux pratiques CO-OPS ; toutefois, les résultats dépendent de la série prédictive défectueuse du provider actuel et manquent de mesures réelles en base. |
| **Critères de durée `720 obs / 29.53 j`** | `CALIBRATION_REQUIREMENTS` (`hydrographicModels.ts:285-288`) | Critère de Rayleigh (NOAA CO-OPS / DFO / Pugh) | **`PARTIALLY VERIFIED`** | `29.53 j` (1 lunaison) suffit pour une analyse harmonique de base et séparation $M_2/S_2$ et $K_1/O_1$, mais est **insuffisant** pour une calibration opérationnelle annuelle (369 j requis pour séparer $S_2/K_2$, $K_1/P_1$, $S_a/S_{sa}$ sans inférence). |
| **Allégation « Calibrated » (`marineService.ts:34`)** | Commentaire `// Calibrated Moroccan Harmonic Tide engine...` | Audit du code (`moroccanTideStations.ts`, `harmonicTideProvider.ts`, `empiricalValidationService.ts`) | **`NOT VERIFIED`** *(Faux)* | Contredit explicitement `isEmpiricallyCalibrated: false` et `EMPIRICAL_VALIDATION_STATUS = 'NOT_VERIFIED'`. |

---

## 6. Stratégie de validation empirique et spécification de fiabilisation par station

L'infrastructure P2.2/P2.4 existante (`HydrographicRepository`, `CsvIngestionEngine`, `EmpiricalValidationEngine`, `validationStatistics.ts`) fournit déjà les mécanismes de persistance SQLite WAL, d'audit de complétude horaire et de calcul statistique, mais **elle ne dispose d'aucun endpoint HTTP d'ingestion ni de séries marégraphiques réelles certifiées**.

### 6.1 Exigences de données et de références verticales (par station)

1. **Sources officielles cibles :**
   - Données marégraphiques physiques certifiées issues des réseaux institutionnels (**ANP**, **DPDPM**, **DMN**, **SHOMAR**) ou d'archives hydrographiques internationales reconnues (**SHOM**, **UHSLC / GLOSS**, **IHM** pour la zone du détroit).
   - Aucune série issue de modèle numérique ou de repli simulé ne doit entrer dans la validation (`qualityTier === 'observed'`, `dataStatus === 'observation'`, `isSimulatedFallback === false`, déjà contrôlé par `empiricalValidationService.ts:396-409`).
2. **Référentiel vertical obligatoire et nivellement (`ZH` / `LAT` / `CD` / `MSL`) :**
   - Chaque station physique doit disposer d'un datum vertical déclaré et relié au **Nivellement Général du Maroc (NGM)** ou au **Zéro Hydrographique (ZH)** local via `referenceOffsetMeters` et un `DatumVerificationBenchmarkProof` complet à 5 champs (`tideValidationModels.ts:34-40`).
   - Tant que `datumVerificationStatus !== 'INDEPENDENTLY_VERIFIED'`, la classification de jeu de données reste plafonnée à `MARGINAL` (règle déjà implémentée dans `empiricalValidationService.ts:859,901-911`) et **aucune calibration ne peut être activée**.
   - Les stations marocaines devront distinguer explicitement leur bassin hydrodynamique réel : `Mediterranean` (Nador / Al Hoceïma), `Strait / Gibraltar` (Tanger-Med / Tanger), `Atlantic North` (Kénitra / Rabat-Salé), `Atlantic Central` (Casablanca / El Jadida / Safi / Essaouira), `Atlantic South` (Agadir / Sidi Ifni / Tan-Tan), `Sahara` (Tarfaya / Laâyoune / Boujdour / Dakhla / Lagouira).

### 6.2 Exigences de couverture temporelle et de résolution

Il faut distinguer **deux niveaux d'exigence** selon l'objectif scientifique :

| Niveau | Durée minimale | Résolution temporelle | Complétude | Justification (Critère de Rayleigh & NOAA CO-OPS) |
| :--- | :--- | :--- | :--- | :--- |
| **Niveau A — Audit de conformité court-terme (existant P2.4)** | $\ge 29.53\text{ j}$ (`CALIBRATION_REQUIREMENTS.MIN_SPAN_DAYS`, $\ge 720$ paires) | $\le 15\text{ min}$ pour valider les heures d'étale (`validationStatistics.ts:345`) ; $60\text{ min}$ acceptable uniquement pour les niveaux horaires | $\ge 85.0\%$ de créneaux horaires couverts (fenêtre $\pm 30\text{ min}$, `empiricalValidationService.ts:850`) | Couvre un cycle synodique complet (vives-eaux / mortes-eaux) et permet d'évaluer $M_2, S_2, K_1, O_1$ sous réserve d'inférence pour les paires proches ($S_2/K_2$, $K_1/P_1$). |
| **Niveau B — Calibration harmonique opérationnelle (cible future)** | $\ge 369\text{ jours}$ continus (1 an complet + marge Rayleigh) | $\le 10\text{ min}$ ou $6\text{ min}$ (standard NOAA NWLON / marégraphes radar) | $\ge 90.0\%$ sur chaque mois calendaire et aucune lacune continue $> 72\text{ h}$ | Résout séparément les composantes proches ($S_2/K_2$, $K_1/P_1$, $M_2/N_2$) ainsi que les ondes saisonnières $S_a, S_{sa}$ et l'âge réel de la marée, tout en permettant le calcul des facteurs nodaux $(f, u)$. |

*Note critique sur l'infrastructure actuelle :* Le garde-fou `MAX_PREDICTION_POINTS = 50_000` (`validationWorkload.ts:6`) permet exactement $50\,000 \times 10\text{ min} \approx 347,2\text{ jours}$ à résolution `10 min`, ce qui est **légèrement inférieur à 369 jours** (369 j à 10 min = `53 136` points). Une validation annuelle à résolution `10 min` nécessitera donc un découpage fenêtré ou un relèvement maîtrisé de ce plafond dans le futur ticket dédié.

### 6.3 Protocole statistique et critères d'acceptation recommandés (distingués de l'existant)

1. **Métriques déjà calculées par le moteur (`validationStatistics.ts` — `VERIFIED` mathématiquement) :**
   - Niveaux horaires/instantanés ($e_i = \hat{y}_i - y_i$) : `biasMeters`, `maeMeters`, `rmseMeters`, `standardDeviationMeters`, `maxAbsoluteErrorMeters`, `minAbsoluteErrorMeters`.
   - Extrema (`High` / `Low` dans $\pm 180\text{ min}$) : `meanPeakHeightErrorMeters`, `peakHeightRmseMeters`, `meanPeakTimingErrorMinutes`, `peakTimingRmseMinutes`, compteurs `unmatchedObservedPeaks` / `unmatchedPredictedPeaks`, indicateur `isTimingResolutionScientificallyDefensible` ($\Delta t_{\text{obs}} \le 15\text{ min}$).
   - Traçabilité stricte des rejets : 9 compteurs mutuellement exclusifs (`DATUM_MISMATCH`, `DATUM_NOT_VERIFIED`, `INVALID_PROVENANCE`, `INVALID_UNIT`, `INVALID_COORDINATES`, `INVALID_TIMESTAMP`, `DUPLICATE_TIMESTAMP`, `OUT_OF_BOUNDS`, `INSUFFICIENT_COVERAGE`).

2. **Seuils de validation cibles proposés *(non présents dans le code — à ratifier avant activation de la calibration)* :**
   - **Validation hors-échantillon obligatoire (*out-of-sample*) :** séparation stricte entre période de calibration (ex. année $N$, ou premiers 80 % / 369 j) et période de test aveugle (ex. mois/année $N+1$ couvrant au minimum une syzygie d'équinoxe et une quadrature).
   - **Critères d'acceptation par station côtière ouverte (ordre de grandeur hydrographique proposé à titre d'objectif d'ingénierie, à confirmer selon le bruit météorologique local) :**
     - Biais résiduel $|\text{Bias}| \le 0.05\text{ m}$ (vérifie l'absence de décalage de datum `ZH`/`MSL`).
     - RMSE global des niveaux d'eau (hors surcotes météorologiques majeures, ou sur marée astronomique reconstruite) : $\text{RMSE} \le 0.15\text{ m}$ en façade atlantique, $\le 0.08\text{ m}$ en Méditerranée micro-tidale.
     - Erreur de hauteur aux pleines/basses mers : $|\Delta h| \le 0.20\text{ m}$ sur $\ge 90\%$ des extrema appariés (`peakHeightRmseMeters` $\le 0.15\text{ m}$).
     - Erreur temporelle aux pleines/basses mers (uniquement si $\Delta t_{\text{obs}} \le 15\text{ min}$) : `peakTimingRmseMinutes` $\le 15\text{ min}$, `|meanPeakTimingErrorMinutes|` $\le 10\text{ min}$, et `unmatchedObservedPeaks === 0` sur série continue.
     - Taux d'exclusion observé (hors données météorologiques extrêmes documentées) $< 2\%$ sur les séries certifiées.
   - **Gouvernance de promotion :** tant qu'une station ne satisfait pas ces seuils sur jeu de test indépendant avec `suitability.classification === 'SUITABLE'` et `datumVerificationStatus === 'INDEPENDENTLY_VERIFIED'`, `isEmpiricallyCalibrated` doit rester `false` et `EMPIRICAL_VALIDATION_STATUS` à `'NOT_VERIFIED'`.

---

## 7. Découpage atomique et ordonné des futurs tickets Backend

Les tickets ci-dessous sont strictement atomiques, non chevauchants, bornés au Backend et ordonnés par dépendances techniques :

| Ordre | Ticket proposé | Périmètre exact et livrables | Dépendances | Critère de sortie |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **`MARINE-TIDES-02` — Correction critique des défauts mathématiques du provider actuel** | Corriger `marineService.ts:34` (commentaire mensonger) ; corriger le bug d'inversion `t0` / `High↔Low` (`harmonicTideProvider.ts:75-86`) ; remplacer l'interpolation linéaire + clamping plat aux bornes par une courbe sinusoïdale continue sur fenêtre élargie `[J-1, J+1]` ; supprimer le plancher arbitraire `Math.max(0.2, ...)` ; nettoyer le champ mort `meanAmplitudeMeters` ; corriger les périodes solunaires codées en dur par un calcul astronomique réel du transit lunaire local (ou marquer explicitement non calculé sans casser le DTO Android). | Aucune (`MARINE-TIDES-01`) | Zéro discontinuité à `00:00Z`, zéro inversion `High/Low`, `currentTide` cohérent avec les `tideEvents`, tests unitaires de continuité sur 365 jours. |
| **2** | **`MARINE-TIDES-03` — Couverture côtière marocaine, bassins hydrodynamiques et normalisation des stations** | Ajouter le `verticalDatum` explicite sur `MoroccanTideStation` ; ajouter des stations de référence manquantes (`Atlantic North` : Rabat/Kénitra ; `Mediterranean` : Al Hoceïma/Nador ; `Sahara` : Tarfaya/Laâyoune/Boujdour) et corriger l'incohérence d'ordre de phase sur Dakhla vs Casablanca ; réviser le rayon/algorithme d'affectation côtière pour éviter le basculement des ports marocains dans `SimulatedTideProvider`. | `MARINE-TIDES-02` | Couverture complète de `isMoroccanCoastalRegion` le long du littoral sans bascule involontaire sur `SimulatedTideProvider`, schéma DTO Android inchangé. |
| **3** | **`MARINE-TIDES-04` — Moteur harmonique multi-composantes réel (synthèse de Fourier + facteurs nodaux)** | Remplacer l'équation mono-périodique ($M_2$ seul) par un véritable synthétiseur harmonique ($Z_0, M_2, S_2, N_2, K_2, K_1, O_1, P_1, Q_1, M_4, MS_4$ + arguments d'équilibre astronomique $V_0$ + corrections nodales $f, u$ + âge de la marée naturel par superposition vectorielle). Conserver `parameterOrigin: 'STATIC_THEORETICAL_REFERENCE'` / `isEmpiricallyCalibrated: false` tant que les constantes ne sont pas validées empiriquement. | `MARINE-TIDES-02`, `MARINE-TIDES-03` | Synthèse harmonique multi-composantes vérifiable sur jeux de référence théoriques (ex. comparaison analytique avec composantes connues), interface `ITidePredictionProvider` inchangée. |
| **4** | **`MARINE-TIDES-05` — Pipeline d'ingestion ADMIN sécurisé et gestion des preuves hydrographiques** | Exposer des endpoints ADMIN sécurisés (RBAC + rate-limit + validation Zod) autour de `CsvIngestionEngine` (`POST /api/v1/hydrographic/stations/:stationId/observations/import`), de l'enregistrement de `DatumVerificationBenchmarkProof` et de la gestion des lots (`GET /batches/:batchId`) ; ajuster si nécessaire le fenêtrage ou la limite `MAX_PREDICTION_POINTS` pour autoriser des validations sur 369 jours à pas de 10 min. | Aucune bloquante (parallélisable après `01`, conseillé avant `06`) | Ingestion CSV authentifiée, traçabilité `ingestion_batches`, preuve de datum enregistrable et vérifiable, zéro régression P2.4. |
| **5** | **`MARINE-TIDES-06` — Campagne d'ingestion et validation empirique par station (ANP / SHOM / UHSLC)** | Ingérer les séries historiques certifiées ($\ge 1$ an par station prioritaire, pas $\le 15\text{ min}$, datum `ZH` vérifié) ; exécuter les campagnes de validation `EmpiricalValidationEngine` en mode hors-échantillon ; analyser Bias, MAE, RMSE et PeakTimingRMSE par port et produire le rapport de conformité empirique. | `MARINE-TIDES-04`, `MARINE-TIDES-05` | Jeux `SUITABLE` persistés pour les stations cibles, métriques empiriques documentées, écarts résiduels quantifiés. |
| **6** | **`MARINE-TIDES-07` — Porte de gouvernance et activation contrôlée de la calibration par station** | Implémenter un registre de jeux harmoniques versionnés par station conditionnant le passage à `parameterOrigin: 'EMPIRICALLY_CALIBRATED'`, `isEmpiricallyCalibrated: true` et `EMPIRICAL_VALIDATION_STATUS = 'EMPIRICALLY_VALIDATED'` uniquement lorsqu'un run `SUITABLE` vérifié hors-échantillon respecte tous les seuils hydrographiques ratifiés ; calculer un `confidenceScore` scientifiquement corrélé au RMSE validé (et le laisser omis pour toute station non certifiée). | `MARINE-TIDES-06` | Promotion par station traçable et réversible, rétrogradation automatique vers statut non vérifié en cas de dérive ou d'absence de preuve. |

---

## 8. Contraintes de non-modification et périmètre vérifié

- **Périmètre fichier :** Seul `docs/MARINE_TIDE_RELIABILITY_AUDIT.md` a été créé. Aucun fichier source (`src/`), de test (`tests/`), de migration SQLite ou de configuration (`package.json`, `metadata.json`) n'a été modifié.
- **Verrous de production préservés :** `isCalibrationEnabled` demeure verrouillé à `false` dans `src/domain/hydrographicModels.ts`, `src/domain/tideValidationModels.ts` et `src/services/hydrographic/empiricalValidationService.ts` ; le statut empirique demeure `'NOT_VERIFIED'`.
- **Tests applicatifs :** Aucune exécution de suite de tests applicatifs n'est revendiquée dans le cadre de cet audit documentaire.
