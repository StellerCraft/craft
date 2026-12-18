import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { detectRegionFromRequest, SUPPORTED_REGIONS } from './regions.ts';

function makeRequest(headers: Record<string, string> = {}): Request {
  return new Request('https://example.com/', { headers });
}

Deno.test('SUPPORTED_REGIONS contains the expected regions', () => {
  assertEquals(SUPPORTED_REGIONS.includes('us-east'), true);
  assertEquals(SUPPORTED_REGIONS.includes('eu-west'), true);
  assertEquals(SUPPORTED_REGIONS.includes('ap-southeast'), true);
});

Deno.test('returns us-east fallback when no detection headers are present', () => {
  assertEquals(detectRegionFromRequest(makeRequest()), 'us-east');
});

Deno.test('honors x-region-override for each supported region', () => {
  for (const region of SUPPORTED_REGIONS) {
    assertEquals(detectRegionFromRequest(makeRequest({ 'x-region-override': region })), region);
  }
});

Deno.test('maps cf-ipcountry to the correct region', () => {
  const cases: Array<[string, string]> = [
    ['US', 'us-east'],
    ['GB', 'eu-west'],
    ['SG', 'ap-southeast'],
  ];
  for (const [country, expected] of cases) {
    assertEquals(detectRegionFromRequest(makeRequest({ 'cf-ipcountry': country })), expected);
  }
});

Deno.test('maps well-formed x-timezone values to the correct region', () => {
  const cases: Array<[string, string]> = [
    ['Europe/London', 'eu-west'],
    ['Europe/Paris', 'eu-west'],
    ['GMT', 'eu-west'],
    ['Asia/Singapore', 'ap-southeast'],
    ['Asia/Ho_Chi_Minh', 'ap-southeast'],
    ['Australia/Sydney', 'ap-southeast'],
    ['UTC', 'us-east'],
    ['America/New_York', 'us-east'],
  ];
  for (const [timezone, expected] of cases) {
    assertEquals(detectRegionFromRequest(makeRequest({ 'x-timezone': timezone })), expected);
  }
});

Deno.test('ignores unsupported x-region-override values and falls back', () => {
  assertEquals(detectRegionFromRequest(makeRequest({ 'x-region-override': 'mars-central' })), 'us-east');
  assertEquals(detectRegionFromRequest(makeRequest({ 'x-region-override': 'EU-WEST' })), 'us-east');
});

Deno.test('ignores unsupported cf-ipcountry values and falls back', () => {
  assertEquals(detectRegionFromRequest(makeRequest({ 'cf-ipcountry': 'ZZ' })), 'us-east');
  assertEquals(detectRegionFromRequest(makeRequest({ 'cf-ipcountry': 'XX' })), 'us-east');
});

Deno.test('ignores malformed or unknown x-timezone values and falls back', () => {
  assertEquals(detectRegionFromRequest(makeRequest({ 'x-timezone': 'Mars/Olympus_Mons' })), 'us-east');
  assertEquals(detectRegionFromRequest(makeRequest({ 'x-timezone': '' })), 'us-east');
  assertEquals(detectRegionFromRequest(makeRequest({ 'x-timezone': 'Europe' })), 'us-east');
});

Deno.test('does not let spoofed x-timezone prefixes select a region', () => {
  const spoofed = [
    'GMT+8',
    'GMT-5',
    'GMTFake',
    'EuropeEvil',
    'Europe/../../Asia',
    'Europe/London/extra/deep/path',
    'Asiaonly',
    'Australia',
    `Europe/${'a'.repeat(100)}`,
  ];
  for (const timezone of spoofed) {
    assertEquals(
      detectRegionFromRequest(makeRequest({ 'x-timezone': timezone })),
      'us-east',
      `x-timezone=${timezone} should not select a region`,
    );
  }
});

Deno.test('prefers a valid x-region-override over cf-ipcountry and x-timezone', () => {
  const request = makeRequest({
    'x-region-override': 'ap-southeast',
    'cf-ipcountry': 'GB',
    'x-timezone': 'Europe/London',
  });
  assertEquals(detectRegionFromRequest(request), 'ap-southeast');
});
