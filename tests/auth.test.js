import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { runtime, authNamespace } from './runtime.js';

const OWNER_SESSION = '00000000-0000-0000-0000-000000000000';
const GUEST_SESSION = '00000000-0000-0000-0000-000000000001';
const connected = { accessToken: 'a1', refreshToken: 'r1', expiresAt: null };
const accessExpired = { accessToken: 'a1', refreshToken: 'r1', expiresAt: 1 };

function setup(fetch, auth, entries = {}) {
  const context = runtime(fetch);
  const kv = new Map(Object.entries(entries));
  const env = { ALLOWED_USER_EMAIL: 'owner@example.com,guest@example.com', CALSNAP_CALENDAR_STORE: {
    get: async key => kv.get(key) ?? null,
    put: async (key, value) => { kv.set(key, value); },
    delete: async key => { kv.delete(key); },
    list: async ({ prefix }) => ({ list_complete: true,
      keys: [...kv.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })) }),
  } };
  env.TEAMSNAP_AUTH = authNamespace(context, env, auth);
  const run = expression => { context.env = env; return vm.runInContext(expression, context); };
  const request = (path, session) => context.worker.fetch(new Request(`https://x.test${path}`,
    session ? { headers: { Cookie: `calsnap_settings_session=${session}` } } : {}), env);
  return { env, kv, run, request, stored: () => env.TEAMSNAP_AUTH.stored() };
}
const gate = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };
const tokens = (access, refresh) => Response.json({ access_token: access, refresh_token: refresh, expires_in: 3600 });
const profile = () => Response.json({ collection: { items: [{ data: [{ name: 'email', value: 'owner@example.com' }] }] } });
const rejected = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
const feed = { 'calendar_token:t': JSON.stringify({ teamId: '1', filterType: 'all' }) };

// Group A: refresh failures
for (const [label, upstream] of [
  ['server error', async () => new Response('down', { status: 503 })],
  ['rate limit', async () => new Response('slow down', { status: 429 })],
  ['network error', async () => { throw new TypeError('fetch failed'); }],
  ['bad client secret', async () => Response.json({ error: 'invalid_client' }, { status: 401 })],
  ['empty success', async () => Response.json({})],
]) test(`a refresh ${label} keeps the connection and reports a temporary failure`, async () => {
  const t = setup(upstream, accessExpired, feed);
  const response = await t.request('/t.ics');
  assert.equal(response.status, 503);
  assert.equal(t.stored().refreshToken, 'r1');
});

test('a rejected refresh token removes the connection', async () => {
  const t = setup(async () => rejected(), accessExpired, feed);
  assert.equal((await t.request('/t.ics')).status, 401);
  assert.equal(t.stored().refreshToken, undefined);
});

test('a refresh without a new refresh token keeps the old one', async () => {
  const t = setup(async () => Response.json({ access_token: 'a2', expires_in: 3600 }), accessExpired);
  assert.equal(await t.run('getAccessToken(env)'), 'a2');
  assert.equal(t.stored().refreshToken, 'r1');
});

test('a feed retries with the new token when TeamSnap rejects the stored one', async () => {
  const t = setup(async (url, options) => {
    if (url.endsWith('/oauth/token')) return tokens('a2', 'r2');
    if (options.headers.get('Authorization') === 'Bearer a1') return new Response('', { status: 401 });
    return Response.json({ collection: { items: [] } });
  }, connected, feed);
  assert.equal((await t.request('/t.ics')).status, 200);
  assert.equal(t.stored().accessToken, 'a2');
});

// Group B: logout permissions
const sessions = {
  [`settings_session:${OWNER_SESSION}`]: 'owner@example.com',
  [`settings_session:${GUEST_SESSION}`]: 'guest@example.com',
};

test('a guest logout ends only the guest session', async () => {
  const t = setup(undefined, connected, sessions);
  await t.request('/logout', GUEST_SESSION);
  assert.equal(t.stored().refreshToken, 'r1');
  assert.deepEqual([...t.kv.keys()], [`settings_session:${OWNER_SESSION}`]);
});

test('an owner logout removes the connection and all sessions', async () => {
  const t = setup(undefined, connected, sessions);
  await t.request('/logout', OWNER_SESSION);
  assert.equal(t.stored().refreshToken, undefined);
  assert.equal(t.kv.size, 0);
});

// Group C: token coordination
test('concurrent requests share one refresh', async () => {
  let calls = 0;
  const t = setup(async () => { calls += 1; return calls === 1 ? tokens('a2', 'r2') : rejected(); }, accessExpired);
  const results = await Promise.all([t.run('getAccessToken(env)'), t.run('getAccessToken(env)'), t.run("getAccessToken(env, 'a1')")]);
  assert.deepEqual(results, ['a2', 'a2', 'a2']);
  assert.equal(calls, 1);
  assert.equal(t.stored().refreshToken, 'r2');
});

for (const [label, answer] of [['succeeds', () => tokens('stale', 'staler')], ['is rejected', rejected]]) {
  test(`owner sign-in wins over an in-flight refresh that ${label}`, async () => {
    const called = gate(), release = gate();
    const t = setup(async (url, options) => {
      if (!url.endsWith('/oauth/token')) return profile();
      if (options.body.get('grant_type') === 'authorization_code') return tokens('new', 'newr');
      called.open(); await release.promise; return answer();
    }, accessExpired);
    const refresh = t.run('getAccessToken(env)');
    await called.promise;
    const signIn = t.request('/auth-callback?code=1');
    await new Promise(resolve => setImmediate(resolve));
    release.open();
    await refresh;
    assert.equal((await signIn).status, 302);
    assert.equal(t.stored().refreshToken, 'newr');
  });
}

test('logout wins over an in-flight refresh', async () => {
  const called = gate(), release = gate();
  const t = setup(async () => { called.open(); await release.promise; return tokens('a2', 'r2'); }, accessExpired, sessions);
  const refresh = t.run('getAccessToken(env)');
  await called.promise;
  const logout = t.request('/logout', OWNER_SESSION);
  await new Promise(resolve => setImmediate(resolve));
  release.open();
  await Promise.all([refresh, logout]);
  assert.equal(t.stored().refreshToken, undefined);
  assert.equal(t.stored().accessToken, undefined);
});

test('a late rejection of an old access token does not remove a newer connection', async () => {
  const t = setup(undefined, connected);
  await t.run("callTeamSnapAuth(env, 'invalidate', { accessToken: 'old' })");
  assert.equal(t.stored().refreshToken, 'r1');
});

test('tokens from KV are imported once, then removed from KV', async () => {
  const t = setup(undefined, undefined, { oauth_access_token: 'kva', oauth_refresh_token: 'kvr' });
  assert.equal(await t.run('getAccessToken(env)'), 'kva');
  assert.equal(t.stored().refreshToken, 'kvr');
  assert.equal(t.kv.size, 0);
  await t.run("callTeamSnapAuth(env, 'disconnect')");
  t.kv.set('oauth_access_token', 'stale-kv-copy');
  assert.equal(await t.run('getAccessToken(env)'), null);
});
