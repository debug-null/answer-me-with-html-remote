import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { startRemoteServer, RemoteStore, remotePublicOrigin, RemoteError } from '../src/remote-server.js';
import { publishPage, normalizePublishUrl } from '../src/publish.js';
import { renderDoc } from '../src/render.js';
import { main } from '../src/cli.js';

const TOKEN = 'test-admin-token-123456';
const PAGE = '<!doctype html><html><head><title>Remote Test</title></head><body><h1>Remote Test</h1></body></html>';

let dir;
let srv;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'am-remote-test-'));
  srv = await startRemoteServer({ dataDir: join(dir, 'data'), token: TOKEN, port: 0 });
});
afterEach(async () => {
  if (srv) await srv.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path, options = {}) {
  return fetch(new URL(path, srv.baseUrl), options);
}

async function upload(html = PAGE, name = 'remote-test') {
  const res = await api('/api/pages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ name, title: 'Remote Test', kind: 'page', file: `${name}.html`, html }),
  });
  if (res.status !== 200) assert.fail(await res.text());
  return res.json();
}

test('remote service: upload, public view, list and delete with the admin token', async () => {
  const missing = await api('/api/pages');
  assert.equal(missing.status, 401);

  const saved = await upload();
  assert.match(saved.id, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(saved.url, `/p/${saved.id}`);

  const page = await api(saved.url);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), PAGE);
  assert.match(page.headers.get('content-security-policy') ?? '', /sandbox allow-scripts/);
  assert.doesNotMatch(page.headers.get('content-security-policy') ?? '', /allow-same-origin/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');

  const scripted = await api(saved.url, { headers: { 'sec-fetch-dest': 'script' } });
  assert.equal(scripted.status, 404);

  const invalid = await api('/api/pages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: 'null',
  });
  assert.equal(invalid.status, 400);

  const list = await api('/api/pages', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(list.status, 200);
  const body = await list.json();
  assert.equal(body.pages.length, 1);
  assert.equal(body.pages[0].title, 'Remote Test');
  assert.equal(body.pages[0].kind, 'page');

  const removed = await api(`/api/pages/${saved.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(removed.status, 200);
  assert.equal((await api(saved.url)).status, 404);
});

test('remote service: a publish token can upload but cannot list or delete', async () => {
  await srv.close();
  srv = await startRemoteServer({ dataDir: join(dir, 'data-separated'), token: TOKEN, publishToken: 'publish-only-token', port: 0 });
  const uploaded = await api('/api/pages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer publish-only-token' },
    body: JSON.stringify({ name: 'publish-token-test', title: 'Publish Token', file: 'publish-token-test.html', html: PAGE }),
  });
  assert.equal(uploaded.status, 200);
  const { id } = await uploaded.json();
  assert.equal((await api('/api/auth/publish', { headers: { authorization: 'Bearer publish-only-token' } })).status, 200);
  assert.equal((await api('/api/pages', { headers: { authorization: 'Bearer publish-only-token' } })).status, 401);
  assert.equal((await api(`/api/pages/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer publish-only-token' } })).status, 401);
  assert.equal((await api(`/p/${id}`)).status, 200);
});

test('remote store: saving the same name updates the same remote page', async () => {
  const store = new RemoteStore(join(dir, 'store'));
  const first = store.save({ name: 'same', title: 'One', kind: 'page', file: 'same.html', html: PAGE });
  const nextHtml = PAGE.replace('Remote Test', 'Updated Test');
  const second = store.save({ name: 'same', title: 'Two', kind: 'page', file: 'same.html', html: nextHtml });
  assert.equal(second.id, first.id);
  assert.equal(store.list().length, 1);
  assert.equal(store.read(first.id).html, nextHtml);
  assert.equal(store.read(first.id).meta.createdAt, first.createdAt);
});

test('remote service: dashboard login, search and delete use the cookie', async () => {
  const saved = await upload(PAGE, 'dashboard-test');
  const signedOut = await api('/');
  assert.equal(signedOut.status, 200);
  assert.match(await signedOut.text(), /Sign in with the admin token/);
  assert.doesNotMatch(await api('/').then((r) => r.text()), /Remote Test<\/a>/);

  const wrong = await api('/login', { method: 'POST', body: new URLSearchParams({ token: 'wrong' }) });
  assert.equal(wrong.status, 403);
  const login = await api('/login', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ token: TOKEN }) });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith('am_remote='));

  const dashboard = await api('/?q=dashboard', { headers: { cookie } });
  assert.equal(dashboard.status, 200);
  const html = await dashboard.text();
  assert.match(html, /Remote Test<\/a>/);
  assert.match(html, /dashboard-test/);
  assert.match(html, /Confirm delete/);

  const denied = await api(`/delete/${saved.id}`, { method: 'POST', redirect: 'manual' });
  assert.equal(denied.status, 404);
  const deleted = await api(`/delete/${saved.id}`, { method: 'POST', redirect: 'manual', headers: { cookie } });
  assert.equal(deleted.status, 303);
  assert.equal((await api(saved.url)).status, 404);
});

test('publishPage: uploads a rendered page and returns an absolute remote link', async () => {
  assert.equal(normalizePublishUrl('http://example.com/'), 'http://example.com');
  assert.throws(() => normalizePublishUrl('https://example.com/path'), /without a path/);
  assert.throws(() => remotePublicOrigin('ftp://example.com'), RemoteError);

  const rendered = renderDoc('---\ntitle: Publish Client\n---\n## A\nHello.\n', { theme: 'blueprint', mode: 'light', style: 'off' }).html;
  const file = join(dir, 'publish-client.html');
  writeFileSync(file, rendered);
  const published = await publishPage(file, { baseUrl: `${srv.baseUrl}/`, token: TOKEN });
  assert.match(published.url, new RegExp(`^${srv.baseUrl.replace(/[/.:]/g, '\\$&')}/p/`));
  assert.equal(published.title, 'Publish Client');
  const res = await fetch(published.url);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Publish Client/);
});

function sink() {
  let text = '';
  const stream = new Writable({ write(chunk, _enc, cb) { text += chunk; cb(); } });
  return { stream, get text() { return text; } };
}

async function runCli(args, { stdin = '', env = {}, publishPage: publishSeam } = {}) {
  const out = sink();
  const err = sink();
  const code = await main(args, {
    stdout: out.stream, stderr: err.stream, stdin: Readable.from([stdin]),
    env: { AM_NO_OPEN: '1', AM_NO_UPDATE_CHECK: '1', AM_HOME: join(dir, 'home'), ...env },
    cwd: dir,
    publishPage: publishSeam,
  });
  return { code, out: out.text, err: err.text };
}

test('cli: render publishes by default once publish_url is configured; --no-publish skips it', async () => {
  const home = join(dir, 'home');
  const config = { publish_url: srv.baseUrl, publish_token: TOKEN };
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));

  const draft = '---\ntitle: Auto Publish\n---\n## A\nHello.\n';
  const rendered = await runCli(['render', '-'], { stdin: draft });
  assert.equal(rendered.code, 0, rendered.err);
  const link = rendered.out.match(/^ {2}remote: (http:\/\/\S+)$/m)?.[1];
  assert.ok(link, rendered.out);
  assert.equal((await fetch(link)).status, 200);

  const skipped = await runCli(['render', '-', '--no-publish'], { stdin: draft });
  assert.equal(skipped.code, 0, skipped.err);
  assert.doesNotMatch(skipped.out, /remote: /);
  const list = await api('/api/pages', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal((await list.json()).pages.length, 1);
});

test('cli: publish failure is a warning and does not fail the render', async () => {
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ publish_url: srv.baseUrl, publish_token: 'wrong-token' }));
  const rendered = await runCli(['render', '-'], { stdin: '---\ntitle: Failed Publish\n---\n## A\nHello.\n' });
  assert.equal(rendered.code, 0, rendered.err);
  assert.match(rendered.out, /! Remote publish failed: The remote service refused the page \(401/);
  assert.match(rendered.out, /^✓ .+\.html$/m);
});

test('cli: --replace publishes under the replaced page name', async () => {
  const calls = [];
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({ publish_url: srv.baseUrl, publish_token: TOKEN }));
  const seam = async (_file, options) => {
    calls.push(options.name);
    return { url: `${srv.baseUrl}/p/fake`, title: 'x' };
  };
  const draft = '---\ntitle: Replace Publish\n---\n## A\nHello.\n';
  const first = await runCli(['render', '-'], { stdin: draft, publishPage: seam });
  assert.equal(first.code, 0, first.err);
  const page = first.out.match(/^✓ (.+\.html)$/m)[1];
  const second = await runCli(['render', '-', '--replace', page], { stdin: draft, publishPage: seam });
  assert.equal(second.code, 0, second.err);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], calls[0]);
});

test('cli: am publish uploads an existing page and reports configuration problems', async () => {
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const file = join(dir, 'manual.html');
  writeFileSync(file, PAGE);

  const unconfigured = await runCli(['publish', file]);
  assert.equal(unconfigured.code, 2);
  assert.match(unconfigured.err, /am remote login/);

  writeFileSync(join(home, 'config.json'), JSON.stringify({ publish_url: srv.baseUrl, publish_token: TOKEN }));
  const published = await runCli(['publish', file]);
  assert.equal(published.code, 0, published.err);
  const link = published.out.match(/^✓ (http:\/\/\S+)$/m)?.[1];
  assert.ok(link, published.out);
  assert.equal((await fetch(link)).status, 200);
});

test('cli: am remote login validates the token, stores it secretly and enables publishing', async () => {
  const login = await runCli(['remote', 'login', srv.baseUrl], { stdin: `${TOKEN}\n` });
  assert.equal(login.code, 0, login.err);
  assert.match(login.out, new RegExp(`Remote publishing configured for ${srv.baseUrl.replace(/[/.:]/g, '\\$&')}`));
  assert.doesNotMatch(`${login.out}${login.err}`, new RegExp(TOKEN));

  const url = await runCli(['config', 'get', 'publish_url']);
  assert.equal(url.out.trim(), srv.baseUrl);
  const token = await runCli(['config', 'get', 'publish_token']);
  assert.equal(token.out.trim(), '(set)');

  const rendered = await runCli(['render', '-'], { stdin: '---\ntitle: Login Publish\n---\n## A\nHello.\n' });
  assert.equal(rendered.code, 0, rendered.err);
  assert.match(rendered.out, /^ {2}remote: http:\/\//m);
});

test('cli: am remote login rejects a wrong token without saving it', async () => {
  const login = await runCli(['remote', 'login', srv.baseUrl], { stdin: 'wrong-token-123456\n' });
  assert.equal(login.code, 1);
  assert.match(login.err, /rejected the publish token/);
  const url = await runCli(['config', 'get', 'publish_url']);
  assert.equal(url.out.trim(), '');
});

test('cli: config never prints the publish token', async () => {
  const set = await runCli(['config', 'set', 'publish_token', TOKEN]);
  assert.equal(set.code, 0, set.err);
  assert.match(set.out, /publish_token = \(set\)/);
  assert.doesNotMatch(set.out, new RegExp(TOKEN));

  const get = await runCli(['config', 'get', 'publish_token']);
  assert.equal(get.out.trim(), '(set)');
  const list = await runCli(['config']);
  assert.match(list.out, /publish_token\s+\(set\)/);
  assert.doesNotMatch(list.out, new RegExp(TOKEN));
});
