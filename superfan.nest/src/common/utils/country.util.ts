const PLACEHOLDER_VALUES = new Set([
  'null',
  'undefined',
  'n/a',
  'none',
  'unknown',
  '-',
  '--',
  'not provided',
  'not specified',
]);

// Non-country macro/reserved/user-assigned ISO-3166 region codes returned by Intl.DisplayNames
const EXCLUDED_REGION_CODES = new Set([
  'EU',
  'EZ',
  'QO',
  'UN',
  'XA',
  'XB',
  'ZZ',
]);

// Complete ISO-3166-1 alpha-3 -> alpha-2 map covering all officially assigned countries/territories
const ALPHA3_TO_ALPHA2: Record<string, string> = {
  AFG: 'AF', ALA: 'AX', ALB: 'AL', DZA: 'DZ', ASM: 'AS', AND: 'AD', AGO: 'AO',
  AIA: 'AI', ATA: 'AQ', ATG: 'AG', ARG: 'AR', ARM: 'AM', ABW: 'AW', AUS: 'AU',
  AUT: 'AT', AZE: 'AZ', BHS: 'BS', BHR: 'BH', BGD: 'BD', BRB: 'BB', BLR: 'BY',
  BEL: 'BE', BLZ: 'BZ', BEN: 'BJ', BMU: 'BM', BTN: 'BT', BOL: 'BO', BES: 'BQ',
  BIH: 'BA', BWA: 'BW', BVT: 'BV', BRA: 'BR', IOT: 'IO', BRN: 'BN', BGR: 'BG',
  BFA: 'BF', BDI: 'BI', CPV: 'CV', KHM: 'KH', CMR: 'CM', CAN: 'CA', CYM: 'KY',
  CAF: 'CF', TCD: 'TD', CHL: 'CL', CHN: 'CN', CXR: 'CX', CCK: 'CC', COL: 'CO',
  COM: 'KM', COG: 'CG', COD: 'CD', COK: 'CK', CRI: 'CR', CIV: 'CI', HRV: 'HR',
  CUB: 'CU', CUW: 'CW', CYP: 'CY', CZE: 'CZ', DNK: 'DK', DJI: 'DJ', DMA: 'DM',
  DOM: 'DO', ECU: 'EC', EGY: 'EG', SLV: 'SV', GNQ: 'GQ', ERI: 'ER', EST: 'EE',
  SWZ: 'SZ', ETH: 'ET', FLK: 'FK', FRO: 'FO', FJI: 'FJ', FIN: 'FI', FRA: 'FR',
  GUF: 'GF', PYF: 'PF', ATF: 'TF', GAB: 'GA', GMB: 'GM', GEO: 'GE', DEU: 'DE',
  GHA: 'GH', GIB: 'GI', GRC: 'GR', GRL: 'GL', GRD: 'GD', GLP: 'GP', GUM: 'GU',
  GTM: 'GT', GGY: 'GG', GIN: 'GN', GNB: 'GW', GUY: 'GY', HTI: 'HT', HMD: 'HM',
  VAT: 'VA', HND: 'HN', HKG: 'HK', HUN: 'HU', ISL: 'IS', IND: 'IN', IDN: 'ID',
  IRN: 'IR', IRQ: 'IQ', IRL: 'IE', IMN: 'IM', ISR: 'IL', ITA: 'IT', JAM: 'JM',
  JPN: 'JP', JEY: 'JE', JOR: 'JO', KAZ: 'KZ', KEN: 'KE', KIR: 'KI', PRK: 'KP',
  KOR: 'KR', KWT: 'KW', KGZ: 'KG', LAO: 'LA', LVA: 'LV', LBN: 'LB', LSO: 'LS',
  LBR: 'LR', LBY: 'LY', LIE: 'LI', LTU: 'LT', LUX: 'LU', MAC: 'MO', MDG: 'MG',
  MWI: 'MW', MYS: 'MY', MDV: 'MV', MLI: 'ML', MLT: 'MT', MHL: 'MH', MTQ: 'MQ',
  MRT: 'MR', MUS: 'MU', MYT: 'YT', MEX: 'MX', FSM: 'FM', MDA: 'MD', MCO: 'MC',
  MNG: 'MN', MNE: 'ME', MSR: 'MS', MAR: 'MA', MOZ: 'MZ', MMR: 'MM', NAM: 'NA',
  NRU: 'NR', NPL: 'NP', NLD: 'NL', NCL: 'NC', NZL: 'NZ', NIC: 'NI', NER: 'NE',
  NGA: 'NG', NIU: 'NU', NFK: 'NF', MKD: 'MK', MNP: 'MP', NOR: 'NO', OMN: 'OM',
  PAK: 'PK', PLW: 'PW', PSE: 'PS', PAN: 'PA', PNG: 'PG', PRY: 'PY', PER: 'PE',
  PHL: 'PH', PCN: 'PN', POL: 'PL', PRT: 'PT', PRI: 'PR', QAT: 'QA', REU: 'RE',
  ROU: 'RO', RUS: 'RU', RWA: 'RW', BLM: 'BL', SHN: 'SH', KNA: 'KN', LCA: 'LC',
  MAF: 'MF', SPM: 'PM', VCT: 'VC', WSM: 'WS', SMR: 'SM', STP: 'ST', SAU: 'SA',
  SEN: 'SN', SRB: 'RS', SYC: 'SC', SLE: 'SL', SGP: 'SG', SXM: 'SX', SVK: 'SK',
  SVN: 'SI', SLB: 'SB', SOM: 'SO', ZAF: 'ZA', SGS: 'GS', SSD: 'SS', ESP: 'ES',
  LKA: 'LK', SDN: 'SD', SUR: 'SR', SJM: 'SJ', SWE: 'SE', CHE: 'CH', SYR: 'SY',
  TWN: 'TW', TJK: 'TJ', TZA: 'TZ', THA: 'TH', TLS: 'TL', TGO: 'TG', TKL: 'TK',
  TON: 'TO', TTO: 'TT', TUN: 'TN', TUR: 'TR', TKM: 'TM', TCA: 'TC', TUV: 'TV',
  UGA: 'UG', UKR: 'UA', ARE: 'AE', GBR: 'GB', USA: 'US', UMI: 'UM', URY: 'UY',
  UZB: 'UZ', VUT: 'VU', VEN: 'VE', VNM: 'VN', VGB: 'VG', VIR: 'VI', WLF: 'WF',
  ESH: 'EH', YEM: 'YE', ZMB: 'ZM', ZWE: 'ZW', XKX: 'XK',
};

// Informal, legacy, and alternative English country names (matched via normalizeLookupKey)
const ALIAS_TO_ALPHA2: Record<string, string> = {
  // Common abbreviations / non-standard codes
  uk: 'GB',
  uae: 'AE',
  rsa: 'ZA',
  ger: 'DE',
  drc: 'CD',
  // Alternative names across geolocation / KYC / country-state-city / ISO datasets
  'federal republic of nigeria': 'NG',
  'united states of america': 'US',
  'great britain': 'GB',
  england: 'GB',
  scotland: 'GB',
  wales: 'GB',
  'the bahamas': 'BS',
  'the gambia': 'GM',
  'cape verde': 'CV',
  'congo': 'CG',
  'republic of the congo': 'CG',
  'democratic republic of the congo': 'CD',
  'congo kinshasa': 'CD',
  'congo brazzaville': 'CG',
  'cote divoire': 'CI',
  'cote divoire ivory coast': 'CI',
  'ivory coast': 'CI',
  'czech republic': 'CZ',
  'east timor': 'TL',
  'fiji islands': 'FJ',
  'guernsey and alderney': 'GG',
  'heard island and mcdonald islands': 'HM',
  'man isle of': 'IM',
  'hong kong sar': 'HK',
  'hong kong': 'HK',
  'macau sar': 'MO',
  'macao': 'MO',
  'macau': 'MO',
  macedonia: 'MK',
  myanmar: 'MM',
  burma: 'MM',
  'bonaire sint eustatius and saba': 'BQ',
  'palestinian territory occupied': 'PS',
  palestine: 'PS',
  'pitcairn island': 'PN',
  'st vincent and the grenadines': 'VC',
  'south georgia': 'GS',
  'svalbard and jan mayen islands': 'SJ',
  swaziland: 'SZ',
  turkey: 'TR',
  'united states minor outlying islands': 'UM',
  'vatican city state holy see': 'VA',
  'holy see': 'VA',
  'virgin islands british': 'VG',
  'virgin islands us': 'VI',
  'wallis and futuna islands': 'WF',
  'sint maarten dutch part': 'SX',
  'saint martin french part': 'MF',
  'russian federation': 'RU',
  'south korea': 'KR',
  'republic of korea': 'KR',
  'north korea': 'KP',
  'democratic peoples republic of korea': 'KP',
  'viet nam': 'VN',
  'brunei darussalam': 'BN',
  'lao peoples democratic republic': 'LA',
  laos: 'LA',
  'syrian arab republic': 'SY',
  'islamic republic of iran': 'IR',
  'taiwan province of china': 'TW',
  'bolivia plurinational state of': 'BO',
  'venezuela bolivarian republic of': 'VE',
  'tanzania united republic of': 'TZ',
  'moldova republic of': 'MD',
  'micronesia federated states of': 'FM',
};

function normalizeLookupKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`.]+/g, '')
    .replace(/[,()/\\-]+/g, ' ')
    .replace(/\bsaint\b/g, 'st')
    .replace(/\s+/g, ' ')
    .trim();
}

type RegionLookups = {
  alpha2ToName: Map<string, string>;
  normalizedKeyToName: Map<string, string>;
  normalizedKeyToAlpha2: Map<string, string>;
  alpha2ToAliases: Map<string, Set<string>>;
};

let cachedLookups: RegionLookups | null = null;

function registerAliasKey(
  lookups: RegionLookups,
  key: string,
  alpha2: string,
  canonicalName: string,
) {
  const norm = normalizeLookupKey(key);
  if (!norm) return;
  if (!lookups.normalizedKeyToName.has(norm)) {
    lookups.normalizedKeyToName.set(norm, canonicalName);
    lookups.normalizedKeyToAlpha2.set(norm, alpha2);
  }
}

function getRegionLookups(): RegionLookups {
  if (cachedLookups) {
    return cachedLookups;
  }

  const lookups: RegionLookups = {
    alpha2ToName: new Map<string, string>(),
    normalizedKeyToName: new Map<string, string>(),
    normalizedKeyToAlpha2: new Map<string, string>(),
    alpha2ToAliases: new Map<string, Set<string>>(),
  };

  let displayNames: Intl.DisplayNames | null = null;
  try {
    displayNames = new Intl.DisplayNames(['en'], {
      type: 'region',
      fallback: 'none',
    });
  } catch {
    displayNames = null;
  }

  if (displayNames) {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (let i = 0; i < letters.length; i++) {
      for (let j = 0; j < letters.length; j++) {
        const code = letters[i] + letters[j];
        if (EXCLUDED_REGION_CODES.has(code)) continue;

        let resolved: string | undefined;
        try {
          resolved = displayNames.of(code);
        } catch {
          resolved = undefined;
        }

        if (!resolved || resolved === code || /unknown region/i.test(resolved)) {
          continue;
        }

        lookups.alpha2ToName.set(code, resolved);
        registerAliasKey(lookups, resolved, code, resolved);

        const aliases = lookups.alpha2ToAliases.get(code) ?? new Set<string>();
        aliases.add(code);
        aliases.add(resolved);
        lookups.alpha2ToAliases.set(code, aliases);
      }
    }
  }

  // Fallback entries in case an environment ships without full ICU data
  const fallbackNames: Record<string, string> = {
    NG: 'Nigeria',
    GH: 'Ghana',
    KE: 'Kenya',
    ZA: 'South Africa',
    US: 'United States',
    GB: 'United Kingdom',
    AE: 'United Arab Emirates',
    CA: 'Canada',
    AU: 'Australia',
    DE: 'Germany',
    FR: 'France',
    IN: 'India',
    CM: 'Cameroon',
    BJ: 'Benin',
    TG: 'Togo',
    CI: 'Côte d’Ivoire',
    SN: 'Senegal',
    UG: 'Uganda',
    TZ: 'Tanzania',
    ET: 'Ethiopia',
    EG: 'Egypt',
    MA: 'Morocco',
    RW: 'Rwanda',
    CD: 'Congo - Kinshasa',
  };

  for (const [code, name] of Object.entries(fallbackNames)) {
    if (!lookups.alpha2ToName.has(code)) {
      lookups.alpha2ToName.set(code, name);
    }
    registerAliasKey(lookups, name, code, lookups.alpha2ToName.get(code) ?? name);
    const aliases = lookups.alpha2ToAliases.get(code) ?? new Set<string>();
    aliases.add(code);
    aliases.add(lookups.alpha2ToName.get(code) ?? name);
    lookups.alpha2ToAliases.set(code, aliases);
  }

  for (const [alpha3, alpha2] of Object.entries(ALPHA3_TO_ALPHA2)) {
    const canonicalName = lookups.alpha2ToName.get(alpha2);
    if (!canonicalName) continue;
    registerAliasKey(lookups, alpha3, alpha2, canonicalName);
    const aliases = lookups.alpha2ToAliases.get(alpha2) ?? new Set<string>();
    aliases.add(alpha3);
    lookups.alpha2ToAliases.set(alpha2, aliases);
  }

  for (const [alias, alpha2] of Object.entries(ALIAS_TO_ALPHA2)) {
    const canonicalName = lookups.alpha2ToName.get(alpha2);
    if (!canonicalName) continue;
    registerAliasKey(lookups, alias, alpha2, canonicalName);
    const aliases = lookups.alpha2ToAliases.get(alpha2) ?? new Set<string>();
    if (alias.length <= 3) {
      aliases.add(alias.toUpperCase());
    } else {
      aliases.add(alias);
    }
    lookups.alpha2ToAliases.set(alpha2, aliases);
  }

  cachedLookups = lookups;
  return cachedLookups;
}

/**
 * Normalizes any country code (ISO-2 / ISO-3), informal alias, or full name
 * across all countries into its canonical English country name.
 * Returns null for empty or placeholder values.
 */
export function normalizeCountryName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const cleaned = value.trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    return null;
  }

  const lower = cleaned.toLowerCase();
  if (PLACEHOLDER_VALUES.has(lower)) {
    return null;
  }

  const { alpha2ToName, normalizedKeyToName } = getRegionLookups();

  if (/^[A-Za-z]{2}$/.test(cleaned)) {
    const byCode = alpha2ToName.get(cleaned.toUpperCase());
    if (byCode) {
      return byCode;
    }
  }

  if (/^[A-Za-z]{3}$/.test(cleaned)) {
    const alpha2 = ALPHA3_TO_ALPHA2[cleaned.toUpperCase()];
    if (alpha2) {
      const byAlpha3 = alpha2ToName.get(alpha2);
      if (byAlpha3) {
        return byAlpha3;
      }
    }
  }

  const normalizedKey = normalizeLookupKey(cleaned);
  if (normalizedKey) {
    const byKey = normalizedKeyToName.get(normalizedKey);
    if (byKey) {
      return byKey;
    }
  }

  // Handle dotted abbreviations such as "U.S.A." or "U.K."
  const compactLetters = cleaned.replace(/[.\s]+/g, '');
  if (/^[A-Za-z]{2,3}$/.test(compactLetters)) {
    const compactUpper = compactLetters.toUpperCase();
    const compactAlpha2 =
      compactUpper.length === 2
        ? compactUpper
        : ALPHA3_TO_ALPHA2[compactUpper] ??
          (compactUpper === 'UAE' ? 'AE' : undefined);
    if (compactAlpha2) {
      const resolved = alpha2ToName.get(compactAlpha2);
      if (resolved) {
        return resolved;
      }
    }
  }

  // Handle compound gateway strings such as "NIGERIA NG" or "CANADA CA"
  const suffixMatch = cleaned.match(/^(.+?)\s+([A-Za-z]{2})$/);
  if (suffixMatch) {
    const prefix = suffixMatch[1].trim();
    const suffixCode = suffixMatch[2].toUpperCase();
    const suffixCountry = alpha2ToName.get(suffixCode);
    if (suffixCountry && normalizeCountryName(prefix) === suffixCountry) {
      return suffixCountry;
    }
  }

  return cleaned;
}

/**
 * Returns exact match terms (canonical name + ISO/alias codes) for a search query
 * so searching any country name also matches legacy ISO-2/ISO-3 rows without false substring matches.
 */
export function getCountrySearchFilters(query: string): Array<
  | { country: { contains: string; mode: 'insensitive' } }
  | { country: { equals: string; mode: 'insensitive' } }
> {
  const trimmed = query.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return [];
  }

  const filters: Array<
    | { country: { contains: string; mode: 'insensitive' } }
    | { country: { equals: string; mode: 'insensitive' } }
  > = [{ country: { contains: trimmed, mode: 'insensitive' } }];

  const canonical = normalizeCountryName(trimmed);
  if (!canonical) {
    return filters;
  }

  const { normalizedKeyToAlpha2, alpha2ToAliases } = getRegionLookups();
  const alpha2 =
    (/^[A-Za-z]{2}$/.test(trimmed) ? trimmed.toUpperCase() : undefined) ??
    (/^[A-Za-z]{3}$/.test(trimmed)
      ? ALPHA3_TO_ALPHA2[trimmed.toUpperCase()]
      : undefined) ??
    normalizedKeyToAlpha2.get(normalizeLookupKey(trimmed)) ??
    normalizedKeyToAlpha2.get(normalizeLookupKey(canonical));

  const exactTerms = new Set<string>([canonical]);
  if (alpha2) {
    const aliases = alpha2ToAliases.get(alpha2);
    if (aliases) {
      for (const alias of aliases) {
        exactTerms.add(alias);
      }
    }
  }

  for (const term of exactTerms) {
    if (term.toLowerCase() !== trimmed.toLowerCase()) {
      filters.push({ country: { equals: term, mode: 'insensitive' } });
    }
  }

  return filters;
}

export type CountryCountInput = {
  country?: string | null;
  count?: number | null;
};

export type CountryCountOutput = {
  country: string;
  count: number;
};

/**
 * Normalizes and merges country count rows, summing counts for equivalent
 * country representations across all countries and dropping 0-count rows.
 */
export function aggregateCountryCounts(
  rows: CountryCountInput[],
  options: { unknownLabel?: string | null } = {},
): CountryCountOutput[] {
  const unknownLabel =
    options.unknownLabel === undefined ? 'Unknown' : options.unknownLabel;
  const buckets = new Map<string, CountryCountOutput>();

  for (const row of rows) {
    const rawCount = Number(row?.count ?? 0);
    if (!Number.isFinite(rawCount) || rawCount <= 0) {
      continue;
    }

    const normalized = normalizeCountryName(row?.country);
    const label = normalized ?? unknownLabel;
    if (!label) {
      continue;
    }

    const key = label.toLowerCase();
    const existing = buckets.get(key);
    if (existing) {
      existing.count += rawCount;
    } else {
      buckets.set(key, { country: label, count: rawCount });
    }
  }

  return Array.from(buckets.values()).sort(
    (a, b) => b.count - a.count || a.country.localeCompare(b.country),
  );
}

/**
 * Normalizes a state/region string for grouping while preserving acronyms like "FCT".
 */
export function normalizeStateName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const cleaned = value.trim().replace(/\s+/g, ' ');
  if (!cleaned || PLACEHOLDER_VALUES.has(cleaned.toLowerCase())) {
    return null;
  }

  return cleaned;
}

function choosePreferredDisplayLabel(current: string, candidate: string): string {
  const isMixedCase = (s: string) => s !== s.toLowerCase() && s !== s.toUpperCase();
  if (isMixedCase(candidate) && !isMixedCase(current)) {
    return candidate;
  }
  return current;
}

export type StateCountInput = {
  state?: string | null;
  count?: number | null;
};

export type StateCountOutput = {
  state: string;
  count: number;
};

/**
 * Normalizes and merges state count rows case-insensitively.
 */
export function aggregateStateCounts(
  rows: StateCountInput[],
  options: { unknownLabel?: string | null } = {},
): StateCountOutput[] {
  const unknownLabel =
    options.unknownLabel === undefined ? 'Unknown' : options.unknownLabel;
  const buckets = new Map<string, StateCountOutput>();

  for (const row of rows) {
    const rawCount = Number(row?.count ?? 0);
    if (!Number.isFinite(rawCount) || rawCount <= 0) {
      continue;
    }

    const normalized = normalizeStateName(row?.state);
    const label = normalized ?? unknownLabel;
    if (!label) {
      continue;
    }

    const key = label.toLowerCase();
    const existing = buckets.get(key);
    if (existing) {
      existing.count += rawCount;
      existing.state = choosePreferredDisplayLabel(existing.state, label);
    } else {
      buckets.set(key, { state: label, count: rawCount });
    }
  }

  return Array.from(buckets.values()).sort(
    (a, b) => b.count - a.count || a.state.localeCompare(b.state),
  );
}
