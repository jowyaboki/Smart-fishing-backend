import { readFileSync, statSync } from 'fs';
import path from 'path';
import { inflateRawSync } from 'zlib';
import { config } from '../../../config';
import { TaxonomyRepository } from '../../../data/taxonomyRepository';
import type {
  TaxonomyClassification,
  TaxonomyLanguageTag,
  TaxonomySourceRecord,
} from '../../../domain/taxonomyModels';
import { nowUtcIso } from '../../../utils/temporal';
import {
  detectScript,
  normalizeMultilingualName,
  normalizeScientificName,
} from '../nameNormalization';
import {
  ProviderInvalidPayloadError,
  ProviderLookupQuery,
  ProviderLookupResult,
  ProviderSecurityError,
  ProviderTaxonObservation,
  ProviderVernacularObservation,
  TaxonomyProvider,
  computePayloadSha256,
  isTimestampFresh,
} from './taxonomyProviderTypes';

export const FAO_ASFIS_SOURCE_ID = 'fao-asfis' as const;
export const FAO_ASFIS_DEFAULT_MAX_ENTRIES = 32;
export const FAO_ASFIS_DEFAULT_MAX_COMPRESSION_RATIO = 100;
export const FAO_ASFIS_DEFAULT_MAX_ROWS = 50_000;
export const FAO_ASFIS_DEFAULT_MAX_FIELD_LENGTH = 512;

const ALPHA3_CODE_RE = /^[A-Z0-9]{3}$/;
const SAFE_TEXT_NO_MARKUP_RE = /^[^<>\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/;
const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;

// Standard IEEE 802.3 CRC-32 table (computed once at module load)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function computeCrc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// -----------------------------------------------------------------------------
// Hardened pure-TypeScript ZIP extractor (zero external npm dependencies)
// -----------------------------------------------------------------------------

export interface SafeZipExtractOptions {
  maxZipBytes?: number;
  maxUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
  targetEntryName?: string;
}

export interface ExtractedZipEntry {
  name: string;
  data: Buffer;
  compressedSize: number;
  uncompressedSize: number;
}

function validateZipEntryPath(entryName: string): string {
  if (entryName.length === 0 || entryName.length > 260) {
    throw new ProviderSecurityError('ZIP_INVALID_NAME', 'ZIP entry name has invalid length');
  }
  if (
    entryName.includes('\0') ||
    entryName.includes('\\') ||
    /[\u0000-\u001F\u007F]/.test(entryName)
  ) {
    throw new ProviderSecurityError(
      'ZIP_SLIP_DETECTED',
      'ZIP entry name contains forbidden characters'
    );
  }
  if (entryName.startsWith('/') || /^[A-Za-z]:/.test(entryName)) {
    throw new ProviderSecurityError(
      'ZIP_SLIP_DETECTED',
      'ZIP archive contains an absolute path entry'
    );
  }

  const segments = entryName.split('/');
  for (const segment of segments) {
    if (segment === '..') {
      throw new ProviderSecurityError(
        'ZIP_SLIP_DETECTED',
        'ZIP archive contains a path traversal entry'
      );
    }
  }

  const normalized = path.posix.normalize(entryName);
  if (normalized.startsWith('/') || normalized.startsWith('..') || normalized.includes('/../')) {
    throw new ProviderSecurityError(
      'ZIP_SLIP_DETECTED',
      'ZIP archive entry escapes extraction root'
    );
  }
  return normalized;
}

function findEocdOffset(zipBuffer: Buffer): number {
  const minEocdSize = 22;
  const maxCommentSize = 65_535;
  const searchStart = Math.max(0, zipBuffer.length - minEocdSize - maxCommentSize);

  for (let offset = zipBuffer.length - minEocdSize; offset >= searchStart; offset--) {
    if (zipBuffer.readUInt32LE(offset) === ZIP_EOCD_SIG) {
      const commentLen = zipBuffer.readUInt16LE(offset + 20);
      if (offset + minEocdSize + commentLen === zipBuffer.length) {
        return offset;
      }
    }
  }
  throw new ProviderInvalidPayloadError('ZIP_INVALID_ARCHIVE', 'ZIP End of Central Directory not found');
}

export function extractCsvFromZipBuffer(
  zipBuffer: Buffer,
  options: SafeZipExtractOptions = {}
): ExtractedZipEntry {
  const maxZipBytes = options.maxZipBytes ?? config.asfisMaxZipBytes;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? config.asfisMaxUncompressedBytes;
  const maxEntries = options.maxEntries ?? FAO_ASFIS_DEFAULT_MAX_ENTRIES;
  const maxCompressionRatio = options.maxCompressionRatio ?? FAO_ASFIS_DEFAULT_MAX_COMPRESSION_RATIO;

  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    throw new ProviderInvalidPayloadError('ZIP_EMPTY', 'ZIP buffer is empty');
  }
  if (zipBuffer.length > maxZipBytes) {
    throw new ProviderSecurityError(
      'ZIP_TOO_LARGE',
      `ZIP archive exceeds maximum allowed size (${zipBuffer.length} > ${maxZipBytes} bytes)`
    );
  }

  const eocdOffset = findEocdOffset(zipBuffer);
  const diskNumber = zipBuffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = zipBuffer.readUInt16LE(eocdOffset + 6);
  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new ProviderSecurityError('ZIP_MULTIDISK_FORBIDDEN', 'Multi-disk ZIP archives are forbidden');
  }
  if (entryCount === 0 || entryCount > maxEntries) {
    throw new ProviderSecurityError(
      'ZIP_ENTRY_COUNT_EXCEEDED',
      `ZIP archive entry count (${entryCount}) is invalid or exceeds limit (${maxEntries})`
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ProviderInvalidPayloadError(
      'ZIP_INVALID_CENTRAL_DIR',
      'ZIP Central Directory bounds are invalid'
    );
  }

  let cursor = cdOffset;
  let totalDeclaredUncompressed = 0;
  let totalActualUncompressed = 0;
  const seenNames = new Set<string>();
  const csvCandidates: Array<{
    name: string;
    compressionMethod: number;
    crc32: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
  }> = [];

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ProviderInvalidPayloadError('ZIP_TRUNCATED_ENTRY', 'Truncated ZIP Central Directory entry');
    }
    if (zipBuffer.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new ProviderInvalidPayloadError('ZIP_BAD_SIGNATURE', 'Invalid ZIP Central Directory signature');
    }

    const versionMadeBy = zipBuffer.readUInt16LE(cursor + 4);
    const flags = zipBuffer.readUInt16LE(cursor + 8);
    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const crc32 = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const fileNameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new ProviderInvalidPayloadError('ZIP_TRUNCATED_ENTRY', 'Truncated ZIP entry metadata');
    }

    const rawName = zipBuffer.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    const normalizedName = validateZipEntryPath(rawName);
    if (seenNames.has(normalizedName)) {
      throw new ProviderSecurityError('ZIP_DUPLICATE_ENTRY', 'ZIP archive contains duplicate entry names');
    }
    seenNames.add(normalizedName);

    // Reject encrypted entries
    if ((flags & 0x01) !== 0) {
      throw new ProviderSecurityError('ZIP_ENCRYPTED_FORBIDDEN', 'Encrypted ZIP entries are forbidden');
    }

    // Reject Unix symlinks (madeBy high byte === 3 indicates UNIX)
    const unixMode = (externalAttr >>> 16) & 0xffff;
    const madeByOs = (versionMadeBy >>> 8) & 0xff;
    if (
      (madeByOs === 3 || unixMode !== 0) &&
      (unixMode & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK_TYPE
    ) {
      throw new ProviderSecurityError('ZIP_SYMLINK_FORBIDDEN', 'ZIP symlinks are forbidden');
    }

    // Skip directory entries
    if (rawName.endsWith('/')) {
      continue;
    }

    // Reject unsupported compression methods (only STORED=0 and DEFLATED=8)
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new ProviderSecurityError(
        'ZIP_UNSUPPORTED_METHOD',
        `Unsupported ZIP compression method: ${compressionMethod}`
      );
    }

    totalDeclaredUncompressed += uncompressedSize;
    if (totalDeclaredUncompressed > maxUncompressedBytes || uncompressedSize > maxUncompressedBytes) {
      throw new ProviderSecurityError(
        'ZIP_BOMB_DETECTED',
        `ZIP declared uncompressed size exceeds limit (${maxUncompressedBytes} bytes)`
      );
    }

    if (
      uncompressedSize > 1024 &&
      (compressedSize === 0 || uncompressedSize / compressedSize > maxCompressionRatio)
    ) {
      throw new ProviderSecurityError(
        'ZIP_BOMB_DETECTED',
        `ZIP compression ratio exceeds maximum allowed (${maxCompressionRatio}x)`
      );
    }

    if (
      normalizedName.toLowerCase().endsWith('.csv') &&
      (!options.targetEntryName || normalizedName === options.targetEntryName)
    ) {
      csvCandidates.push({
        name: normalizedName,
        compressionMethod,
        crc32,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
  }

  if (csvCandidates.length === 0) {
    throw new ProviderInvalidPayloadError('ZIP_NO_CSV', 'No CSV file found in ZIP archive');
  }
  if (csvCandidates.length > 1) {
    throw new ProviderSecurityError(
      'ZIP_AMBIGUOUS_CSV',
      'ZIP archive contains multiple CSV files; specify targetEntryName explicitly'
    );
  }

  const target = csvCandidates[0];
  if (target.localHeaderOffset + 30 > zipBuffer.length) {
    throw new ProviderInvalidPayloadError('ZIP_INVALID_LOCAL_HEADER', 'Local header out of bounds');
  }
  if (zipBuffer.readUInt32LE(target.localHeaderOffset) !== ZIP_LOCAL_FILE_HEADER_SIG) {
    throw new ProviderInvalidPayloadError('ZIP_BAD_SIGNATURE', 'Invalid ZIP local file header signature');
  }

  const localNameLen = zipBuffer.readUInt16LE(target.localHeaderOffset + 26);
  const localExtraLen = zipBuffer.readUInt16LE(target.localHeaderOffset + 28);
  const dataStart = target.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + target.compressedSize;

  if (dataEnd > zipBuffer.length) {
    throw new ProviderInvalidPayloadError('ZIP_TRUNCATED_DATA', 'ZIP compressed entry data truncated');
  }

  const compressedData = zipBuffer.subarray(dataStart, dataEnd);
  let extracted: Buffer;

  if (target.compressionMethod === 0) {
    if (compressedData.length > maxUncompressedBytes) {
      throw new ProviderSecurityError('ZIP_BOMB_DETECTED', 'Extracted entry exceeds size limit');
    }
    extracted = Buffer.from(compressedData);
  } else {
    try {
      extracted = inflateRawSync(compressedData, {
        maxOutputLength: maxUncompressedBytes,
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new ProviderSecurityError(
          'ZIP_BOMB_DETECTED',
          'Decompressed stream exceeded maximum allowed size'
        );
      }
      throw new ProviderInvalidPayloadError('ZIP_DECOMPRESS_ERROR', 'Failed to decompress ZIP entry');
    }
  }

  totalActualUncompressed += extracted.length;
  if (totalActualUncompressed > maxUncompressedBytes) {
    throw new ProviderSecurityError('ZIP_BOMB_DETECTED', 'Actual decompressed size exceeds limit');
  }
  if (
    extracted.length > 1024 &&
    (target.compressedSize === 0 || extracted.length / target.compressedSize > maxCompressionRatio)
  ) {
    throw new ProviderSecurityError(
      'ZIP_BOMB_DETECTED',
      'Actual ZIP compression ratio exceeds limit'
    );
  }
  if (computeCrc32(extracted) !== target.crc32) {
    throw new ProviderInvalidPayloadError('ZIP_CRC_MISMATCH', 'ZIP entry CRC-32 verification failed');
  }

  return {
    name: target.name,
    data: extracted,
    compressedSize: target.compressedSize,
    uncompressedSize: extracted.length,
  };
}

// -----------------------------------------------------------------------------
// RFC-4180 CSV parser & verified FAO ASFIS column layouts
// -----------------------------------------------------------------------------

interface AsfisHeaderMapping {
  format: 'classic' | 'modern_2024_plus';
  isscaap?: number;
  taxocode: number;
  alpha3Code: number;
  scientificName: number;
  englishName?: number;
  frenchName?: number;
  spanishName?: number;
  arabicName?: number;
  author?: number;
  family?: number;
  order?: number;
  statsData?: number;
}

export function parseCsvRfc4180(
  csvText: string,
  options: { maxRows?: number; maxFieldLength?: number } = {}
): string[][] {
  const maxRows = options.maxRows ?? FAO_ASFIS_DEFAULT_MAX_ROWS;
  const maxFieldLength = options.maxFieldLength ?? FAO_ASFIS_DEFAULT_MAX_FIELD_LENGTH;

  // Strip UTF-8 BOM if present
  const content = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];

    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (field.length > 0) {
        throw new ProviderInvalidPayloadError('CSV_MALFORMED', 'Unexpected quote inside unquoted CSV field');
      }
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      continue;
    } else if (ch === '\r') {
      if (content[i + 1] === '\n') {
        i++;
      }
      row.push(field);
      field = '';
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length > maxRows + 1) {
          throw new ProviderSecurityError('CSV_TOO_MANY_ROWS', `CSV exceeds maximum row limit (${maxRows})`);
        }
      }
      row = [];
      continue;
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length > maxRows + 1) {
          throw new ProviderSecurityError('CSV_TOO_MANY_ROWS', `CSV exceeds maximum row limit (${maxRows})`);
        }
      }
      row = [];
      continue;
    } else {
      field += ch;
    }

    if (field.length > maxFieldLength) {
      throw new ProviderSecurityError(
        'CSV_FIELD_TOO_LONG',
        `CSV field exceeds maximum allowed length (${maxFieldLength})`
      );
    }
  }

  if (inQuotes) {
    throw new ProviderInvalidPayloadError('CSV_UNCLOSED_QUOTE', 'Unclosed quoted field in CSV');
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.length > 0)) {
      rows.push(row);
      if (rows.length > maxRows + 1) {
        throw new ProviderSecurityError('CSV_TOO_MANY_ROWS', `CSV exceeds maximum row limit (${maxRows})`);
      }
    }
  }

  return rows;
}

export function resolveAsfisHeaderMapping(headers: readonly string[]): AsfisHeaderMapping {
  const indexByNormalized = new Map<string, number>();
  headers.forEach((h, idx) => {
    const clean = h.trim().toLowerCase();
    if (clean && !indexByNormalized.has(clean)) {
      indexByNormalized.set(clean, idx);
    }
  });

  const find = (...candidates: string[]): number | undefined => {
    for (const c of candidates) {
      const idx = indexByNormalized.get(c.toLowerCase());
      if (idx !== undefined) return idx;
    }
    return undefined;
  };

  const classicAlpha3 = find('3a_code');
  const modernAlpha3 = find('alpha3_code');
  const classicTaxo = find('taxocode');
  const modernTaxo = find('taxonomic_code');
  const scientificName = find('scientific_name');

  const alpha3Code = modernAlpha3 ?? classicAlpha3;
  const taxocode = modernTaxo ?? classicTaxo;

  if (alpha3Code === undefined || taxocode === undefined || scientificName === undefined) {
    throw new ProviderInvalidPayloadError(
      'ASFIS_INVALID_HEADERS',
      'Missing required FAO ASFIS headers (expected 3A_CODE/Alpha3_Code, Taxocode/Taxonomic_Code, Scientific_Name)'
    );
  }

  const format: AsfisHeaderMapping['format'] =
    modernAlpha3 !== undefined || modernTaxo !== undefined ? 'modern_2024_plus' : 'classic';

  return {
    format,
    isscaap: find('isscaap_group', 'isscaap'),
    taxocode,
    alpha3Code,
    scientificName,
    englishName: find('english_name'),
    frenchName: find('french_name'),
    spanishName: find('spanish_name'),
    arabicName: find('arabic_name'),
    author: find('author'),
    family: find('family'),
    order: find('order or higher taxa', 'order'),
    statsData: find('fishstat_data', 'stats_data'),
  };
}

export interface AsfisImportOptions {
  snapshotVersion: string;
  repository?: TaxonomyRepository;
  persistCandidates?: boolean;
  maxZipBytes?: number;
  maxUncompressedBytes?: number;
  maxRows?: number;
  targetEntryName?: string;
  actorUserId?: string | null;
  requestId?: string | null;
}

export interface AsfisImportSummary {
  sourceId: typeof FAO_ASFIS_SOURCE_ID;
  headerFormat: AsfisHeaderMapping['format'];
  snapshotVersion: string;
  payloadSha256: string;
  entryName: string | null;
  totalRows: number;
  recordsCreated: number;
  recordsDeduplicated: number;
  candidatesCreated: number;
  candidatesSkippedExisting: number;
  rowsSkippedInvalid: number;
  warnings: string[];
}

function sanitizeOptionalCell(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!SAFE_TEXT_NO_MARKUP_RE.test(trimmed)) {
    throw new ProviderInvalidPayloadError(
      'ASFIS_DISALLOWED_CHARS',
      'ASFIS CSV cell contains disallowed markup or control characters'
    );
  }
  return trimmed;
}

function buildAsfisAttribution(snapshotVersion: string, alpha3Code: string): string {
  return `FAO ASFIS List of Species for Fishery Statistics Purposes (snapshot ${snapshotVersion}, 3A_Code:${alpha3Code}). https://www.fao.org/fishery/en/collection/asfis`;
}

export function importFaoAsfisBuffer(
  inputBuffer: Buffer,
  inputKind: 'zip' | 'csv',
  options: AsfisImportOptions
): AsfisImportSummary {
  const snapshotVersion = options.snapshotVersion.trim();
  if (!snapshotVersion || snapshotVersion.length > 64) {
    throw new ProviderInvalidPayloadError('ASFIS_INVALID_SNAPSHOT', 'Valid snapshotVersion is required');
  }

  const repository = options.repository ?? new TaxonomyRepository();
  const source = repository.getSourceById(FAO_ASFIS_SOURCE_ID);
  if (!source) {
    throw new ProviderInvalidPayloadError(
      'ASFIS_SOURCE_MISSING',
      `Source '${FAO_ASFIS_SOURCE_ID}' is not registered in taxonomy_sources`
    );
  }

  let csvBytes: Buffer;
  let entryName: string | null = null;

  if (inputKind === 'zip') {
    const extracted = extractCsvFromZipBuffer(inputBuffer, {
      maxZipBytes: options.maxZipBytes,
      maxUncompressedBytes: options.maxUncompressedBytes,
      targetEntryName: options.targetEntryName,
    });
    csvBytes = extracted.data;
    entryName = extracted.name;
  } else {
    const maxBytes = options.maxUncompressedBytes ?? config.asfisMaxUncompressedBytes;
    if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
      throw new ProviderInvalidPayloadError('ASFIS_EMPTY_CSV', 'CSV buffer is empty');
    }
    if (inputBuffer.length > maxBytes) {
      throw new ProviderSecurityError('ASFIS_CSV_TOO_LARGE', 'CSV exceeds maximum allowed size');
    }
    csvBytes = inputBuffer;
  }

  let csvText: string;
  try {
    csvText = new TextDecoder('utf-8', { fatal: true }).decode(csvBytes);
  } catch {
    throw new ProviderInvalidPayloadError(
      'ASFIS_INVALID_ENCODING',
      'ASFIS CSV must be valid UTF-8 encoded text'
    );
  }

  const rows = parseCsvRfc4180(csvText, { maxRows: options.maxRows });
  if (rows.length < 2) {
    throw new ProviderInvalidPayloadError(
      'ASFIS_EMPTY_ROWS',
      'ASFIS CSV must include a header row and at least one data row'
    );
  }

  const mapping = resolveAsfisHeaderMapping(rows[0]);
  const expectedColCount = rows[0].length;
  const payloadSha256 = computePayloadSha256(csvBytes);
  const fetchedAtUtc = nowUtcIso();
  const warnings: string[] = [];

  let recordsCreated = 0;
  let recordsDeduplicated = 0;
  let candidatesCreated = 0;
  let candidatesSkippedExisting = 0;
  let rowsSkippedInvalid = 0;

  repository.runInTransaction(() => {
    for (let r = 1; r < rows.length; r++) {
      const cols = rows[r];
      if (cols.length !== expectedColCount) {
        rowsSkippedInvalid++;
        if (warnings.length < 20) {
          warnings.push(`Row ${r + 1}: column count mismatch (${cols.length} != ${expectedColCount})`);
        }
        continue;
      }

      const alpha3 = (cols[mapping.alpha3Code] ?? '').trim().toUpperCase();
      if (!ALPHA3_CODE_RE.test(alpha3)) {
        rowsSkippedInvalid++;
        if (warnings.length < 20) {
          warnings.push(`Row ${r + 1}: invalid 3A_Code '${alpha3}'`);
        }
        continue;
      }

      let scientificName: string | null;
      let author: string | null;
      let family: string | null;
      let order: string | null;
      let taxocode: string | null;
      let isscaap: string | null;
      let statsData: string | null;
      let englishName: string | null;
      let frenchName: string | null;
      let spanishName: string | null;
      let arabicName: string | null;

      try {
        scientificName = sanitizeOptionalCell(cols[mapping.scientificName]);
        author = mapping.author !== undefined ? sanitizeOptionalCell(cols[mapping.author]) : null;
        family = mapping.family !== undefined ? sanitizeOptionalCell(cols[mapping.family]) : null;
        order = mapping.order !== undefined ? sanitizeOptionalCell(cols[mapping.order]) : null;
        taxocode = sanitizeOptionalCell(cols[mapping.taxocode]);
        isscaap = mapping.isscaap !== undefined ? sanitizeOptionalCell(cols[mapping.isscaap]) : null;
        statsData = mapping.statsData !== undefined ? sanitizeOptionalCell(cols[mapping.statsData]) : null;
        englishName = mapping.englishName !== undefined ? sanitizeOptionalCell(cols[mapping.englishName]) : null;
        frenchName = mapping.frenchName !== undefined ? sanitizeOptionalCell(cols[mapping.frenchName]) : null;
        spanishName = mapping.spanishName !== undefined ? sanitizeOptionalCell(cols[mapping.spanishName]) : null;
        arabicName = mapping.arabicName !== undefined ? sanitizeOptionalCell(cols[mapping.arabicName]) : null;
      } catch {
        rowsSkippedInvalid++;
        if (warnings.length < 20) {
          warnings.push(`Row ${r + 1}: disallowed characters in field`);
        }
        continue;
      }

      if (!scientificName) {
        rowsSkippedInvalid++;
        if (warnings.length < 20) {
          warnings.push(`Row ${r + 1}: missing Scientific_Name`);
        }
        continue;
      }

      // Strictly map Arabic_name to Modern Standard Arabic ('ar'), NEVER 'ary-Arab' (Darija)
      const vernaculars: ProviderVernacularObservation[] = [];
      const addVern = (raw: string | null, languageTag: TaxonomyLanguageTag, rawCode: string) => {
        if (!raw) return;
        vernaculars.push({
          rawName: raw,
          languageTag,
          languageCodeRaw: rawCode,
          script: detectScript(raw),
          regionScope: null,
          isPreferred: false,
        });
      };
      addVern(englishName, 'en', 'eng');
      addVern(frenchName, 'fr', 'fra');
      addVern(spanishName, 'es', 'spa');
      addVern(arabicName, 'ar', 'ara');

      const classification: TaxonomyClassification = {
        kingdom: null,
        phylum: null,
        class: null,
        order,
        family,
        genus: scientificName.includes(' ') ? scientificName.split(/\s+/)[0] : null,
      };

      const normalizedPayload: Record<string, unknown> = {
        sourceId: FAO_ASFIS_SOURCE_ID,
        alpha3Code: alpha3,
        taxocode,
        isscaap,
        statsData,
        scientificName,
        authority: author,
        classification,
        vernaculars,
        archivePayloadSha256: payloadSha256,
        snapshotVersion,
      };

      const rowSha256 = computePayloadSha256(normalizedPayload);
      const attributionText = buildAsfisAttribution(snapshotVersion, alpha3);

      const upsert = repository.upsertSourceRecordForSnapshot({
        sourceId: FAO_ASFIS_SOURCE_ID,
        externalId: alpha3,
        externalLsidOrUri: null,
        validExternalId: null,
        externalStatus: null,
        externalScientificName: scientificName,
        externalAuthority: author,
        sourceModifiedAt: null,
        snapshotVersion,
        normalizedPayload,
        payloadSha256: rowSha256,
        attributionText,
        fetchedAtUtc,
        expiresAtUtc: null,
        isStale: false,
      });

      if (upsert.created) {
        recordsCreated++;
      } else {
        recordsDeduplicated++;
      }

      if (options.persistCandidates) {
        const existingCandidate = repository.findCandidateByPrimaryExternalId(
          FAO_ASFIS_SOURCE_ID,
          alpha3
        );
        if (existingCandidate) {
          repository.linkSourceRecordToCandidate(upsert.record.id, existingCandidate.id);
          candidatesSkippedExisting++;
        } else {
          const sciNorm = normalizeScientificName(scientificName);
          const candidateResult = repository.createCandidateWithAudit({
            candidate: {
              status: 'PENDING_REVIEW',
              canonicalScientificName: sciNorm.canonicalScientificName || scientificName,
              scientificNameKey: sciNorm.scientificNameKey,
              scientificAuthority: author ?? sciNorm.scientificAuthority,
              taxonomicRank: scientificName.includes(' ') ? 'Species' : null,
              taxonomicStatus: 'UNKNOWN',
              primarySourceId: FAO_ASFIS_SOURCE_ID,
              primaryExternalId: alpha3,
              classification,
              environmentFlags: null,
              matchScore: 0,
              matchBreakdown: {
                origin: 'fao_asfis_batch_import',
                snapshotVersion,
              },
              hasProviderConflict: false,
              conflictFlags: [],
            },
            names: [
              {
                sourceRecordId: upsert.record.id,
                nameType: 'SCIENTIFIC_OTHER',
                languageTag: 'la-x-taxon',
                script: 'LATN',
                rawName: scientificName,
                normalizedName: sciNorm.canonicalScientificName.toLowerCase(),
                searchKey: sciNorm.scientificNameKey,
                translitKey: null,
                isPreferred: true,
                provenanceOrigin: 'EXTERNAL_SOURCE',
              },
              ...vernaculars.map((v) => {
                const n = normalizeMultilingualName(v.rawName, v.languageTag);
                return {
                  sourceRecordId: upsert.record.id,
                  nameType: 'VERNACULAR' as const,
                  languageTag: v.languageTag,
                  script: n.script,
                  rawName: v.rawName,
                  normalizedName: n.normalizedName,
                  searchKey: n.searchKey,
                  translitKey: n.translitKey,
                  isPreferred: false,
                  provenanceOrigin: 'EXTERNAL_SOURCE' as const,
                };
              }),
            ],
            actorType: options.actorUserId ? 'ADMIN_USER' : 'SYSTEM_INGEST',
            actorUserId: options.actorUserId ?? null,
            actorRoleSnapshot: options.actorUserId ? 'ADMIN' : null,
            note: `Imported from FAO ASFIS snapshot ${snapshotVersion}`,
            requestId: options.requestId ?? null,
            metadata: {
              sourceId: FAO_ASFIS_SOURCE_ID,
              snapshotVersion,
              alpha3Code: alpha3,
              archivePayloadSha256: payloadSha256,
            },
          });
          repository.linkSourceRecordToCandidate(upsert.record.id, candidateResult.candidate.id);
          candidatesCreated++;
        }
      }
    }

    repository.updateSourceSyncMetadata(FAO_ASFIS_SOURCE_ID, {
      lastSnapshotVersion: snapshotVersion,
      lastSyncedAtUtc: fetchedAtUtc,
    });
  });

  return {
    sourceId: FAO_ASFIS_SOURCE_ID,
    headerFormat: mapping.format,
    snapshotVersion,
    payloadSha256,
    entryName,
    totalRows: rows.length - 1,
    recordsCreated,
    recordsDeduplicated,
    candidatesCreated,
    candidatesSkippedExisting,
    rowsSkippedInvalid,
    warnings,
  };
}

export function importFaoAsfisFile(
  filePath: string,
  options: AsfisImportOptions
): AsfisImportSummary {
  const resolved = path.resolve(filePath);
  const stats = statSync(resolved);
  if (!stats.isFile()) {
    throw new ProviderInvalidPayloadError('ASFIS_NOT_A_FILE', 'Input path is not a regular file');
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext !== '.zip' && ext !== '.csv') {
    throw new ProviderInvalidPayloadError(
      'ASFIS_UNSUPPORTED_EXTENSION',
      'Only .zip and .csv files are supported for FAO ASFIS import'
    );
  }

  const maxAllowed =
    ext === '.zip'
      ? (options.maxZipBytes ?? config.asfisMaxZipBytes)
      : (options.maxUncompressedBytes ?? config.asfisMaxUncompressedBytes);
  if (stats.size > maxAllowed) {
    throw new ProviderSecurityError('ASFIS_FILE_TOO_LARGE', 'Input file exceeds maximum allowed size');
  }

  const buffer = readFileSync(resolved);
  return importFaoAsfisBuffer(buffer, ext === '.zip' ? 'zip' : 'csv', options);
}

// -----------------------------------------------------------------------------
// Offline Local Provider over imported FAO ASFIS taxonomy_source_records
// -----------------------------------------------------------------------------

export class FaoAsfisLocalProvider implements TaxonomyProvider {
  public readonly sourceId = FAO_ASFIS_SOURCE_ID;
  private readonly repository: TaxonomyRepository;
  private readonly clock: () => number;

  constructor(options: { repository?: TaxonomyRepository; clock?: () => number } = {}) {
    this.repository = options.repository ?? new TaxonomyRepository();
    this.clock = options.clock ?? (() => Date.now());
  }

  public async lookup(query: ProviderLookupQuery): Promise<ProviderLookupResult> {
    const startedAt = this.clock();

    const source = this.repository.getSourceById(FAO_ASFIS_SOURCE_ID);
    if (!source || !source.isEnabled) {
      return {
        sourceId: FAO_ASFIS_SOURCE_ID,
        status: 'DISABLED',
        observations: [],
        fromCache: false,
        isStale: false,
        durationMs: Math.max(0, this.clock() - startedAt),
      };
    }

    let records: TaxonomySourceRecord[] = [];
    if (query.queryType === 'external_id') {
      const latest = this.repository.findLatestSourceRecord(
        FAO_ASFIS_SOURCE_ID,
        query.query.trim().toUpperCase()
      );
      if (latest) records = [latest];
    } else if (query.queryType === 'scientific') {
      records = this.repository.findSourceRecordsByScientificName(
        FAO_ASFIS_SOURCE_ID,
        query.query,
        query.limit
      );
    } else {
      // Bounded vernacular scan across recent imported ASFIS records (strictly normalized key match)
      const queryKey = normalizeMultilingualName(query.query).searchKey;
      if (queryKey.length > 0) {
        const recent = this.repository.listRecentSourceRecordsBySource(FAO_ASFIS_SOURCE_ID, 2000);
        for (const rec of recent) {
          const vernList = Array.isArray(rec.normalizedPayload.vernaculars)
            ? (rec.normalizedPayload.vernaculars as ProviderVernacularObservation[])
            : [];
          const matched = vernList.some((v) => {
            if (typeof v?.rawName !== 'string') return false;
            const norm = normalizeMultilingualName(v.rawName, v.languageTag);
            return norm.searchKey === queryKey || norm.searchKey.startsWith(queryKey);
          });
          if (matched) {
            records.push(rec);
            if (records.length >= query.limit) break;
          }
        }
      }
    }

    const nowMs = this.clock();
    const observations = records
      .map((rec) => this.hydrateObservation(rec, source.cacheTtlSeconds, nowMs))
      .filter((obs): obs is ProviderTaxonObservation => obs !== null)
      .slice(0, query.limit);

    const anyStale = observations.some((o) => o.isStale);

    return {
      sourceId: FAO_ASFIS_SOURCE_ID,
      status: 'OK',
      observations,
      fromCache: observations.length > 0,
      isStale: anyStale,
      durationMs: Math.max(0, this.clock() - startedAt),
    };
  }

  private hydrateObservation(
    record: TaxonomySourceRecord,
    cacheTtlSeconds: number,
    nowMs: number
  ): ProviderTaxonObservation | null {
    const payload = record.normalizedPayload;
    if (!payload || typeof payload !== 'object') return null;

    const fetchedMs = Date.parse(record.fetchedAtUtc);
    const computedExpiry =
      record.expiresAtUtc ??
      (Number.isFinite(fetchedMs) && cacheTtlSeconds > 0
        ? new Date(fetchedMs + cacheTtlSeconds * 1000).toISOString()
        : null);
    const isFresh =
      !record.isStale && (computedExpiry === null || isTimestampFresh(computedExpiry, nowMs));

    const classification =
      payload.classification && typeof payload.classification === 'object'
        ? (payload.classification as TaxonomyClassification)
        : {};
    const vernaculars = Array.isArray(payload.vernaculars)
      ? (payload.vernaculars as ProviderVernacularObservation[])
      : [];

    return {
      sourceId: FAO_ASFIS_SOURCE_ID,
      externalId: record.externalId,
      externalLsidOrUri: record.externalLsidOrUri,
      validExternalId: record.validExternalId,
      externalStatusRaw: record.externalStatus,
      // FAO ASFIS does not provide formal nomenclatural acceptance status
      taxonomicStatus: 'UNKNOWN',
      unacceptReason: null,
      scientificName: record.externalScientificName,
      scientificAuthority: record.externalAuthority,
      acceptedScientificName: null,
      acceptedAuthority: null,
      taxonomicRank: record.externalScientificName.includes(' ') ? 'Species' : null,
      classification,
      environmentFlags: null,
      vernaculars,
      attributionText: record.attributionText,
      referenceUrl: 'https://www.fao.org/fishery/en/collection/asfis',
      sourceModifiedAt: record.sourceModifiedAt,
      snapshotVersion: record.snapshotVersion,
      fetchedAtUtc: record.fetchedAtUtc,
      expiresAtUtc: computedExpiry,
      isStale: !isFresh,
      fromCache: isFresh ? 'L2_SQLITE' : 'L2_STALE_FALLBACK',
      payloadSha256: record.payloadSha256,
      certainty: {
        authority: record.externalAuthority ? 'VERIFIED' : 'ABSENT',
        taxonomicStatus: 'UNDOCUMENTED',
        classification: Object.values(classification).some((v) => v !== null)
          ? 'VERIFIED'
          : 'ABSENT',
        environmentFlags: 'UNDOCUMENTED',
        vernaculars: vernaculars.length > 0 ? 'VERIFIED' : 'ABSENT',
      },
      normalizedPayload: payload,
    };
  }
}
