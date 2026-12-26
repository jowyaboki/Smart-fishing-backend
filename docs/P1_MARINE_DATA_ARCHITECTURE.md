# Smart Fishing Morocco — P1 Architecture Specification
## Marine Data Reliability & Tide Prediction Architecture

**Milestone:** P1
**Status:** Approved Architecture Blueprint
**Authors:** Principal Backend Architecture Team
**Target Systems:** Express / TypeScript Backend, Native Android Client (MVVM/Retrofit)

---

## 1. Architectural Vision & Core Principles

The marine data subsystem powers the mission-critical core of Smart Fishing Morocco. Anglers, artisanal fishermen, and coastal sports enthusiasts rely on wave forecasts, wind speeds, tidal heights, and solunar indices for trip planning and coastal safety.

The target P1 architecture replaces static, tightly coupled logic with a resilient, modular, and transparent domain architecture governed by four non-negotiable principles:

1. **Truth in Provenance (Zero Silent Deception):**
   Every piece of environmental or tidal data must declare its origin, timestamp, and quality tier. Synthetically generated or mathematically approximated data must never masquerade as verified measurements or official hydrographic predictions.
2. **Backward Compatibility Guarantee:**
   The native Android client must continue functioning without modification. All existing response properties, structures, and types in `GET /api/v1/marine/forecast` and `GET /api/v1/marine/tides` are preserved verbatim. Provenance and reliability indicators are added as non-breaking, additive fields.
3. **Resilience & Fault Isolation:**
   External provider latency, rate limiting, or network partitions must never crash the service or block client requests beyond 3.5 seconds. A circuit breaker and freshness-aware cache isolate external volatility.
4. **Zero Unnecessary Dependencies:**
   Built entirely using native TypeScript, Node.js 20+ features (`fetch`, `AbortSignal`), and existing project libraries (`express`, `zod`).

---

## 2. High-Level System Architecture

```
                       ┌─────────────────────────────────────────┐
                       │           Android Mobile App            │
                       │           (Retrofit Clients)            │
                       └────────────────────┬────────────────────┘
                                            │ HTTP / JSON
                                            ▼
                       ┌─────────────────────────────────────────┐
                       │        Express Routing Layer            │
                       │  - validateQuery (Zod Schema Validation)│
                       │  - /api/v1/marine/forecast              │
                       │  - /api/v1/marine/tides                 │
                       └────────────────────┬────────────────────┘
                                            │
                                            ▼
                       ┌─────────────────────────────────────────┐
                       │          Marine Domain Service          │
                       │  - Orchestration & Query Normalization  │
                       │  - Degradation & Provenance Enrichment  │
                       └──────────────┬──────────────────┬───────┘
                                      │                  │
                ┌─────────────────────┴──────┐    ┌──────┴────────────────────┐
                ▼                            ▼    ▼                           ▼
  ┌───────────────────────────┐ ┌──────────────────────────┐ ┌────────────────────────────┐
  │  Freshness-Aware LRU Cache│ │ Resilience Circuit Breaker│ │  Moroccan Spot Resolver    │
  │  - Fresh TTL (15m - 6h)   │ │ - CLOSED, OPEN, HALF-OPEN│ │  - Shore geo-bounding box  │
  │  - Stale TTL (up to 24h)  │ │ - Failure count & timeout│ │  - Station mapping         │
  │  - Fallback TTL (60s max) │ │ - Fast fallback trigger  │ └────────────────────────────┘
  └───────────────────────────┘ └──────────────────────────┘
                │                            │
                └──────────────┬─────────────┘
                               ▼
  ┌────────────────────────────────────────────────────────────────────────┐
  │                     Provider Adapter Subsystem                         │
  │                                                                        │
  │   ┌───────────────────────────────┐  ┌───────────────────────────────┐ │
  │   │   IMarineForecastProvider     │  │    ITidePredictionProvider    │ │
  │   └──────┬─────────────────┬──────┘  └──────┬─────────────────┬──────┘ │
  │          │                 │                │                 │        │
  │          ▼                 ▼                ▼                 ▼        │
  │  ┌───────────────┐ ┌───────────────┐┌───────────────┐ ┌──────────────┐ │
  │  │  Open-Meteo   │ │  Simulated    ││ Harmonic Tide │ │  Simulated   │ │
  │  │ Marine Adapter│ │ Marine Adapter││ Port Adapter  │ │ Tide Adapter │ │
  │  └───────┬───────┘ └───────────────┘└───────┬───────┘ └──────────────┘ │
  └──────────┼──────────────────────────────────┼──────────────────────────┘
             ▼                                  ▼
   [Open-Meteo REST APIs]             [Moroccan Ports Harmonic Tables]
   - Marine Waves Model               - Casablanca, Mohammedia, Tanger,
   - High-Res Weather Model             Agadir, Safi, Essaouira, Dakhla
```

---

## 3. Data Quality Tiers & Semantics

Every marine and tidal payload returned by the system MUST be tagged with one of five standardized `DataQualityTier` values.

```typescript
export type DataQualityTier =
  | 'observed'
  | 'astronomical_forecast'
  | 'numerical_forecast'
  | 'estimated'
  | 'simulated';
```

### 3.1 Strict Classification Rules

| Tier | Semantics & Source | Application in Smart Fishing Morocco | Strict Rules & Prohibitions |
| :--- | :--- | :--- | :--- |
| **`observed`** | Direct physical measurement from coastal telemetry, radar, buoys, or tide gauges. | Real-time coastal weather stations or physical tide gauge records. | **Never assign** to mathematical tide projections or weather model forecasts. Requires physical sensor timestamp and station ID. |
| **`astronomical_forecast`** | Gravitational predictions derived from known harmonic tidal constituents (M2, S2, N2, K1, etc.) for defined reference ports. | Harmonic tide predictions for static theoretical Moroccan coastal reference ports (e.g., Casablanca, Tanger Med, Agadir, Dakhla). These parameters are not empirically calibrated. | **Must not** be labeled as `observed`. Reflects pure gravitational tide without storm surge or barometric pressure anomalies. |
| **`numerical_forecast`** | Atmospheric and hydrodynamic simulation models computed via numerical weather prediction (NWP) engines. | Open-Meteo marine wave models (ECMWF, GFS, ICON-EU) and atmospheric forecasts. | Assigned when external API succeeds and yields model calculations for offshore/coastal grids. |
| **`estimated`** | Spatial/temporal interpolation or secondary proxy calculations derived from nearby primary stations. | Tide calculations for a coastal point interpolated between two known reference ports. The current implementation uses the nearest 250 km station rather than interpolation. Stale-cache degradation is not implemented; unavailability falls back to simulated data. | Must indicate the reference station distance or simulated fallback status in metadata. |
| **`simulated`** | Synthetic, algorithmic, or empirical fallback approximations generated when all authoritative providers and caches are unavailable. | Sine-wave fallback wave generators or generic semi-diurnal empirical formulas. | **MANDATORY DISCLAIMER:** Must include human-readable disclaimer and `isSimulatedFallback: true`. Must **never** be presented without explicit fallback markings. |

---

## 4. Normalized Domain Model & Provenance Schema

### 4.1 Provenance Metadata Schema

```typescript
export interface DataProvenance {
  /** Identifier of the data engine or upstream provider */
  provider: 'open-meteo' | 'moroccan-harmonic-engine' | 'synthetic-fallback-engine' | string;
  /** ISO 8601 timestamp when data was fetched or generated by backend */
  retrievedAt: string;
  /** Strict classification of data accuracy and origin */
  quality: DataQualityTier;
  /** Primary reference tidal station or buoy ID (if applicable) */
  stationId?: string;
  /** Friendly station or coastal sector name */
  stationName?: string;
  /** Geographic coordinates associated with this data point */
  coordinates: {
    latitude: number;
    longitude: number;
  };
  /** Physical units of measurement */
  units: {
    waveHeight: 'm';
    wavePeriod: 's';
    windSpeed: 'km/h';
    tideHeight: 'm';
    surfaceTemperature: 'celsius';
    pressure: 'hpa';
  };
  /** Explicit safety flag: true if synthetic fallback was used */
  isSimulatedFallback: boolean;
  /** Confidence score between 0.0 (unreliable synthetic) and 1.0 (verified high-res) */
  confidenceScore?: number; // 0.0 - 1.0; optional and omitted when no verified scientific/statistical scoring methodology exists
  /** True if data is served from an expired cache entry during upstream outage */
  isStale?: boolean;
  /** Human-readable disclaimer or limitation notice */
  disclaimer?: string;
}
```

### 4.2 Forecast Domain Model (100% Backward-Compatible)

```typescript
export interface HourlyCondition {
  time: string;                     // ISO 8601 string (e.g., '2026-11-08T06:00:00Z')
  waveHeightMeters: number;
  wavePeriodSeconds: number;
  waveDirectionDegrees: number;
  windSpeedKmh: number;
  windDirectionDegrees: number;
  surfaceTemperatureCelsius: number;
  pressureHpa: number;
}

export interface DailyMarineSummary {
  maxWaveHeight: number;
  minWaveHeight: number;
  avgWindSpeed: number;
  recommendedTime: string;
}

export interface MarineForecastResponse {
  /** Existing fields required by Android */
  location: {
    latitude: number;
    longitude: number;
    name?: string;
  };
  hourly: HourlyCondition[];
  dailySummary: DailyMarineSummary;

  /** New non-breaking additive metadata */
  provenance: DataProvenance;
}
```

### 4.3 Tide Domain Model (100% Backward-Compatible)

```typescript
export type TideType = 'Rising' | 'High' | 'Falling' | 'Low';

export interface TideEvent {
  time: string;                     // ISO 8601 string
  type: TideType;
  heightMeters: number;
}

export interface SolunarRating {
  moonPhase: string;
  moonIlluminationPercentage: number;
  rating: number;                   // 0 - 100 score
  majorPeriods: string[];
  minorPeriods: string[];
}

export interface TidePredictionResponse {
  /** Existing fields required by Android */
  location: {
    latitude: number;
    longitude: number;
  };
  date: string;                     // YYYY-MM-DD
  currentTide: {
    type: TideType;
    heightMeters: number;
  };
  tideEvents: TideEvent[];
  solunar: SolunarRating;

  /** New non-breaking additive metadata */
  provenance: DataProvenance;
  disclaimer?: string;
}
```

---

## 5. Provider Abstraction Subsystem

To eliminate tight coupling and allow seamless mocking in unit tests, external integrations are encapsulated behind standard TypeScript interfaces.

### 5.1 `IMarineForecastProvider` Interface

```typescript
export interface MarineForecastParams {
  latitude: number;
  longitude: number;
  days: number;
  timeoutMs?: number;
}

export interface IMarineForecastProvider {
  readonly providerId: string;
  getForecast(params: MarineForecastParams): Promise<MarineForecastResponse>;
  isAvailable(): Promise<boolean>;
}
```

#### Implemented Adapters:
1. **`OpenMeteoMarineAdapter`**:
   - Queries Open-Meteo Marine & Weather APIs in parallel with independent signal timeouts.
   - Graceful partial assembly: if wave data succeeds but atmospheric pressure fails, falls back only for missing fields rather than dumping the whole payload.
   - Sets `quality: 'numerical_forecast'`, `confidenceScore: 0.90`.
2. **`SimulatedMarineAdapter`**:
   - Algorithmic fallback producing physically plausible wave/wind cycles for the Moroccan Atlantic/Mediterranean coastline.
   - Sets `quality: 'simulated'`, `isSimulatedFallback: true`, `confidenceScore: 0.25`.
   - Mandatory disclaimer: *"Simulated estimate: Upstream atmospheric models unavailable. Do not use for navigation or cliff safety."*

### 5.2 `ITidePredictionProvider` Interface

```typescript
export interface TidePredictionParams {
  latitude: number;
  longitude: number;
  targetDate: Date;
}

export interface ITidePredictionProvider {
  readonly providerId: string;
  getTidePrediction(params: TidePredictionParams): Promise<TidePredictionResponse>;
}
```

#### Implemented Adapters:
1. **`MoroccanHarmonicTideAdapter`**:
   - Implements harmonic constituent tide predictions from static theoretical parameters for major Moroccan coastal reference ports (not empirically calibrated):
     - **Tanger / Mediterranean** (Micro-tidal: 0.8m - 1.4m range)
     - **Casablanca / Mohammedia** (Semi-diurnal meso-tidal: 1.2m - 3.8m range)
     - **Safi / Essaouira** (Semi-diurnal meso-tidal: 1.1m - 3.6m range)
     - **Agadir / Taghazout** (Semi-diurnal meso-tidal: 1.0m - 3.4m range)
     - **Dakhla / Western Sahara** (Semi-diurnal meso-tidal: 0.9m - 2.8m range)
   - Assigns the nearest port station based on haversine distance.
   - Computes tide heights, high/low inflection points, and current flow direction (`Rising`, `High`, `Falling`, `Low`).
   - Sets `quality: 'astronomical_forecast'`, `stationId: port.id`, `isEmpiricallyCalibrated: false`, `parameterOrigin: 'STATIC_THEORETICAL_REFERENCE'`; it does not set `confidenceScore`.
2. **`SimulatedTideAdapter`**:
   - Fallback when coordinates are outside the 250 km coverage of any theoretical reference station.
   - Sets `quality: 'simulated'`, `isSimulatedFallback: true`, `confidenceScore: 0.30`.
   - Explicit disclaimer explaining that predictions are synthetic approximations.

---

## 6. Resilience, Caching, and Circuit Breaker Specification

### 6.1 Circuit Breaker Pattern

To prevent cascading timeouts, thread starvation, and thundering-herd issues when upstream providers experience degraded performance or outages:

```
          [Failure Count >= 3]
  CLOSED ────────────────────────► OPEN
    ▲                               │
    │ [Success]                     │ [Cooldown: 30s elapsed]
    │                               ▼
    └────────────────────────── HALF-OPEN
          [Probe Fails] ───► (back to OPEN)
```

#### Circuit Breaker Configuration:
- **Failure Threshold:** 3 consecutive errors (timeouts, HTTP 5xx, network socket reset).
- **Reset Timeout (Cooldown):** 30,000 ms (30 seconds).
- **Execution Timeout:** 3,500 ms per HTTP attempt via `AbortSignal.timeout(3500)`.
- **Fast-Fail in `OPEN` State:** When the circuit is OPEN, requests immediately bypass the external network and fall back to the simulated adapter in < 1 ms. Current code does not serve stale cache entries.
- **Probe in `HALF-OPEN` State:** After cooldown, a single trial request is permitted through to the upstream provider. If successful, the circuit resets to `CLOSED`. If it fails, the circuit resets to `OPEN` for another 30 seconds.

### 6.2 Bounded Caching and TTL Rules

To solve the memory-leak and cache-poisoning risks identified in the audit:

1. **Bounded Storage:**
   - In-memory LRU map capped at 500 entries (protects Node.js heap memory).
2. **Distinct TTL Rules by Quality Tier:**
   - **Numerical Forecast (`numerical_forecast`):** Fresh TTL = 30 minutes. No stale tier is implemented.
   - **Astronomical Tides (`astronomical_forecast`):** Fresh TTL = 12 hours. No stale tier is implemented.
   - **Simulated Fallback (`simulated`):** Maximum TTL = **60 seconds**.
3. **Stale-While-Revalidate Status:**
   - Current code does not implement stale-while-revalidate or serve expired cache entries. Expired entries are not used; live failure falls through to the next provider or simulated fallback.
   - `provenance.isStale` is an optional schema field, but the current marine providers/cache do not set it.
   - Returning simulated fallback data is the implemented safety behavior when live data is unavailable.

---

## 7. Geolocation & Marine Domain Boundary Validation

Landlocked inland queries (e.g., Marrakech, Ouarzazate) are not rejected by a marine-specific coastal distance rule. Current tide/forecast providers select a station/forecast model by haversine distance and have no coastal-bbox inland rejection. `isMoroccanCoastalRegion` exists in the tidal domain but is not wired into marine request handling. Practical behavior is a 250 km nearest-station fallback for tides and an Open-Meteo forecast attempt for valid coordinates; no HTTP 400 inland-coast error is produced by the implemented marine routes.

---

## 8. Android Client Verification & Contract Safety Matrix

| Client Component | API Route | Expected Types | Compatibility Impact | Verification Action |
| :--- | :--- | :--- | :--- | :--- |
| `MarineForecastScreen` | `GET /api/v1/marine/forecast` | `location`, `hourly[]`, `dailySummary` | **Zero Breaking Changes.** All fields match existing types. `provenance` is an additional root field. | Unit test with Android-identical JSON schema validator. |
| `TidePredictionScreen` | `GET /api/v1/marine/tides` | `location`, `date`, `currentTide`, `tideEvents[]`, `solunar` | **Zero Breaking Changes.** `provenance` and `disclaimer` added as additive properties. | Unit test verifying exact key set. |
| `FishingScoreEngine` | `POST /api/v1/fishing/score` | `finalScore`, `breakdown`, `safety` | **Unchanged.** Unaffected by marine refactor. | Existing `tests/scoringEngine.test.ts` passes untouched. |
