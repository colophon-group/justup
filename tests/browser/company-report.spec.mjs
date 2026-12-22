// The company report layout in each state, at desktop and phone widths; local API fixtures, no provider calls.
import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { access, company, job, mockApi, session } from './api-fixture.mjs';
import { emptySampleCompanyReport, fullCompanyReport, manyRolesCompanyReport, noAnnualSalaryCompanyReport, pendingCompanyReport,
  shortHistoryCompanyReport, staleCompanyReport, staleCoveredCompanyReport, thinCompanyReport, unavailableSampleCompanyReport } from './company-report-fixture.mjs';

const DESKTOP = { width: 1411, height: 900 }, PHONE = { width: 390, height: 844 };

async function openReport(page, report, details = {}) {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library': { ...company, ...details }, 'GET /companies/library/report': report });
  await page.goto('/'); await page.getByRole('link', { name: 'Companies', exact: true }).click();
  await page.getByRole('link', { name: 'Test Library', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Test Library' })).toBeVisible();
  return errors;
}
// Full-page renders for review when JUSTUP_CAPTURE_DIR names an absolute directory.
async function capture(page, name) {
  const directory = process.env.JUSTUP_CAPTURE_DIR;
  if (!directory) return;
  if (!isAbsolute(directory)) throw new Error('JUSTUP_CAPTURE_DIR must be an absolute review-artifact directory.');
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true });
}
const market = page => page.getByRole('region', { name: 'Hiring over time.' });
const metric = (page, index) => page.getByRole('region', { name: 'Listing snapshot' }).locator('.report-metric').nth(index);
// Nothing visible reaches past the viewport, and the page does not scroll sideways.
const noOverflow = async page => {
  const wide = await page.evaluate(() => [...document.querySelectorAll('#company-page *')]
    .filter(node => !node.closest('.sr-only') && node.getBoundingClientRect().right > innerWidth + .5)
    .map(node => `${node.tagName}.${node.getAttribute('class')} ${Math.round(node.getBoundingClientRect().right)}`));
  expect(wide).toEqual([]);
  return page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
};

for (const viewport of [DESKTOP, PHONE]) {
  const width = viewport.width;
  test.describe(`at ${width}px`, () => {
    test.use({ viewport });

    test('the full report has every section in the mockup order', async ({ page }) => {
      const errors = await openReport(page, fullCompanyReport('library'), { industry: 'Public libraries', description: 'Lending, archives and reading rooms.' });
      const header = page.locator('.report-masthead');
      await expect(header).toContainText('THE HIRING REPORT');
      await expect(header.locator('.company-subtitle')).toHaveText('TPublic libraries');
      await expect(header).toContainText('Lending, archives and reading rooms.');
      if (width === DESKTOP.width) await expect(header.locator('.report-edition')).toHaveText('Company file / 007');
      else await expect(header.locator('.report-edition')).toBeHidden();
      // On record since the first covered day; the masthead carries no other start date.
      await expect(header.locator('.report-since time')).toHaveAttribute('datetime', '2025-09-27T00:00:00.000Z');
      await expect(header.locator('.report-since')).toHaveText('On record since 27 Sept 2025');
      await expect(header.locator('time')).toHaveCount(1);
      const sections = await page.locator('#company-page > section, #company-page > header, #company-page > div > section').evaluateAll(nodes =>
        nodes.map(node => node.id || node.className.split(' ')[0]));
      expect(sections).toEqual(['report-masthead', 'report-market', 'report-metrics', 'report-roles', 'report-pay', 'report-footprint', 'report-notebook', 'positions', 'report-record']);
      await expect(header.getByRole('link', { name: 'See positions' })).toHaveAttribute('href', '#positions');

      const block = market(page);
      await expect(block.locator('.report-quote-line strong')).toHaveText('21');
      await expect(block.locator('.report-change')).toHaveText('↘ −50%');
      await expect(block.locator('.report-change')).toHaveClass(/is-down/);
      await expect(block).toContainText('vs previous 7 days');
      await expect(block).toContainText('New at the source.');
      const ranges = block.getByRole('group', { name: 'History range' }).getByRole('button');
      await expect(ranges).toHaveText(['4W', '3M', '1Y']);
      await expect(block.getByRole('button', { name: '3M' })).toHaveAttribute('aria-pressed', 'true');
      const chart = block.getByRole('group', { name: 'New listing history. Use arrow keys to inspect dates.' });
      await expect(chart).toHaveAttribute('viewBox', width === DESKTOP.width ? '0 0 1080 302' : '0 0 560 302');
      await expect(block.locator('.report-chart-readout')).toHaveText('31 Oct21new / 7 days');
      await expect(block.locator('.report-axis').last()).toHaveText('31 Oct');
      await expect(block.locator('table caption')).toHaveText('New listings per week');
      await expect(block.locator('table tbody tr')).toHaveCount(13);
      await expect(block.locator('table tbody tr').last()).toHaveText('25 Oct 2026 – 31 Oct 2026' + '21');
      // Keyboard inspection moves through the days and is announced.
      await chart.focus(); await page.keyboard.press('Home');
      await expect(block.locator('.report-chart-readout span').first()).toHaveText('3 Aug');
      await expect(block.locator('[aria-live]')).toHaveText('3 Aug 2026: 36 new / 7 days');
      await expect(block.locator('.report-crosshair')).toHaveCount(1);
      await page.keyboard.press('ArrowRight');
      await expect(block.locator('.report-chart-readout span').first()).toHaveText('4 Aug');
      await page.keyboard.press('End');
      await expect(block.locator('[aria-live]')).toHaveText('31 Oct 2026: 21 new / 7 days');
      await block.getByRole('button', { name: '1Y' }).click();
      await expect(block.getByRole('button', { name: '1Y' })).toHaveAttribute('aria-pressed', 'true');
      await expect(chart).toHaveAttribute('data-range', '1Y');
      await expect(block.locator('table tbody tr')).toHaveCount(53);
      await block.getByRole('button', { name: '4W' }).focus(); await page.keyboard.press('Enter');
      await expect(chart).toHaveAttribute('data-range', '4W');

      await expect(metric(page, 0)).toHaveText('LAST 14 DAYS63new listings observed');
      await expect(metric(page, 1)).toHaveText('SALARY DISCLOSURE83%5 / 6 listings report pay');
      await expect(metric(page, 2)).toHaveText('REMOTE ROLES33%of recent listings');
      await expect(metric(page, 3)).toHaveText('HIRING IN3countries in job listings');

      const roles = page.getByRole('region', { name: 'Where the demand is.' });
      await expect(roles.locator('.report-role-row')).toHaveText(['01Software Engineering3', '02Data & AI2']);
      await expect(roles.locator('.report-coverage')).toHaveText(['5 labelled · 1 unlabelled', '4 specified · 2 not specified']);
      await expect(roles.locator('.report-levels li')).toHaveText(['2–4 years 75%', 'From 5 years 25%']);

      const pay = page.getByRole('region', { name: 'The pay on paper.' });
      await expect(pay).toContainText('Annual pay ranges');
      const currencies = pay.getByRole('group', { name: 'Salary currency' }).getByRole('button');
      await expect(currencies).toHaveText(['USD', 'CHF']);
      await expect(pay.locator('.report-pay-sample')).toHaveText('3 salary disclosures');
      await expect(pay.locator('.report-pay-row')).toHaveText(['Software EngineeringUSD 110k–150k', 'Data & AIUSD 90k–105k']);
      await pay.getByRole('button', { name: 'CHF' }).click();
      await expect(pay.getByRole('button', { name: 'CHF' })).toHaveAttribute('aria-pressed', 'true');
      await expect(pay.locator('.report-pay-row')).toHaveText(['Software EngineeringCHF 140k–160k', 'Data & AICHF 120k–130k']);
      await expect(pay).toContainText('Published ranges only. No estimates.');

      const footprint = page.getByRole('region', { name: 'Where the roles are.' });
      await expect(footprint).toContainText('THE HIRING FOOTPRINT');
      await expect(footprint.getByRole('list', { name: 'Countries in recent listings' }).getByRole('listitem')).toHaveText(['Switzerland 3', 'Japan 1', 'Tuvalu 1']);
      const globe = footprint.getByRole('group', { name: 'Hiring country globe' });
      expect((await globe.boundingBox()).width).toBe(width === DESKTOP.width ? 280 : 230);
      await expect(globe.locator('[data-country="CH"]')).toHaveCount(1);
      await expect(globe.locator('.globe-other-land').first()).toBeAttached();

      const notes = page.getByRole('region', { name: 'Worth a closer look.' });
      await expect(notes.locator('.report-workplace-key li')).toHaveText(['Remote 33%', 'Hybrid 50%', 'On-site 17%']);
      await expect(notes.locator('.report-skills li')).toHaveText(['TypeScript 3', 'Cataloguing 2', 'SQL 2', 'Archival research 1']);
      await expect(notes).toContainText('Based on observed job listings.');

      const record = page.getByRole('region', { name: 'Check the sources.' });
      await expect(record).toContainText('Every figure starts with a company career page.');
      await expect(record.locator('.last-check')).toHaveText('Last checked 1 Nov 2026');
      await expect(record.getByRole('link', { name: 'careers.example.com/jobs', exact: true })).toHaveAttribute('href', 'https://careers.example.com/jobs');
      await expect(record.getByRole('link', { name: 'Missing a company? Send us a lead ↗' })).toHaveAttribute('href', '/#request');
      await expect(page.locator('#company-page')).not.toContainText(/Updates delayed|Comparison paused/);
      expect(await noOverflow(page)).toBe(true);
      await capture(page, `report-full-${width}`);
      expect(errors).toEqual([]);
    });

    test('positions are feed rows without the employer, and paging adds each position once', async ({ page }) => {
      await page.clock.setFixedTime(new Date('2026-11-01T12:00:00Z'));
      const errors = []; page.on('pageerror', error => errors.push(error.message));
      const paid = { ...job(1), salary: { min: 135000, max: 165000, currency: 'CHF', period: 'year' } };
      await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library/report': fullCompanyReport('library'),
        'GET /companies/library/positions': call => call.url.searchParams.has('cursor')
          ? { items: [job(2), job(3)], continuation: { state: 'exhausted', cursor: null } }
          : { items: [paid, job(2)], continuation: { state: 'open', cursor: 'next' } } });
      const section = page.locator('#positions'), rows = section.locator('[data-job]');
      for (const [locale, age, workplace, employment] of [['en', '1d', 'Remote', 'Full time'], ['de', '1 T', 'Remote', 'Vollzeit'],
        ['fr', '1j', 'À distance', 'Temps plein'], ['it', '1g', 'Da remoto', 'Tempo pieno'], ['es', '1d', 'Remoto', 'Jornada completa']]) {
        await page.goto(`${locale === 'en' ? '' : `/${locale}`}/companies/library#positions`);
        await expect(rows).toHaveCount(2);
        const row = rows.first();
        await expect(row.locator('time')).toHaveText(age);
        await expect(row.getByRole('heading', { level: 3 })).toHaveText('Librarian 1');
        await expect(row.getByRole('link', { name: 'Librarian 1', exact: true })).toHaveAttribute('href', 'https://employer.test/careers/1');
        await expect(row.locator('.job-facts > span')).toHaveText(['London', workplace, employment]);
        await expect(row.locator('.job-salary')).toHaveText('CHF 135k–165k');
        await expect(row.locator('.open-posting')).toHaveAttribute('href', 'https://employer.test/careers/1');
        // The page already names the company, so no row links back to it.
        await expect(section.locator('a[href*="/companies/"]')).toHaveCount(0);
        expect(await noOverflow(page)).toBe(true);
      }
      await section.getByRole('button').click();
      await expect(rows.getByRole('heading')).toHaveText(['Librarian 1', 'Librarian 2', 'Librarian 3']);
      await expect(section.getByRole('button')).toHaveCount(0);
      const [title, arrow] = await Promise.all(['.job-title', '.open-posting'].map(name => rows.first().locator(name).boundingBox()));
      expect(arrow.x).toBeGreaterThanOrEqual(title.x + title.width);
      await capture(page, `report-positions-${width}`);
      expect(errors).toEqual([]);
    });

    test('positions already shown stay when the next page fails, and the list goes on where it stopped', async ({ page }) => {
      const replies = [{ status: 503, body: { error: { code: 'dependency_unavailable', message: 'Unavailable.' } } },
        { items: [], continuation: { state: 'paused', cursor: 'next' } }, { items: [job(3)], continuation: { state: 'open', cursor: 'last' } },
        { status: 409, body: { error: { code: 'stale_cursor', message: 'Changed.' } } }], asked = [];
      await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library/report': fullCompanyReport('library'),
        'GET /companies/library/positions': call => { const cursor = call.url.searchParams.get('cursor'); asked.push(cursor);
          return cursor ? replies.shift() : { items: [job(1), job(2)], continuation: { state: 'open', cursor: 'next' } }; } });
      await page.goto('/companies/library#positions');
      const section = page.locator('#positions'), titles = section.locator('[data-job]').getByRole('heading');
      await section.getByRole('button', { name: 'More positions' }).click();
      for (let failure = 0; failure < 2; failure++) {
        await expect(section.getByRole('status')).toHaveText('Positions are temporarily unavailable.');
        await expect(titles).toHaveText(['Librarian 1', 'Librarian 2']);
        await expect(section.getByRole('button')).toHaveText(['Try again']);
        await section.getByRole('button').click();
        await expect.poll(() => replies.length).toBe(2 - failure);
      }
      await expect(titles).toHaveText(['Librarian 1', 'Librarian 2', 'Librarian 3']);
      // A cursor that no longer fits starts the list again.
      await section.getByRole('button', { name: 'More positions' }).click();
      await expect(titles).toHaveText(['Librarian 1', 'Librarian 2']);
      await expect(section.getByRole('status')).toHaveCount(0);
      expect(asked.filter(Boolean)).toEqual(['next', 'next', 'next', 'last']);
    });

    for (const [code, status, kept] of [['invalid_cursor', 400, ['Librarian 1', 'Librarian 2']], ['stale_cursor', 409, []]]) {
      test(`when the list cannot start again after ${code}, ${kept.length ? 'the shown positions stay' : 'no position of the earlier access stays'}`, async ({ page }) => {
        const failed = { status: 503, body: { error: { code: 'dependency_unavailable', message: 'Unavailable.' } } };
        const first = [{ items: [job(1), job(2)], continuation: { state: 'open', cursor: 'next' } }, failed, { items: [job(4)], continuation: { state: 'exhausted', cursor: null } }];
        await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library/report': fullCompanyReport('library'),
          'GET /companies/library/positions': call => call.url.searchParams.get('cursor') ? { status, body: { error: { code, message: 'Changed.' } } } : first.shift() });
        await page.goto('/companies/library#positions');
        const section = page.locator('#positions'), titles = section.locator('[data-job]').getByRole('heading');
        await section.getByRole('button', { name: 'More positions' }).click();
        await expect(section.getByRole('status')).toHaveText('Positions are temporarily unavailable.');
        await expect(titles).toHaveText(kept);
        await section.getByRole('button', { name: 'Try again' }).click();
        await expect(titles).toHaveText(['Librarian 4']);
      });
    }

    test('withheld breakdowns say why in every language, and full access reads the report again', async ({ page }) => {
      const errors = await openReport(page, thinCompanyReport('library'));
      const roles = page.getByRole('region', { name: 'Where the demand is.' }), reason = 'Fewer than 5 recent listings. Full access shows this breakdown.';
      await expect(roles.locator('.report-empty')).toHaveText(reason);
      await expect(roles.locator('.report-levels li')).toHaveText(['Fewer than 5 recent listings.']);
      await expect(page.getByRole('region', { name: 'Where the roles are.' })).toContainText(reason);
      await expect(page.getByRole('region', { name: 'Where the roles are.' })).not.toContainText(/unknown/i);
      await expect(page.getByRole('region', { name: 'Worth a closer look.' })).toContainText(reason);
      await expect(metric(page, 0)).toHaveText('SALARY DISCLOSURE50%2 / 4 listings report pay');
      for (const index of [1, 2]) await expect(metric(page, index)).toContainText('—Fewer than 5 recent listings.');
      for (const [locale, text] of [['de', 'Mit vollem Zugang'], ['fr', 'L’accès complet'], ['it', 'L’accesso completo'], ['es', 'El acceso completo']]) {
        await page.goto(`/${locale}/companies/library`);
        await expect(page.locator('.report-roles .report-empty')).toContainText(text); expect(await noOverflow(page)).toBe(true);
      }
      await capture(page, `report-thin-${width}`);
      // The page can read the report before it knows its reader.
      const known = Promise.withResolvers(), reads = [];
      await mockApi(page, { 'GET /session': async () => { await known.promise; return session({ access: access.plus }); },
        'GET /companies/library/report': () => { reads.push(1); return reads.length === 1 ? thinCompanyReport('library') : fullCompanyReport('library'); } });
      await page.goto('/companies/library');
      // Until then nothing tells a reader who has full access to get it.
      await expect(roles.locator('.report-empty')).toHaveText('Fewer than 5 recent listings.'); await expect(page.locator('#company-page')).not.toContainText('Full access'); known.resolve();
      await expect(roles.locator('.report-role-row')).toHaveText(['01Software Engineering3', '02Data & AI2']); await expect(page.locator('#company-page')).not.toContainText('Fewer than');
      expect(reads).toHaveLength(2); expect(errors).toEqual([]);
    });

    test('a pending report shows the first-report block and no figures', async ({ page }) => {
      const errors = await openReport(page, pendingCompanyReport('library'));
      await expect(page.locator('.report-since')).toHaveText('No report yet');
      if (width === DESKTOP.width) await expect(page.locator('.report-edition')).toHaveText('Company file / 012');
      const pending = page.getByRole('region', { name: 'No report yet.' });
      await expect(pending).toContainText('ON OUR RADAR');
      await expect(pending).toContainText('Its hiring history starts when we begin checking the career pages.');
      for (const name of ['Hiring over time.', 'Listing snapshot', 'Where the demand is.', 'Where the roles are.', 'Worth a closer look.'])
        await expect(page.getByRole('region', { name })).toHaveCount(0);
      const record = page.getByRole('region', { name: 'Check the sources.' });
      await expect(record).toContainText('There is no report for this company yet.');
      await expect(record.locator('.last-check')).toHaveText('Not checked yet');
      await expect(record.getByRole('link', { name: 'Missing a company? Send us a lead ↗' })).toBeVisible();
      expect(await noOverflow(page)).toBe(true);
      await capture(page, `report-pending-${width}`);
      expect(errors).toEqual([]);
    });

    test('a stale report pauses the comparison and keeps the history it has', async ({ page }) => {
      const errors = await openReport(page, staleCompanyReport('library'));
      const block = market(page);
      await expect(block.locator('.report-quote-line strong')).toHaveText('—');
      await expect(block.locator('.report-change')).toHaveText('Comparison paused');
      await expect(block).not.toContainText('vs previous 7 days');
      await expect(block).toContainText('Updates delayed');
      await expect(block.locator('.report-chart-readout strong')).toHaveText('—');
      await expect(block.locator('.report-line')).toHaveAttribute('d', /^M/);
      await expect(block.locator('table tbody tr').last()).toContainText('Incomplete coverage');
      await expect(metric(page, 0)).toContainText('—');
      const record = page.getByRole('region', { name: 'Check the sources.' });
      await expect(record.locator('.report-coverage-warning')).toHaveText('Updates are delayed. Comparisons resume when coverage returns.');
      await expect(record.locator('.last-check')).toHaveText('Last checked 28 Oct 2026');
      expect(await noOverflow(page)).toBe(true);
      await capture(page, `report-stale-${width}`);
      expect(errors).toEqual([]);
    });

    test('a short history has no range to choose and marks where watching began', async ({ page }) => {
      const errors = await openReport(page, shortHistoryCompanyReport('library'));
      const block = market(page);
      await expect(block.getByRole('group', { name: 'History range' })).toHaveCount(0);
      await expect(block.locator('.report-quote-line strong')).toHaveText('24');
      await expect(block.locator('.report-change')).toHaveText('No previous-week baseline');
      await expect(block.locator('.report-gap-label')).toHaveText('Before we started watching');
      await expect(block.locator('table tbody tr')).toHaveCount(1);
      await expect(page.locator('.report-since')).toHaveText('On record since 22 Oct 2026');
      await expect(metric(page, 0)).toContainText('—');
      expect(await noOverflow(page)).toBe(true);
      await capture(page, `report-short-history-${width}`);
      expect(errors).toEqual([]);
    });

    test('unavailable samples keep the chart and read "No recent data" in every figure', async ({ page }) => {
      const errors = await openReport(page, unavailableSampleCompanyReport('library'));
      await expect(market(page).locator('.report-quote-line strong')).toHaveText('21');
      await expect(metric(page, 0)).toContainText('63');
      await expect(metric(page, 1)).toHaveText('SALARY DISCLOSURE—No recent data');
      await expect(metric(page, 2)).toContainText('—');
      await expect(metric(page, 3)).toContainText('—');
      await expect(page.getByRole('region', { name: 'Where the demand is.' }).locator('.report-empty')).toHaveText('No recent data');
      await expect(page.locator('.report-levels li')).toHaveText(['No recent data']);
      await expect(page.getByRole('region', { name: 'The pay on paper.' }).locator('.report-empty')).toHaveText('No recent data');
      await expect(page.getByRole('region', { name: 'Where the roles are.' })).toContainText('Hiring countries are unknown.');
      const notes = page.getByRole('region', { name: 'Worth a closer look.' });
      await expect(notes.locator('.report-notebook-row p')).toHaveText(['No recent data', 'No recent data']);
      expect(await noOverflow(page)).toBe(true);
      await capture(page, `report-unavailable-samples-${width}`);
      expect(errors).toEqual([]);
    });
  });
}

test('listings that state no workplace or experience are counted apart, never as a share', async ({ page }) => {
  const report = fullCompanyReport('library'), silent = { state: 'available', sampleSize: 6, labelledSampleSize: 0, unknownSampleSize: 6, items: [] };
  const errors = await openReport(page, { ...report, workplaceMix: { ...silent, labelledSampleSize: 1, unknownSampleSize: 5, items: [{ mode: 'remote', count: 1 }] } });
  const notes = page.getByRole('region', { name: 'Worth a closer look.' });
  await expect(metric(page, 2)).toHaveText('REMOTE ROLES100%1 specified · 5 not specified');
  await expect(notes.locator('.report-workplace-key li')).toHaveText(['Remote 100%', 'Hybrid 0%', 'On-site 0%']); await expect(notes).toContainText('1 specified · 5 not specified');
  await openReport(page, { ...report, workplaceMix: silent, experienceMix: silent });
  await expect(metric(page, 2)).toHaveText('REMOTE ROLES—0 specified · 6 not specified');
  await expect(notes.locator('.report-workplace-key')).toHaveCount(0); await expect(notes.locator('.report-notebook-row').first()).toHaveText('Workplace mix—0 specified · 6 not specified');
  await expect(page.locator('.report-levels')).toHaveText('EXPERIENCE MIX—0 specified · 6 not specified');
  expect(errors).toEqual([]);
});

test('an available sample without listings reads "No recent data"', async ({ page }) => {
  const errors = await openReport(page, emptySampleCompanyReport('library'));
  await expect(metric(page, 1)).toHaveText('SALARY DISCLOSURE—No recent data');
  await expect(page.getByRole('region', { name: 'Where the demand is.' }).locator('.report-empty')).toHaveText('No recent data');
  await expect(page.getByRole('region', { name: 'The pay on paper.' }).locator('.report-empty')).toHaveText('No recent data');
  await expect(page.getByRole('region', { name: 'Worth a closer look.' }).locator('.report-notebook-row p')).toHaveText(['No recent data', 'No recent data']);
  expect(errors).toEqual([]);
});

test('pay reported only by the hour or month has no annual range per role', async ({ page }) => {
  const errors = await openReport(page, noAnnualSalaryCompanyReport('library'));
  await expect(metric(page, 1)).toHaveText('SALARY DISCLOSURE83%5 / 6 listings report pay');
  const pay = page.getByRole('region', { name: 'The pay on paper.' });
  await expect(pay.locator('.report-empty')).toHaveText('No reported salary ranges yet.');
  await expect(pay.getByRole('group', { name: 'Salary currency' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('role families read in the interface language, in the role mix and in pay per role', async ({ page }) => {
  await mockApi(page, { 'GET /session': session({ user: null }), 'GET /companies/library/report': fullCompanyReport('library') });
  for (const [locale, software, data] of [['de', 'Softwareentwicklung', 'Daten & KI'], ['fr', 'Génie logiciel', 'Données et IA'],
    ['it', 'Ingegneria del software', 'Dati e IA'], ['es', 'Ingeniería de software', 'Datos e IA']]) {
    await page.goto(`/${locale}/companies/library`);
    await expect(page.locator('.report-role-row')).toHaveText([`01${software}3`, `02${data}2`]);
    await expect(page.locator('.report-pay-row > div:first-child > span')).toHaveText([software, data]);
  }
});

test('a stale report with every day covered still shows no last 14 days', async ({ page }) => {
  const errors = await openReport(page, staleCoveredCompanyReport('library'));
  await expect(market(page).locator('.report-change')).toHaveText('Comparison paused');
  await expect(metric(page, 0)).toHaveText('LAST 14 DAYS—new listings observed');
  expect(errors).toEqual([]);
});

test('more roles than the rows: seven role and pay rows shown, every role ranked for screen readers, five countries named', async ({ page }) => {
  const errors = await openReport(page, manyRolesCompanyReport('library'));
  await expect(page.locator('.report-role-row')).toHaveCount(9);
  await expect(page.locator('.report-role-row:not(.sr-only)')).toHaveCount(7);
  await expect(page.locator('.report-role-row.sr-only').last()).toHaveText('09Healthcare1');
  await expect(page.locator('.report-role-row').first()).toHaveText('01Software Engineering4');
  const pay = page.getByRole('region', { name: 'The pay on paper.' });
  await expect(pay.locator('.report-pay-sample')).toHaveText('11 salary disclosures');
  await expect(pay.locator('.report-pay-row')).toHaveCount(7);
  await expect(pay.locator('.report-pay-row').first()).toHaveText('Software EngineeringUSD 150k–200k');
  await pay.getByRole('button', { name: 'EUR' }).click();
  await expect(pay.locator('.report-pay-row')).toHaveText(['Product & DesignEUR 55k–60k', 'Infrastructure & SecurityEUR 58k–70k']);
  const countries = page.getByRole('list', { name: 'Countries in recent listings' }).getByRole('listitem');
  await expect(countries).toHaveCount(7);
  await expect(page.locator('.report-country-list li:not(.sr-only)')).toHaveCount(5);
  await expect(metric(page, 3)).toContainText('7');
  await capture(page, 'report-many-roles-1280');
  expect(errors).toEqual([]);
});

test('an empty position list names the days it covers: 14 with full access, without the newest two otherwise', async ({ page }) => {
  let fullAccess;
  await mockApi(page, { 'GET /session': () => session({ access: { ...session().access, fullAccess } }), 'GET /companies/library/report': fullCompanyReport('library'),
    'GET /companies/library/positions': { items: [], continuation: { state: 'exhausted', cursor: null } } });
  for (const [access, text] of [[true, 'No positions in the last 14 days.'], [false, 'No positions first seen 2–14 days ago.']]) {
    fullAccess = access;
    await page.goto('about:blank'); await page.goto('/companies/library#positions');
    await expect(page.locator('#positions p')).toHaveText(text);
  }
});

test('the page says when the report is loading and when it failed, and a retry shows it', async ({ page }) => {
  let answer; const reads = [];
  await mockApi(page, { 'GET /session': session({ user: null }),
    'GET /companies/library/report': () => new Promise(resolve => { reads.push(resolve); answer = resolve; }) });
  await page.goto('/companies/library');
  const loading = page.locator('.report-loading'), record = page.getByRole('region', { name: 'Check the sources.' });
  await expect(loading).toHaveText('Opening the company report…');
  await expect(record.getByRole('button')).toHaveCount(0);
  await expect.poll(() => reads.length).toBe(1);
  answer({ status: 503, body: { error: { code: 'unavailable', message: 'Unavailable.' } } });
  await expect(record.getByRole('status')).toHaveText('Report unavailable.');
  await expect(loading).toHaveCount(0);
  await record.getByRole('button', { name: 'Try again' }).click();
  await expect(loading).toBeVisible();
  await expect(record).toBeFocused();
  await expect.poll(() => reads.length).toBe(2);
  answer(fullCompanyReport('library'));
  await expect(page.getByRole('region', { name: 'Where the demand is.' })).toBeVisible();
  await expect(loading).toHaveCount(0);
  await expect(record.getByRole('status')).toHaveCount(0);
});
