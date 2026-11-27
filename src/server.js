import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { openStore } from './store.js';
import { create, edit, publish, decide, find, publicOrder, fail } from './domain.js';
import { rpc } from './mcp.js';

const prod = process.env.NODE_ENV === 'production';
const password = process.env.ADMIN_PASSWORD || 'scopelock-demo';
const mcpKey = process.env.MCP_TOKEN || 'local-demo-connector';
const secret = process.env.SESSION_SECRET || 'local-demo-session-key';

if (
  prod &&
  (!process.env.ADMIN_PASSWORD ||
    !process.env.MCP_TOKEN ||
    !process.env.SESSION_SECRET ||
    mcpKey.length < 32 ||
    secret.length < 32 ||
    password.length < 12)
) {
  throw new Error(
    'Production requires strong ADMIN_PASSWORD (12+), MCP_TOKEN and SESSION_SECRET (32+)'
  );
}

const equal = (a, b) => {
  const x = Buffer.from(a || '');
  const y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
};

const sign = (value) => createHmac('sha256', secret).update(value).digest('hex');

const isLoggedIn = (req) => {
  const cookieHeader = req.headers.cookie || '';
  const value = cookieHeader.match(/(?:^|;\s*)sl_session=([^;]+)/)?.[1] || '';
  const [expiry, sig] = value.split('.');
  return Number(expiry) > Date.now() && equal(sig, sign(expiry));
};

const sessionCookie = (value, maxAge) =>
  `sl_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${prod ? '; Secure' : ''}`;

const store = await openStore();

const buckets = new Map();
function rateLimit(key, max, windowMs = 60_000) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.until < now) {
    bucket = { count: 0, until: now + windowMs };
  }
  bucket.count += 1;
  buckets.set(key, bucket);

  if (buckets.size > 2000) {
    for (const [k, v] of buckets) {
      if (v.until < now) buckets.delete(k);
    }
  }

  if (bucket.count > max) {
    fail('Too many requests. Try again shortly.', 429);
  }
}

const baseUrl = (req) =>
  process.env.PUBLIC_URL?.replace(/\/$/, '') || `${prod ? 'https' : 'http'}://${req.headers.host}`;

const sendJson = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};

async function readJsonBody(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    fail('JSON required', 415);
  }
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) fail('Request too large', 413);
  }
  try {
    return JSON.parse(raw);
  } catch {
    fail('Invalid JSON');
  }
}

const ASSETS = {
  '/': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
};

const MIME_TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);

  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    const method = req.method;
    const ip = req.socket.remoteAddress;
    const origin = req.headers.origin;

    if (origin && origin !== baseUrl(req)) {
      fail('Origin not allowed', 403);
    }

    if (path === '/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true });
    }

    if (path.startsWith('/mcp/')) {
      if (!equal(path.slice(5), mcpKey)) fail('Connector not found', 404);
      rateLimit(`mcp:${ip}`, 180);
      if (method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' });
        return res.end();
      }
      const result = await rpc(await readJsonBody(req), store, baseUrl(req));
      if (!result) {
        res.writeHead(202);
        return res.end();
      }
      return sendJson(res, 200, result);
    }

    if (path === '/api/login' && method === 'POST') {
      rateLimit(`login:${ip}`, 15);
      const input = await readJsonBody(req);
      if (typeof input.password !== 'string' || !equal(input.password, password)) {
        fail('Incorrect password', 401);
      }
      const expiry = String(Date.now() + 86_400_000);
      res.setHeader('Set-Cookie', sessionCookie(`${expiry}.${sign(expiry)}`, 86_400));
      return sendJson(res, 200, { ok: true });
    }

    if (path === '/api/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', sessionCookie('', 0));
      return sendJson(res, 200, { ok: true });
    }

    const shareMatch = path.match(/^\/api\/share\/([a-f0-9]{48})$/);
    if (shareMatch) {
      rateLimit(`share:${ip}`, 120);
      const shareToken = shareMatch[1];

      if (method === 'GET') {
        const order = (await store.read()).orders.find((x) => x.shareToken === shareToken);
        if (!order) fail('Approval link not found', 404);
        return sendJson(res, 200, publicOrder(order));
      }

      if (method === 'POST') {
        const input = await readJsonBody(req);
        const decided = await store.mutate((s) => decide(s, shareToken, input));
        return sendJson(res, 200, publicOrder(decided));
      }
    }

    if (path.startsWith('/api/')) {
      if (!isLoggedIn(req)) fail('Sign in required', 401);
      if (!['GET', 'HEAD'].includes(method) && req.headers['x-scopelock'] !== '1') {
        fail('Invalid request', 403);
      }

      if (path === '/api/workspace' && method === 'GET') {
        const workspace = await store.read();
        return sendJson(res, 200, {
          ...workspace,
          mcpUrl: `${baseUrl(req)}/mcp/${mcpKey}`,
        });
      }

      if (path === '/api/orders' && method === 'POST') {
        const input = await readJsonBody(req);
        return sendJson(res, 201, await store.mutate((s) => create(s, input)));
      }

      const orderMatch = path.match(/^\/api\/orders\/([a-f0-9-]+)(\/publish)?$/);
      if (orderMatch) {
        const [, orderId, isPublish] = orderMatch;

        if (isPublish && method === 'POST') {
          const input = await readJsonBody(req);
          return sendJson(res, 200, await store.mutate((s) => publish(s, orderId, input.version)));
        }

        if (!isPublish && method === 'PUT') {
          const input = await readJsonBody(req);
          return sendJson(res, 200, await store.mutate((s) => edit(s, orderId, input)));
        }

        if (!isPublish && method === 'GET') {
          return sendJson(res, 200, find(await store.read(), orderId));
        }
      }

      fail('Not found', 404);
    }

    if (method === 'GET' && (ASSETS[path] || /^\/review\/[a-f0-9]{48}$/.test(path))) {
      const file = ASSETS[path] || 'index.html';
      const ext = file.split('.').at(-1);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] });
      return res.end(await readFile(new URL(`../public/${file}`, import.meta.url)));
    }

    fail('Not found', 404);
  } catch (err) {
    if (!err.status) console.error(err.message);
    if (!res.headersSent) {
      sendJson(res, err.status || 500, {
        error: err.status ? err.message : 'Unexpected error. Please retry.',
      });
    } else {
      res.end();
    }
  }
});

const port = Number(process.env.PORT || 3000);
server.listen(port, '0.0.0.0', () => {
  console.log(`ScopeLock running on port ${server.address().port}`);
});

const shutdown = () => {
  server.close(() => {
    store.close();
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
