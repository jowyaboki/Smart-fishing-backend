import { getDatabase } from '../data/database';
import { FishingKnot, FishSpecies } from '../domain/models';
import { PersistedDataCorruptionError, parsePersistedJson } from '../utils/persistedJson';

interface FishSpeciesRow {
  id: string;
  common_name: string;
  scientific_name: string;
  moroccan_name: string | null;
  category: FishSpecies['category'];
  preferred_bait: string | null;
  optimal_tide: string;
  optimal_water_temp_min: number;
  optimal_water_temp_max: number;
  optimal_wind_max_kmh: number;
  description: string;
  min_legal_size_cm: number | null;
}

interface FishingKnotRow {
  id: string;
  name: string;
  purpose: string;
  difficulty: FishingKnot['difficulty'];
  strength_percentage: number;
  instructions: string | null;
}

function parseEncyclopediaStringList(
  raw: string | null | undefined,
  entity: 'fish_species' | 'fishing_knots',
  field: 'preferred_bait' | 'instructions',
  recordId: string
): string[] {
  const parsed = parsePersistedJson(raw, entity, field, recordId);
  if (!Array.isArray(parsed)) {
    throw new PersistedDataCorruptionError(entity, field, recordId, 'expected JSON array');
  }
  for (let i = 0; i < parsed.length; i++) {
    if (typeof parsed[i] !== 'string') {
      throw new PersistedDataCorruptionError(
        entity,
        field,
        recordId,
        `expected string element at index ${i}`
      );
    }
  }
  return parsed as string[];
}

function mapSpeciesRow(r: FishSpeciesRow): FishSpecies {
  return {
    id: r.id,
    commonName: r.common_name,
    scientificName: r.scientific_name,
    moroccanName: r.moroccan_name || undefined,
    category: r.category,
    preferredBait: parseEncyclopediaStringList(r.preferred_bait, 'fish_species', 'preferred_bait', r.id),
    optimalTide: r.optimal_tide,
    optimalWaterTempMin: r.optimal_water_temp_min,
    optimalWaterTempMax: r.optimal_water_temp_max,
    optimalWindMaxKmh: r.optimal_wind_max_kmh,
    description: r.description,
    minLegalSizeCm: r.min_legal_size_cm !== null ? r.min_legal_size_cm : undefined,
  };
}

function mapKnotRow(k: FishingKnotRow): FishingKnot {
  return {
    id: k.id,
    name: k.name,
    purpose: k.purpose,
    difficulty: k.difficulty,
    strengthPercentage: k.strength_percentage,
    instructions: parseEncyclopediaStringList(k.instructions, 'fishing_knots', 'instructions', k.id),
  };
}

export class EncyclopediaService {
  public static getAllSpecies(category?: string): FishSpecies[] {
    const db = getDatabase();
    let query = 'SELECT * FROM fish_species';
    const params: string[] = [];

    if (category) {
      query += ' WHERE category = ?';
      params.push(category);
    }
    query += ' ORDER BY common_name ASC';

    const rows = db.prepare(query).all(...params) as FishSpeciesRow[];
    return rows.map(mapSpeciesRow);
  }

  public static getSpeciesById(id: string): FishSpecies | null {
    const db = getDatabase();
    const r = db.prepare('SELECT * FROM fish_species WHERE id = ?').get(id) as
      | FishSpeciesRow
      | undefined;
    if (!r) return null;

    return mapSpeciesRow(r);
  }

  public static getAllKnots(): FishingKnot[] {
    const db = getDatabase();
    const rows = db.prepare('SELECT * FROM fishing_knots ORDER BY name ASC').all() as FishingKnotRow[];
    return rows.map(mapKnotRow);
  }

  public static getKnotById(id: string): FishingKnot | null {
    const db = getDatabase();
    const k = db.prepare('SELECT * FROM fishing_knots WHERE id = ?').get(id) as
      | FishingKnotRow
      | undefined;
    if (!k) return null;

    return mapKnotRow(k);
  }
}
