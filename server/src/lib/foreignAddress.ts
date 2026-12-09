// v46g point 6 (Mitesh 01-Dec; SITE_REJECT.xlsx: AP_INVALID_TCA_ERROR for a US site with STATE empty, ZIP 380002 and
// ADDRESS_LINE1 'USA'): addresses of suppliers outside India. State / province is required; the US and Canada pick
// from the 2-letter codes Oracle holds (existing DK US sites: TX, OH, IL, MD, IN); the postal code is checked per
// country; address line 1 cannot be just the country.
export const US_STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia',
  FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine',
  MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
  NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon',
  PA: 'Pennsylvania', PR: 'Puerto Rico', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
  VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};
export const CA_PROVINCES: Record<string, string> = {
  AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador', NS: 'Nova Scotia', NT: 'Northwest Territories',
  NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon',
};
/** Pick lists by country (others: free text). */
export const PROVINCE_LISTS: Record<string, Record<string, string>> = { US: US_STATES, CA: CA_PROVINCES };

const ZIP: Record<string, [RegExp, string]> = {
  US: [/^\d{5}(-\d{4})?$/, 'US ZIP is 12345 or 12345-6789'],
  CA: [/^[A-Z]\d[A-Z] ?\d[A-Z]\d$/i, 'Canadian postal code is like A1A 1A1'],
  GB: [/^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i, 'UK postcode is like SW1A 1AA'],
  DE: [/^\d{5}$/, 'German postal code is 5 digits'], FR: [/^\d{5}$/, 'French postal code is 5 digits'], IT: [/^\d{5}$/, 'Italian postal code is 5 digits'],
  ES: [/^\d{5}$/, 'Spanish postal code is 5 digits'], NL: [/^\d{4} ?[A-Z]{2}$/i, 'Dutch postal code is like 1234 AB'], BE: [/^\d{4}$/, 'Belgian postal code is 4 digits'],
  CH: [/^\d{4}$/, 'Swiss postal code is 4 digits'], SE: [/^\d{3} ?\d{2}$/, 'Swedish postal code is like 123 45'], SG: [/^\d{6}$/, 'Singapore postal code is 6 digits'],
  CN: [/^\d{6}$/, 'Chinese postal code is 6 digits'], JP: [/^\d{3}-?\d{4}$/, 'Japanese postal code is like 123-4567'], KR: [/^\d{5}$/, 'Korean postal code is 5 digits'],
  MY: [/^\d{5}$/, 'Malaysian postal code is 5 digits'], TH: [/^\d{5}$/, 'Thai postal code is 5 digits'], ID: [/^\d{5}$/, 'Indonesian postal code is 5 digits'],
  AU: [/^\d{4}$/, 'Australian postcode is 4 digits'], BR: [/^\d{5}-?\d{3}$/, 'Brazilian CEP is like 12345-678'], ZA: [/^\d{4}$/, 'South African postal code is 4 digits'],
  SA: [/^\d{5}(-\d{4})?$/, 'Saudi postal code is 5 digits'],
};
const NAMES: Record<string, string[]> = {
  US: ['USA', 'US', 'U.S.A.', 'U.S.', 'UNITED STATES', 'UNITED STATES OF AMERICA', 'AMERICA'], GB: ['UK', 'U.K.', 'GB', 'UNITED KINGDOM', 'GREAT BRITAIN', 'ENGLAND'],
  AE: ['UAE', 'U.A.E.', 'UNITED ARAB EMIRATES'], CA: ['CANADA'], DE: ['GERMANY'], FR: ['FRANCE'], NL: ['NETHERLANDS', 'HOLLAND'], CN: ['CHINA', 'PRC'],
};

/** Field errors for one foreign address (keys: province, pin, addressLine1); empty when fine. */
export function foreignAddressErrors(country: string | null | undefined, a: { province?: string | null; pin?: string | null; addressLine1?: string | null }): Record<string, string> {
  const e: Record<string, string> = {}; const c = String(country ?? '').toUpperCase();
  const prov = String(a.province ?? '').trim();
  if (!prov) e.province = 'State / province is mandatory';
  else if (PROVINCE_LISTS[c] && !PROVINCE_LISTS[c][prov.toUpperCase()]) e.province = `Pick the ${c === 'US' ? 'state' : 'province'} from the list (2-letter code)`;
  const zip = String(a.pin ?? '').trim();
  if (zip && ZIP[c] && !ZIP[c][0].test(zip)) e.pin = ZIP[c][1];
  const a1 = String(a.addressLine1 ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (a1 && (a1 === c || (NAMES[c] ?? []).includes(a1))) e.addressLine1 = 'Address line 1 is the street address, not the country';
  return e;
}
/** The state Oracle gets for a foreign site: the 2-letter code for the US / Canada, else the text as entered. */
export const oracleProvince = (country: string | null | undefined, p: string | null | undefined) =>
  p ? (PROVINCE_LISTS[String(country ?? '').toUpperCase()] ? String(p).trim().toUpperCase() : String(p).trim().slice(0, 150)) : null;
