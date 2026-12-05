import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  .replace('export default {', 'globalThis.worker = {');

function runtime(fetch = async () => { throw new Error('Unexpected upstream request'); }) {
  const context = vm.createContext({ Request, Response, Headers, URL, URLSearchParams,
    TextEncoder, TextDecoder, crypto: globalThis.crypto, fetch,
    console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(source, context);
  return context;
}

function user(email) {
  return { collection: { items: [{ data: [
    { name: 'id', value: 123 }, { name: 'email', value: email },
  ] }] } };
}

test('unauthorized OAuth account gets a styled, actionable denial without changing credentials', async () => {
  const context = runtime(async url => url.endsWith('/oauth/token')
    ? Response.json({ access_token: 'rejected-token' })
    : Response.json(user('other@example.com')));
  const env = { ALLOWED_USER_EMAIL: 'owner@example.com', CALSNAP_CALENDAR_STORE: {
    put() { assert.fail('Denied account must not write credentials'); },
    delete() { assert.fail('Denied account must not clear credentials'); },
  } };
  const response = await context.worker.fetch(new Request('https://example.com/auth-callback?code=test'), env);
  assert.equal(response.status, 403);
  assert.match(response.headers.get('Content-Type'), /text\/html/);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const html = await response.text();
  assert.match(html, /This account does not have access/);
  assert.match(html, /Try another TeamSnap account/);
  assert.match(html, /calsnap-icon\.svg/);
  assert.ok(!html.includes('owner@example.com'));
  assert.ok(!html.includes('rejected-token'));
});

test('sign-in failures and unknown pages are styled; HEAD returns no body', async () => {
  const context = runtime();
  for (const [path, status] of [['/auth-callback', 400], ['/missing', 404]]) {
    const response = await context.worker.fetch(new Request(`https://example.com${path}`), {});
    assert.equal(response.status, status);
    assert.match(await response.text(), /class="brand"/);
    const head = await context.worker.fetch(new Request(`https://example.com${path}`, { method: 'HEAD' }), {});
    assert.equal(head.status, status);
    assert.equal(await head.text(), '');
  }
});

test('unexpected errors show a safe page in browsers and JSON to the settings client', async () => {
  const context = runtime();
  const env = { ALLOWED_USER_EMAIL: 'owner@example.com', CALSNAP_CALENDAR_STORE: {
    get() { throw new Error('private upstream details'); },
  } };
  const headers = { Cookie: 'calsnap_settings_session=00000000-0000-0000-0000-000000000000' };
  const response = await context.worker.fetch(new Request('https://example.com/settings', { headers }), env);
  assert.equal(response.status, 500);
  const html = await response.text();
  assert.match(html, /Something went wrong/);
  assert.ok(!html.includes('private upstream details'));
  const api = await context.worker.fetch(new Request('https://example.com/api/teams', { headers }), env);
  assert.equal(api.status, 500);
  assert.match(api.headers.get('Content-Type'), /application\/json/);
  assert.match((await api.json()).error, /try again/i);
});

test('invalid calendar feeds retain machine-readable errors and offer HTML to browsers', async () => {
  const context = runtime();
  const env = { CALSNAP_CALENDAR_STORE: { get: async () => null } };
  const url = 'https://example.com/invalid.ics';
  const feed = await context.worker.fetch(new Request(url, { headers: { Accept: 'text/calendar' } }), env);
  assert.equal(feed.status, 404);
  assert.match(feed.headers.get('Content-Type'), /text\/plain/);
  const page = await context.worker.fetch(new Request(url, { headers: { Accept: 'text/html' } }), env);
  assert.equal(page.status, 404);
  assert.match(await page.text(), /Calendar not found/);
});

test('error page escapes upstream text', () => {
  const context = runtime();
  context.message = '<script>alert(1)</script>';
  const response = vm.runInContext("renderErrorPage('Error', message, 502)", context);
  return response.text().then(html => {
    assert.ok(!html.includes('<script>'));
    assert.match(html, /&lt;script&gt;/);
  });
});

const settingsScript = [...fs.readFileSync(new URL('../assets/settings.html', import.meta.url), 'utf8')
  .matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)][0][1]
  .replace(/^\s*loadData\(\);/m, '');

function settingsRuntime(fetch, hostname = 'calsnap.andrewe.dev') {
  const elements = new Map();
  const context = vm.createContext({ fetch, console, setTimeout,
    window: { location: { hostname, protocol: 'https:' } },
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: {}, textContent: '', hidden: false });
      return elements.get(id);
    }, addEventListener() {} } });
  vm.runInContext(settingsScript, context);
  return { context, elements };
}

test('production load failures show an error instead of demo teams, and allow retry', async () => {
  let fail = true;
  const { context, elements } = settingsRuntime(async () => fail
    ? Response.json({ title: 'This account does not have access', error: 'Sign in with an authorized account.' }, { status: 403 })
    : Response.json({ user: { email: 'owner@example.com' }, teams: [] }));
  await vm.runInContext('loadData()', context);
  assert.equal(vm.runInContext('isPreviewMode', context), false);
  assert.equal(elements.get('load-error').hidden, false);
  assert.equal(elements.get('content').style.display, 'none');
  assert.match(elements.get('load-error-title').textContent, /does not have access/);
  fail = false;
  await vm.runInContext('loadData()', context);
  assert.equal(elements.get('load-error').hidden, true);
  assert.equal(elements.get('content').style.display, 'block');
});

test('public GitHub demo still loads sample teams without an API request', async () => {
  const { context } = settingsRuntime(() => assert.fail('Demo must not fetch the API'), 'andesco.github.io');
  vm.runInContext('renderData = () => {}', context);
  await vm.runInContext('loadData()', context);
  assert.equal(vm.runInContext('isPreviewMode', context), true);
});

test('failed calendar saves keep the form retryable and show the error beside it', async () => {
  const { context, elements } = settingsRuntime(async () =>
    Response.json({ error: 'Please try saving again shortly.' }, { status: 500 }));
  elements.set('custom-name-123', { value: 'Leafs', dataset: { originalValue: 'Original' } });
  elements.set('include-opponent-123', { checked: true, dataset: { originalChecked: 'true' } });
  elements.set('save-btn-123', { disabled: false, setAttribute() {}, classList: { remove() {} } });
  await vm.runInContext("saveTeamSettings('123')", context);
  assert.equal(elements.get('save-btn-123').disabled, false);
  assert.equal(elements.get('save-btn-123').textContent, 'Save');
  assert.equal(elements.get('custom-name-123').dataset.originalValue, 'Original');
  assert.equal(elements.get('calendar-status-123').textContent, 'Please try saving again shortly.');
});

test('direct API navigation renders a page while fetch callers retain JSON errors', async () => {
  const context = runtime();
  const env = { CALSNAP_CALENDAR_STORE: { get: async () => null } };
  const page = await context.worker.fetch(new Request('https://example.com/api/teams', { headers: { Accept: 'text/html' } }), env);
  assert.equal(page.status, 401);
  assert.match(page.headers.get('Content-Type'), /text\/html/);
  assert.match(await page.text(), /Sign in to TeamSnap/);
  const api = await context.worker.fetch(new Request('https://example.com/api/teams'), env);
  assert.equal(api.status, 401);
  assert.equal((await api.json()).auth_required, true);
});

test('email allowlist accepts complete addresses, ignores case/spacing, and preserves single-email configurations', () => {
  const context = runtime();
  context.env = { ALLOWED_USER_EMAIL: ' owner@example.com, Guest@Example.com, ' };
  for (const email of ['owner@example.com', 'guest@example.com', ' GUEST@EXAMPLE.COM ']) {
    context.email = email;
    assert.equal(vm.runInContext('isAllowedUserEmail(email, env)', context), true);
  }
  for (const email of ['uest@example.com', 'other@example.com', '', null]) {
    context.email = email;
    assert.equal(vm.runInContext('isAllowedUserEmail(email, env)', context), false);
  }
  context.env.ALLOWED_USER_EMAIL = 'owner@example.com';
  context.email = 'owner@example.com';
  assert.equal(vm.runInContext('isAllowedUserEmail(email, env)', context), true);
});

test('additional allowed accounts can sign in without replacing the calendar connection', async () => {
  const context = runtime(async url => url.endsWith('/oauth/token')
    ? Response.json({ access_token: 'guest-token', refresh_token: 'guest-refresh-token' })
    : Response.json(user('guest@example.com')));
  const writes = [];
  const env = { ALLOWED_USER_EMAIL: 'owner@example.com,guest@example.com', CALSNAP_CALENDAR_STORE: {
    get: async key => key === 'oauth_access_token' ? 'existing-owner-token' : null,
    put: async (key, value) => writes.push({ key, value }),
    delete() { assert.fail('Guest sign-in must not clear the owner connection or existing sessions'); },
  } };
  const response = await context.worker.fetch(new Request('https://example.com/auth-callback?code=test'), env);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), 'https://example.com/settings');
  assert.equal(writes.length, 1);
  assert.match(writes[0].key, /^settings_session:/);
  assert.equal(writes[0].value, 'guest@example.com');
  const cookie = response.headers.get('Set-Cookie');
  const sessionEnv = { ...env, CALSNAP_CALENDAR_STORE: { get: async () => 'guest@example.com' } };
  context.request = new Request('https://example.com/settings', { headers: { Cookie: cookie } });
  context.env = sessionEnv;
  assert.ok(await vm.runInContext('getSettingsSessionId(request, env)', context));
  context.env.ALLOWED_USER_EMAIL = 'owner@example.com';
  assert.equal(await vm.runInContext('getSettingsSessionId(request, env)', context), null);
});

test('owner sign-in can still update the shared TeamSnap connection', async () => {
  const context = runtime(async url => url.endsWith('/oauth/token')
    ? Response.json({ access_token: 'owner-token', refresh_token: 'owner-refresh-token', expires_in: 3600 })
    : Response.json(user('owner@example.com')));
  const writes = new Map();
  const env = { ALLOWED_USER_EMAIL: 'owner@example.com,guest@example.com', CALSNAP_CALENDAR_STORE: {
    put: async (key, value) => writes.set(key, value), delete: async () => {},
    list: async () => ({ keys: [], list_complete: true }),
  } };
  const response = await context.worker.fetch(new Request('https://example.com/auth-callback?code=test'), env);
  assert.equal(response.status, 302);
  assert.equal(writes.get('oauth_access_token'), 'owner-token');
  assert.equal(writes.get('oauth_refresh_token'), 'owner-refresh-token');
});
