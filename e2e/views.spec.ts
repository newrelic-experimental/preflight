import { test as base, expect, type Page, type Request } from '@playwright/test';

import {
  FIXTURE_MODEL,
  FIXTURE_SESSION_ID,
  FIXTURE_SESSION_NAME,
  FIXTURE_SKILL_NAME,
} from './fixtures/session-fixture.js';
import { EMPTY_URL, SEEDED_URL } from './servers.js';

// One smoke test per dashboard route: it loads in a real browser against a real --local
// server, renders its heading, and logs no console error on the way. Kept cheap on
// purpose — no screenshots — so adding a view costs one row in VIEWS.

interface ViewCase {
  /** The Sidebar button label. */
  readonly nav: string;
  readonly path: string;
  readonly heading: string;
  /**
   * A request this view makes on mount and the App shell does not (it fetches
   * /api/session/current, /api/anti-patterns and /api/health and opens /sse on every route).
   * settle() waits until it has been answered, so a view whose queries never fire fails
   * instead of passing on the shell's fetches. Other views may share it: settle() runs after
   * a reload, which clears what was answered, so only the mounted view can satisfy it.
   */
  readonly query: RegExp;
}

const VIEWS: readonly ViewCase[] = [
  { nav: 'Today', path: '/', heading: 'Today', query: /^\/api\/sessions\/today\/aggregate$/ },
  { nav: 'Sessions', path: '/sessions', heading: 'Sessions', query: /^\/api\/sessions$/ },
  { nav: 'History', path: '/history', heading: 'History', query: /^\/api\/weekly$/ },
  { nav: 'Skills', path: '/skills', heading: 'Skills', query: /^\/api\/skills$/ },
  { nav: 'Git', path: '/git', heading: 'Git Efficiency', query: /^\/api\/git-efficiency$/ },
  { nav: 'Audit', path: '/audit', heading: 'Audit', query: /^\/api\/audit$/ },
  { nav: 'Settings', path: '/settings', heading: 'Settings', query: /^\/api\/settings$/ },
  { nav: 'Alerts', path: '/alerts', heading: 'Alerts', query: /^\/api\/budget$/ },
];

/** The request Sessions and History both render their session lists from. */
const SESSIONS_LIST = /^\/api\/sessions$/;

/**
 * Error responses the dashboard requests and handles as a normal state, each with the
 * reason. Everything else at 4xx/5xx fails the test that saw it.
 */
const EXPECTED_ERROR_RESPONSES: readonly { readonly status: number; readonly path: RegExp }[] = [
  // Today's live tail selects the --local process's own synthetic session, which never has
  // replay data; the endpoint answers 404 no_replay_data and the view renders without it.
  // Any id after the prefix, as isSyntheticSessionId() matches: not the timestamp it is today.
  { status: 404, path: /^\/api\/sessions\/local-[^/]+\/replay$/ },
];

interface ErrorLog {
  readonly errors: string[];
  /**
   * Resolves once the current document has answered a request matching each of `required`
   * and no request other than the SSE stream is in flight.
   */
  settle(required: readonly RegExp[]): Promise<void>;
}

/**
 * Collects console errors, uncaught exceptions, unexpected error responses and transport
 * failures from the moment it is called. Attach it before the first navigation, or errors
 * thrown during initial load are missed.
 */
function collectErrors(page: Page): ErrorLog {
  const errors: string[] = [];
  const inFlight = new Set<Request>();
  // Pathnames answered on the current document.
  const answered = new Set<string>();
  page.on('console', (msg) => {
    // Chromium logs every failed fetch as a console error with no URL in it. Responses and
    // transport failures are checked below instead, where the URL is known and a handled
    // 404 can be told apart.
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('request', (req) => {
    if (req.resourceType() !== 'eventsource') inFlight.add(req);
  });
  // A committed navigation starts a new count. Reset here, not on the navigation request:
  // the old document keeps running until the new one commits, and fetches it starts in that
  // window are dropped with it without being reported as failed. Same-document navigations
  // (a sidebar click) reset too, which only makes a settle() before a reload more lenient.
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    inFlight.clear();
    answered.clear();
  });
  page.on('requestfailed', (req) => {
    inFlight.delete(req);
    const reason = req.failure()?.errorText ?? 'unknown';
    // ERR_ABORTED is a cancellation — a reload, or React Query aborting an unmounted
    // view's queries — not a failure of the request itself.
    if (reason !== 'net::ERR_ABORTED') {
      errors.push(`request failed (${reason}): ${new URL(req.url()).pathname}`);
    }
  });
  page.on('response', (res) => {
    // Answered is settled. Not 'requestfinished': that waits for the body, and the client
    // never reads the body of an error response, so a handled 404 would stay in flight.
    inFlight.delete(res.request());
    const { pathname } = new URL(res.url());
    answered.add(pathname);
    if (res.status() < 400) return;
    const expected = EXPECTED_ERROR_RESPONSES.some(
      (e) => e.status === res.status() && e.path.test(pathname),
    );
    if (!expected) errors.push(`HTTP ${res.status()}: ${pathname}`);
  });
  return {
    errors,
    // Not waitForLoadState('networkidle'): the SSE stream never closes and Today's queries
    // poll, so the page is never idle for the 500ms that requires. `required` names requests
    // the view itself makes — the App shell answers a couple of /api/ fetches on every route,
    // so "some response arrived" proves nothing about the view. Two quiet samples in a row
    // (at least 100ms apart) narrow, but do not close, the gap between a query and the
    // dependent ones its response enables: a request that must be checked belongs in
    // `required`, not left to the quiet window.
    // Polls a description rather than a boolean, so a timeout says what it was waiting on.
    settle: (required) => {
      let quietSamples = 0;
      return expect
        .poll(
          () => {
            const missing = required.filter((re) => ![...answered].some((p) => re.test(p)));
            quietSamples = missing.length === 0 && inFlight.size === 0 ? quietSamples + 1 : 0;
            return quietSamples >= 2
              ? 'settled'
              : `not yet answered: ${missing.join(', ') || 'none'}; in flight: ${[...inFlight].map((r) => r.url()).join(', ') || 'none'}`;
          },
          { timeout: 10_000 },
        )
        .toBe('settled');
    },
  };
}

/**
 * `log` collects from the start of the test. On a failure it is attached to the report, so
 * a server error is named even when a locator times out before the test checks the log.
 */
const test = base.extend<{ log: ErrorLog }>({
  log: async ({ page }, use, testInfo) => {
    const log = collectErrors(page);
    await use(log);
    if (testInfo.status !== testInfo.expectedStatus && log.errors.length > 0) {
      await testInfo.attach('collected errors', {
        body: log.errors.join('\n'),
        contentType: 'text/plain',
      });
    }
  },
});

async function expectView(page: Page, view: ViewCase): Promise<void> {
  await expect(page).toHaveURL((url) => url.pathname === view.path);
  await expect(
    page.getByRole('heading', { level: 1, name: view.heading, exact: true }),
  ).toBeVisible();
  // Exact, so a view's own 'Session not found' state is not mistaken for the router's.
  await expect(page.getByText('Not found', { exact: true })).toHaveCount(0);
}

// Runs in the page, so it must stay self-contained. Composites every translucent ancestor
// background over white, then applies the WCAG 2 contrast formula to the text color.
function contrastAgainstBackground(el: Element): number {
  type Rgba = readonly [number, number, number, number];
  const parse = (css: string): Rgba => {
    const [r = 0, g = 0, b = 0, a = 1] = (css.match(/[\d.]+/g) ?? []).map(Number);
    return [r, g, b, a];
  };
  const over = (top: Rgba, under: Rgba): Rgba => [
    top[0] * top[3] + under[0] * (1 - top[3]),
    top[1] * top[3] + under[1] * (1 - top[3]),
    top[2] * top[3] + under[2] * (1 - top[3]),
    1,
  ];
  const luminance = ([r, g, b]: Rgba): number => {
    const f = (v: number): number =>
      v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4;
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const layers: Rgba[] = [];
  for (let n: Element | null = el; n; n = n.parentElement) {
    layers.unshift(parse(getComputedStyle(n).backgroundColor));
  }
  const bg = layers.reduce<Rgba>((under, top) => over(top, under), [255, 255, 255, 1]);
  const [hi, lo] = [luminance(over(parse(getComputedStyle(el).color), bg)), luminance(bg)].sort(
    (a, b) => b - a,
  );
  return (hi + 0.05) / (lo + 0.05);
}

test('VIEWS lists every sidebar entry, in order', async ({ page }) => {
  // The router and the sidebar are edited together when a view is added; this is what makes
  // leaving VIEWS behind fail instead of silently skipping the new view's smoke test.
  await page.goto('/');
  // Counted on buttons, so an entry built without a label span still counts; labels read
  // from the span, not the whole button, which also holds Today's alert-count badge.
  const nav = page.getByRole('navigation');
  await expect(nav.getByRole('button')).toHaveCount(VIEWS.length);
  await expect(nav.locator('button > span:first-of-type')).toHaveText(VIEWS.map((v) => v.nav));
});

// Each test reaches its view twice — from the sidebar, then by reloading on the view's own
// URL — so a broken route fails that view's tests and no others. Every view runs against both
// stores, so the views that read persisted sessions are loaded with one as well as without.
for (const store of [
  { name: 'empty', url: EMPTY_URL },
  { name: 'seeded', url: SEEDED_URL },
]) {
  test.describe(`every view loads (${store.name} store)`, () => {
    test.use({ baseURL: store.url });

    for (const view of VIEWS) {
      test(`${view.nav} (${view.path})`, async ({ page, log }) => {
        await page.goto('/');
        // By the label span, like the drift test: Today's alert-count badge joins its
        // button's accessible name, so a name match would miss Today once alerts fire.
        await page
          .getByRole('navigation')
          .getByRole('button')
          .filter({ has: page.getByText(view.nav, { exact: true }) })
          .click();
        await expectView(page, view);
        await page.reload();
        await expectView(page, view);
        // Let the view's queries settle, so an error from a failed fetch is caught here too.
        await log.settle([view.query]);
        expect(log.errors).toEqual([]);
      });
    }
  });
}

test.describe('empty store', () => {
  // Both empty states also render on a failed fetch, so each test checks for errors too;
  // otherwise a 500 from /api/sessions would satisfy it. History's also renders while
  // loading, so that test settles before asserting; Sessions shows a loading state instead.
  test('Sessions shows its empty state', async ({ page, log }) => {
    await page.goto('/sessions');
    await expect(page.getByText('No sessions yet')).toBeVisible();
    await expect(page.getByText(FIXTURE_SESSION_NAME)).toHaveCount(0);
    await log.settle([SESSIONS_LIST]);
    expect(log.errors).toEqual([]);
  });

  test('History shows its empty state', async ({ page, log }) => {
    await page.goto('/history');
    // Settle first: History renders both strings from `sessions.data ?? []` at first paint,
    // before /api/sessions answers, so asserting them earlier would pass on any store.
    await log.settle([SESSIONS_LIST]);
    expect(log.errors).toEqual([]);
    await expect(page.getByText('No model data yet')).toBeVisible();
    await expect(page.getByText('0 sessions', { exact: true })).toBeVisible();
  });
});

test.describe('store with one session', () => {
  test.use({ baseURL: SEEDED_URL });

  test('Sessions lists it', async ({ page, log }) => {
    await page.goto('/sessions');
    await expect(
      page.getByRole('button', { name: new RegExp(FIXTURE_SESSION_NAME) }),
    ).toBeVisible();
    await expect(page.getByText('No sessions yet')).toHaveCount(0);
    // The first row is selected once the list answers, which issues its detail request.
    await log.settle([SESSIONS_LIST, new RegExp(`^/api/sessions/${FIXTURE_SESSION_ID}$`)]);
    expect(log.errors).toEqual([]);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`the row's est. marker meets WCAG AA contrast in the ${theme} theme`, async ({ page }) => {
      await page.addInitScript((t) => localStorage.setItem('preflight-theme', t), theme);
      await page.goto('/sessions');
      const marker = page
        .getByRole('button', { name: new RegExp(FIXTURE_SESSION_NAME) })
        .getByText('est.', { exact: true });
      await expect(marker).toBeVisible();
      const ratio = await marker.evaluate(contrastAgainstBackground);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });
  }

  for (const width of [640, 720, 800]) {
    test(`the workflow spend estimate tooltip stays on screen at ${width}px wide`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.route('**/api/workflows', (route) =>
        route.fulfill({
          json: [
            {
              runId: 'run-tooltip',
              parentSessionId: FIXTURE_SESSION_ID,
              taskId: null,
              workflowName: 'review',
              status: 'completed',
              defaultModel: FIXTURE_MODEL,
              startedAt: Date.now(),
              totalUsd: 1.25,
            },
          ],
        }),
      );
      await page.goto('/sessions');
      await page
        .getByText('Workflow spend', { exact: true })
        .locator('..')
        .getByRole('button', { name: 'Why this is an estimate' })
        .hover();
      const box = await page.getByRole('tooltip').boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    });
  }

  test('History counts it and breaks it out by model', async ({ page, log }) => {
    await page.goto('/history');
    await expect(page.getByText('1 sessions', { exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: FIXTURE_MODEL })).toBeVisible();
    await expect(page.getByText('No model data yet')).toHaveCount(0);
    await log.settle([SESSIONS_LIST]);
    expect(log.errors).toEqual([]);
  });

  test('Skills opens the run a History skill row links to', async ({ page, log }) => {
    await page.goto('/history');
    await page.getByRole('link', { name: FIXTURE_SKILL_NAME }).click();
    await expect(page).toHaveURL(`/skills?skill=${FIXTURE_SKILL_NAME}&days=30`);
    await expect(page.getByRole('tab', { name: '30d' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: FIXTURE_SKILL_NAME })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByRole('table', { name: 'Versions' })).toContainText('e2e0fixture0');
    await expect(page.getByRole('table', { name: 'Runs' })).toContainText('(reported)');
    await log.settle([/^\/api\/skills$/]);
    expect(log.errors).toEqual([]);
  });
});
