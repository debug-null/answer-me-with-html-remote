// am remote serve: a small self-hosted publishing service for rendered pages.
// Uploads need the publish bearer token (the admin token also works). A published page is public-by-capability: its random id
// is the link, and the admin dashboard (list, search, delete) needs the admin token in a login cookie or bearer header.
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { esc } from './svg/text.js';
import { SANDBOX, lanIPv4Addresses } from './serve.js';

export const REMOTE_DEFAULT_PORT = 8780;
export const MAX_REMOTE_PAGE_BYTES = 32 * 1024 * 1024;
const MAX_AUTH_BYTES = 4096;
const ID_LENGTH = 22;
const ID_RE = new RegExp(`^[A-Za-z0-9_-]{${ID_LENGTH}}$`);
const COOKIE = 'am_remote';

export class RemoteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RemoteError';
  }
}

const SECURITY_HEADERS = Object.freeze({
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const PAGE_HEADERS = Object.freeze({
  ...SECURITY_HEADERS,
  'Content-Security-Policy': `frame-ancestors 'none'; ${SANDBOX}`,
});

const ADMIN_HEADERS = Object.freeze({
  ...SECURITY_HEADERS,
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
});

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

const nowIso = () => new Date().toISOString();
const pageFile = (dir, id) => join(dir, `${id}.html`);
const metaFile = (dir, id) => join(dir, `${id}.json`);

function writeAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode, flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function cleanText(value, fallback, max) {
  const text = String(value ?? '').replace(/[\0-\x1f\x7f]+/g, ' ').trim();
  return (text || fallback).slice(0, max);
}

function validKind(kind) {
  return kind === 'video' ? 'video' : 'page';
}

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 160 && !/[/\\\x00-\x1f\x7f]/.test(name);
}

// File-backed storage. One .html plus one .json per page keeps writes small and atomic enough for a self-hosted service.
export class RemoteStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dir = join(dataDir, 'pages');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  list() {
    const items = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const meta = JSON.parse(readFileSync(join(this.dir, file), 'utf8'));
        if (ID_RE.test(meta?.id) && existsSync(pageFile(this.dir, meta.id))) items.push(meta);
      } catch {
        // A half-written or damaged metadata file is ignored; the dashboard should keep working.
      }
    }
    return items.sort((a, b) => String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
  }

  read(id) {
    if (!ID_RE.test(id)) return null;
    try {
      return { html: readFileSync(pageFile(this.dir, id), 'utf8'), meta: this.meta(id) };
    } catch {
      return null;
    }
  }

  meta(id) {
    if (!ID_RE.test(id)) return null;
    try {
      const meta = JSON.parse(readFileSync(metaFile(this.dir, id), 'utf8'));
      return meta?.id === id ? meta : null;
    } catch {
      return null;
    }
  }

  save({ name, title, kind, file, html }) {
    if (!validName(name)) throw new RemoteError('name must be one path-free page name of at most 160 characters');
    if (typeof html !== 'string' || !html.includes('<html')) throw new RemoteError('html must be a complete HTML document');
    if (Buffer.byteLength(html) > MAX_REMOTE_PAGE_BYTES) throw new RemoteError(`html is larger than ${MAX_REMOTE_PAGE_BYTES} bytes`);
    const previous = this.list().find((item) => item.name === name);
    const id = previous?.id ?? randomBytes(16).toString('base64url');
    const meta = {
      id,
      name,
      title: cleanText(title, name, 240),
      kind: validKind(kind),
      file: cleanText(file, `${name}.html`, 240),
      size: Buffer.byteLength(html),
      createdAt: previous?.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    };
    writeAtomic(pageFile(this.dir, id), html);
    writeAtomic(metaFile(this.dir, id), `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
  }

  remove(id) {
    if (!ID_RE.test(id)) return false;
    const existed = existsSync(pageFile(this.dir, id)) || existsSync(metaFile(this.dir, id));
    rmSync(pageFile(this.dir, id), { force: true });
    rmSync(metaFile(this.dir, id), { force: true });
    return existed;
  }
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((part) => {
    const i = part.indexOf('=');
    if (i === -1) return null;
    try {
      return [part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim())];
    } catch {
      return [part.slice(0, i).trim(), ''];
    }
  }).filter(Boolean));
}

const bearerToken = (req) => String(req.headers.authorization ?? '').match(/^Bearer\s+(.+)$/i)?.[1] ?? '';
const cookieToken = (req) => parseCookies(req.headers.cookie)[COOKIE] ?? '';
const adminBearer = (req, token) => tokenMatches(bearerToken(req), token);
const publishBearer = (req, adminToken, publishToken) => tokenMatches(bearerToken(req), publishToken) || tokenMatches(bearerToken(req), adminToken);
const adminCookie = (req, token) => tokenMatches(cookieToken(req), token);

function reply(res, status, type, body = '', headers = SECURITY_HEADERS, method = 'GET') {
  res.writeHead(status, { ...headers, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(method === 'HEAD' ? undefined : body);
}

const json = (res, status, value, method) => reply(res, status, 'application/json; charset=utf-8', `${JSON.stringify(value)}\n`, SECURITY_HEADERS, method);
const text = (res, status, body, method) => reply(res, status, 'text/plain; charset=utf-8', body, SECURITY_HEADERS, method);
const htmlReply = (res, status, body, method) => reply(res, status, 'text/html; charset=utf-8', body, ADMIN_HEADERS, method);
const notFound = (res, method) => text(res, 404, 'Not found\n', method);

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('Request body too large');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function redirect(res, location) {
  res.writeHead(303, { ...ADMIN_HEADERS, Location: location, 'Content-Length': 0 });
  res.end();
}

function pageUrl(req, id) {
  return `/p/${id}`;
}

function loginPage(error = '') {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Answer me with HTML remote</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f1e8;color:#1f2937;font-family:system-ui,sans-serif}main{width:min(92vw,420px);background:white;border:1px solid #d6d3d1;border-radius:12px;padding:28px;box-shadow:0 10px 30px #0001}h1{font-size:1.3rem;margin:0 0 .5rem}p{color:#57534e}input,button{box-sizing:border-box;width:100%;padding:.7rem;margin:.3rem 0;border-radius:8px;border:1px solid #a8a29e}button{background:#1f2937;color:white;border-color:#1f2937;cursor:pointer}.error{color:#b91c1c}</style></head><body><main><h1>Answer me with HTML remote</h1><p>Sign in with the admin token to manage published pages.</p>${error ? `<p class="error">${esc(error)}</p>` : ''}<form method="post" action="/login"><input name="token" type="password" autocomplete="current-password" placeholder="Admin token" required autofocus><button type="submit">Sign in</button></form></main></body></html>`;
}

function dashboard(items, q = '') {
  const needle = q.trim().toLowerCase();
  const shown = needle ? items.filter((item) => `${item.title} ${item.name} ${item.kind}`.toLowerCase().includes(needle)) : items;
  const rows = shown.map((item) => `<tr><td><a href="${pageUrl(null, item.id)}" target="_blank" rel="noopener">${esc(item.title)}</a><br><small>${esc(item.name)}</small></td><td>${esc(item.kind)}</td><td>${esc(item.updatedAt ?? item.createdAt ?? '')}</td><td>${Math.ceil((item.size ?? 0) / 1024)} KB</td><td><details><summary>Delete</summary><form method="post" action="/delete/${item.id}"><button type="submit">Confirm delete</button></form></details></td></tr>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Published pages</title><style>
body{margin:0;background:#f5f1e8;color:#1f2937;font-family:system-ui,sans-serif}main{max-width:1100px;margin:0 auto;padding:28px}header{display:flex;gap:1rem;align-items:end;justify-content:space-between}h1{font-size:1.5rem;margin:0}p{color:#57534e}form{margin:0}input{padding:.55rem;border:1px solid #a8a29e;border-radius:8px}button{padding:.45rem .65rem;border:1px solid #a8a29e;border-radius:7px;background:white;cursor:pointer}table{width:100%;margin-top:1rem;border-collapse:collapse;background:white;border-radius:10px;overflow:hidden;box-shadow:0 8px 24px #0001}th,td{padding:.75rem;border-bottom:1px solid #e7e5e4;text-align:left;vertical-align:top}th{font-size:.85rem;color:#57534e;background:#fafaf9}small{color:#78716c}.empty{padding:2rem;text-align:center;color:#78716c}.top{display:flex;gap:.5rem;align-items:center}</style></head><body><main><header><div><h1>Published pages</h1><p>${items.length} page${items.length === 1 ? '' : 's'} stored on this service.</p></div><form method="post" action="/logout"><button type="submit">Sign out</button></form></header><form class="top" method="get" action="/"><input name="q" value="${esc(q)}" placeholder="Search title, file or kind"><button type="submit">Search</button></form><table><thead><tr><th>Page</th><th>Kind</th><th>Updated</th><th>Size</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="5" class="empty">No published pages.</td></tr>`}</tbody></table></main></body></html>`;
}

async function apiSave(req, res, store, method) {
  let body;
  try {
    body = JSON.parse(await readBody(req, MAX_REMOTE_PAGE_BYTES + 1024 * 1024));
  } catch (e) {
    return json(res, e.status === 413 ? 413 : 400, { error: e.status === 413 ? 'Page too large' : 'Invalid JSON' }, method);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.html !== 'string') {
    return json(res, 400, { error: 'Expected a JSON object with an html string' }, method);
  }
  try {
    const file = cleanText(body.file, 'page.html', 240);
    const name = cleanText(body.name, file.replace(/\.html?$/i, ''), 160);
    const meta = store.save({ name, title: body.title, kind: body.kind, file, html: body.html });
    return json(res, 200, { id: meta.id, url: pageUrl(req, meta.id), title: meta.title, updatedAt: meta.updatedAt }, method);
  } catch (e) {
    if (!(e instanceof RemoteError)) throw e;
    return json(res, 400, { error: e.message }, method);
  }
}

async function handle(req, res, { store, token, publishToken, secureCookie = false }) {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://remote.invalid');
  const path = url.pathname;

  if (path === '/health') return json(res, 200, { ok: true }, method);

  if (path === '/login' && method === 'POST') {
    const form = new URLSearchParams(await readBody(req, MAX_AUTH_BYTES));
    if (!tokenMatches(form.get('token'), token)) return htmlReply(res, 403, loginPage('Invalid token'), method);
    res.writeHead(303, {
      ...ADMIN_HEADERS,
      Location: '/',
      'Set-Cookie': `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/${secureCookie ? '; Secure' : ''}`,
      'Content-Length': 0,
    });
    return res.end();
  }

  if (path === '/logout' && method === 'POST') {
    res.writeHead(303, {
      ...ADMIN_HEADERS,
      Location: '/',
      'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie ? '; Secure' : ''}`,
      'Content-Length': 0,
    });
    return res.end();
  }

  const deleteMatch = path.match(/^\/delete\/([A-Za-z0-9_-]{22})$/);
  if (deleteMatch && method === 'POST') {
    if (!adminCookie(req, token)) return notFound(res, method);
    store.remove(deleteMatch[1]);
    return redirect(res, '/');
  }

  if (path === '/' && (method === 'GET' || method === 'HEAD')) {
    if (!adminCookie(req, token)) return htmlReply(res, 200, loginPage(), method);
    return htmlReply(res, 200, dashboard(store.list(), url.searchParams.get('q') ?? ''), method);
  }

  if (path === '/api/auth/publish') {
    if (!publishBearer(req, token, publishToken)) return json(res, 401, { error: 'Missing or invalid bearer token' }, method);
    if (method === 'GET' || method === 'HEAD') return json(res, 200, { ok: true }, method);
    res.setHeader('Allow', 'GET, HEAD');
    return json(res, 405, { error: 'Method not allowed' }, method);
  }

  if (path === '/api/pages') {
    if (method === 'POST') {
      if (!publishBearer(req, token, publishToken)) return json(res, 401, { error: 'Missing or invalid bearer token' }, method);
      return await apiSave(req, res, store, method);
    }
    if (!adminBearer(req, token)) return json(res, 401, { error: 'Missing or invalid bearer token' }, method);
    if (method === 'GET' || method === 'HEAD') return json(res, 200, { pages: store.list() }, method);
    res.setHeader('Allow', 'GET, HEAD, POST');
    return json(res, 405, { error: 'Method not allowed' }, method);
  }

  const apiDelete = path.match(/^\/api\/pages\/([A-Za-z0-9_-]{22})$/);
  if (apiDelete) {
    if (!adminBearer(req, token)) return json(res, 401, { error: 'Missing or invalid bearer token' }, method);
    if (method !== 'DELETE') {
      res.setHeader('Allow', 'DELETE');
      return json(res, 405, { error: 'Method not allowed' }, method);
    }
    const removed = store.remove(apiDelete[1]);
    return json(res, removed ? 200 : 404, { ok: removed }, method);
  }

  const pageMatch = path.match(/^\/p\/([A-Za-z0-9_-]{22})$/);
  if (pageMatch && (method === 'GET' || method === 'HEAD')) {
    // Like am serve, a page is opened as a document but is not readable through a script fetch with a leaked link.
    const dest = req.headers['sec-fetch-dest'];
    if (dest !== undefined && dest !== 'document') return notFound(res, method);
    const page = store.read(pageMatch[1]);
    if (!page) return notFound(res, method);
    return reply(res, 200, 'text/html; charset=utf-8', page.html, PAGE_HEADERS, method);
  }

  return notFound(res, method);
}

export function remotePublicOrigin(input) {
  if (input === undefined) return undefined;
  let url;
  try {
    url = new URL(String(input));
  } catch {
    throw new RemoteError('--public-url must be an http:// or https:// origin');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new RemoteError('--public-url must be an http:// or https:// origin without a path, credentials, query or fragment');
  }
  return url.origin;
}

// Start the publishing service. host defaults to loopback; put it behind an HTTPS reverse proxy, or pass host 0.0.0.0 in a trusted network.
export async function startRemoteServer({ dataDir, token, publishToken, port = REMOTE_DEFAULT_PORT, host = '127.0.0.1', publicUrl } = {}) {
  if (!token || String(token).length < 16) throw new RemoteError('The remote service needs an admin token of at least 16 characters (AM_REMOTE_TOKEN or the admin-token file)');
  if (!dataDir) throw new RemoteError('The remote service needs a data directory');
  const publicOrigin = remotePublicOrigin(publicUrl);
  const store = new RemoteStore(dataDir);
  const effectivePublishToken = publishToken === undefined || publishToken === null || publishToken === '' ? String(token) : String(publishToken);
  if (effectivePublishToken.length < 16) throw new RemoteError('The publish token must contain at least 16 characters');
  const server = createServer((req, res) => {
    handle(req, res, { store, token: String(token), publishToken: effectivePublishToken, secureCookie: publicOrigin?.startsWith('https://') }).catch(() => notFound(res, req.method ?? 'GET'));
  });
  await new Promise((done, fail) => {
    server.once('error', (e) => fail(e.code === 'EADDRINUSE' ? new RemoteError(`Port ${port} is already in use; pick another with --port <n>`) : e));
    server.listen(port, host, done);
  });
  const actual = server.address().port;
  const lanAddresses = host === '0.0.0.0' ? lanIPv4Addresses() : [];
  if (host === '0.0.0.0' && !publicOrigin && !lanAddresses.length) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    throw new RemoteError('Listening on 0.0.0.0 needs at least one active non-loopback IPv4 interface, or use --public-url');
  }
  const shownHost = host === '0.0.0.0' ? lanAddresses[0] : host;
  const baseUrl = publicOrigin ?? `http://${shownHost}:${actual}`;
  let closed;
  const close = () => {
    closed ??= new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
    return closed;
  };
  return { port: actual, host, baseUrl, dataDir, close, server };
}
