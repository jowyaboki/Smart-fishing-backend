import type { TaxonomyLanguageTag, TaxonomyScript } from '../../domain/taxonomyModels';

export interface NormalizedNameResult {
  rawName: string;
  normalizedName: string;
  searchKey: string;
  translitKey: string | null;
  phoneticKey: string | null;
  script: TaxonomyScript;
  languageTag: TaxonomyLanguageTag;
  arabicArticleStrippedKey: string | null;
}

export interface ScientificNameNormalizationResult {
  rawName: string;
  canonicalScientificName: string;
  scientificNameKey: string;
  scientificAuthority: string | null;
  openNomenclatureQualifiers: string[];
  isOpenNomenclature: boolean;
  isHybrid: boolean;
  infraspecificRank: 'var.' | 'subsp.' | 'f.' | null;
}

const ASCII_CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;
const BIDI_AND_INVISIBLE_REGEX = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\u061C\uFEFF]/g;
const ARABIC_TASHKIL_AND_TATWIL_REGEX = /[\u0640\u064B-\u065F\u0670]/g;
const ARABIC_SCRIPT_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const LATIN_SCRIPT_CHAR_REGEX = /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/;
const COMBINING_DIACRITICS_REGEX = /\p{M}+/gu;
const WEAK_PUNCTUATION_REGEX = /[-_/.',’‘"“”()[\]{}:;!?]+/g;
const MULTI_SPACE_REGEX = /\s+/g;

const ARABIC_INDIC_DIGIT_BASE = 0x0660;
const PERSIAN_DIGIT_BASE = 0x06f0;

const ARABIZI_DIGIT_REGEX = /[235789]/;

const OPEN_QUALIFIERS = new Set(['sp.', 'spp.', 'cf.', 'aff.', 'nr.']);
const UNRESOLVED_SPECIES_QUALIFIERS = new Set(['sp.', 'spp.', 'cf.', 'aff.', 'nr.']);
const INFRASPECIFIC_RANKS = new Set(['var.', 'subsp.', 'f.']);

function stripAsciiControlChars(value: string): string {
  return value.replace(ASCII_CONTROL_CHARS_REGEX, '');
}

function convertEasternDigitsToAscii(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= ARABIC_INDIC_DIGIT_BASE && code <= ARABIC_INDIC_DIGIT_BASE + 9) {
      out += String(code - ARABIC_INDIC_DIGIT_BASE);
    } else if (code >= PERSIAN_DIGIT_BASE && code <= PERSIAN_DIGIT_BASE + 9) {
      out += String(code - PERSIAN_DIGIT_BASE);
    } else {
      out += value[i];
    }
  }
  return out;
}

export function detectScript(input: string): TaxonomyScript {
  const hasArabic = ARABIC_SCRIPT_CHAR_REGEX.test(input);
  const hasLatin = LATIN_SCRIPT_CHAR_REGEX.test(input);
  if (hasArabic && hasLatin) return 'MIXED';
  if (hasArabic) return 'ARAB';
  if (hasLatin) return 'LATN';
  return 'OTHER';
}

function stripArabicDiacritics(value: string): string {
  return value.replace(ARABIC_TASHKIL_AND_TATWIL_REGEX, '');
}

function foldArabicLetters(value: string): string {
  return stripArabicDiacritics(value)
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627') // أ إ آ ٱ -> ا
    .replace(/\u0649/g, '\u064A') // ى -> ي
    .replace(/\u0629(?=[\s]|$)/g, '\u0647') // word-final ة -> ه
    .replace(/\u0624/g, '\u0648') // ؤ -> و
    .replace(/\u0626/g, '\u064A') // ئ -> ي
    .replace(/\u0621/g, '') // isolated ء removed in search key only
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();
}

export function stripArabicDefiniteArticle(searchKey: string): string | null {
  const trimmed = searchKey.trim();
  if (!trimmed) return null;
  const words = trimmed.split(' ');
  let changed = false;
  const stripped = words.map((word) => {
    if (word.length > 3 && word.startsWith('\u0627\u0644')) {
      changed = true;
      return word.slice(2);
    }
    return word;
  });
  return changed ? stripped.join(' ').trim() : null;
}

function expandLatinLigatures(value: string): string {
  return value
    .replace(/\u0153/g, 'oe') // œ
    .replace(/\u0152/g, 'oe') // Œ
    .replace(/\u00E6/g, 'ae') // æ
    .replace(/\u00C6/g, 'ae') // Æ
    .replace(/\u00DF/g, 'ss'); // ß
}

function stripLatinDiacritics(value: string): string {
  return expandLatinLigatures(value)
    .normalize('NFD')
    .replace(COMBINING_DIACRITICS_REGEX, '');
}

/**
 * Produces the display-safe raw string: Unicode NFC, trimmed, ASCII control chars removed.
 * Accents, case, and Arabic diacritics are preserved verbatim.
 */
export function normalizeRawName(input: string): string {
  if (typeof input !== 'string') {
    throw new TypeError('Name input must be a string');
  }
  return stripAsciiControlChars(input).normalize('NFC').replace(MULTI_SPACE_REGEX, ' ').trim();
}

/**
 * Produces the precision-indexing normalized string (NFKC, invisible/bidi stripped,
 * Eastern digits converted to ASCII, lowercased, weak punctuation collapsed to space,
 * and Arabic harakat/tatwil removed for Arabic script).
 */
export function toNormalizedName(input: string, scriptHint?: TaxonomyScript): string {
  const raw = normalizeRawName(input);
  if (!raw) return '';

  let value = raw
    .normalize('NFKC')
    .replace(BIDI_AND_INVISIBLE_REGEX, '');

  const script = scriptHint ?? detectScript(value);
  value = convertEasternDigitsToAscii(value);
  value = value.toLowerCase();

  if (script === 'ARAB' || script === 'MIXED') {
    value = stripArabicDiacritics(value);
  }

  return value
    .replace(WEAK_PUNCTUATION_REGEX, ' ')
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();
}

/**
 * Produces the accent-/diacritic-insensitive search key per Section 4.2.
 * Never used to auto-merge two distinct species.
 */
export function toSearchKey(input: string, scriptHint?: TaxonomyScript): string {
  const normalized = toNormalizedName(input, scriptHint);
  if (!normalized) return '';

  const script = scriptHint ?? detectScript(normalized);
  let key = normalized;

  if (script === 'LATN' || script === 'MIXED' || script === 'OTHER') {
    key = stripLatinDiacritics(key);
  }
  if (script === 'ARAB' || script === 'MIXED') {
    key = foldArabicLetters(key);
  }

  return key
    .replace(WEAK_PUNCTUATION_REGEX, ' ')
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();
}

/**
 * Produces the secondary Darija/Arabizi transliteration key per Section 4.3.
 * Preserves distinction from normalized_name and search_key; matches using this
 * key MUST be labeled TRANSLITERATION and ranked below exact matches.
 */
export function toTranslitKey(input: string): string {
  const base = toSearchKey(input, 'LATN');
  if (!base) return '';

  return base
    .replace(/2/g, "'")
    .replace(/3/g, 'a')
    .replace(/5/g, 'kh')
    .replace(/7/g, 'h')
    .replace(/8/g, 'gh')
    .replace(/9/g, 'q')
    .replace(/ch/g, 'sh')
    .replace(/dj/g, 'j')
    .replace(/ph/g, 'f')
    .replace(/ou/g, 'u')
    .replace(/oo/g, 'u')
    .replace(/ee/g, 'i')
    .replace(/ie/g, 'i')
    .replace(/([bcdfghjklmnpqrstvwxz])\1+/g, '$1')
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();
}

/**
 * Tertiary phonetic key for broadened Darija/French-transliterated recall ONLY
 * (e.g. loubina/lubina, courbine/kourbina, sergho/sarghou).
 * High false-positive risk: NEVER use for automatic merging or exact matches.
 */
export function toPhoneticKey(input: string): string {
  const translit = toTranslitKey(input);
  if (!translit) return '';

  return translit
    .replace(/['’]/g, '')
    .replace(/[cq](?=[aou])/g, 'k')
    .replace(/q/g, 'k')
    .replace(/o/g, 'u')
    .split(' ')
    .map((word) => {
      if (word.length > 3 && word.endsWith('e')) {
        return word.slice(0, -1);
      }
      return word;
    })
    .join(' ')
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();
}

function shouldComputeTranslitKey(
  input: string,
  languageTag: TaxonomyLanguageTag,
  script: TaxonomyScript
): boolean {
  if (script === 'ARAB') return false;
  if (languageTag === 'ary-Latn') return true;
  if (languageTag === 'fr' || languageTag === 'en' || languageTag === 'und') {
    return ARABIZI_DIGIT_REGEX.test(input) || /(?:ou|oo|ee|ie|gh|kh|ch|sh|dj|ph)/i.test(input);
  }
  return false;
}

/**
 * Normalizes a vernacular or general name into its 3 canonical representations
 * plus optional secondary transliteration/phonetic keys for recall.
 */
export function normalizeMultilingualName(
  input: string,
  languageTag: TaxonomyLanguageTag = 'und'
): NormalizedNameResult {
  const rawName = normalizeRawName(input);
  const script = detectScript(rawName);
  const normalizedName = toNormalizedName(rawName, script);
  const searchKey = toSearchKey(rawName, script);

  const translitKey =
    searchKey && shouldComputeTranslitKey(rawName, languageTag, script)
      ? toTranslitKey(rawName)
      : null;

  const phoneticKey =
    searchKey && script !== 'ARAB' && languageTag !== 'la-x-taxon'
      ? toPhoneticKey(rawName)
      : null;

  const arabicArticleStrippedKey =
    script === 'ARAB' || script === 'MIXED'
      ? stripArabicDefiniteArticle(searchKey)
      : null;

  return {
    rawName,
    normalizedName,
    searchKey,
    translitKey,
    phoneticKey,
    script,
    languageTag,
    arabicArticleStrippedKey,
  };
}

function isLikelyAuthorityStart(token: string, nextToken: string | undefined): boolean {
  if (token.startsWith('(')) return true;
  if (/^[A-Z][a-zA-Z.'’\-]*,?$/.test(token)) {
    if (nextToken && /\d{4}/.test(nextToken)) return true;
    // Common abbreviated botanical/zoological author or capitalized surname after binomial
    return true;
  }
  if (/^[A-Z]\.$/.test(token)) return true;
  return false;
}

/**
 * Normalizes a scientific taxon name, separating the canonical binomial/uninomial
 * from taxonomic authority and detecting open nomenclature qualifiers (sp., spp., cf., aff., nr., ×).
 * Never auto-resolves open nomenclature names (sp., spp.) to a specific species.
 */
export function normalizeScientificName(input: string): ScientificNameNormalizationResult {
  const rawName = normalizeRawName(input);
  if (!rawName) {
    return {
      rawName: '',
      canonicalScientificName: '',
      scientificNameKey: '',
      scientificAuthority: null,
      openNomenclatureQualifiers: [],
      isOpenNomenclature: false,
      isHybrid: false,
      infraspecificRank: null,
    };
  }

  // Replace ASCII 'x' multiplication marker only when surrounded by spaces as hybrid sign,
  // normalize Unicode × spacing consistently.
  const cleaned = rawName
    .replace(/\u00D7/g, ' × ')
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();

  const tokens = cleaned.split(' ');
  const openNomenclatureQualifiers: string[] = [];
  let isHybrid = false;
  let infraspecificRank: 'var.' | 'subsp.' | 'f.' | null = null;
  let authorityStartIndex = -1;

  const canonicalTokens: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();

    if (token === '×' || (lower === 'x' && i > 0 && canonicalTokens.length > 0 && i < tokens.length - 1)) {
      isHybrid = true;
      canonicalTokens.push('×');
      continue;
    }

    if (OPEN_QUALIFIERS.has(lower) || OPEN_QUALIFIERS.has(`${lower}.`)) {
      const normalizedQualifier = lower.endsWith('.') ? lower : `${lower}.`;
      openNomenclatureQualifiers.push(normalizedQualifier);
      canonicalTokens.push(normalizedQualifier);
      continue;
    }

    if (INFRASPECIFIC_RANKS.has(lower)) {
      infraspecificRank = lower as 'var.' | 'subsp.' | 'f.';
      canonicalTokens.push(lower);
      continue;
    }

    // Handle parenthesized authority anywhere after genus token
    if (canonicalTokens.length >= 1 && token.startsWith('(')) {
      authorityStartIndex = i;
      break;
    }

    // Handle unparenthesized authority (e.g. "Sparus aurata Linnaeus, 1758" or "Sarda sarda Bloch, 1793")
    if (canonicalTokens.length >= 2) {
      const prevLower = canonicalTokens[canonicalTokens.length - 1].toLowerCase();
      const expectingInfraspecificEpithet = INFRASPECIFIC_RANKS.has(prevLower);
      const expectingHybridParent = prevLower === '×';
      // Also allow the epithet following a hybrid parent genus (e.g. "× Diplodus vulgaris")
      const prevPrevLower =
        canonicalTokens.length >= 2 ? canonicalTokens[canonicalTokens.length - 2].toLowerCase() : '';
      const expectingHybridParentEpithet = prevPrevLower === '×';
      if (!expectingInfraspecificEpithet && !expectingHybridParent && !expectingHybridParentEpithet) {
        if (isLikelyAuthorityStart(token, tokens[i + 1]) || /\d{4}/.test(token)) {
          authorityStartIndex = i;
          break;
        }
      }
    }

    // Normalize bare epithet punctuation (e.g., trailing comma before authority)
    const strippedComma = token.replace(/,+$/, '');
    canonicalTokens.push(strippedComma);
  }

  const authorityTokens = authorityStartIndex >= 0 ? tokens.slice(authorityStartIndex) : [];
  const scientificAuthority =
    authorityTokens.length > 0 ? authorityTokens.join(' ').trim() : null;

  const canonicalScientificName = canonicalTokens
    .join(' ')
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();

  const scientificNameKey = stripLatinDiacritics(
    canonicalScientificName
      .normalize('NFKC')
      .replace(BIDI_AND_INVISIBLE_REGEX, '')
      .toLowerCase()
  )
    .replace(/×/g, ' x ')
    .replace(/[,;:!?()[\]{}"'’‘]+/g, ' ')
    .replace(MULTI_SPACE_REGEX, ' ')
    .trim();

  const isOpenNomenclature = openNomenclatureQualifiers.some((q) =>
    UNRESOLVED_SPECIES_QUALIFIERS.has(q)
  );

  return {
    rawName,
    canonicalScientificName,
    scientificNameKey,
    scientificAuthority,
    openNomenclatureQualifiers,
    isOpenNomenclature,
    isHybrid,
    infraspecificRank,
  };
}
