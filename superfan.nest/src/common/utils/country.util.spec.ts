import {
  aggregateCountryCounts,
  aggregateStateCounts,
  getCountrySearchFilters,
  normalizeCountryName,
  normalizeStateName,
} from './country.util';

describe('country.util', () => {
  describe('normalizeCountryName', () => {
    it('normalizes ISO-2, ISO-3, case variants, and gateway suffixes to canonical country names', () => {
      expect(normalizeCountryName('NG')).toBe('Nigeria');
      expect(normalizeCountryName('ng')).toBe('Nigeria');
      expect(normalizeCountryName('NGA')).toBe('Nigeria');
      expect(normalizeCountryName('nigeria')).toBe('Nigeria');
      expect(normalizeCountryName('  Nigeria  ')).toBe('Nigeria');
      expect(normalizeCountryName('NIGERIA NG')).toBe('Nigeria');
      expect(normalizeCountryName('Federal Republic of Nigeria')).toBe('Nigeria');

      expect(normalizeCountryName('US')).toBe('United States');
      expect(normalizeCountryName('USA')).toBe('United States');
      expect(normalizeCountryName('United States of America')).toBe('United States');

      expect(normalizeCountryName('GB')).toBe('United Kingdom');
      expect(normalizeCountryName('UK')).toBe('United Kingdom');
      expect(normalizeCountryName('Great Britain')).toBe('United Kingdom');

      expect(normalizeCountryName('GH')).toBe('Ghana');
      expect(normalizeCountryName('GHA')).toBe('Ghana');
      expect(normalizeCountryName('KE')).toBe('Kenya');
      expect(normalizeCountryName('KEN')).toBe('Kenya');
      expect(normalizeCountryName('ZA')).toBe('South Africa');
      expect(normalizeCountryName('ZAF')).toBe('South Africa');
      expect(normalizeCountryName('RSA')).toBe('South Africa');
      expect(normalizeCountryName('fr')).toBe('France');
      expect(normalizeCountryName('FRA')).toBe('France');
      expect(normalizeCountryName('JPN')).toBe('Japan');
      expect(normalizeCountryName('japan')).toBe('Japan');
      expect(normalizeCountryName('BRA')).toBe('Brazil');
      expect(normalizeCountryName('DEU')).toBe('Germany');
      expect(normalizeCountryName('ARE')).toBe('United Arab Emirates');
      expect(normalizeCountryName('UAE')).toBe('United Arab Emirates');
      expect(normalizeCountryName('Turkey')).toBe('Türkiye');
      expect(normalizeCountryName('TUR')).toBe('Türkiye');
      expect(normalizeCountryName('TR')).toBe('Türkiye');
      expect(normalizeCountryName('Czech Republic')).toBe('Czechia');
      expect(normalizeCountryName('CZ')).toBe('Czechia');
      expect(normalizeCountryName("Cote D'Ivoire (Ivory Coast)")).toBe('Côte d’Ivoire');
      expect(normalizeCountryName('Ivory Coast')).toBe('Côte d’Ivoire');
      expect(normalizeCountryName('CI')).toBe('Côte d’Ivoire');
      expect(normalizeCountryName('Swaziland')).toBe('Eswatini');
      expect(normalizeCountryName('SZ')).toBe('Eswatini');
      expect(normalizeCountryName('Democratic Republic of the Congo')).toBe('Congo - Kinshasa');
      expect(normalizeCountryName('COD')).toBe('Congo - Kinshasa');
      expect(normalizeCountryName('CD')).toBe('Congo - Kinshasa');
      expect(normalizeCountryName('CANADA CA')).toBe('Canada');
    });

    it('returns null for empty, non-string, or placeholder values', () => {
      expect(normalizeCountryName(null)).toBeNull();
      expect(normalizeCountryName(undefined)).toBeNull();
      expect(normalizeCountryName('')).toBeNull();
      expect(normalizeCountryName('   ')).toBeNull();
      expect(normalizeCountryName('N/A')).toBeNull();
      expect(normalizeCountryName('unknown')).toBeNull();
      expect(normalizeCountryName('null')).toBeNull();
      expect(normalizeCountryName('-')).toBeNull();
    });
  });

  describe('aggregateCountryCounts', () => {
    it('merges equivalent country names/codes and drops zero-count rows', () => {
      const result = aggregateCountryCounts([
        { country: 'Nigeria', count: 40 },
        { country: 'NG', count: 25 },
        { country: '  nigeria ', count: 5 },
        { country: 'NGA', count: 3 },
        { country: 'GH', count: 12 },
        { country: 'Ghana', count: 8 },
        { country: 'US', count: 4 },
        { country: 'United States', count: 6 },
        { country: null, count: 0 },
        { country: '', count: 2 },
      ]);

      expect(result).toEqual([
        { country: 'Nigeria', count: 73 },
        { country: 'Ghana', count: 20 },
        { country: 'United States', count: 10 },
        { country: 'Unknown', count: 2 },
      ]);
    });
  });

  describe('getCountrySearchFilters', () => {
    it('adds exact alias filters alongside contains without matching unrelated substrings', () => {
      const filters = getCountrySearchFilters('Nigeria');

      expect(filters).toEqual(
        expect.arrayContaining([
          { country: { contains: 'Nigeria', mode: 'insensitive' } },
          { country: { equals: 'NG', mode: 'insensitive' } },
          { country: { equals: 'NGA', mode: 'insensitive' } },
        ]),
      );
      expect(
        filters.some(
          (f) => 'contains' in f.country && f.country.contains === 'NG',
        ),
      ).toBe(false);
    });
  });

  describe('normalizeStateName & aggregateStateCounts', () => {
    it('normalizes and merges case/whitespace duplicates while preserving acronyms', () => {
      expect(normalizeStateName('  lagos  ')).toBe('lagos');
      expect(normalizeStateName('N/A')).toBeNull();

      const result = aggregateStateCounts([
        { state: 'lagos', count: 10 },
        { state: 'Lagos', count: 15 },
        { state: 'FCT', count: 8 },
        { state: 'fct', count: 2 },
        { state: null, count: 0 },
      ]);

      expect(result).toEqual([
        { state: 'Lagos', count: 25 },
        { state: 'FCT', count: 10 },
      ]);
    });
  });
});
