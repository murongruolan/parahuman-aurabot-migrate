// 最小 S3 兼容客户端（AWS Signature V4），只依赖 node:crypto / fetch。
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, createWriteStream, openSync, readSync, closeSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { Transform } from 'node:stream';

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const enc = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

function endpointInfo(cfg) {
  const u = new URL(cfg.endpoint);
  const host = u.host;
  const pathStyle = cfg.pathStyle !== false;
  const hostHeader = pathStyle ? host : `${cfg.bucket}.${host}`;
  const origin = `${u.protocol}//${hostHeader}`;
  return { host, hostHeader, origin, pathStyle, basePath: u.pathname.replace(/\/+$/, '') };
}

function signingKey(secret, date, region, service) {
  const kDate = hmac('AWS4' + secret, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function canonicalUri(cfg, key) {
  const info = endpointInfo(cfg);
  const path = key.split('/').map(enc).join('/');
  const p = info.pathStyle ? `/${cfg.bucket}/${path}` : `/${path}`;
  return info.basePath + p;
}

function queryString(pairs) {
  return pairs.map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&');
}

async function signedFetch(cfg, method, key, queryPairs = [], body = Buffer.alloc(0), contentType = '', opts = {}) {
  const info = endpointInfo(cfg);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = opts.payloadHash || sha256Hex(body);
  const headers = {
    host: info.hostHeader,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headers['content-type'] = contentType;
  if (opts.contentLength !== undefined) headers['content-length'] = String(opts.contentLength);
  const signedNames = Object.keys(headers).sort();
  const canonicalHeaders = signedNames.map((k) => `${k}:${String(headers[k]).trim()}\n`).join('');
  const signedHeaders = signedNames.join(';');
  const canonicalRequest = [method, canonicalUri(cfg, key), queryString(queryPairs), canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${cfg.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(cfg.secretKey, date, cfg.region, 's3'), stringToSign).toString('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const qs = queryPairs.length ? '?' + queryString(queryPairs) : '';
  const url = info.origin + canonicalUri(cfg, key) + qs;
  const req = { method, headers };
  if (method !== 'GET' && method !== 'DELETE') {
    req.body = opts.stream || body;
    if (opts.stream) req.duplex = 'half';
  }
  const res = await fetch(url, req);
  if (!res.ok) throw new Error(`S3 ${method} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return res;
}

function fileSha256(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(1 << 20);
  try {
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

export function s3Config(settings) {
  return {
    endpoint: String(settings.s3Endpoint || '').trim(),
    region: String(settings.s3Region || 'us-east-1').trim() || 'us-east-1',
    bucket: String(settings.s3Bucket || '').trim(),
    prefix: String(settings.s3Prefix || 'aurabot-backups/').trim(),
    accessKey: String(settings.s3AccessKey || '').trim(),
    secretKey: String(settings.s3SecretKey || '').trim(),
    pathStyle: settings.s3PathStyle !== false,
  };
}

export function s3Ready(settings) {
  const c = s3Config(settings);
  return Boolean(settings.s3Enabled && c.endpoint && c.bucket && c.accessKey && c.secretKey);
}

export async function s3Put(settings, key, body, contentType = 'application/zip') {
  const c = s3Config(settings);
  await signedFetch(c, 'PUT', c.prefix + key, [], body, contentType);
  return c.prefix + key;
}

/** 流式上传大文件（备份 zip），避免把整包读进内存。 */
export async function s3PutFile(settings, key, filePath, contentType = 'application/zip', onProgress) {
  const c = s3Config(settings);
  const size = statSync(filePath).size;
  const payloadHash = fileSha256(filePath);
  let sent = 0;
  try { onProgress?.(0, size); } catch {}
  const counter = new Transform({
    transform(chunk, enc, cb) {
      sent += chunk.length;
      try { onProgress?.(sent, size); } catch {}
      cb(null, chunk);
    },
  });
  await signedFetch(c, 'PUT', c.prefix + key, [], Buffer.alloc(0), contentType, {
    payloadHash, contentLength: size, stream: createReadStream(filePath).pipe(counter),
  });
  try { onProgress?.(size, size); } catch {}
  return c.prefix + key;
}

export async function s3Get(settings, key) {
  const c = s3Config(settings);
  const res = await signedFetch(c, 'GET', key);
  return Buffer.from(await res.arrayBuffer());
}

/** 流式下载到文件（用于大备份恢复），onProgress(sentBytes,totalBytes)。 */
export async function s3GetFile(settings, key, filePath, onProgress) {
  const c = s3Config(settings);
  const res = await signedFetch(c, 'GET', key);
  const total = Number(res.headers.get('content-length') || 0) || 0;
  const out = createWriteStream(filePath);
  let sent = 0;
  try {
    try { onProgress?.(0, total); } catch {}
    if (!res.body) throw new Error('S3 响应没有 body');
    for await (const chunk of res.body) {
      if (!out.write(chunk)) await once(out, 'drain');
      sent += chunk.length;
      try { onProgress?.(sent, total); } catch {}
    }
    out.end();
    await once(out, 'finish');
  } catch (error) {
    out.destroy();
    throw error;
  }
  return { bytes: sent, total };
}

export async function s3List(settings, max = 1000) {
  const c = s3Config(settings);
  const res = await signedFetch(c, 'GET', '', [['list-type', '2'], ['prefix', c.prefix], ['max-keys', String(max)]]);
  const xml = await res.text();
  const items = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = (m[1].match(/<Key>([\s\S]*?)<\/Key>/) || [])[1] || '';
    const last = (m[1].match(/<LastModified>([\s\S]*?)<\/LastModified>/) || [])[1] || '';
    const size = Number((m[1].match(/<Size>([\s\S]*?)<\/Size>/) || [])[1] || 0) || 0;
    if (key) items.push({ key, at: last, bytes: size });
  }
  return items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

export async function s3Delete(settings, key) {
  const c = s3Config(settings);
  await signedFetch(c, 'DELETE', key);
}

export async function pruneRemote(settings, keep) {
  const c = s3Config(settings);
  const list = await s3List(settings);
  const n = Math.max(1, Number(keep) || 1);
  let removed = 0;
  for (const item of list.slice(n)) {
    const fullKey = item.key.startsWith(c.prefix) ? item.key : c.prefix + item.key;
    await s3Delete(settings, fullKey);
    removed++;
  }
  return { total: list.length, removed };
}