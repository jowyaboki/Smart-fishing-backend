import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { deflateRawSync } from 'zlib';
import { closeDatabase, getDatabase } from '../src/data/database';
import { TaxonomyRepository } from '../src/data/taxonomyRepository';
import {
  FaoAsfisLocalProvider,
  computeCrc32,
  extractCsvFromZipBuffer,
  importFaoAsfisBuffer,
} from '../src/services/encyclopedia/providers/faoAsfisImporter';

interface ZipEntrySpec {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  flags?: number;
  externalAttr?: number;
  versionMadeBy?: number;
  declaredUncompressedSize?: number;
  crcOverride?: number;
}

function buildTestZip(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0;
    const compressed = method === 0 ? entry.data : deflateRawSync(entry.data);
    const crc = entry.crcOverride ?? computeCrc32(entry.data);
    const uncompressedSize = entry.declaredUncompressedSize ?? entry.data.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(entry.versionMadeBy ?? (3 << 8) | 20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(flags, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(compressed.length, 20);
    cdHeader.writeUInt32LE(uncompressedSize, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(entry.externalAttr ?? 0, 38);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const CLASSIC_CSV = [
  '\uFEFFISSCAAP,Taxocode,3A_CODE,Scientific_Name,English_name,French_name,Spanish_name,Arabic_name,Chinese_name,Russian_name,Author,Family,Order,Stats_data',
  '33,1700201601,BSS,Dicentrarchus labrax,European seabass,Bar européen,Lubina,قاروص أوروبي,,,(Linnaeus, 1758),Moronidae,Moroniformes,X',
  '33,1703904301,SBG,Sparus aurata,Gilthead seabream,Dorade royale,Dorada,دنيس,,,Linnaeus, 1758,Sparidae,Eupercaria,X',
].join('\r\n');

// Properly quote commas in Author column
const VALID_CLASSIC_CSV = [
  '\uFEFFISSCAAP,Taxocode,3A_CODE,Scientific_Name,English_name,French_name,Spanish_name,Arabic_name,Chinese_name,Russian_name,Author,Family,Order,Stats_data',
  '33,1700201601,BSS,Dicentrarchus labrax,European seabass,Bar européen,Lubina,قاروص أوروبي,,,"(Linnaeus, 1758)",Moronidae,Moroniformes,X',
  '33,1703904301,SBG,Sparus aurata,Gilthead seabream,Dorade royale,Dorada,دنيس,,,"Linnaeus, 1758",Sparidae,Eupercaria,X',
].join('\r\n');

const MODERN_CSV = [
  'ISSCAAP_Group,Taxonomic_Code,Alpha3_Code,Scientific_Name,English_name,French_name,Spanish_name,Arabic_name,Author,Family,Order or higher taxa,FishStat_Data',
  '35,1210500101,PIL,Sardina pilchardus,European pilchard,Sardine commune,Sardina europea,سردين أوروبي,"Walbaum, 1792",Clupeidae,Clupeiformes,X',
].join('\n');

describe('FAO ASFIS importer security & correctness (offline)', () => {
  beforeEach(() => {
    closeDatabase();
    getDatabase(':memory:');
  });

  afterEach(() => {
    closeDatabase();
  });

  it('imports valid classic UTF-8 BOM ZIP archive idempotently and maps Arabic_name strictly to ar (never ary-Arab)', () => {
    const zip = buildTestZip([
      { name: 'ASFIS_sp_2025.csv', data: Buffer.from(VALID_CLASSIC_CSV, 'utf8') },
    ]);

    const repo = new TaxonomyRepository(getDatabase());
    const first = importFaoAsfisBuffer(zip, 'zip', {
      snapshotVersion: '2025.1',
      repository: repo,
      persistCandidates: true,
    });

    expect(first.headerFormat).toBe('classic');
    expect(first.entryName).toBe('ASFIS_sp_2025.csv');
    expect(first.totalRows).toBe(2);
    expect(first.recordsCreated).toBe(2);
    expect(first.recordsDeduplicated).toBe(0);
    expect(first.candidatesCreated).toBe(2);
    expect(first.rowsSkippedInvalid).toBe(0);
    expect(first.payloadSha256).toMatch(/^[0-9a-f]{64}$/);

    // FishBase must remain strictly disabled and non-commercial
    const fishbase = repo.getSourceById('fishbase');
    expect(fishbase?.isEnabled).toBe(false);
    expect(fishbase?.commercialUseAllowed).toBe(false);

    // Source sync metadata updated
    const asfis = repo.getSourceById('fao-asfis');
    expect(asfis?.lastSnapshotVersion).toBe('2025.1');
    expect(asfis?.lastSyncedAtUtc).not.toBeNull();

    // Verify candidates are PENDING_REVIEW only and Arabic_name is tagged 'ar' (NOT 'ary-Arab')
    const bss = repo.findCandidateByPrimaryExternalId('fao-asfis', 'BSS');
    expect(bss).not.toBeNull();
    expect(bss?.status).toBe('PENDING_REVIEW');
    expect(bss?.publishedSpeciesId).toBeNull();

    const names = repo.listCandidateNames(bss!.id);
    const arabicName = names.find((n) => n.rawName === 'قاروص أوروبي');
    expect(arabicName?.languageTag).toBe('ar');
    expect(arabicName?.script).toBe('ARAB');
    expect(names.some((n) => n.languageTag === 'ary-Arab')).toBe(false);

    // Re-import must be idempotent
    const second = importFaoAsfisBuffer(zip, 'zip', {
      snapshotVersion: '2025.1',
      repository: repo,
      persistCandidates: true,
    });
    expect(second.recordsCreated).toBe(0);
    expect(second.recordsDeduplicated).toBe(2);
    expect(second.candidatesCreated).toBe(0);
    expect(second.candidatesSkippedExisting).toBe(2);
  });

  it('supports modern 2024/2025 FAO ASFIS header layout', () => {
    const repo = new TaxonomyRepository(getDatabase());
    const summary = importFaoAsfisBuffer(Buffer.from(MODERN_CSV, 'utf8'), 'csv', {
      snapshotVersion: '2025.2',
      repository: repo,
      persistCandidates: false,
    });

    expect(summary.headerFormat).toBe('modern_2024_plus');
    expect(summary.recordsCreated).toBe(1);
    expect(summary.candidatesCreated).toBe(0);

    const record = repo.findLatestSourceRecord('fao-asfis', 'PIL');
    expect(record?.externalScientificName).toBe('Sardina pilchardus');
    expect(record?.snapshotVersion).toBe('2025.2');
  });

  it('rejects Zip Slip, absolute paths, backslashes, symlinks, encrypted entries, and duplicate names', () => {
    const csvBuf = Buffer.from(MODERN_CSV, 'utf8');

    const traversalZip = buildTestZip([{ name: '../evil.csv', data: csvBuf }]);
    expect(() => extractCsvFromZipBuffer(traversalZip)).toThrow(/path traversal/i);

    const absZip = buildTestZip([{ name: '/etc/passwd.csv', data: csvBuf }]);
    expect(() => extractCsvFromZipBuffer(absZip)).toThrow(/absolute path/i);

    const backslashZip = buildTestZip([{ name: 'sub\\evil.csv', data: csvBuf }]);
    expect(() => extractCsvFromZipBuffer(backslashZip)).toThrow(/forbidden characters/i);

    const symlinkZip = buildTestZip([
      {
        name: 'link.csv',
        data: csvBuf,
        externalAttr: (0o120777 << 16) >>> 0,
      },
    ]);
    expect(() => extractCsvFromZipBuffer(symlinkZip)).toThrow(/symlink/i);

    const encryptedZip = buildTestZip([{ name: 'enc.csv', data: csvBuf, flags: 0x01 }]);
    expect(() => extractCsvFromZipBuffer(encryptedZip)).toThrow(/encrypted/i);

    const dupZip = buildTestZip([
      { name: 'a.csv', data: csvBuf },
      { name: 'a.csv', data: csvBuf },
    ]);
    expect(() => extractCsvFromZipBuffer(dupZip)).toThrow(/duplicate/i);
  });

  it('blocks ZIP bombs via size limit, compression ratio, and CRC-32 mismatch', () => {
    const repetitive = Buffer.alloc(200_000, 'A');
    const bombZip = buildTestZip([{ name: 'bomb.csv', data: repetitive }]);

    // Ratio exceeds 100x
    expect(() =>
      extractCsvFromZipBuffer(bombZip, { maxCompressionRatio: 20 })
    ).toThrow(/ratio/i);

    // Uncompressed cap
    expect(() =>
      extractCsvFromZipBuffer(bombZip, { maxUncompressedBytes: 50_000 })
    ).toThrow(/limit/i);

    // Bad CRC-32
    const badCrcZip = buildTestZip([
      { name: 'bad.csv', data: Buffer.from(MODERN_CSV, 'utf8'), crcOverride: 0x12345678 },
    ]);
    expect(() => extractCsvFromZipBuffer(badCrcZip)).toThrow(/CRC-32/i);
  });

  it('rejects invalid CSV headers, invalid UTF-8, and skips unquoted ragged rows', () => {
    const badHeaders = Buffer.from('col1,col2,col3\n1,2,3', 'utf8');
    expect(() =>
      importFaoAsfisBuffer(badHeaders, 'csv', { snapshotVersion: '2025.1' })
    ).toThrow(/Missing required FAO ASFIS headers/i);

    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x00, 0x01]);
    expect(() =>
      importFaoAsfisBuffer(invalidUtf8, 'csv', { snapshotVersion: '2025.1' })
    ).toThrow(/UTF-8/i);

    // Unquoted comma inside Author shifts columns -> skipped safely with warning
    const raggedSummary = importFaoAsfisBuffer(Buffer.from(CLASSIC_CSV, 'utf8'), 'csv', {
      snapshotVersion: '2025.1',
    });
    expect(raggedSummary.rowsSkippedInvalid).toBe(2);
    expect(raggedSummary.recordsCreated).toBe(0);
    expect(raggedSummary.warnings.length).toBeGreaterThan(0);
  });

  it('FaoAsfisLocalProvider returns DISABLED until enabled, then finds imported records offline', async () => {
    const repo = new TaxonomyRepository(getDatabase());
    importFaoAsfisBuffer(Buffer.from(VALID_CLASSIC_CSV, 'utf8'), 'csv', {
      snapshotVersion: '2025.1',
      repository: repo,
    });

    const provider = new FaoAsfisLocalProvider({ repository: repo });
    const disabled = await provider.lookup({
      query: 'BSS',
      queryType: 'external_id',
      externalSource: 'fao-asfis',
      limit: 5,
    });
    expect(disabled.status).toBe('DISABLED');

    getDatabase().prepare("UPDATE taxonomy_sources SET is_enabled = 1 WHERE id = 'fao-asfis'").run();

    const foundById = await provider.lookup({
      query: 'BSS',
      queryType: 'external_id',
      externalSource: 'fao-asfis',
      limit: 5,
    });
    expect(foundById.status).toBe('OK');
    expect(foundById.observations).toHaveLength(1);
    expect(foundById.observations[0].scientificName).toBe('Dicentrarchus labrax');
    expect(foundById.observations[0].taxonomicStatus).toBe('UNKNOWN');

    const foundByVern = await provider.lookup({
      query: 'قاروص',
      queryType: 'vernacular',
      limit: 5,
    });
    expect(foundByVern.status).toBe('OK');
    expect(foundByVern.observations).toHaveLength(1);
    expect(foundByVern.observations[0].externalId).toBe('BSS');
  });
});
