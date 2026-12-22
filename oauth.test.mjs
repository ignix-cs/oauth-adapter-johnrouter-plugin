import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { adapter, manifest } from './oauth.mjs';

const headers = { authorization: 'Bearer internal' };
const base = 'https://api.example.test/base';
const issuer = 'https://issuer.example.test/token';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, provider) {
  const dir = await mkdtemp(tmpdir() + '/oauth-adapter-');
  t.after(() => rm(dir, {force:true, recursive:true}));
  const file = dir + '/refresh';
  await writeFile(file, 'initial', {mode:0o600});
  const conf = {
    PLUGIN_TOKEN:'internal', UPSTREAM_BASE_URL:base, OAUTH_TOKEN_URL:issuer,
    OAUTH_CLIENT_ID:'client', OAUTH_REFRESH_FILE:file,
  };
  const local = await listen(t, createServer(provider));
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.ok(url === issuer || url.startsWith(base + '/v1/'));
    return request(local + new URL(url).pathname, options);
  });
  const service = await listen(t, await adapter(conf));
  return { conf, call: (path, options) => request(service + path, {headers, ...options}) };
}

test('manifest and fixed targets require service credentials', async t => {
  const {conf, call} = await fixture(t, () => assert.fail('No upstream traffic expected'));
  assert.equal((await call('/manifest', {headers:{}})).status, 401);
  assert.deepEqual(await (await call('/manifest')).json(), manifest);
  assert.equal((await call('/v1/models?key=hidden')).status, 404);
  assert.equal((await call('//example.test/other')).status, 404);
  await assert.rejects(adapter({...conf, UPSTREAM_BASE_URL:'http://example.test'}), /HTTPS/);
  await assert.rejects(adapter({...conf, OAUTH_TOKEN_URL:'https://user@example.test/token'}), /HTTPS/);
});

test('one refresh per generation, persisted rotation, a single 401 replay and credential isolation', async t => {
  let refresh = 0;
  let requests = 0;
  const {conf, call} = await fixture(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/token') {
      const form = new URLSearchParams(body);
      assert.equal(form.get('refresh_token'), refresh ? 'rotated' : 'initial');
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('client_id'), 'client');
      assert.equal(req.headers.authorization, undefined);
      refresh++;
      return res.end(JSON.stringify({
        access_token:'access' + refresh, refresh_token:'rotated', expires_in:30, token_type:'Bearer',
      }));
    }
    assert.equal(req.url, '/base/v1/chat/completions');
    assert.equal(body, '{"model":"test"}');
    assert.equal(req.headers['x-api-key'], undefined);
    assert.equal(req.headers.cookie, undefined);
    requests++;
    if (req.headers.authorization === 'Bearer access1') return res.writeHead(401).end('private');
    assert.equal(req.headers.authorization, 'Bearer access2');
    res.writeHead(200, {'set-cookie':'secret'}).end('done');
  });
  const send = () => call('/v1/chat/completions', {
    method:'POST', headers:{...headers, cookie:'private', 'x-api-key':'private'}, body:'{"model":"test"}',
  });
  const responses = await Promise.all(Array.from({length:8}, send));
  for (const response of responses) {
    assert.equal(response.headers.has('set-cookie'), false);
    assert.equal(await response.text(), 'done');
  }
  assert.equal(refresh, 2);
  assert.equal(requests, 16);
  assert.equal(await readFile(conf.OAUTH_REFRESH_FILE, 'utf8'), 'rotated');
  assert.equal((await stat(conf.OAUTH_REFRESH_FILE)).mode & 0o777, 0o600);
});

test('forwards SSE chunks as they arrive', { timeout:3000 }, async t => {
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  const {call} = await fixture(t, async (req, res) => {
    if (req.url === '/token') {
      return res.end(JSON.stringify({access_token:'a', expires_in:30, token_type:'Bearer'}));
    }
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.write('data: first\n\n');
    await gate.promise;
    res.end('data: [DONE]\n\n');
  });
  const result = await call('/v1/responses',{method:'POST', body:'{}'});
  assert.equal(result.headers.get('content-type'), 'text/event-stream');
  const reader = result.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
  gate.resolve();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: [DONE]\n\n');
});

test('refresh failure is explicit and 401 replay stops after two attempts', async t => {
  let refresh = 0;
  const {call} = await fixture(t, (req, res) => {
    if (req.url !== '/token') return res.writeHead(401).end('private');
    if (++refresh === 1) return res.writeHead(400).end('private');
    res.end(JSON.stringify({access_token:'a', expires_in:30, token_type:'Bearer'}));
  });
  const failure = await call('/v1/models');
  assert.equal(failure.status, 502);
  assert.equal(await failure.text(), '');
  const denied = await call('/v1/models');
  assert.equal(denied.status, 401);
  assert.equal(await denied.text(), '');
  assert.equal(refresh, 3);
});

test('a failed rotation never forwards the request or overwrites the old file', async t => {
  const {conf, call} = await fixture(t, (req, res) => {
    assert.equal(req.url, '/token');
    res.end(JSON.stringify({access_token:'a', refresh_token:'b', expires_in:30, token_type:'Bearer'}));
  });
  await writeFile(conf.OAUTH_REFRESH_FILE + '.new', 'unresolved', {mode:0o600});
  assert.equal((await call('/v1/models')).status, 502);
  assert.equal(await readFile(conf.OAUTH_REFRESH_FILE, 'utf8'), 'initial');
  assert.equal(await readFile(conf.OAUTH_REFRESH_FILE + '.new', 'utf8'), 'unresolved');
});
