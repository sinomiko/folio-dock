import { formats, imageTypes } from './formats.js';
import { HttpError } from './http-error.js';

const origin = 'https://claude.ai';
const assetTypes = new Set([
  ...Object.values(imageTypes), 'text/css', 'font/woff', 'font/woff2', 'font/ttf', 'font/otf',
  'application/font-woff',
]);
const metadataLimit = 1024 * 1024;
const maxAssets = 38;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

function publicSource(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, '请输入有效的 Claude Artifact 链接。');
  }
  if (url.origin !== origin || url.username || url.password || !/^\/artifact\/[a-zA-Z0-9_-]{1,160}\/?$/.test(url.pathname)) {
    throw new HttpError(400, '请输入 https://claude.ai/artifact/ 开头的链接。');
  }
  return new URL(url.pathname.replace(/\/$/, ''), origin);
}

async function getPublic(fetchSource, url, signal, headers = {}) {
  let response;
  try {
    response = await fetchSource(url, {
      redirect: 'manual',
      signal,
      headers: { 'User-Agent': 'FolioDock/1.0', ...headers },
    });
  } catch {
    throw new HttpError(502, '无法连接 Claude，请稍后重试。');
  }
  if (response.status === 200 && response.body) return response;
  await response.body?.cancel().catch(() => {});
  if (response.headers.get('CF-Mitigated') === 'challenge') {
    throw new HttpError(403, 'Claude 限制了自动读取。公开文档可以试用本机 MCP 转载，其他文档可在 Claude 导出后上传。');
  }
  if (response.status >= 300 && response.status < 500 && response.status !== 429) {
    throw new HttpError(403, 'Claude 未提供可读取的公开文档。需要登录的文档可从 Claude 导出后上传。');
  }
  throw new HttpError(502, 'Claude 暂时未能返回文档，请稍后重试。');
}

async function smallText(response) {
  const chunks = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > metadataLimit) throw new HttpError(502, 'Claude 返回的文档信息过大。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return new Blob(chunks).text();
}

function assetPath(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  const segments = value.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || /[\\\u0000-\u001f\u007f]/.test(segment))) {
    return null;
  }
  return segments.map(segment => encodeURIComponent(segment.toWellFormed())).join('/');
}

function captureAssets(value, base) {
  const assets = new Map();
  for (const file of Array.isArray(value) ? value : []) {
    const type = typeof file?.contentType === 'string' ? file.contentType.split(';', 1)[0].trim().toLowerCase() : '';
    if (!assetTypes.has(type)) continue;
    const path = assetPath(file.path);
    if (path) assets.set(path, { url: new URL(path, base), type });
  }
  if (assets.size > maxAssets) throw new HttpError(413, '此 Artifact 的图片或样式文件过多，请从 Claude 导出后上传。');
  return [...assets.values()];
}

function encodeBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  const chunkSize = 16_384;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function* base64Lines(body) {
  const reader = body.getReader();
  let tail = new Uint8Array(0);
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const bytes = new Uint8Array(tail.length + value.length);
      bytes.set(tail);
      bytes.set(value, tail.length);
      const end = bytes.length - bytes.length % 57;
      if (end) yield encoder.encode(encodeBase64(bytes.subarray(0, end)).replace(/.{76}/g, '$&\r\n'));
      tail = bytes.slice(end);
    }
    if (tail.length) yield encoder.encode(encodeBase64(tail) + '\r\n');
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* archive(boundary, source, parts, signal, fetchSource) {
  yield encoder.encode('MIME-Version: 1.0\r\nSnapshot-Content-Location: ' + source.href +
    '\r\nContent-Type: multipart/related; type="text/html"; boundary="' + boundary + '"\r\n\r\n');
  for (const part of parts) {
    const response = await getPublic(fetchSource, part.url, signal);
    const contentType = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    if (contentType !== part.type) {
      await response.body.cancel().catch(() => {});
      throw new HttpError(502, 'Claude 返回的文件格式与文档信息不符。');
    }
    if (Number(response.headers.get('Content-Length')) > formats.mhtml.max) {
      await response.body.cancel().catch(() => {});
      throw new HttpError(413, '网页快照超出 50 MB 限制。');
    }
    try {
      yield encoder.encode('--' + boundary + '\r\nContent-Type: ' + part.type +
        (part.type.startsWith('text/') ? '; charset=utf-8' : '') + '\r\nContent-Transfer-Encoding: base64\r\n' +
        'Content-Location: ' + part.url.href + '\r\n\r\n');
      yield* base64Lines(response.body);
    } finally {
      await response.body.cancel().catch(() => {});
    }
    yield encoder.encode('\r\n');
  }
  yield encoder.encode('--' + boundary + '--\r\n');
}

export async function prepareClaudeArtifact(value, requestSignal, fetchSource = fetch) {
  const source = publicSource(value);
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(90_000)]);
  const response = await getPublic(fetchSource, source, signal);
  const html = await smallText(response);
  const tag = html.match(/<html\s[^>]*>/i)?.[0] ?? '';
  const id = tag.match(/\bdata-frame-uuid="([^"]+)"/)?.[1];
  if (!uuid.test(id ?? '') || /\bdata-(?:frame-withheld|invite-hold)(?:[\s=>])/.test(tag)) {
    throw new HttpError(403, 'Claude 未提供可读取的公开文档。需要登录的文档可从 Claude 导出后上传。');
  }
  const metadata = await getPublic(fetchSource, new URL('/api/frame/' + id + '?via=user_open&bk=initial&actor=id&vt=1&rw=1&signed_out_doc=1', origin), signal, {
    Accept: 'application/json',
    'X-Frame-CP': 'go',
    'X-Frame-Platform': 'web',
    'X-Frame-Surface': 'standalone',
    'X-Frame-Thumb-Session': '1',
    'X-Frame-Session-Id': crypto.randomUUID(),
  });
  let info;
  try {
    info = JSON.parse(await smallText(metadata));
  } catch {
    throw new HttpError(502, 'Claude 返回的文档信息无法读取。');
  }
  if (info?.kind !== 'public') throw new HttpError(403, '此 Claude Artifact 需要授权，请从 Claude 导出后上传。');
  if (typeof info.ver !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(info.ver)) {
    throw new HttpError(502, 'Claude 暂未提供可归档的页面版本。');
  }
  const base = new URL('https://' + id + '.frame.claudeusercontent.com/_f/' + info.ver + '/');
  const parts = [{ url: base, type: 'text/html' }, ...captureAssets(info.files, base)];
  const boundary = 'folio-artifact-' + crypto.randomUUID();
  const title = typeof info.title === 'string' ? info.title : '';
  const filename = (title.normalize('NFC').replace(/[\\/\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 170) ||
    'Claude Artifact') + '.mhtml';
  return { filename, sourceUrl: source.href, stream: ReadableStream.from(archive(boundary, source, parts, signal, fetchSource)) };
}
