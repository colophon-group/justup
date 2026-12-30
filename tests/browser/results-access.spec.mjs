// The results panel in each access state, and the result row, at desktop and phone widths.
import { expect, test } from '@playwright/test';
import { messages, translate } from '../../web/src/i18n/messages.ts';
import { signInWithCode } from './sign-in.mjs';
import { UNFINISHED } from './site-checks.mjs';
import { mockApi, session, search, job, completed, access, capture } from './api-fixture.mjs';

const now = new Date('2026-12-10T12:00:00.000Z');
const row = index => ({
  ...job(index), firstObserved: new Date(now.getTime() - index * 3 * 86400000).toISOString(),
  company: { ...job(index).company, id: 'orbit', name: 'Orbit' },
  locations: [{ name: 'Zurich, Switzerland', workplace: 'on_site' }],
  salary: { min: 135000, max: 165000, currency: 'CHF', period: 'year' },
});
const states = {
  visitor: { session: session({ user: null, access: access.visitor, capabilities: { search: true, visitorSearch: true, viewed: true } }), prefix: '/visitor' },
  freePeriodEnded: { session: session({ access: access.freePeriodEnded }), prefix: '' },
  paidEnded: { session: session({ access: access.paidEnded }), prefix: '' },
  freeWeek: { session: session({ access: access.freeWeek }), prefix: '' },
  welcomeMonth: { session: session({ access: access.welcomeMonth }), prefix: '' },
  openEnded: { session: session({ access: access.openEnded }), prefix: '' },
  plus: { session: session({ access: access.plus }), prefix: '' },
};
const delayed = 'You see matches 48 hours after we first find them. Your searches and followed companies stay saved.';
const offer = /Plus|USD|Subscribe|free week|No card|free period/;
const open = async (page, state, { hidden = { status: 'exact', count: 2 }, items = [row(0), row(1)], plusOnSale = true } = {}) => {
  await page.clock.setFixedTime(now);
  const { session: current, prefix } = states[state];
  await mockApi(page, {
    'GET /session': { ...current, plusOnSale },
    [`GET ${prefix}/searches`]: { items: [search()] },
    [`GET ${prefix}/searches/search-1/results`]: { ...completed(items), ...(current.access.fullAccess ? {} : { hiddenMatches: hidden }) },
  });
  await page.goto('/');
  await expect(page.locator('[data-job]')).toHaveCount(items.length);
};

test('at 1280x720 a visitor gets the first page without scrolling, and focus stays on the prompt while the hidden count arrives', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.clock.setFixedTime(now);
  let reads = 0;
  await mockApi(page, {
    'GET /session': states.visitor.session,
    'GET /visitor/searches': { items: [search()] },
    'GET /visitor/searches/search-1/results': () => ({ ...completed([row(0), row(1)]), hiddenMatches: ++reads === 1 ? { status: 'pending', count: null } : { status: 'exact', count: 2 } }),
  });
  await page.goto('/');
  await expect(page.locator('[data-job]')).toHaveCount(2);
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await expect(page.locator('#hidden-matches-status')).toHaveText('Checking recent hidden matches…');
  const start = page.getByRole('button', { name: 'Start your free week ↗', exact: true });
  await expect(page.locator('#access-notice')).not.toHaveClass(/access-gate/);
  await expect(page.locator('.access-ghost')).toHaveCount(0);
  await start.focus();
  expect(await page.locator('#access-notice').evaluate(notice => notice.classList.contains('access-gate'))).toBe(false);
  await start.evaluate(button => { window.heldPrompt = button; });
  await expect(page.locator('#hidden-matches-title')).toHaveText('2 recent matches hidden', { timeout: 10_000 });
  await expect(page.locator('#access-notice')).toHaveClass(/access-gate/);
  await expect(start).toBeFocused();
  expect(await page.evaluate(() => document.activeElement === window.heldPrompt)).toBe(true);
  await expect(page.getByRole('heading', { level: 2, name: '2 recent matches hidden' })).toBeVisible();
});

for (const [state, current] of [['visitor', 'See what just came in.'], ['freePeriodEnded', 'Keep your search fresh.']]) {
  test(`the notice for ${state} promises nothing new while listings are not current or paused`, async ({ page }) => {
    const { session: signedIn, prefix } = states[state], updated = new Date(now.getTime() - 3_600_000).toISOString();
    const coverage = { kind: 'imported_snapshot', verifiedAt: updated, current: true, stale: false, changesAt: null };
    let result = { ...completed([row(1)]), hiddenMatches: { status: 'exact', count: 0 }, coverage };
    await page.clock.setFixedTime(now);
    await mockApi(page, { 'GET /session': signedIn, [`GET ${prefix}/searches`]: { items: [search()] }, [`GET ${prefix}/searches/search-1/results`]: () => result });
    const title = page.locator('#hidden-matches-title'), refresh = page.locator('#refresh-results');
    await page.goto('/');
    await expect(title).toHaveText(current);
    result = { ...result, coverage: { ...coverage, current: false } };
    await refresh.click();
    await expect(title).toHaveText('Full access.');
    await expect(page.locator('#live-status')).toContainText('Listings updated');
    result = { ...completed([]), continuation: { state: 'paused', cursor: null, retryAfterMs: 5000 },
      coverage: { ...coverage, current: false, stale: true, state: 'import_unavailable' } };
    await refresh.click();
    await expect(page.locator('#feed-status')).toContainText('Listings are out of date. Results return with the next update.');
    await expect(title).toHaveText('Full access.');
  });
}

// Every text of the interface that names Plus, a price, a subscription or the free week, in the reader's language.
// The badge "PLUS" has its own check: in French the word also means "more".
const offers = locale => Object.keys(messages).filter(key => key !== 'PLUS' && /Plus|USD|Subscribe|free week|first week|free period|card required|\/week|\/month/i.test(key)).map(key => translate(locale, key));
async function offersNothing(page, locale, where) {
  const forbidden = offers(locale); expect(forbidden.length).toBeGreaterThan(20);
  const text = await page.locator('body').innerText();
  expect(forbidden.filter(offer => text.toLowerCase().includes(offer.toLowerCase())), where).toEqual([]);
  expect(text, where).not.toMatch(/USD|Stripe|Justup Plus/);
  await expect(page.locator('#account-open .account-plan'), where).toHaveCount(0);
  return text;
}
const LOCALES = ['en', 'de', 'fr', 'it', 'es'];
// Sign-in is closed when no codes are sent, and also while the notices are not reviewed.
const closedSignIn = {
  'no codes are sent': locale => ({ authentication: { method: 'email_code', loginEnabled: true, codesEnabled: false, reason: null, personCheck: null, pendingCode: null, codesResumeAt: null },
    policies: { ...session().policies, locale, reviewedLocale: locale } }),
  'the notices are not reviewed': locale => ({ authentication: { method: 'email_code', loginEnabled: false, codesEnabled: false, reason: 'policy_unavailable', personCheck: null, pendingCode: null, codesResumeAt: null },
    policies: { locale, reviewedLocale: null, fallback: false, reviewed: false, version: null, privacyUrl: null, usageUrl: null } }),
};
for (const [why, answer] of Object.entries(closedSignIn)) test(`while search is closed, Plus is not on sale and ${why}, no page offers Plus or a free week or calls the site unfinished`, async ({ page }) => {
  test.setTimeout(90_000);
  let locale = 'en';
  const closed = () => session({ user: null, plusOnSale: false,
    capabilities: { search: false, visitorSearch: false, companyRequests: false, follows: false, viewed: false, preferences: false, sse: false, hiddenMatchCounts: false, billing: false },
    ...answer(locale) });
  await mockApi(page, { 'GET /session': closed });
  for (locale of LOCALES) {
    const show = async path => { await page.goto('about:blank'); await page.goto(`${locale === 'en' ? '' : `/${locale}`}${path}`); };
    const clean = async where => {
      const text = await offersNothing(page, locale, `${locale}: ${where}`);
      expect(text.match(UNFINISHED) ?? [], `${locale}: ${where}`).toEqual([]); expect(text, `${locale}: ${where}`).not.toMatch(/(?<!\p{L})tests?(?!\p{L})/iu);
    };
    await show('/'); await page.locator('#header-sign-in').click();
    await expect(page.locator('#sign-in-unavailable')).toHaveText(translate(locale, 'Sign-in is unavailable right now. Try again later.'));
    await expect(page.locator('#sign-in-reason')).not.toBeEmpty(); await clean('sign-in dialog');
    await page.keyboard.press('Escape'); await page.locator('#account-open').click();
    await expect(page.locator('#account-access')).toHaveText(translate(locale, 'Sign in to see the newest matches.')); await clean('Settings');
    await show('/#membership'); await expect(page.locator('#settings-dialog')).toBeVisible();
    await expect(page.locator('#membership-page')).toHaveCount(0); await clean('membership page');
    await show('/#request'); await expect(page.locator('#request-page')).toBeVisible(); await expect(page.locator('#header-sign-in')).toBeVisible(); await clean('request page');
  }
});
for (const locale of LOCALES) {
  test(`while Plus is not on sale no page offers it in ${locale}`, async ({ page }) => {
    const prefix = locale === 'en' ? '' : `/${locale}`, clean = where => offersNothing(page, locale, where);
    await page.clock.setFixedTime(now);
    const results = () => ({ ...completed([row(0), row(1)]), hiddenMatches: { status: 'exact', count: 2 } });
    // Each reader starts with a workspace of their own.
    const read = state => mockApi(page, { 'GET /session': { ...states[state].session, plusOnSale: false }, 'GET /searches': { items: [search()] }, 'GET /visitor/searches': { items: [search()] },
      'GET /searches/search-1/results': results, 'GET /visitor/searches/search-1/results': results });
    const show = async path => { await page.goto('about:blank'); await page.goto(`${prefix}${path}`); };
    await read('visitor'); await show('/'); await expect(page.locator('[data-job]')).toHaveCount(2);
    await expect(page.locator('#feed-status .end-note')).toBeVisible(); await clean('visitor: notice and end of the list');
    await page.locator('#access-notice button').click(); await expect(page.locator('#sign-in-reason')).toBeVisible(); await clean('sign-in dialog');
    await show('/#request'); await expect(page.locator('#request-query')).toBeVisible(); await clean('request page');
    for (const state of ['openEnded', 'freePeriodEnded', 'paidEnded']) {
      await read(state); await show('/'); await expect(page.locator('[data-job]')).toHaveCount(2); await expect(page.locator('#feed-status')).not.toBeEmpty(); await clean(state);
    }
    await show('/#request'); await expect(page.locator('#request-query')).toBeVisible(); await clean('request page of an account');
  });
}

for (const width of [1411, 390]) {
  test.describe(`at ${width}px`, () => {
    test.beforeEach(async ({ page }) => { await page.setViewportSize({ width, height: 900 }); });

    test('a visitor sees the gate over the newest matches and an invitation to the free week', async ({ page }) => {
      await open(page, 'visitor');
      const gate = page.locator('#access-notice');
      await expect(gate).toHaveClass(/access-gate/);
      await expect(gate.locator('.eyebrow')).toHaveText('Latest matches');
      await expect(page.locator('#hidden-matches-title')).toHaveText('2 recent matches hidden');
      await expect(gate).toContainText('Sign in for a free week of full access. Older matches are available below.');
      await expect(gate.locator('.small-print')).toHaveText('No card required.');
      await expect(page.locator('.access-ghost')).toHaveCount(2);
      await expect(page.locator('#feed-status')).toContainText('No more older matches.');
      await expect(page.locator('#feed-status')).toContainText('The latest matches stay hidden until you have full access.');
      if (width > 720) {
        const order = await page.locator('#search-results > *').evaluateAll(nodes => nodes.map(node => node.id || node.className));
        expect(order.indexOf('column-labels')).toBeLessThan(order.indexOf('access-notice'));
        expect(order.indexOf('access-notice')).toBeLessThan(order.indexOf('feed'));
      } else await expect(page.locator('.column-labels')).toBeHidden();
      await capture(page, `${width}-visitor`);
      await page.getByRole('button', { name: 'Start your free week ↗', exact: true }).click();
      await expect(page.locator('#sign-in-dialog')).toBeVisible();
    });

    for (const end of ['signs out', 'has an expired session']) test(`a reader who ${end} is asked to sign in and not offered a free week again`, async ({ page }) => {
      const week = /free week|first week|free period|No card/i, at = offset => new Date(now.getTime() + offset).toISOString();
      const guest = offset => session({ ...states.visitor.session, serverTime: at(offset), expiresAt: null });
      let current = guest(0);
      await page.clock.install({ time: now });
      const results = () => ({ ...completed([row(0), row(1)]), hiddenMatches: { status: 'exact', count: 2 } });
      await mockApi(page, { 'GET /session': () => current,
        'POST /auth/session': () => { current = session({ access: access.freePeriodEnded, serverTime: at(0), expiresAt: at(3_600_000) }); return current; },
        'POST /session/logout': () => { current = guest(0); return {}; },
        'GET /searches': { items: [search()] }, 'GET /visitor/searches': { items: [search()] },
        'GET /searches/search-1/results': results, 'GET /visitor/searches/search-1/results': results });
      await page.goto('/');
      const gate = page.locator('#access-notice');
      // A browser nobody has signed in with sees the offer.
      await gate.getByRole('button', { name: 'Start your free week ↗', exact: true }).click();
      await signInWithCode(page);
      await expect(gate).toContainText('Your free period has ended.');
      if (end === 'signs out') {
        await page.locator('#account-open').click(); await page.getByRole('button', { name: 'Log out ↗', exact: true }).click();
      } else {
        current = guest(3_600_000); await page.clock.fastForward(3_600_000);
        await expect(page.locator('#sign-in-reason')).toHaveText('Your session expired. Sign in again.');
        await expect(page.locator('#sign-in-dialog')).not.toContainText(week);
      }
      await expect(page.locator('#header-sign-in')).toBeAttached();
      await page.goto('about:blank'); await page.goto('/');
      await expect(gate).toContainText('Sign in to see the newest matches. Older matches are available below.');
      await expect(page.locator('body')).not.toContainText(week);
      await gate.getByRole('button', { name: 'Sign in ↗', exact: true }).click();
      await expect(page.locator('#sign-in-reason')).toHaveText('Keep your searches, follow companies and see the latest matches.');
      await expect(page.locator('#sign-in-dialog')).not.toContainText(week);
      await page.keyboard.press('Escape'); await page.locator('#account-open').click();
      await expect(page.locator('#account-access')).toHaveText('Sign in to see the newest matches.');
      await page.locator('#access-plans').click();
      await expect(page.locator('#membership-page .plan-option')).toHaveCount(2);
      await expect(page.locator('#start-free-week')).toHaveCount(0);
      await expect(page.locator('#membership-page')).not.toContainText(week);
    });

    test('while Plus is not on sale the browser keeps no mark of a sign-in and drops an earlier one', async ({ page }) => {
      await page.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); localStorage.setItem('justup.signed-in-before', 'true'); } });
      await open(page, 'openEnded', { plusOnSale: false });
      expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
    });

    test('a visitor without hidden matches sees the plain notice', async ({ page }) => {
      await open(page, 'visitor', { hidden: { status: 'exact', count: 0 } });
      await expect(page.locator('#access-notice')).not.toHaveClass(/access-gate/);
      await expect(page.locator('#hidden-matches-title')).toHaveText('See what just came in.');
      await expect(page.locator('.access-stack')).toBeHidden();
      await expect(page.locator('.access-ghost')).toHaveCount(0);
    });

    test('a signed-in account whose free period ended sees the gate and the Plus plans', async ({ page }) => {
      await open(page, 'freePeriodEnded', { hidden: { status: 'exact', count: 1 } });
      await expect(page.locator('#hidden-matches-title')).toHaveText('1 recent match hidden');
      await expect(page.locator('#access-notice')).toContainText('Your free period has ended. Subscribe to see the latest matches. Your searches and followed companies stay saved.');
      await expect(page.locator('#access-notice .small-print')).toHaveCount(0);
      await expect(page.locator('.access-ghost')).toHaveCount(1);
      await capture(page, `${width}-free-period-ended`);
      await page.getByRole('link', { name: 'See Plus plans ↗', exact: true }).click();
      await expect(page).toHaveURL(/\/#membership$/);
      await expect(page.locator('#membership-page')).toBeVisible();
    });

    test('a lapsed subscriber sees that paid access ended, with no free-period copy', async ({ page }) => {
      await open(page, 'paidEnded', { hidden: { status: 'exact', count: 1 } });
      await expect(page.locator('#hidden-matches-title')).toHaveText('1 recent match hidden');
      await expect(page.locator('.access-copy > p').first()).toHaveText('Paid access has ended. Your searches and followed companies stay saved. Subscribe to see the latest matches.');
      await expect(page.locator('#access-notice')).not.toContainText(/free period/);
      await expect(page.getByRole('link', { name: 'See Plus plans ↗', exact: true })).toHaveAttribute('href', '/#membership');
    });

    test('a signed-in account without hidden matches sees the plain notice', async ({ page }) => {
      await open(page, 'freePeriodEnded', { hidden: { status: 'exact', count: 0 } });
      await expect(page.locator('#hidden-matches-title')).toHaveText('Keep your search fresh.');
    });

    for (const [state, eyebrow, date] of [['freeWeek', 'Your free week', '17 December 2026'], ['welcomeMonth', 'Your welcome month', '5 January 2027']]) {
      test(`${eyebrow.toLowerCase()} shows a slim notice with the end of full access`, async ({ page }) => {
        await open(page, state);
        const notice = page.locator('#access-notice');
        await expect(notice).toHaveClass(/free-period-notice/);
        await expect(notice.locator('.eyebrow')).toHaveText(eyebrow);
        await expect(notice.locator('p')).toHaveText(`You have full access until ${date}. After that, you see matches 48 hours after we first find them.`);
        await expect(page.locator('#hidden-matches-title')).toHaveCount(0);
        await expect(page.locator('#feed-status')).toContainText('You’ve reached the back page.');
        await capture(page, `${width}-${state}`);
        await notice.getByRole('link', { name: 'Explore Plus ↗', exact: true }).click();
        await expect(page).toHaveURL(/\/#membership$/);
        await expect(page.locator('#membership-page')).toBeVisible();
      });
    }

    test('while Plus is not on sale a visitor is asked to sign in for the newest matches, with the count and no offer', async ({ page }) => {
      await open(page, 'visitor', { plusOnSale: false });
      const gate = page.locator('#access-notice');
      await expect(page.locator('#hidden-matches-title')).toHaveText('2 recent matches hidden');
      await expect(gate).toContainText('Sign in to see the newest matches. Older matches are available below.');
      await expect(gate.locator('.small-print')).toHaveCount(0);
      await expect(page.locator('#feed-status .end-note')).toHaveText('Sign in to see the newest matches.');
      await expect(page.locator('body')).not.toContainText(offer);
      await capture(page, `${width}-visitor-off-sale`);
      await gate.getByRole('button', { name: 'Sign in ↗', exact: true }).click();
      await expect(page.locator('#sign-in-reason')).toBeVisible();
      await expect(page.locator('#sign-in-dialog')).not.toContainText(offer);
    });

    test('while Plus is not on sale an account without full access gets one quiet line', async ({ page }) => {
      for (const [state, text] of [['freePeriodEnded', delayed], ['paidEnded', `Paid access has ended. ${delayed}`]]) {
        await page.goto('about:blank');
        await open(page, state, { plusOnSale: false });
        await expect(page.locator('#access-notice')).toHaveText(text);
        await expect(page.locator('#access-notice').locator('a, button, h2')).toHaveCount(0);
        await expect(page.locator('.access-ghost')).toHaveCount(0);
        await expect(page.locator('#feed-status .end-note')).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText(offer);
      }
      await capture(page, `${width}-delayed-off-sale`);
    });

    test('while Plus is not on sale a subscriber with a failed payment still gets to the plan', async ({ page }) => {
      states.paymentDue = { session: session({ access: { ...access.visitor, kind: 'past_due' } }), prefix: '' };
      await open(page, 'paymentDue', { plusOnSale: false });
      await expect(page.locator('#access-notice')).toContainText('Your last payment failed. Update your payment method to get full access back.');
      await expect(page.getByRole('link', { name: 'Manage plan ↗', exact: true })).toHaveAttribute('href', '/#membership');
    });

    test('while Plus is not on sale a free week keeps its date without a link, and access without an end has no notice', async ({ page }) => {
      await open(page, 'freeWeek', { plusOnSale: false });
      await expect(page.locator('#access-notice p')).toHaveText('You have full access until 17 December 2026. After that, you see matches 48 hours after we first find them.');
      await expect(page.locator('#access-notice a')).toHaveCount(0);
      await page.goto('about:blank');
      await open(page, 'openEnded', { plusOnSale: false });
      await expect(page.locator('#access-notice')).toHaveCount(0);
      await expect(page.locator('#account-open .account-plan')).toHaveCount(0);
      await expect(page.locator('#feed-status')).toContainText('You’ve reached the back page.');
      await expect(page.locator('body')).not.toContainText(offer);
    });

    test('Plus shows no notice and the end of the edition', async ({ page }) => {
      await open(page, 'plus');
      await expect(page.locator('#access-notice')).toHaveCount(0);
      await expect(page.locator('#feed-status .end-mark')).toHaveText('—');
      await expect(page.locator('#feed-status')).toContainText('You’ve reached the back page.');
      await expect(page.locator('#feed-status')).toContainText('No more matches in the last 14 days.');
      await capture(page, `${width}-plus`);
    });

    test('Plus with no matches suggests changing the search', async ({ page }) => {
      await open(page, 'plus', { items: [] });
      await expect(page.locator('#feed-status')).toContainText('No matches for this search.');
      await expect(page.locator('#feed-status')).toContainText('Try changing your search, or ask us to add a company.');
    });

    test('skills follow the salary on one line and wrap inside the row when they are long', async ({ page }) => {
      const long = ['Amazon Web Services (AWS)', 'Google Cloud Platform (GCP)', 'Infrastructure as Code (IaC)'];
      await open(page, 'plus', { items: [{ ...row(0), skills: ['Go', 'Terraform'] }, { ...row(1), skills: long }] });
      const short = page.locator('[data-job="job-0"] .job-salary'), wrapped = page.locator('[data-job="job-1"]');
      await expect(short).toHaveText('CHF 135k–165k · Go · Terraform');
      const pay = await short.locator('.job-pay').boundingBox(), skills = await short.locator('.job-skills').boundingBox();
      expect(skills.x).toBeGreaterThan(pay.x + pay.width);
      expect(skills.y).toBeLessThan(pay.y + pay.height);
      await expect(wrapped.locator('.job-skills')).toHaveText(long.join(' · '));
      const story = await wrapped.locator('.job-story').boundingBox(), text = await wrapped.locator('.job-skills').boundingBox();
      expect(text.x).toBeGreaterThanOrEqual(story.x - 1);
      expect(text.x + text.width).toBeLessThanOrEqual(story.x + story.width + 1);
    });

    test('a result row carries line icons, the compact salary, the employer initial and an arrow link', async ({ page }) => {
      await open(page, 'plus');
      const first = page.locator('[data-job="job-0"]');
      await expect(first.locator('time')).toHaveText('now');
      await expect(page.locator('[data-job="job-1"] time')).toHaveText('3d');
      await expect(first.locator('.job-facts .job-fact')).toHaveText(['Zurich, Switzerland', 'On-site']);
      await expect(first.locator('.job-facts .listing-icon')).toHaveCount(2);
      await expect(first.locator('.job-salary')).toHaveText('CHF 135k–165k');
      await expect(first.locator('.job-salary .listing-icon')).toHaveCount(1);
      await expect(first.locator('.job-skills')).toHaveCount(0);
      await expect(first.locator('.job-company .mark')).toHaveText('O');
      const arrow = first.getByRole('link', { name: 'Open Librarian 0 at Orbit in a new tab', exact: true });
      await expect(arrow).toHaveAttribute('href', 'https://employer.test/careers/0');
      await expect(arrow).toHaveAttribute('target', '_blank');
      const story = await first.locator('.job-story').boundingBox(), employer = await first.locator('.job-employer').boundingBox(), box = await arrow.boundingBox();
      if (width > 720) {
        await expect(first.locator('.job-source')).toHaveText('Company career page');
        expect(employer.x).toBeGreaterThan(story.x + story.width);
      } else {
        await expect(first.locator('.job-source')).toBeHidden();
        expect(employer.y).toBeGreaterThanOrEqual(story.y + story.height);
        expect(Math.abs(employer.x - story.x)).toBeLessThan(2);
      }
      expect(box.x).toBeGreaterThan(story.x + story.width);
    });
  });
}
