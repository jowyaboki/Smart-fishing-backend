import { describe, it, expect } from 'vitest';
import {
  detectScript,
  normalizeMultilingualName,
  normalizeRawName,
  normalizeScientificName,
  stripArabicDefiniteArticle,
  toNormalizedName,
  toPhoneticKey,
  toSearchKey,
  toTranslitKey,
} from '../src/services/encyclopedia/nameNormalization';

describe('Multilingual Name Normalization (ENC-02)', () => {
  describe('French & English (fr, en)', () => {
    it('preserves accents and casing in rawName while folding ligatures, diacritics, and punctuation in searchKey', () => {
      const fr = normalizeMultilingualName("  L'Œuvre de Dorade-Royale\u0007  ", 'fr');
      expect(fr.rawName).toBe("L'Œuvre de Dorade-Royale");
      expect(fr.script).toBe('LATN');
      expect(fr.normalizedName).toBe('l œuvre de dorade royale');
      expect(fr.searchKey).toBe('l oeuvre de dorade royale');

      expect(toSearchKey('Bœuf Æther Straße', 'LATN')).toBe('boeuf aether strasse');
      expect(toSearchKey('Bar européen, loup de mer', 'LATN')).toBe('bar europeen loup de mer');
      expect(toSearchKey('Gilt-head Bream', 'LATN')).toBe('gilt head bream');
      expect(toSearchKey('Éperlan / Çà-là', 'LATN')).toBe('eperlan ca la');
    });

    it('strips invisible bidi/zero-width characters and collapses whitespace', () => {
      const raw = '\u200B  European\uFEFF   Seabass \u202E ';
      expect(toNormalizedName(raw)).toBe('european seabass');
      expect(toSearchKey(raw)).toBe('european seabass');
    });
  });

  describe('Standard Arabic & Darija Arabic (ar, ary-Arab)', () => {
    it('removes tashkil/harakat and tatwil, normalizes alef/ya/ta marbuta/hamza carriers', () => {
      const withTashkil = 'الْقَارُوصُ الأُورُوبِّيّ';
      const plain = 'القاروص الاوروبي';

      const normA = normalizeMultilingualName(withTashkil, 'ar');
      const normB = normalizeMultilingualName(plain, 'ar');

      expect(normA.script).toBe('ARAB');
      expect(normA.rawName).toBe(withTashkil);
      expect(normA.searchKey).toBe(normB.searchKey);
      expect(normA.translitKey).toBeNull();

      // Alef variants: أ إ آ ٱ -> ا
      expect(toSearchKey('أبو إبن آدم ٱسم', 'ARAB')).toBe('ابو ابن ادم اسم');
      // Ya / alef maqsura: ى -> ي
      expect(toSearchKey('موسى', 'ARAB')).toBe('موسي');
      // Ta marbuta at word end: ة -> ه
      expect(toSearchKey('لوبينة', 'ARAB')).toBe('لوبينه');
      expect(toSearchKey('لوبينه', 'ARAB')).toBe('لوبينه');
      // Tatwil removal
      expect(toSearchKey('ســــرغو', 'ARAB')).toBe('سرغو');
      // Hamza carrier folding & isolated hamza removal in searchKey
      expect(toSearchKey('سؤال مئوية ماء', 'ARAB')).toBe('سوال ميويه ما');
    });

    it('converts Arabic-Indic and Persian digits to ASCII in normalizedName/searchKey', () => {
      expect(toNormalizedName('نوع ١٢٣ ۰۹', 'ARAB')).toBe('نوع 123 09');
    });

    it('computes optional Arabic definite article stripped key separately without altering exact searchKey', () => {
      const res = normalizeMultilingualName('الشرغو', 'ar');
      expect(res.searchKey).toBe('الشرغو');
      expect(res.arabicArticleStrippedKey).toBe('شرغو');
      expect(stripArabicDefiniteArticle('شرغو')).toBeNull();
      expect(stripArabicDefiniteArticle('ال')).toBeNull();
    });
  });

  describe('Darija Latin & Arabizi (ary-Latn)', () => {
    it('matches common Moroccan transliteration variants via translitKey and phoneticKey', () => {
      expect(toTranslitKey('loubina')).toBe('lubina');
      expect(toTranslitKey('lubina')).toBe('lubina');
      expect(toTranslitKey('loobina')).toBe('lubina');

      expect(toTranslitKey('sarghou')).toBe('sarghu');
      expect(toTranslitKey('sarrghou')).toBe('sarghu');
      expect(toTranslitKey('chergo')).toBe('shergo');

      expect(toPhoneticKey('sergho')).toBe('serghu');
      expect(toPhoneticKey('sarghou')).toBe('sarghu');
      expect(toPhoneticKey('courbine')).toBe('kurbin');
      expect(toPhoneticKey('kourbina')).toBe('kurbina');
      expect(toPhoneticKey('loubina')).toBe(toPhoneticKey('lubina'));
    });

    it('maps Arabizi digits (2, 3, 5, 7, 8, 9) deterministically without corrupting rawName', () => {
      const arabizi7 = normalizeMultilingualName('sr7ou', 'ary-Latn');
      expect(arabizi7.rawName).toBe('sr7ou');
      expect(arabizi7.translitKey).toBe('srhu');

      const arabizi9 = normalizeMultilingualName('9orb', 'ary-Latn');
      expect(arabizi9.rawName).toBe('9orb');
      expect(arabizi9.translitKey).toBe('qorb');

      const arabizi3 = normalizeMultilingualName('3arous', 'ary-Latn');
      expect(arabizi3.rawName).toBe('3arous');
      expect(arabizi3.translitKey).toBe('aarus');
      expect(toTranslitKey('3rous')).toBe('arus');

      expect(toTranslitKey('5anez')).toBe('khanez');
      expect(toTranslitKey('8orbal')).toBe('ghorbal');
      expect(toTranslitKey('2arab')).toBe("'arab");
    });

    it('preserves rawName and normalizedName distinct from translitKey', () => {
      const res = normalizeMultilingualName('Loup_Bîna (7out)', 'ary-Latn');
      expect(res.rawName).toBe('Loup_Bîna (7out)');
      expect(res.normalizedName).toBe('loup bîna 7out');
      expect(res.searchKey).toBe('loup bina 7out');
      expect(res.translitKey).toBe('lup bina hut');
    });
  });

  describe('Scientific names & open nomenclature (la-x-taxon)', () => {
    it('separates canonical binomial from parenthesized and unparenthesized taxonomic authorities', () => {
      const paren = normalizeScientificName('Dicentrarchus labrax (Linnaeus, 1758)');
      expect(paren.canonicalScientificName).toBe('Dicentrarchus labrax');
      expect(paren.scientificNameKey).toBe('dicentrarchus labrax');
      expect(paren.scientificAuthority).toBe('(Linnaeus, 1758)');
      expect(paren.isOpenNomenclature).toBe(false);

      const plain = normalizeScientificName('Sparus aurata Linnaeus, 1758');
      expect(plain.canonicalScientificName).toBe('Sparus aurata');
      expect(plain.scientificNameKey).toBe('sparus aurata');
      expect(plain.scientificAuthority).toBe('Linnaeus, 1758');
    });

    it('flags open nomenclature qualifiers (sp., spp., cf., aff., nr.) and hybrids (×)', () => {
      const sp = normalizeScientificName('Diplodus sp.');
      expect(sp.isOpenNomenclature).toBe(true);
      expect(sp.openNomenclatureQualifiers).toEqual(['sp.']);
      expect(sp.scientificNameKey).toBe('diplodus sp.');

      const spp = normalizeScientificName('Pagellus spp.');
      expect(spp.isOpenNomenclature).toBe(true);
      expect(spp.openNomenclatureQualifiers).toEqual(['spp.']);

      const cf = normalizeScientificName('Serranus cf. cabrilla');
      expect(cf.isOpenNomenclature).toBe(true);
      expect(cf.openNomenclatureQualifiers).toEqual(['cf.']);

      const hybrid = normalizeScientificName('Diplodus sargus × Diplodus vulgaris');
      expect(hybrid.isHybrid).toBe(true);
      expect(hybrid.canonicalScientificName).toBe('Diplodus sargus × Diplodus vulgaris');

      const subsp = normalizeScientificName('Diplodus sargus subsp. sargus (Linnaeus, 1758)');
      expect(subsp.infraspecificRank).toBe('subsp.');
      expect(subsp.scientificAuthority).toBe('(Linnaeus, 1758)');
      expect(subsp.isOpenNomenclature).toBe(false);
    });
  });

  describe('Determinism, script detection, and edge cases', () => {
    it('detects scripts accurately', () => {
      expect(detectScript('Loubina')).toBe('LATN');
      expect(detectScript('لوبينة')).toBe('ARAB');
      expect(detectScript('Loubina لوبينة')).toBe('MIXED');
      expect(detectScript('12345')).toBe('OTHER');
    });

    it('handles empty/whitespace strings safely and rejects non-string input', () => {
      expect(normalizeRawName('   \u0000\u001F  ')).toBe('');
      const empty = normalizeMultilingualName('   ', 'fr');
      expect(empty.normalizedName).toBe('');
      expect(empty.searchKey).toBe('');
      expect(empty.translitKey).toBeNull();

      const emptySci = normalizeScientificName('   ');
      expect(emptySci.canonicalScientificName).toBe('');
      expect(emptySci.scientificNameKey).toBe('');
      expect(emptySci.scientificAuthority).toBeNull();

      expect(() => normalizeRawName(null as unknown as string)).toThrow(TypeError);
      expect(() => normalizeScientificName(123 as unknown as string)).toThrow(TypeError);
    });

    it('is strictly deterministic across repeated invocations', () => {
      const inputs = ['Dicentrarchus labrax (Linnaeus, 1758)', 'الْقَارُوصُ', 'sar7ou', 'Dorade royale'];
      for (const value of inputs) {
        expect(normalizeMultilingualName(value, 'ary-Latn')).toEqual(
          normalizeMultilingualName(value, 'ary-Latn')
        );
      }
    });
  });
});
