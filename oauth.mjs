import { timingSafeEqual } from 'node:crypto';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';

export const manifest = {
  api_version: 1,
  id: 'oauth-adapter',
  name: 'OAuth 适配器',
  version: '1.0.0',
  capabilities: ['upstream_adapter'],
};

const routes = new Set([
  'GET /v1/models',
  'POST /v1/chat/completions',
  'POST /v1/responses',
  'POST /v1/responses/compact',
  'POST /v1/messages',
  'POST /v1/embeddings',
]);

function endpoint(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected fixed HTTPS endpoint without credentials, query or fragment');
  }
  return url.href;
}

function required(value, name) {
  if (typeof value !== 'string' || !/^\S+$/.test(value)) throw new Error('Invalid ' + name);
  return value;
}

function encode(value) {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

export async function adapter(env) {
  const service = Buffer.from('Bearer ' + required(env.PLUGIN_TOKEN, 'PLUGIN_TOKEN'));
  const base = endpoint(env.UPSTREAM_BASE_URL).replace(/\/$/, '');
  const issuer = endpoint(env.OAUTH_TOKEN_URL);
  const client = required(env.OAUTH_CLIENT_ID, 'OAUTH_CLIENT_ID');
  const auth = {};
  if (env.OAUTH_CLIENT_SECRET !== undefined) {
    const secret = required(env.OAUTH_CLIENT_SECRET, 'OAUTH_CLIENT_SECRET');
    auth.authorization = 'Basic ' + Buffer.from(encode(client) + ':' + encode(secret)).toString('base64');
  }
  const file = required(env.OAUTH_REFRESH_FILE, 'OAUTH_REFRESH_FILE');
  const info = await stat(file);
  if (!info.isFile() || (info.mode & 0o077)) throw new Error('Refresh token requires a private file');
  let refreshToken = required((await readFile(file, 'utf8')).trim(), 'refresh token');
  let active;
  let pending;

  async function refresh() {
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (!auth.authorization) form.set('client_id', client);
    const response = await fetch(issuer, {
      method: 'POST', headers: auth, body: form, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error('Token endpoint rejected refresh');
    }
    const data = await response.json();
    const access = required(data.access_token, 'access_token');
    if (data.token_type?.toLowerCase() !== 'bearer' ||
        !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
      throw new Error('Expected a Bearer token with positive expires_in');
    }
    if (data.refresh_token !== undefined && data.refresh_token !== refreshToken) {
      const rotated = required(data.refresh_token, 'refresh_token');
      await writeFile(file + '.new', rotated, { flag: 'wx', mode: 0o600, flush: true });
      await rename(file + '.new', file);
      refreshToken = rotated;
    }
    // Refresh on demand after 90% of the advertised lifetime.
    active = { access, expires: Date.now() + data.expires_in * 900 };
    return active;
  }

  function credentials() {
    if (active && Date.now() < active.expires) return active;
    pending ??= refresh().finally(() => { pending = undefined; });
    return pending;
  }

  return createServer(async (req, res) => {
    const end = status => res.writeHead(status).end();
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (auth.length !== service.length || !timingSafeEqual(auth, service)) return end(401);
    if (req.method === 'GET' && req.url === '/manifest') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(manifest));
    }
    if (!routes.has(req.method + ' ' + req.url)) return end(404);
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const headers = {};
      for (const name of ['accept', 'content-type', 'anthropic-version', 'anthropic-beta']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      let body;
      if (req.method === 'POST') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 128 * 1024 * 1024) return end(413);
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await credentials();
        headers.authorization = 'Bearer ' + token.access;
        const response = await fetch(base + req.url, {
          method: req.method, headers, body, redirect: 'error', signal: controller.signal,
        });
        if (response.status === 401) {
          await response.body?.cancel();
          // A late 401 must not invalidate a token another request already refreshed.
          if (active === token) active = undefined;
          continue;
        }
        for (const name of ['content-type', 'retry-after']) {
          if (response.headers.has(name)) res.setHeader(name, response.headers.get(name));
        }
        res.writeHead(response.status);
        if (!response.body) return res.end();
        return await pipeline(response.body, res);
      }
      end(401);
    } catch (error) {
      if (res.destroyed) return;
      console.error('OAuth adapter request failed', error.code ?? error.name);
      if (res.headersSent) res.destroy();
      else end(502);
    }
  });
}

if (import.meta.main) {
  const server = await adapter(process.env);
  server.listen(8788, process.env.LISTEN_HOST ?? '127.0.0.1');
}
