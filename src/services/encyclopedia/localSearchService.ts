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

export interface ParameterizedSqlQuery {
  sql: string;
  params: unknown[];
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

interface CompiledSearchQuery {
  rawQuery: string;
  lang: EncyclopediaSearchLanguage;
  category?: FishSpecies['category'];
  queryNorm: ReturnType<typeof normalizeMultilingualName>;
  querySci: ReturnType<typeof normalizeScientificName>;
  queryTranslit: string;
  queryPhonetic: string;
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

const MAX_PREFIX_PROBES = 24;
const SQL_IN_CHUNK_SIZE = 200;
const SQL_NOT_IN_MAX = 200;
const PREFIX_UPPER_SENTINEL = '\u{10FFFF}';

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
  const parenMatches = raw.match(/\(([^)]+)\)/g);
  if (parenMatches) {
    const withoutParens = raw.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (withoutParens) aliases.push(withoutParens);
    for (const match of parenMatches) {
      const inner = match.slice(1, -1).trim();
      if (inner) aliases.push(inner);
    }
  }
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

  if (querySci.isOpenNomenclature && entry.nameType === 'SCIENTIFIC_ACCEPTED') {
    const genus = qSciKey.split(' ')[0];
    if (genus && genus.length >= 2 && entry.searchKey.startsWith(`${genus} `)) {
      return { kind: 'OPEN_NOMENCLATURE', matchedKey: genus };
    }
    return null;
  }

  if (entry.nameType === 'SCIENTIFIC_ACCEPTED') {
    if (qSciKey && entry.searchKey === qSciKey) {
      return { kind: 'EXACT_SCIENTIFIC', matchedKey: entry.searchKey };
    }
  } else if (entry.nameType === 'SCIENTIFIC_SYNONYM') {
    if (qSciKey && entry.searchKey === qSciKey) {
      return { kind: 'EXACT_SYNONYM', matchedKey: entry.searchKey };
    }
  } else {
    if (entry.normalizedName === qNorm) {
      return { kind: 'EXACT_VERNACULAR', matchedKey: entry.searchKey };
    }
  }

  if (entry.searchKey === qSearch || (qSciKey && entry.searchKey === qSciKey)) {
    return { kind: 'NORMALIZED_MATCH', matchedKey: entry.searchKey };
  }

  if (entry.arabicArticleStrippedKey || queryNorm.arabicArticleStrippedKey) {
    const entryStem = entry.arabicArticleStrippedKey ?? entry.searchKey;
    const queryStem = queryNorm.arabicArticleStrippedKey ?? qSearch;
    if (entryStem && queryStem && entryStem === queryStem) {
      return { kind: 'NORMALIZED_MATCH', matchedKey: entryStem };
    }
  }

  if (queryNorm.script !== 'ARAB' && entry.translitKey) {
    if (entry.translitKey === queryTranslit) {
      return { kind: 'TRANSLITERATION', matchedKey: entry.translitKey };
    }
  }

  if (
    queryNorm.script !== 'ARAB' &&
    entry.nameType === 'VERNACULAR' &&
    entry.phoneticKey &&
    queryPhonetic.length >= 3 &&
    entry.phoneticKey === queryPhonetic
  ) {
    return { kind: 'TRANSLITERATION', matchedKey: entry.phoneticKey };
  }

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

  if (qSearch.length >= 3) {
    const entryTokens = entry.searchKey.split(' ').filter(Boolean);
    const queryTokens = qSearch.split(' ').filter(Boolean);
    if (queryTokens.every((qt) => entryTokens.some((et) => et === qt || et.startsWith(qt)))) {
      return { kind: 'TOKEN_PARTIAL', matchedKey: qSearch };
    }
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

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function computePrefixUpperBound(prefix: string): string {
  return `${prefix}${PREFIX_UPPER_SENTINEL}`;
}

function pushUnique(target: string[], seen: Set<string>, value: string, max: number): void {
  const trimmed = value.trim();
  if (!trimmed || seen.has(trimmed) || target.length >= max) return;
  seen.add(trimmed);
  target.push(trimmed);
}

/**
 * Generates a small, strictly bounded set of deterministic transliteration / orthographic
 * prefix probes for B-tree range lookups on Latin/Darija/Arabizi catalog names.
 */
function buildLatinTranslitPrefixProbes(rawQuery: string, searchKey: string, translitKey: string): string[] {
  const probes: string[] = [];
  const seen = new Set<string>();

  const seeds = [rawQuery.toLowerCase().trim(), searchKey, translitKey];
  for (const s of seeds) {
    pushUnique(probes, seen, s, MAX_PREFIX_PROBES);
  }

  // Stem trailing 'a' / 'e' for multi-char vernacular variants (e.g. "kourbina" -> "courbin")
  const expandable: string[] = [...probes];
  for (const base of expandable) {
    if (base.length >= 5 && /[aeo]$/.test(base)) {
      pushUnique(probes, seen, base.slice(0, -1), MAX_PREFIX_PROBES);
    }
  }

  // Controlled single-substitution expansions for common Darija / French spellings
  const rules: Array<[RegExp, string]> = [
    [/ou/g, 'u'],
    [/u/g, 'ou'],
    [/oo/g, 'u'],
    [/^k/g, 'c'],
    [/^c/g, 'k'],
    [/k/g, 'q'],
    [/q/g, 'k'],
    [/sh/g, 'ch'],
    [/ch/g, 'sh'],
    [/f/g, 'ph'],
    [/ph/g, 'f'],
    [/j/g, 'dj'],
    [/o$/g, 'ou'],
    [/ou$/g, 'o'],
    [/a$/g, 'e'],
    [/e$/g, 'a'],
  ];

  const queue: string[] = [translitKey, searchKey];
  for (let qi = 0; qi < queue.length && probes.length < MAX_PREFIX_PROBES; qi++) {
    const candidate = queue[qi];
    if (!candidate || candidate.length < 3) continue;
    for (const [pattern, replacement] of rules) {
      if (probes.length >= MAX_PREFIX_PROBES) break;
      pattern.lastIndex = 0;
      if (!pattern.test(candidate)) continue;
      pattern.lastIndex = 0;
      const variant = candidate.replace(pattern, replacement);
      if (variant !== candidate && !seen.has(variant)) {
        pushUnique(probes, seen, variant, MAX_PREFIX_PROBES);
        queue.push(variant);
        if (variant.length >= 5 && /[aeo]$/.test(variant)) {
          pushUnique(probes, seen, variant.slice(0, -1), MAX_PREFIX_PROBES);
        }
      }
    }
  }

  // Handle single unstressed vowel interchange on short single words (e.g. "sergho" <-> "sarghou")
  if (translitKey.length >= 4 && !translitKey.includes(' ') && /^[a-z]+$/.test(translitKey)) {
    const vowelSwap = (word: string, from: string, to: string) => {
      const idx = word.indexOf(from);
      if (idx > 0 && idx < word.length - 1) {
        const swapped = `${word.slice(0, idx)}${to}${word.slice(idx + 1)}`;
        pushUnique(probes, seen, swapped, MAX_PREFIX_PROBES);
        if (swapped.endsWith('o')) {
          pushUnique(probes, seen, `${swapped.slice(0, -1)}ou`, MAX_PREFIX_PROBES);
        } else if (swapped.endsWith('u')) {
          pushUnique(probes, seen, `${swapped}o`, MAX_PREFIX_PROBES);
          pushUnique(probes, seen, `${swapped.slice(0, -1)}o`, MAX_PREFIX_PROBES);
          pushUnique(probes, seen, `${swapped.slice(0, -1)}ou`, MAX_PREFIX_PROBES);
        }
      }
    };
    vowelSwap(translitKey, 'e', 'a');
    vowelSwap(translitKey, 'a', 'e');
  }

  // Prune redundant longer probes already covered by a shorter prefix of length >= 4
  const pruned: string[] = [];
  for (const probe of probes) {
    const isSubsumed =
      probe !== rawQuery.toLowerCase().trim() &&
      probe !== searchKey &&
      probes.some((other) => other.length >= 4 && other !== probe && probe.startsWith(other));
    if (!isSubsumed) {
      pruned.push(probe);
    }
  }

  return pruned;
}

function buildTranslitExactProbes(translitKey: string): string[] {
  const probes: string[] = [];
  const seen = new Set<string>();
  pushUnique(probes, seen, translitKey, 12);

  if (translitKey.length >= 4) {
    const altC = translitKey.replace(/^k/, 'c');
    const altK = translitKey.replace(/^c/, 'k');
    const altU = translitKey.replace(/o/g, 'u');
    const altO = translitKey.replace(/u/g, 'o');
    pushUnique(probes, seen, altC, 12);
    pushUnique(probes, seen, altK, 12);
    pushUnique(probes, seen, altU, 12);
    pushUnique(probes, seen, altO, 12);
    for (const base of [translitKey, altU, altO]) {
      if (base.length >= 4 && base.endsWith('e')) {
        pushUnique(probes, seen, base.slice(0, -1), 12);
      } else if (base.length >= 4 && !base.endsWith('e')) {
        pushUnique(probes, seen, `${base}e`, 12);
      }
      if (base.includes('a')) pushUnique(probes, seen, base.replace('a', 'e'), 12);
      if (base.includes('e')) pushUnique(probes, seen, base.replace('e', 'a'), 12);
    }
  }

  return probes;
}

function buildArabicPrefixProbes(searchKey: string, arabicArticleStrippedKey: string | null): string[] {
  const probes: string[] = [];
  const seen = new Set<string>();
  pushUnique(probes, seen, searchKey, 8);
  if (arabicArticleStrippedKey) {
    pushUnique(probes, seen, arabicArticleStrippedKey, 8);
  }
  const words = searchKey.split(' ').filter(Boolean);
  if (words.length > 0 && !words[0].startsWith('\u0627\u0644') && words[0].length >= 2) {
    const withArticle = [`\u0627\u0644${words[0]}`, ...words.slice(1)].join(' ');
    pushUnique(probes, seen, withArticle, 8);
  }
  return probes;
}

function compileSearchQuery(params: EncyclopediaSearchParams): CompiledSearchQuery {
  const lang: EncyclopediaSearchLanguage = params.lang ?? 'all';
  const rawQuery = params.q.trim();
  const queryLangHint: TaxonomyLanguageTag = lang === 'all' ? 'und' : lang;
  const queryNorm = normalizeMultilingualName(rawQuery, queryLangHint);
  const querySci = normalizeScientificName(rawQuery);
  const queryTranslit = toTranslitKey(rawQuery);
  const queryPhonetic = toPhoneticKey(rawQuery);

  return {
    rawQuery,
    lang,
    category: params.category,
    queryNorm,
    querySci,
    queryTranslit,
    queryPhonetic,
  };
}

/**
 * Builds an indexed SQL query strictly targeting published taxonomy_candidate_names
 * via idx_tcn_normalized_name, idx_tcn_search_key, and idx_tcn_translit_key.
 * PENDING_REVIEW, APPROVED, REJECTED, DUPLICATE, and WITHDRAWN candidates are NEVER exposed.
 */
export function buildIndexedTaxonomyNameQuery(compiled: CompiledSearchQuery): ParameterizedSqlQuery | null {
  const { queryNorm, querySci, queryTranslit, lang, category } = compiled;
  const qSearch = queryNorm.searchKey;
  if (!qSearch) return null;

  const branches: string[] = [];
  const params: unknown[] = [];

  const buildBranch = (predicate: string, predicateParams: unknown[]): void => {
    const filters: string[] = [
      "tc.status = 'PUBLISHED'",
      'tc.published_species_id IS NOT NULL',
      predicate,
    ];
    const branchParams: unknown[] = [...predicateParams];
    if (lang !== 'all') {
      filters.push('tcn.language_tag = ?');
      branchParams.push(lang);
    }
    if (category) {
      filters.push('fs.category = ?');
      branchParams.push(category);
    }
    branches.push(
      `SELECT tc.published_species_id AS species_id
       FROM taxonomy_candidate_names tcn
       INNER JOIN taxonomy_candidates tc ON tc.id = tcn.candidate_id
       INNER JOIN fish_species fs ON fs.id = tc.published_species_id
       WHERE ${filters.join(' AND ')}`
    );
    params.push(...branchParams);
  };

  if (querySci.isOpenNomenclature) {
    const genus = querySci.scientificNameKey.split(' ')[0];
    if (!genus || genus.length < 2) return null;
    const prefix = `${genus} `;
    buildBranch(
      "tcn.name_type = 'SCIENTIFIC_ACCEPTED' AND tcn.search_key >= ? AND tcn.search_key < ?",
      [prefix, computePrefixUpperBound(prefix)]
    );
  } else {
    // 1. idx_tcn_normalized_name (exact precision match)
    if (queryNorm.normalizedName) {
      buildBranch('tcn.normalized_name = ?', [queryNorm.normalizedName]);
    }

    // 2. idx_tcn_search_key (exact or B-tree range prefix match + Arabic definite article variants)
    const searchProbes =
      queryNorm.script === 'ARAB'
        ? buildArabicPrefixProbes(qSearch, queryNorm.arabicArticleStrippedKey)
        : Array.from(new Set([qSearch, querySci.scientificNameKey].filter(Boolean)));

    for (const probe of searchProbes) {
      if (probe.length >= 2) {
        buildBranch('tcn.search_key >= ? AND tcn.search_key < ?', [
          probe,
          computePrefixUpperBound(probe),
        ]);
      } else {
        buildBranch('tcn.search_key = ?', [probe]);
      }
    }

    // 3. idx_tcn_translit_key (partial index for Latin/Darija/Arabizi transliteration)
    if (queryNorm.script !== 'ARAB' && queryTranslit) {
      if (queryTranslit.length >= 3) {
        buildBranch('tcn.translit_key IS NOT NULL AND tcn.translit_key >= ? AND tcn.translit_key < ?', [
          queryTranslit,
          computePrefixUpperBound(queryTranslit),
        ]);
        const exactProbes = buildTranslitExactProbes(queryTranslit);
        for (const probe of exactProbes) {
          if (probe === queryTranslit) continue;
          buildBranch('tcn.translit_key IS NOT NULL AND tcn.translit_key = ?', [probe]);
        }
      } else {
        buildBranch('tcn.translit_key IS NOT NULL AND tcn.translit_key = ?', [queryTranslit]);
      }
    }
  }

  if (branches.length === 0) return null;
  return {
    sql: `SELECT DISTINCT species_id FROM (${branches.join('\nUNION\n')})`,
    params,
  };
}

/**
 * Builds an indexed SQL query against fish_species using COLLATE NOCASE B-tree indexes:
 * idx_fish_species_scientific_name_nocase, idx_fish_species_common_name_nocase,
 * and idx_fish_species_moroccan_name_nocase.
 */
export function buildIndexedFishSpeciesQuery(compiled: CompiledSearchQuery): ParameterizedSqlQuery | null {
  const { rawQuery, queryNorm, querySci, queryTranslit, lang, category } = compiled;
  const qSearch = queryNorm.searchKey;
  if (!qSearch) return null;

  const branches: string[] = [];
  const params: unknown[] = [];

  const buildBranch = (predicate: string, predicateParams: unknown[]): void => {
    const filters: string[] = [predicate];
    const branchParams: unknown[] = [...predicateParams];
    if (category) {
      filters.push('category = ?');
      branchParams.push(category);
    }
    branches.push(`SELECT id AS species_id FROM fish_species WHERE ${filters.join(' AND ')}`);
    params.push(...branchParams);
  };

  if (querySci.isOpenNomenclature) {
    if (lang !== 'all' && lang !== 'la-x-taxon') return null;
    const genus = querySci.scientificNameKey.split(' ')[0];
    if (!genus || genus.length < 2) return null;
    const prefix = `${genus} `;
    buildBranch(
      'scientific_name COLLATE NOCASE >= ? AND scientific_name COLLATE NOCASE < ?',
      [prefix, computePrefixUpperBound(prefix)]
    );
  } else {
    const rawLower = rawQuery.toLowerCase();

    // Scientific name index
    if (lang === 'all' || lang === 'la-x-taxon') {
      const sciProbes = Array.from(new Set([querySci.scientificNameKey, qSearch].filter(Boolean)));
      for (const probe of sciProbes) {
        if (probe.length >= 2) {
          buildBranch(
            'scientific_name COLLATE NOCASE >= ? AND scientific_name COLLATE NOCASE < ?',
            [probe, computePrefixUpperBound(probe)]
          );
        } else {
          buildBranch('scientific_name COLLATE NOCASE = ?', [probe]);
        }
      }
    }

    // English common name index
    if (lang === 'all' || lang === 'en') {
      const commonProbes = Array.from(
        new Set(
          [
            rawLower,
            qSearch,
            qSearch.includes(' ') ? qSearch.replace(/ /g, '-') : '',
          ].filter(Boolean)
        )
      );
      for (const probe of commonProbes) {
        if (probe.length >= 2) {
          buildBranch(
            'common_name COLLATE NOCASE >= ? AND common_name COLLATE NOCASE < ?',
            [probe, computePrefixUpperBound(probe)]
          );
        } else {
          buildBranch('common_name COLLATE NOCASE = ?', [probe]);
        }
      }
    }

    // Moroccan / Darija / French catalog name index (partial index WHERE moroccan_name IS NOT NULL)
    if (lang === 'all' || lang === 'ary-Latn' || lang === 'ary-Arab' || lang === 'fr') {
      const moroccanProbes =
        queryNorm.script === 'ARAB'
          ? buildArabicPrefixProbes(qSearch, queryNorm.arabicArticleStrippedKey)
          : buildLatinTranslitPrefixProbes(rawLower, qSearch, queryTranslit);

      for (const probe of moroccanProbes) {
        if (probe.length >= 2) {
          buildBranch(
            'moroccan_name IS NOT NULL AND moroccan_name COLLATE NOCASE >= ? AND moroccan_name COLLATE NOCASE < ?',
            [probe, computePrefixUpperBound(probe)]
          );
        } else {
          buildBranch('moroccan_name IS NOT NULL AND moroccan_name COLLATE NOCASE = ?', [probe]);
        }
      }
    }
  }

  if (branches.length === 0) return null;
  return {
    sql: `SELECT DISTINCT species_id FROM (${branches.join('\nUNION\n')})`,
    params,
  };
}

function sqlWordBoundaryNormalizedExpr(column: string): string {
  // Normalizes common catalog punctuation separators into spaces so "(' ' || expr) LIKE '% tok%'"
  // enforces strict word-start matching inside SQLite without hydrating mid-word false positives.
  return `(' ' || replace(replace(replace(replace(replace(replace(replace(${column}, '(', ' '), ')', ' '), '/', ' '), '-', ' '), '_', ' '), ',', ' '), '.', ' '))`;
}

/**
 * Secondary SQL-filtered query for non-prefix word-start/alias matches inside legacy fish_species
 * text columns (e.g. "Loubina (Loup de mer)", "Meagre / Corvina", "European Seabass").
 *
 * Cost transparency (ENC-02-R2):
 * Because SQLite B-tree indexes cannot accelerate non-leading word matches without FTS5 or an
 * inverted token table:
 * - When `category` is provided, SQLite seeks directly via the covering index
 *   `idx_fish_species_category_names (category=?)` without reading main table heap pages.
 * - When `category` is omitted, SQLite may perform a residual `SCAN fish_species` (or covering
 *   index scan when row widths favor it) strictly inside SQLite before returning matched IDs.
 * Word-boundary predicates prevent mid-word false-positive hydrations before entering JS.
 */
export function buildFilteredFishSpeciesTokenQuery(
  compiled: CompiledSearchQuery,
  excludeSpeciesIds: readonly string[] = []
): ParameterizedSqlQuery | null {
  const { queryNorm, querySci, queryTranslit, lang, category } = compiled;
  const qSearch = queryNorm.searchKey;
  if (querySci.isOpenNomenclature || qSearch.length < 3) return null;

  const columns: string[] = [];
  if (lang === 'all' || lang === 'la-x-taxon') columns.push('scientific_name');
  if (lang === 'all' || lang === 'en') columns.push('common_name');
  if (lang === 'all' || lang === 'ary-Latn' || lang === 'ary-Arab' || lang === 'fr') {
    columns.push('moroccan_name');
  }
  if (columns.length === 0) return null;

  const tokens = qSearch.split(' ').filter((t) => t.length >= 2);
  if (tokens.length === 0) return null;

  const colClauses: string[] = [];
  const params: unknown[] = [];

  for (const col of columns) {
    const wordExpr = sqlWordBoundaryNormalizedExpr(col);
    const tokenConds = tokens.map((tok) => {
      const variants: string[] = [];
      if (col === 'moroccan_name' && queryNorm.script !== 'ARAB' && tok.length >= 4) {
        variants.push(...buildLatinTranslitPrefixProbes(tok, tok, toTranslitKey(tok)).slice(0, 8));
      } else if (col === 'moroccan_name' && queryNorm.script === 'ARAB' && !tok.startsWith('\u0627\u0644')) {
        variants.push(tok, `\u0627\u0644${tok}`);
      } else {
        variants.push(tok);
      }

      if (variants.length === 1) {
        params.push(`% ${escapeLikePattern(variants[0])}%`);
        return `${wordExpr} LIKE ? ESCAPE '\\'`;
      }
      const orParts = variants.map((v) => {
        params.push(`% ${escapeLikePattern(v)}%`);
        return `${wordExpr} LIKE ? ESCAPE '\\'`;
      });
      return `(${orParts.join(' OR ')})`;
    });
    const nullGuard = col === 'moroccan_name' ? 'moroccan_name IS NOT NULL AND ' : '';
    colClauses.push(`(${nullGuard}${tokenConds.join(' AND ')})`);
  }

  // Handle single-word translit query matching a word inside moroccan_name (e.g. "kourbine" in "Sar (Courbine)")
  if (
    (lang === 'all' || lang === 'ary-Latn' || lang === 'fr') &&
    queryNorm.script !== 'ARAB' &&
    tokens.length === 1 &&
    queryTranslit.length >= 4 &&
    queryTranslit !== tokens[0]
  ) {
    const moroccanExpr = sqlWordBoundaryNormalizedExpr('moroccan_name');
    const extraVariants = buildLatinTranslitPrefixProbes(queryTranslit, queryTranslit, queryTranslit).slice(0, 4);
    for (const v of extraVariants) {
      params.push(`% ${escapeLikePattern(v)}%`);
      colClauses.push(`(moroccan_name IS NOT NULL AND ${moroccanExpr} LIKE ? ESCAPE '\\')`);
    }
  }

  const whereParts: string[] = [];
  if (category) {
    // Keep category equality first so SQLite seeks directly into idx_fish_species_category_names
    whereParts.push('category = ?');
    params.unshift(category);
  }
  whereParts.push(`(${colClauses.join(' OR ')})`);
  if (excludeSpeciesIds.length > 0 && excludeSpeciesIds.length <= SQL_NOT_IN_MAX) {
    const placeholders = excludeSpeciesIds.map(() => '?').join(', ');
    whereParts.push(`id NOT IN (${placeholders})`);
    params.push(...excludeSpeciesIds);
  }

  return {
    sql: `SELECT id AS species_id FROM fish_species WHERE ${whereParts.join(' AND ')}`,
    params,
  };
}

/**
 * Secondary SQL-filtered query for non-prefix word-start matches inside published
 * taxonomy_candidate_names (e.g. searching "قاروص" against "القاروص الاوروبي" or "seabass"
 * against a multi-word vernacular name).
 *
 * Cost transparency (ENC-02-R2):
 * Driven strictly from `uq_taxonomy_candidates_active_published_species` (so PENDING_REVIEW,
 * APPROVED, REJECTED, DUPLICATE, and WITHDRAWN candidates are NEVER touched or scanned), joined
 * to `fish_species` by primary key, and evaluated exclusively via the covering index
 * `idx_tcn_candidate_lang_search_key` (scoped by `language_tag = ?` when `lang !== 'all'`).
 * Word-boundary predicates prevent mid-word false-positive hydrations.
 */
export function buildFilteredTaxonomyTokenQuery(
  compiled: CompiledSearchQuery,
  excludeSpeciesIds: readonly string[] = []
): ParameterizedSqlQuery | null {
  const { queryNorm, querySci, lang, category } = compiled;
  const qSearch = queryNorm.searchKey;
  if (querySci.isOpenNomenclature || qSearch.length < 3) return null;

  const baseTokens = (queryNorm.arabicArticleStrippedKey ?? qSearch)
    .split(' ')
    .filter((t) => t.length >= 2);
  if (baseTokens.length === 0) return null;

  const params: unknown[] = [];
  const tokenConds = baseTokens.map((tok) => {
    if (queryNorm.script === 'ARAB' && !tok.startsWith('\u0627\u0644')) {
      params.push(`% ${escapeLikePattern(tok)}%`, `% \u0627\u0644${escapeLikePattern(tok)}%`);
      return `((' ' || tcn.search_key) LIKE ? ESCAPE '\\' OR (' ' || tcn.search_key) LIKE ? ESCAPE '\\')`;
    }
    params.push(`% ${escapeLikePattern(tok)}%`);
    return `(' ' || tcn.search_key) LIKE ? ESCAPE '\\'`;
  });

  const filters: string[] = [
    "tc.status = 'PUBLISHED'",
    'tc.published_species_id IS NOT NULL',
    ...tokenConds,
  ];
  if (lang !== 'all') {
    filters.push('tcn.language_tag = ?');
    params.push(lang);
  }
  if (category) {
    filters.push('fs.category = ?');
    params.push(category);
  }
  if (excludeSpeciesIds.length > 0 && excludeSpeciesIds.length <= SQL_NOT_IN_MAX) {
    const placeholders = excludeSpeciesIds.map(() => '?').join(', ');
    filters.push(`tc.published_species_id NOT IN (${placeholders})`);
    params.push(...excludeSpeciesIds);
  }

  return {
    sql: `SELECT DISTINCT tc.published_species_id AS species_id
          FROM taxonomy_candidates tc
          INNER JOIN fish_species fs ON fs.id = tc.published_species_id
          INNER JOIN taxonomy_candidate_names tcn ON tcn.candidate_id = tc.id
          WHERE ${filters.join(' AND ')}`,
    params,
  };
}

export function buildHydrateSpeciesByIdsQuery(speciesIds: readonly string[]): ParameterizedSqlQuery {
  const placeholders = speciesIds.map(() => '?').join(', ');
  return {
    sql: `SELECT * FROM fish_species WHERE id IN (${placeholders}) ORDER BY common_name ASC, id ASC`,
    params: [...speciesIds],
  };
}

export function buildHydratePublishedNamesBySpeciesIdsQuery(
  speciesIds: readonly string[]
): ParameterizedSqlQuery {
  const placeholders = speciesIds.map(() => '?').join(', ');
  return {
    sql: `SELECT
            tc.published_species_id AS species_id,
            tcn.name_type,
            tcn.language_tag,
            tcn.raw_name,
            tcn.normalized_name,
            tcn.search_key,
            tcn.translit_key
          FROM taxonomy_candidates tc
          INNER JOIN taxonomy_candidate_names tcn ON tcn.candidate_id = tc.id
          WHERE tc.status = 'PUBLISHED'
            AND tc.published_species_id IN (${placeholders})
          ORDER BY tc.published_species_id ASC, tcn.is_preferred DESC, tcn.id ASC`,
    params: [...speciesIds],
  };
}

function hydrateSpeciesByIds(db: DatabaseType, speciesIds: readonly string[]): FishSpeciesRow[] {
  const rows: FishSpeciesRow[] = [];
  for (let i = 0; i < speciesIds.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = speciesIds.slice(i, i + SQL_IN_CHUNK_SIZE);
    const q = buildHydrateSpeciesByIdsQuery(chunk);
    const part = db.prepare(q.sql).all(...q.params) as FishSpeciesRow[];
    rows.push(...part);
  }
  return rows;
}

function hydratePublishedNamesBySpeciesIds(
  db: DatabaseType,
  speciesIds: readonly string[]
): Map<string, PublishedTaxonomyNameRow[]> {
  const bySpecies = new Map<string, PublishedTaxonomyNameRow[]>();
  for (let i = 0; i < speciesIds.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = speciesIds.slice(i, i + SQL_IN_CHUNK_SIZE);
    const q = buildHydratePublishedNamesBySpeciesIdsQuery(chunk);
    const part = db.prepare(q.sql).all(...q.params) as PublishedTaxonomyNameRow[];
    for (const row of part) {
      const list = bySpecies.get(row.species_id) ?? [];
      list.push(row);
      bySpecies.set(row.species_id, list);
    }
  }
  return bySpecies;
}

/**
 * Deterministic, FTS5-free local multilingual search over officially published species only.
 * - Phase 1 (`indexed_sql` primary path): B-tree index seeks on taxonomy_candidate_names
 *   (`idx_tcn_normalized_name`, `idx_tcn_search_key`, `idx_tcn_translit_key`) and fish_species
 *   (`idx_fish_species_*_nocase`).
 * - Phase 2 (residual non-prefix word-start fallback without FTS5): covering-index scans scoped to
 *   `category` / `language_tag` and strictly `PUBLISHED` candidates (`idx_fish_species_category_names`
 *   and `uq_taxonomy_candidates_active_published_species` + `idx_tcn_candidate_lang_search_key`)
 *   with SQL word-boundary predicates that prevent mid-word false-positive hydrations.
 * - Phase 3: primary-key / unique-index hydration of matched candidate species rows only.
 * Never persists raw user queries and never exposes unpublished taxonomy candidates.
 */
export class LocalEncyclopediaSearchService {
  private readonly db?: DatabaseType;

  constructor(db?: DatabaseType) {
    this.db = db;
  }

  public search(params: EncyclopediaSearchParams): EncyclopediaSearchResponse {
    const db = this.db ?? getDatabase();
    const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 20)));
    const compiled = compileSearchQuery(params);
    const { rawQuery, lang, queryNorm, querySci, queryTranslit, queryPhonetic } = compiled;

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

    const hasTaxonomyTables = Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'taxonomy_candidate_names'")
        .get()
    );

    // Phase 1: Indexed SQL candidate species ID selection
    const candidateSpeciesIds = new Set<string>();

    const tcnIndexQuery = hasTaxonomyTables ? buildIndexedTaxonomyNameQuery(compiled) : null;
    if (tcnIndexQuery) {
      const matched = db.prepare(tcnIndexQuery.sql).all(...tcnIndexQuery.params) as Array<{ species_id: string }>;
      for (const row of matched) candidateSpeciesIds.add(row.species_id);
    }

    const fsIndexQuery = buildIndexedFishSpeciesQuery(compiled);
    if (fsIndexQuery) {
      const matched = db.prepare(fsIndexQuery.sql).all(...fsIndexQuery.params) as Array<{ species_id: string }>;
      for (const row of matched) candidateSpeciesIds.add(row.species_id);
    }

    // Phase 2: Secondary SQL-filtered token/alias lookup for non-prefix matches (still filtered in SQL)
    const alreadyFound = Array.from(candidateSpeciesIds);

    const fsTokenQuery = buildFilteredFishSpeciesTokenQuery(compiled, alreadyFound);
    if (fsTokenQuery) {
      const matched = db.prepare(fsTokenQuery.sql).all(...fsTokenQuery.params) as Array<{ species_id: string }>;
      for (const row of matched) candidateSpeciesIds.add(row.species_id);
    }

    const tcnTokenQuery = hasTaxonomyTables
      ? buildFilteredTaxonomyTokenQuery(compiled, Array.from(candidateSpeciesIds))
      : null;
    if (tcnTokenQuery) {
      const matched = db.prepare(tcnTokenQuery.sql).all(...tcnTokenQuery.params) as Array<{ species_id: string }>;
      for (const row of matched) candidateSpeciesIds.add(row.species_id);
    }

    if (candidateSpeciesIds.size === 0) {
      return {
        query: rawQuery,
        normalizedQuery: querySci.isOpenNomenclature ? querySci.scientificNameKey : queryNorm.searchKey,
        searchBackend: 'indexed_sql',
        count: 0,
        ambiguous: false,
        results: [],
      };
    }

    // Phase 3: Hydrate ONLY matched candidate species and their PUBLISHED taxonomy names
    const matchedIds = Array.from(candidateSpeciesIds);
    const speciesRows = hydrateSpeciesByIds(db, matchedIds);
    const publishedNamesBySpecies = hasTaxonomyTables
      ? hydratePublishedNamesBySpeciesIds(db, matchedIds)
      : new Map<string, PublishedTaxonomyNameRow[]>();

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

export { compileSearchQuery as __compileSearchQueryForTesting };
