import type { Database as DatabaseType } from 'better-sqlite3';
import { getDatabase } from '../../data/database';
import type { FishSpecies } from '../../domain/models';
import type { TaxonomyLanguageTag, TaxonomyNameType } from '../../domain/taxonomyModels';
import { PersistedDataCorruptionError, parsePersistedJson } from '../../utils/persistedJson';
import {
  normalizeMultilingualName,
  normalizeScientificName,
  stripArabicDefiniteArticle,
  toPhoneticKey,
  toTranslitKey,
} from './nameNormalization';

export type EncyclopediaSearchLanguage =
  | 'all'
  | 'fr'
  | 'en'
  | 'ar'
  | 'ary-Arab'
  | 'ary-Latn'
  | 'la-x-taxon';

export type EncyclopediaSearchMatchKind =
  | 'EXACT_SCIENTIFIC'
  | 'EXACT_SYNONYM'
  | 'EXACT_VERNACULAR'
  | 'NORMALIZED_MATCH'
  | 'TRANSLITERATION'
  | 'PREFIX'
  | 'TOKEN_PARTIAL'
  | 'OPEN_NOMENCLATURE';

export type EncyclopediaMatchedField =
  | 'scientificName'
  | 'commonName'
  | 'moroccanName'
  | 'taxonomyName';

export interface EncyclopediaSearchParams {
  q: string;
  lang?: EncyclopediaSearchLanguage;
  category?: FishSpecies['category'];
  limit?: number;
}

export interface EncyclopediaSearchResultItem {
  species: FishSpecies;
  match: {
    kind: EncyclopediaSearchMatchKind;
    matchedField: EncyclopediaMatchedField;
    languageTag: TaxonomyLanguageTag | string;
    rank: number;
  };
}

export interface EncyclopediaSearchResponse {
  query: string;
  normalizedQuery: string;
  searchBackend: 'indexed_sql';
  count: number;
  ambiguous: boolean;
  results: EncyclopediaSearchResultItem[];
}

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

interface PublishedTaxonomyNameRow {
  species_id: string;
  name_type: TaxonomyNameType;
  language_tag: string;
  raw_name: string;
  normalized_name: string;
  search_key: string;
  translit_key: string | null;
}

interface SearchableEntry {
  field: EncyclopediaMatchedField;
  languageTag: string;
  nameType: TaxonomyNameType;
  rawName: string;
  normalizedName: string;
  searchKey: string;
  translitKey: string | null;
  phoneticKey: string | null;
  arabicArticleStrippedKey: string | null;
}

interface MatchCandidate {
  species: FishSpecies;
  kind: EncyclopediaSearchMatchKind;
  matchedField: EncyclopediaMatchedField;
  languageTag: string;
  priority: number;
  matchedKey: string;
}

const MATCH_PRIORITY: Readonly<Record<EncyclopediaSearchMatchKind, number>> = {
  EXACT_SCIENTIFIC: 1,
  EXACT_SYNONYM: 2,
  EXACT_VERNACULAR: 3,
  NORMALIZED_MATCH: 4,
  TRANSLITERATION: 5,
  PREFIX: 6,
  TOKEN_PARTIAL: 7,
  OPEN_NOMENCLATURE: 8,
};

function parsePreferredBait(raw: string | null, recordId: string): string[] {
  const parsed = parsePersistedJson(raw, 'fish_species', 'preferred_bait', recordId);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new PersistedDataCorruptionError(
      'fish_species',
      'preferred_bait',
      recordId,
      'expected JSON string array'
    );
  }
  return parsed as string[];
}

function mapSpeciesRow(row: FishSpeciesRow): FishSpecies {
  return {
    id: row.id,
    commonName: row.common_name,
    scientificName: row.scientific_name,
    moroccanName: row.moroccan_name || undefined,
    category: row.category,
    preferredBait: parsePreferredBait(row.preferred_bait, row.id),
    optimalTide: row.optimal_tide,
    optimalWaterTempMin: row.optimal_water_temp_min,
    optimalWaterTempMax: row.optimal_water_temp_max,
    optimalWindMaxKmh: row.optimal_wind_max_kmh,
    description: row.description,
    minLegalSizeCm: row.min_legal_size_cm !== null ? row.min_legal_size_cm : undefined,
  };
}

function extractAliases(raw: string): string[] {
  const aliases: string[] = [raw.trim()];
  // Split parenthetical notes like "Loubina (Loup de mer)"
  const parenMatches = raw.match(/\(([^)]+)\)/g);
  if (parenMatches) {
    const withoutParens = raw.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (withoutParens) aliases.push(withoutParens);
    for (const match of parenMatches) {
      const inner = match.slice(1, -1).trim();
      if (inner) aliases.push(inner);
    }
  }
  // Split slash-separated alternatives like "Meagre / Corvina"
  const expanded: string[] = [];
  for (const candidate of aliases) {
    if (candidate.includes('/')) {
      for (const part of candidate.split('/')) {
        const trimmed = part.trim();
        if (trimmed) expanded.push(trimmed);
      }
    }
  }
  return Array.from(new Set([...aliases, ...expanded].filter(Boolean)));
}

function inferMoroccanAliasLanguageTag(alias: string): TaxonomyLanguageTag {
  const lower = alias.toLowerCase();
  if (/[\u0600-\u06FF]/.test(alias)) {
    return 'ary-Arab';
  }
  // French multi-word or accented vernacular phrases commonly stored alongside Darija in seed data
  if (/\s/.test(lower) && (lower.includes(' de ') || lower.includes(' du ') || lower.includes('royale'))) {
    return 'fr';
  }
  if (lower === 'courbine' || lower === 'dorade royale' || lower === 'loup de mer') {
    return 'fr';
  }
  return 'ary-Latn';
}

function buildSpeciesEntries(
  species: FishSpecies,
  publishedTaxonomyNames: readonly PublishedTaxonomyNameRow[]
): SearchableEntry[] {
  const entries: SearchableEntry[] = [];

  // Scientific name (canonical + normalized)
  const sci = normalizeScientificName(species.scientificName);
  entries.push({
    field: 'scientificName',
    languageTag: 'la-x-taxon',
    nameType: 'SCIENTIFIC_ACCEPTED',
    rawName: species.scientificName,
    normalizedName: sci.scientificNameKey,
    searchKey: sci.scientificNameKey,
    translitKey: null,
    phoneticKey: null,
    arabicArticleStrippedKey: null,
  });

  // Common name (English in fish_species)
  for (const alias of extractAliases(species.commonName)) {
    const norm = normalizeMultilingualName(alias, 'en');
    entries.push({
      field: 'commonName',
      languageTag: 'en',
      nameType: 'VERNACULAR',
      rawName: norm.rawName,
      normalizedName: norm.normalizedName,
      searchKey: norm.searchKey,
      translitKey: norm.translitKey,
      phoneticKey: norm.phoneticKey,
      arabicArticleStrippedKey: norm.arabicArticleStrippedKey,
    });
  }

  // Moroccan name (may contain Darija + French alias)
  if (species.moroccanName) {
    for (const alias of extractAliases(species.moroccanName)) {
      const langTag = inferMoroccanAliasLanguageTag(alias);
      const norm = normalizeMultilingualName(alias, langTag);
      entries.push({
        field: 'moroccanName',
        languageTag: langTag,
        nameType: 'VERNACULAR',
        rawName: norm.rawName,
        normalizedName: norm.normalizedName,
        searchKey: norm.searchKey,
        translitKey: norm.translitKey ?? toTranslitKey(alias),
        phoneticKey: norm.phoneticKey ?? toPhoneticKey(alias),
        arabicArticleStrippedKey: norm.arabicArticleStrippedKey,
      });
    }
  }

  // Published taxonomy names ONLY (never PENDING_REVIEW, APPROVED, REJECTED, DUPLICATE, WITHDRAWN)
  for (const nameRow of publishedTaxonomyNames) {
    const isArabic = /[\u0600-\u06FF]/.test(nameRow.raw_name);
    const derivedTranslit =
      nameRow.translit_key ?? (!isArabic && nameRow.language_tag === 'ary-Latn' ? toTranslitKey(nameRow.raw_name) : null);
    entries.push({
      field: 'taxonomyName',
      languageTag: nameRow.language_tag,
      nameType: nameRow.name_type,
      rawName: nameRow.raw_name,
      normalizedName: nameRow.normalized_name,
      searchKey: nameRow.search_key,
      translitKey: derivedTranslit,
      phoneticKey: !isArabic && nameRow.name_type === 'VERNACULAR' ? toPhoneticKey(nameRow.raw_name) : null,
      arabicArticleStrippedKey: isArabic ? stripArabicDefiniteArticle(nameRow.search_key) : null,
    });
  }

  return entries;
}

function matchesLanguageFilter(entryLang: string, filterLang: EncyclopediaSearchLanguage): boolean {
  if (filterLang === 'all') return true;
  if (entryLang === filterLang) return true;
  // Allow Arabic standard and Darija Arabic cross-matching when explicitly filtering Arabic
  if (filterLang === 'ar' && entryLang === 'ar') return true;
  if (filterLang === 'ary-Arab' && entryLang === 'ary-Arab') return true;
  return false;
}

function evaluateEntryMatch(
  entry: SearchableEntry,
  queryNorm: ReturnType<typeof normalizeMultilingualName>,
  querySci: ReturnType<typeof normalizeScientificName>,
  queryTranslit: string,
  queryPhonetic: string
): { kind: EncyclopediaSearchMatchKind; matchedKey: string } | null {
  const qSearch = queryNorm.searchKey;
  const qNorm = queryNorm.normalizedName;
  const qSciKey = querySci.scientificNameKey;

  if (!qSearch) return null;

  // Open nomenclature scientific query (e.g. "Diplodus sp." or "Diplodus spp.")
  // Never falsely auto-resolve to an exact single species match.
  if (querySci.isOpenNomenclature && entry.nameType === 'SCIENTIFIC_ACCEPTED') {
    const genus = qSciKey.split(' ')[0];
    if (genus && genus.length >= 2 && entry.searchKey.startsWith(`${genus} `)) {
      return { kind: 'OPEN_NOMENCLATURE', matchedKey: genus };
    }
    return null;
  }

  // Exact scientific / synonym match
  if (entry.nameType === 'SCIENTIFIC_ACCEPTED') {
    if (qSciKey && entry.searchKey === qSciKey) {
      return { kind: 'EXACT_SCIENTIFIC', matchedKey: entry.searchKey };
    }
  } else if (entry.nameType === 'SCIENTIFIC_SYNONYM') {
    if (qSciKey && entry.searchKey === qSciKey) {
      return { kind: 'EXACT_SYNONYM', matchedKey: entry.searchKey };
    }
  } else {
    // Exact vernacular match (normalized form equality)
    if (entry.normalizedName === qNorm) {
      return { kind: 'EXACT_VERNACULAR', matchedKey: entry.searchKey };
    }
  }

  // Accent-/diacritic-/harakat-insensitive exact key equality
  if (entry.searchKey === qSearch || (qSciKey && entry.searchKey === qSciKey)) {
    return { kind: 'NORMALIZED_MATCH', matchedKey: entry.searchKey };
  }

  // Secondary Arabic definite article stripped comparison (never exact match)
  if (entry.arabicArticleStrippedKey || queryNorm.arabicArticleStrippedKey) {
    const entryStem = entry.arabicArticleStrippedKey ?? entry.searchKey;
    const queryStem = queryNorm.arabicArticleStrippedKey ?? qSearch;
    if (entryStem && queryStem && entryStem === queryStem) {
      return { kind: 'NORMALIZED_MATCH', matchedKey: entryStem };
    }
  }

  // Transliteration / Arabizi match (Latin script only)
  if (queryNorm.script !== 'ARAB' && entry.translitKey) {
    if (entry.translitKey === queryTranslit) {
      return { kind: 'TRANSLITERATION', matchedKey: entry.translitKey };
    }
  }

  // Tertiary phonetic key match for Darija/transliterated variants (e.g. sergho/sarghou, courbine/kourbina)
  if (
    queryNorm.script !== 'ARAB' &&
    entry.nameType === 'VERNACULAR' &&
    entry.phoneticKey &&
    queryPhonetic.length >= 3 &&
    entry.phoneticKey === queryPhonetic
  ) {
    return { kind: 'TRANSLITERATION', matchedKey: entry.phoneticKey };
  }

  // Prefix match (search_key or translit_key)
  if (qSearch.length >= 2) {
    if (entry.searchKey.startsWith(qSearch)) {
      return { kind: 'PREFIX', matchedKey: qSearch };
    }
    if (
      entry.arabicArticleStrippedKey &&
      entry.arabicArticleStrippedKey.startsWith(queryNorm.arabicArticleStrippedKey ?? qSearch)
    ) {
      return { kind: 'PREFIX', matchedKey: queryNorm.arabicArticleStrippedKey ?? qSearch };
    }
    if (queryNorm.script !== 'ARAB' && entry.translitKey && entry.translitKey.startsWith(queryTranslit) && queryTranslit.length >= 3) {
      return { kind: 'PREFIX', matchedKey: queryTranslit };
    }
  }

  // Token-level match for multi-word names (e.g. searching "seabass" matches "European Seabass")
  if (qSearch.length >= 3) {
    const entryTokens = entry.searchKey.split(' ').filter(Boolean);
    const queryTokens = qSearch.split(' ').filter(Boolean);
    if (queryTokens.every((qt) => entryTokens.some((et) => et === qt || et.startsWith(qt)))) {
      return { kind: 'TOKEN_PARTIAL', matchedKey: qSearch };
    }
    // Check Arabic article-stripped tokens as secondary fallback
    if (queryNorm.script === 'ARAB' && entry.arabicArticleStrippedKey) {
      const strippedEntryTokens = entry.arabicArticleStrippedKey.split(' ').filter(Boolean);
      const strippedQueryTokens = (queryNorm.arabicArticleStrippedKey ?? qSearch).split(' ').filter(Boolean);
      if (strippedQueryTokens.every((qt) => strippedEntryTokens.some((et) => et === qt))) {
        return { kind: 'TOKEN_PARTIAL', matchedKey: strippedQueryTokens.join(' ') };
      }
    }
  }

  return null;
}

/**
 * Deterministic, FTS5-free local multilingual search over officially published species only.
 * Never persists raw user queries and never exposes unpublished taxonomy candidates.
 */
export class LocalEncyclopediaSearchService {
  private readonly db?: DatabaseType;

  constructor(db?: DatabaseType) {
    this.db = db;
  }

  public search(params: EncyclopediaSearchParams): EncyclopediaSearchResponse {
    const db = this.db ?? getDatabase();
    const lang: EncyclopediaSearchLanguage = params.lang ?? 'all';
    const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 20)));

    const rawQuery = params.q.trim();
    const queryLangHint: TaxonomyLanguageTag = lang === 'all' ? 'und' : lang;
    const queryNorm = normalizeMultilingualName(rawQuery, queryLangHint);
    const querySci = normalizeScientificName(rawQuery);
    const queryTranslit = toTranslitKey(rawQuery);
    const queryPhonetic = toPhoneticKey(rawQuery);

    if (!queryNorm.searchKey) {
      return {
        query: rawQuery,
        normalizedQuery: '',
        searchBackend: 'indexed_sql',
        count: 0,
        ambiguous: false,
        results: [],
      };
    }

    // Fetch published species only from fish_species
    const speciesSql = params.category
      ? 'SELECT * FROM fish_species WHERE category = ? ORDER BY common_name ASC, id ASC'
      : 'SELECT * FROM fish_species ORDER BY common_name ASC, id ASC';
    const speciesRows = (
      params.category
        ? db.prepare(speciesSql).all(params.category)
        : db.prepare(speciesSql).all()
    ) as FishSpeciesRow[];

    if (speciesRows.length === 0) {
      return {
        query: rawQuery,
        normalizedQuery: queryNorm.searchKey,
        searchBackend: 'indexed_sql',
        count: 0,
        ambiguous: false,
        results: [],
      };
    }

    // Fetch ONLY names linked to explicitly PUBLISHED taxonomy candidates.
    // PENDING_REVIEW, APPROVED, REJECTED, DUPLICATE, and WITHDRAWN candidates are NEVER exposed.
    const publishedNamesBySpecies = new Map<string, PublishedTaxonomyNameRow[]>();
    const hasTaxonomyTables = Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'taxonomy_candidate_names'")
        .get()
    );

    if (hasTaxonomyTables) {
      const nameRows = db
        .prepare(
          `SELECT
             tc.published_species_id AS species_id,
             tcn.name_type,
             tcn.language_tag,
             tcn.raw_name,
             tcn.normalized_name,
             tcn.search_key,
             tcn.translit_key
           FROM taxonomy_candidate_names tcn
           INNER JOIN taxonomy_candidates tc ON tc.id = tcn.candidate_id
           INNER JOIN fish_species fs ON fs.id = tc.published_species_id
           WHERE tc.status = 'PUBLISHED'
             AND tc.published_species_id IS NOT NULL
           ORDER BY tc.published_species_id ASC, tcn.is_preferred DESC, tcn.id ASC`
        )
        .all() as PublishedTaxonomyNameRow[];

      for (const row of nameRows) {
        const list = publishedNamesBySpecies.get(row.species_id) ?? [];
        list.push(row);
        publishedNamesBySpecies.set(row.species_id, list);
      }
    }

    const bestMatches: MatchCandidate[] = [];

    for (const row of speciesRows) {
      const species = mapSpeciesRow(row);
      const entries = buildSpeciesEntries(species, publishedNamesBySpecies.get(species.id) ?? []);

      let bestForSpecies: MatchCandidate | null = null;

      for (const entry of entries) {
        if (!matchesLanguageFilter(entry.languageTag, lang)) {
          continue;
        }
        const evaluation = evaluateEntryMatch(
          entry,
          queryNorm,
          querySci,
          queryTranslit,
          queryPhonetic
        );
        if (!evaluation) continue;

        const priority = MATCH_PRIORITY[evaluation.kind];
        if (
          !bestForSpecies ||
          priority < bestForSpecies.priority ||
          (priority === bestForSpecies.priority && entry.field === 'scientificName')
        ) {
          bestForSpecies = {
            species,
            kind: evaluation.kind,
            matchedField: entry.field,
            languageTag: entry.languageTag,
            priority,
            matchedKey: evaluation.matchedKey,
          };
        }
      }

      if (bestForSpecies) {
        bestMatches.push(bestForSpecies);
      }
    }

    // Strictly deterministic sort: match priority, then commonName ASC, then id ASC
    bestMatches.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      const nameCmp = a.species.commonName.localeCompare(b.species.commonName, 'en');
      if (nameCmp !== 0) return nameCmp;
      return a.species.id.localeCompare(b.species.id, 'en');
    });

    const limited = bestMatches.slice(0, limit);
    const ambiguous =
      querySci.isOpenNomenclature
        ? bestMatches.length > 0
        : bestMatches.length > 1;

    const results: EncyclopediaSearchResultItem[] = limited.map((item, idx) => ({
      species: item.species,
      match: {
        kind: item.kind,
        matchedField: item.matchedField,
        languageTag: item.languageTag,
        rank: idx + 1,
      },
    }));

    return {
      query: rawQuery,
      normalizedQuery: querySci.isOpenNomenclature ? querySci.scientificNameKey : queryNorm.searchKey,
      searchBackend: 'indexed_sql',
      count: results.length,
      ambiguous,
      results,
    };
  }
}
