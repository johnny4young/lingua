import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  TEAM_DEVICES_PER_SEAT,
  TEAM_MAX_DEVICES,
  resolveTeamDevicesPerSeat,
  teamPlan,
  type TeamPlan,
} from '../src/data/teamPricing.ts';
import { en, teamPlanCopy as teamPlanCopyEn } from '../src/i18n/en.ts';
import { es, teamPlanCopy as teamPlanCopyEs } from '../src/i18n/es.ts';

const websiteRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(websiteRoot, '..');
const read = (name: string) => readFileSync(path.join(repoRoot, name), 'utf8');

function readWranglerTeamDeviceLimit(): number {
  const wrangler = read('license-server/wrangler.toml');
  const match = wrangler.match(/^POLAR_TEAM_DEVICE_LIMIT\s*=\s*"([^"]*)"/mu);
  assert.ok(match, 'license-server/wrangler.toml must define POLAR_TEAM_DEVICE_LIMIT');
  return resolveTeamDevicesPerSeat(match[1]);
}

const PUBLIC_TEAM_SURFACES = [
  'website/src/i18n/en.ts',
  'website/src/i18n/es.ts',
  'website/src/pages/licensing.astro',
  'website/src/pages/es/licensing.astro',
  'website/src/pages/terms.astro',
  'website/src/pages/es/terms.astro',
  'website/src/content/docs/en/licensing-and-pro.md',
  'website/src/content/docs/es/licensing-and-pro.md',
  'docs/press-kit/pricing-one-pager.md',
  'website/src/content/press-kit/pricing-one-pager.md',
  'README.md',
] as const;

const STALE_TEAM_CLAIMS = [
  /seat management/iu,
  /gestión de asientos/iu,
  /Everything in Pro/iu,
  /Todo lo de Pro/iu,
  /Same paid entitlements as Pro/iu,
  /Los mismos entitlements de pago que Pro/iu,
  /issued per seat/iu,
  /emiten por asiento/iu,
  /organization-friendly license handling/iu,
  /manejo de licencias para organizaciones/iu,
  /buy a Team seat instead/iu,
  /compra un asiento Team/iu,
];

const VOSEO_RE =
  /\b(podés|tenés|querés|sabés|necesitás|pegá|copiá|probá|revisá|elegí|activá|cancelá|escribí|usá)\b/iu;

test('teamPricing default matches license-server/wrangler.toml and clamps overrides identically', () => {
  const configured = readWranglerTeamDeviceLimit();
  assert.equal(TEAM_DEVICES_PER_SEAT, configured);
  assert.equal(TEAM_MAX_DEVICES, 1000);

  assert.equal(resolveTeamDevicesPerSeat(undefined), TEAM_DEVICES_PER_SEAT);
  assert.equal(resolveTeamDevicesPerSeat(''), TEAM_DEVICES_PER_SEAT);
  assert.equal(resolveTeamDevicesPerSeat('   '), TEAM_DEVICES_PER_SEAT);
  assert.equal(resolveTeamDevicesPerSeat('1'), 1);
  assert.equal(resolveTeamDevicesPerSeat('5'), 5);
  assert.equal(resolveTeamDevicesPerSeat(' 4 '), 4);
  assert.equal(resolveTeamDevicesPerSeat('1000'), 1000);

  for (const invalid of ['0', '1001', '-1', '3.5', 'abc', '3e1']) {
    assert.equal(
      resolveTeamDevicesPerSeat(invalid),
      TEAM_DEVICES_PER_SEAT,
      `invalid override ${JSON.stringify(invalid)} must fall back to default`
    );
  }

  const prev = process.env.POLAR_TEAM_DEVICE_LIMIT;
  try {
    delete process.env.POLAR_TEAM_DEVICE_LIMIT;
    assert.deepEqual(teamPlan(), {
      devicesPerSeat: TEAM_DEVICES_PER_SEAT,
      maxDevices: TEAM_MAX_DEVICES,
    });

    process.env.POLAR_TEAM_DEVICE_LIMIT = '5';
    assert.deepEqual(teamPlan(), {
      devicesPerSeat: 5,
      maxDevices: TEAM_MAX_DEVICES,
    });

    process.env.POLAR_TEAM_DEVICE_LIMIT = '0';
    assert.deepEqual(teamPlan(), {
      devicesPerSeat: TEAM_DEVICES_PER_SEAT,
      maxDevices: TEAM_MAX_DEVICES,
    });
  } finally {
    if (prev === undefined) delete process.env.POLAR_TEAM_DEVICE_LIMIT;
    else process.env.POLAR_TEAM_DEVICE_LIMIT = prev;
  }
});

test('EN and ES teamPlanCopy interpolate custom devices-per-seat and state shared-key subscription', () => {
  const custom: TeamPlan = { devicesPerSeat: 5, maxDevices: TEAM_MAX_DEVICES };

  const copyEn = teamPlanCopyEn(custom);
  assert.match(copyEn.teaserDesc, /subscription/iu);
  assert.match(copyEn.teaserDesc, /not perpetual/iu);
  assert.match(copyEn.teaserDesc, /one shared team key/iu);
  assert.match(copyEn.teaserDesc, /5 devices per seat/u);
  assert.ok(copyEn.tableFeatures.includes('Everything in Monthly'));
  assert.ok(copyEn.tableFeatures.some((f) => f.includes('5 devices per seat')));
  assert.ok(copyEn.tableFeatures.some((f) => /not perpetual/iu.test(f)));

  const copyEs = teamPlanCopyEs(custom);
  assert.match(copyEs.teaserDesc, /suscripción/iu);
  assert.match(copyEs.teaserDesc, /no perpetua/iu);
  assert.match(copyEs.teaserDesc, /una clave compartida de equipo/iu);
  assert.match(copyEs.teaserDesc, /5 dispositivos por asiento/u);
  assert.ok(copyEs.tableFeatures.includes('Todo lo de Mensual'));
  assert.ok(copyEs.tableFeatures.some((f) => f.includes('5 dispositivos por asiento')));
  assert.ok(copyEs.tableFeatures.some((f) => /no perpetua/iu.test(f)));
  assert.doesNotMatch(JSON.stringify(copyEs), VOSEO_RE);
});

test('built EN and ES dictionaries expose accurate Team shared-key subscription copy', () => {
  const devices = readWranglerTeamDeviceLimit();

  const enTeaser = en.home.pricingTeaser.tiers.find((t) => t.name === 'Team');
  const enTier = en.pricing.table.tiers.find((t) => t.id === 'team');
  assert.ok(enTeaser && enTier);
  assert.match(enTeaser.desc, new RegExp(`${devices} devices per seat`, 'u'));
  assert.match(
    en.pricing.lede,
    /Team is a \$7\/seat\/month subscription with one shared team key/u
  );
  assert.ok(enTier.features.includes('Everything in Monthly'));
  assert.ok(enTier.features.some((f) => f.includes(`${devices} devices per seat`)));
  assert.ok(enTier.features.some((f) => /not perpetual/iu.test(f)));

  const esTeaser = es.home.pricingTeaser.tiers.find((t) => t.name === 'Team');
  const esTier = es.pricing.table.tiers.find((t) => t.id === 'team');
  assert.ok(esTeaser && esTier);
  assert.match(esTeaser.desc, new RegExp(`${devices} dispositivos por asiento`, 'u'));
  assert.match(
    es.pricing.lede,
    /Team es una suscripción de \$7\/asiento\/mes con una clave compartida de equipo/u
  );
  assert.ok(esTier.features.includes('Todo lo de Mensual'));
  assert.ok(esTier.features.some((f) => f.includes(`${devices} dispositivos por asiento`)));
  assert.ok(esTier.features.some((f) => /no perpetua/iu.test(f)));
});

test('no public Team surface carries stale seat-management or perpetual-Pro claims', () => {
  for (const filename of PUBLIC_TEAM_SURFACES) {
    const source = read(filename);
    for (const stale of STALE_TEAM_CLAIMS) {
      assert.doesNotMatch(source, stale, `${filename}: still matches stale claim ${stale.source}`);
    }
  }
});

test('licensing and terms Astro pages derive teamPlan and document shared-key mechanics', () => {
  for (const filename of [
    'website/src/pages/licensing.astro',
    'website/src/pages/es/licensing.astro',
    'website/src/pages/terms.astro',
    'website/src/pages/es/terms.astro',
  ]) {
    const source = read(filename);
    assert.match(source, /teamPlan/u, `${filename}: must import and call teamPlan()`);
    assert.match(
      source,
      /team\.devicesPerSeat/u,
      `${filename}: must interpolate team.devicesPerSeat`
    );
    assert.match(source, /team\.maxDevices/u, `${filename}: must interpolate team.maxDevices`);
  }

  const normalize = (text: string) => text.replace(/\s+/gu, ' ');

  const licensingEn = normalize(read('website/src/pages/licensing.astro'));
  assert.match(licensingEn, /Everything in Monthly/u);
  assert.match(licensingEn, /not perpetual/iu);
  assert.match(licensingEn, /shared team license key/iu);
  assert.match(licensingEn, /deactivate a device slot/iu);

  const licensingEs = normalize(read('website/src/pages/es/licensing.astro'));
  assert.match(licensingEs, /Todo lo de Mensual/u);
  assert.match(licensingEs, /no perpetua/iu);
  assert.match(licensingEs, /clave de licencia compartida de equipo/iu);
  assert.match(licensingEs, /desactivar un cupo de dispositivo/iu);
  assert.doesNotMatch(licensingEs, VOSEO_RE);

  const termsEn = normalize(read('website/src/pages/terms.astro'));
  assert.match(termsEn, /recurring subscription/iu);
  assert.match(termsEn, /not perpetual/iu);
  assert.match(termsEn, /shared license token/iu);
  assert.match(termsEn, /deactivate a device slot/iu);
  assert.match(termsEn, /hello@linguacode\.dev/u);

  const termsEs = normalize(read('website/src/pages/es/terms.astro'));
  assert.match(termsEs, /suscripción recurrente/iu);
  assert.match(termsEs, /no perpetua/iu);
  assert.match(termsEs, /token de licencia compartido/iu);
  assert.match(termsEs, /desactivar un cupo de dispositivo/iu);
  assert.match(termsEs, /hello@linguacode\.dev/u);
  assert.doesNotMatch(termsEs, VOSEO_RE);
});

test('static Markdown Team surfaces stay aligned with wrangler.toml and keep press kit mirrored', () => {
  const devices = readWranglerTeamDeviceLimit();

  const docsEn = read('website/src/content/docs/en/licensing-and-pro.md');
  assert.match(docsEn, new RegExp(`${devices} devices/seat`, 'u'));
  assert.match(docsEn, new RegExp(`${devices} devices per paid seat`, 'u'));
  assert.match(docsEn, /not perpetual/iu);
  assert.match(docsEn, /shared/iu);

  const docsEs = read('website/src/content/docs/es/licensing-and-pro.md');
  assert.match(docsEs, new RegExp(`${devices} dispositivos/asiento`, 'u'));
  assert.match(docsEs, new RegExp(`${devices} dispositivos por asiento pagado`, 'u'));
  assert.match(docsEs, /no perpetua/iu);
  assert.match(docsEs, /clave compartida/iu);
  assert.doesNotMatch(docsEs, VOSEO_RE);

  const pressCanonical = read('docs/press-kit/pricing-one-pager.md');
  const pressVendored = read('website/src/content/press-kit/pricing-one-pager.md');
  assert.equal(
    pressVendored,
    pressCanonical,
    'vendored press kit must match canonical byte-for-byte'
  );

  const teamRows = pressCanonical.split('\n').filter((line) => /^\|\s*Team\s*\|/u.test(line));
  assert.equal(teamRows.length, 2, 'press kit must have EN and ES Team rows');
  assert.match(teamRows[0], /Monthly/u);
  assert.match(teamRows[0], /not perpetual/iu);
  assert.match(teamRows[0], /one shared team key/iu);
  assert.match(teamRows[0], new RegExp(`${devices} devices per seat`, 'u'));

  assert.match(teamRows[1], /Mensual/u);
  assert.match(teamRows[1], /no perpetua/iu);
  assert.match(teamRows[1], /una clave compartida de equipo/iu);
  assert.match(teamRows[1], new RegExp(`${devices} dispositivos por asiento`, 'u'));
  assert.doesNotMatch(teamRows[1], VOSEO_RE);

  const readmeTeamLine = read('README.md')
    .split('\n')
    .find((line) => line.startsWith('- **Team**'));
  assert.ok(readmeTeamLine, 'README.md must list the Team tier');
  assert.match(readmeTeamLine, /subscription/iu);
  assert.match(readmeTeamLine, /not perpetual/iu);
  assert.match(readmeTeamLine, /one shared team key/iu);
  assert.match(readmeTeamLine, new RegExp(`${devices} devices per seat`, 'u'));
});

test('modified Astro legal pages preserve spaces around inline tags under HTML compression', () => {
  const inlineOpenAfterWord = /[A-Za-zÀ-ÿ0-9,;:]\n[ \t]*<(a|strong|code|em)\b/u;
  const inlineCloseBeforeWord = /<\/(a|strong|code|em)>\n[ \t]*[A-Za-zÀ-ÿ0-9]/u;

  for (const [sourceFile, distFile] of [
    ['website/src/pages/licensing.astro', 'website/dist/licensing/index.html'],
    ['website/src/pages/es/licensing.astro', 'website/dist/es/licensing/index.html'],
    ['website/src/pages/terms.astro', 'website/dist/terms/index.html'],
    ['website/src/pages/es/terms.astro', 'website/dist/es/terms/index.html'],
  ] as const) {
    const source = read(sourceFile);
    assert.doesNotMatch(
      source,
      inlineOpenAfterWord,
      `${sourceFile}: keep a literal space on the same line before inline tags`
    );
    assert.doesNotMatch(
      source,
      inlineCloseBeforeWord,
      `${sourceFile}: keep a literal space on the same line after inline tags`
    );

    const distPath = path.join(repoRoot, distFile);
    if (existsSync(distPath)) {
      const html = readFileSync(distPath, 'utf8');
      const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/u);
      const body = mainMatch ? mainMatch[1] : html;
      assert.doesNotMatch(
        body,
        /[A-Za-zÀ-ÿ0-9,;:]<(a|strong|code|em)\b/u,
        `${distFile}: jammed word or punctuation before inline tag in built HTML`
      );
      assert.doesNotMatch(
        body,
        /<\/(a|strong|code|em)>[A-Za-zÀ-ÿ0-9]/u,
        `${distFile}: jammed word after inline tag in built HTML`
      );
    }
  }
});
