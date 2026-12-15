// Client side of the remote publishing service. Publishing is a post-processing step: errors are reported by the CLI,
// but never turn a successful local render into a failed one.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { readPage } from './page.js';

export class PublishError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PublishError';
  }
}

export function normalizePublishUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return '';
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new PublishError('publish_url must be an http:// or https:// origin');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new PublishError('publish_url must be an http:// or https:// origin without a path, credentials, query or fragment');
  }
  return url.origin;
}

function titleFrom(html, fallback) {
  const source = readPage(html).source;
  const titled = source?.match(/^title:\s*["']?(.+?)["']?\s*$/m)?.[1] ?? source?.match(/^#\s+(.+)$/m)?.[1];
  if (titled) return titled;
  const heading = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return heading || fallback;
}

async function remoteFetch(path, origin, token, fetchImpl, timeout, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetchImpl(new URL(path, origin), {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
  } catch (e) {
    throw new PublishError(e.name === 'AbortError' ? `The remote service did not answer within ${Math.round(timeout / 1000)} seconds` : `Cannot reach the remote service: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function checkPublishToken(baseUrl, { token, fetchImpl = fetch, timeout = 15000 } = {}) {
  const origin = normalizePublishUrl(baseUrl);
  if (!origin) throw new PublishError('Remote publishing needs publish_url');
  if (!token) throw new PublishError('Remote publishing needs a publish token');
  const res = await remoteFetch('/api/auth/publish', origin, token, fetchImpl, timeout);
  if (res.status === 401) throw new PublishError('The remote service rejected the publish token');
  if (!res.ok) throw new PublishError(`The remote service answered with status ${res.status}`);
  return true;
}

// Upload one rendered HTML file. The service upserts by name, so patching the same local file updates the same remote page.
export async function publishPage(file, { baseUrl, token, name: publishName, fetchImpl = fetch, timeout = 15000 } = {}) {
  const origin = normalizePublishUrl(baseUrl);
  if (!origin) throw new PublishError('Remote publishing needs publish_url (run am remote login <origin>)');
  if (!token) throw new PublishError('Remote publishing needs a token (run am remote login <origin> or set AM_PUBLISH_TOKEN)');
  const html = readFileSync(file, 'utf8');
  const page = readPage(html);
  const name = publishName ?? basename(file).replace(/\.html?$/i, '');
  const body = {
    name,
    title: titleFrom(html, name),
    kind: page.video ? 'video' : 'page',
    file: basename(file),
    html,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  try {
    res = await fetchImpl(new URL('/api/pages', origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    throw new PublishError(e.name === 'AbortError' ? `The remote service did not answer within ${Math.round(timeout / 1000)} seconds` : `Cannot reach the remote service: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // The status below is still actionable when the body is not JSON.
  }
  if (!res.ok) throw new PublishError(`The remote service refused the page (${res.status}${data?.error ? `: ${data.error}` : ''})`);
  if (typeof data?.url !== 'string' || !data.url.startsWith('/p/')) throw new PublishError('The remote service returned an invalid response');
  return { id: data.id, url: new URL(data.url, origin).toString(), title: data.title ?? body.title, updatedAt: data.updatedAt };
}
