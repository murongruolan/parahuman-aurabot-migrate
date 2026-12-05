// 模块单元测试：zip 往返 / 备份构建 / S3 请求构造
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createZip, readZip, listZipEntries, extractZipEntryToFile, writeZipFile } from '../lib/zip.mjs';
import { sessionDirName } from '../lib/paths.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-migrate-test-'));
let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass++; console.log('PASS', name, detail); } else { fail++; console.log('FAIL', name, detail); } };

// 1) ZIP 往返
{
  const z = createZip([
    { name: 'a.txt', data: Buffer.from('hello') },
    { name: 'dir/b.bin', data: Buffer.from([0, 1, 2, 255]) },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ]);
  const m = readZip(z);
  ok('zip roundtrip', m.get('a.txt').toString() === 'hello' && m.get('dir/b.bin').length === 4 && m.get('empty.txt').length === 0);
}

// 2) 备份构建（临时 DSH_HOME）
{
  const dsh = path.join(tmp, 'dsh');
  const dataRoot = path.join(dsh, 'plugins-data', 'aurabot');
  fs.mkdirSync(path.join(dataRoot, 'chatlog'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'imagegen'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'modules', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ workspaceDir: 'C:\\Users\\x\\Aurabot\\qq-chats' }));
  fs.writeFileSync(path.join(dataRoot, 'chatlog', '2026-12-04.jsonl'), '{"t":1,"text":"hi"}\n');
  fs.writeFileSync(path.join(dataRoot, 'imagegen', 'a.png'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(dataRoot, 'modules', 'demo', 'index.mjs'), 'export default {}');
  const db = new DatabaseSync(path.join(dataRoot, 'memory.sqlite'));
  db.exec("CREATE TABLE items(id TEXT PRIMARY KEY, json TEXT); INSERT INTO items VALUES('1','{\"text\":\"x\"}'); CREATE TABLE kv(key TEXT PRIMARY KEY, json TEXT); INSERT INTO kv VALUES('profiles','{\"2843467603\":{\"text\":\"hi\"}}'); CREATE TABLE meta(key TEXT PRIMARY KEY, json TEXT); INSERT INTO meta VALUES('items:order','[\"1\"]');");
  db.close();

  const ws = 'C:\\Users\\x\\Aurabot\\qq-chats';
  const sessRoot = path.join(dsh, 'sessions', sessionDirName(ws));
  fs.mkdirSync(path.join(sessRoot, 'session-abc'), { recursive: true });
  fs.writeFileSync(path.join(sessRoot, 'session-abc', 'session.v4.jsonl.zstd'), Buffer.from('dummy-zstd'));

  process.env.DSH_HOME = dsh;
  const { buildBackup } = await import('../lib/backup.mjs');
  const backupDir = path.join(tmp, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const res = await buildBackup({
    dataDir: backupDir,
    config: { workspaceDir: ws },
    settings: { includeCore: false, includeAttachments: false },
    log: console,
  });
  ok('backup file created', fs.existsSync(res.file), res.name);
  const outer = readZip(fs.readFileSync(res.file));
  ok('outer has inner', [...outer.keys()].some((k) => /^aurabot-backup-.*\.zip$/.test(k)));
  ok('outer has manifest', outer.has('migrate-manifest.json'));
  ok('outer no extras (core off)', ![...outer.keys()].some((k) => k.startsWith('extras/core/')));
  const innerName = [...outer.keys()].find((k) => /^aurabot-backup-.*\.zip$/.test(k));
  const inner = readZip(outer.get(innerName));
  ok('inner data/config.json', inner.has('data/config.json'));
  ok('inner data/chatlog', inner.has('data/chatlog/2026-12-04.jsonl'));
  ok('inner data/imagegen', inner.has('data/imagegen/a.png'));
  ok('inner data/memory.sqlite', inner.has('data/memory.sqlite'));
  ok('inner session', inner.has('dsh-sessions/session-abc/session.v4.jsonl.zstd'));
  ok('inner manifest', inner.has('aurabot-backup.json'));
  const mem = new DatabaseSync(path.join(tmp, 'mem-check.sqlite'));
  mem.close();
}

// 3) S3 请求构造（本地 HTTP 假服务器）
{
  const seen = {};
  const server = http.createServer((req, res) => {
    seen.method = req.method; seen.url = req.url; seen.auth = req.headers.authorization || ''; seen.host = req.headers.host;
    let n = 0; req.on('data', (c) => n += c.length); req.on('end', () => { seen.bodyBytes = n; res.writeHead(200); res.end(''); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const { s3Put } = await import('../lib/s3.mjs');
  const settings = {
    s3Enabled: true, s3Endpoint: `http://127.0.0.1:${port}`, s3Region: 'us-east-1', s3Bucket: 'b',
    s3Prefix: 'p/', s3AccessKey: 'AK', s3SecretKey: 'SK', s3PathStyle: true,
  };
  await s3Put(settings, 'x.zip', Buffer.from('data'));
  server.close();
  ok('s3 method PUT', seen.method === 'PUT');
  ok('s3 path bucket', seen.url.startsWith('/b/p/x.zip'), seen.url);
  ok('s3 auth header', /^AWS4-HMAC-SHA256 Credential=AK\//.test(seen.auth), seen.auth.slice(0, 60));
  ok('s3 body sent', seen.bodyBytes === 4);
}

// 4) S3 列表 + 保留删除
{
  const deletes = [];
  const xml = '<ListBucketResult>' +
    ['2026-12-04T10:00:00Z', '2026-12-03T10:00:00Z', '2026-12-02T10:00:00Z'].map((d, i) =>
      `<Contents><Key>p/a${i}.zip</Key><LastModified>${d}</LastModified></Contents>`).join('') +
    '</ListBucketResult>';
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/xml' }); res.end(xml); }
    else if (req.method === 'DELETE') { deletes.push(req.url); res.writeHead(204); res.end(); }
    else { res.writeHead(405); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const { s3List, pruneRemote } = await import('../lib/s3.mjs');
  const settings = {
    s3Enabled: true, s3Endpoint: `http://127.0.0.1:${port}`, s3Region: 'us-east-1', s3Bucket: 'b',
    s3Prefix: 'p/', s3AccessKey: 'AK', s3SecretKey: 'SK', s3PathStyle: true,
  };
  const list = await s3List(settings);
  ok('s3 list parses 3', list.length === 3, JSON.stringify(list.map((x) => x.key)));
  ok('s3 list sorted desc', list[0].key === 'p/a0.zip');
  const pruned = await pruneRemote(settings, 1);
  server.close();
  ok('s3 prune removed 2', pruned.removed === 2, JSON.stringify(pruned));
  ok('s3 delete calls', deletes.length === 2 && deletes.every((u) => u.startsWith('/b/p/a')), JSON.stringify(deletes));
}

// 5) S3 下载 + endpoint 带 basePath 的 canonical URI
{
  const seen = {};
  const server = http.createServer((req, res) => {
    seen.url = req.url;
    res.writeHead(200, { 'content-type': 'application/zip' });
    res.end(Buffer.from('payload'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const { s3Get, s3GetFile } = await import('../lib/s3.mjs');
  const settings = {
    s3Enabled: true, s3Endpoint: `http://127.0.0.1:${port}/s3`, s3Region: 'us-east-1', s3Bucket: 'b',
    s3Prefix: 'p/', s3AccessKey: 'AK', s3SecretKey: 'SK', s3PathStyle: true,
  };
  const buf = await s3Get(settings, 'p/x.zip');
  server.close();
  ok('s3 get bytes', buf.toString() === 'payload');
  ok('s3 basePath in URL', seen.url === '/s3/b/p/x.zip', seen.url);

  // 流式下载：mock 分块响应 + 进度
  const dlServer = http.createServer((req, res) => {
    const body = Buffer.alloc(250 * 1024, 5);
    res.writeHead(200, { 'content-length': String(body.length) });
    let off = 0;
    const timer = setInterval(() => {
      if (off >= body.length) { clearInterval(timer); res.end(); return; }
      res.write(body.subarray(off, off + 64 * 1024)); off += 64 * 1024;
    }, 5);
  });
  await new Promise((r) => dlServer.listen(0, '127.0.0.1', r));
  const dlPort = dlServer.address().port;
  const dlSettings = { ...settings, s3Endpoint: 'http://127.0.0.1:' + dlPort, s3Bucket: 'b', s3Prefix: 'p/', s3PathStyle: true };
  const dlFile = path.join(tmp, 'download.bin');
  const dlProgress = [];
  await s3GetFile(dlSettings, 'p/x.zip', dlFile, (sent, total) => dlProgress.push([sent, total]));
  dlServer.close();
  ok('s3GetFile bytes', fs.statSync(dlFile).size === 250 * 1024);
  ok('s3GetFile progress', dlProgress.length > 0 && dlProgress.at(-1)[0] === 250 * 1024 && dlProgress.at(-1)[1] === 250 * 1024, JSON.stringify(dlProgress.at(-1)));
}

// 6) S3 流式上传文件（s3PutFile）
{
  const seen = {};
  const server = http.createServer((req, res) => {
    seen.url = req.url; seen.len = Number(req.headers['content-length'] || 0);
    let n = 0; req.on('data', (c) => n += c.length); req.on('end', () => { seen.bytes = n; res.writeHead(200); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const file = path.join(tmp, 'stream-upload.bin');
  fs.writeFileSync(file, Buffer.alloc(300 * 1024, 7));
  const { s3PutFile } = await import('../lib/s3.mjs');
  const settings = {
    s3Enabled: true, s3Endpoint: `http://127.0.0.1:${port}`, s3Region: 'us-east-1', s3Bucket: 'b',
    s3Prefix: 'p/', s3AccessKey: 'AK', s3SecretKey: 'SK', s3PathStyle: true,
  };
  let uploadProgress = [];
  await s3PutFile(settings, 'big.zip', file, 'application/zip', (sent, total) => uploadProgress.push([sent, total]));
  server.close();
  ok('s3PutFile content-length', seen.len === 300 * 1024, String(seen.len));
  ok('s3PutFile bytes streamed', seen.bytes === 300 * 1024, String(seen.bytes));
  ok('s3PutFile path', seen.url === '/b/p/big.zip', seen.url);
  ok('s3PutFile progress final', uploadProgress.length > 0 && uploadProgress.at(-1)[0] === 300 * 1024 && uploadProgress.at(-1)[1] === 300 * 1024, JSON.stringify(uploadProgress.at(-1)));
}

// 7) 流式列目录/单条解压
{
  const zfile = path.join(tmp, 'list.zip');
  fs.writeFileSync(zfile, createZip([
    { name: 'a.txt', data: Buffer.from('hello-list') },
    { name: 'dir/b.bin', data: Buffer.from([9, 8, 7]) },
  ]));
  const es = listZipEntries(zfile);
  ok('listZipEntries count', es.length === 2, es.map((e) => e.name).join(','));
  const outA = path.join(tmp, 'a.out');
  const entryA = es.find((e) => e.name === 'a.txt');
  extractZipEntryToFile(zfile, entryA, outA);
  ok('extract a.txt', fs.readFileSync(outA, 'utf8') === 'hello-list');
  const outB = path.join(tmp, 'b.out');
  const entryB = es.find((e) => e.name === 'dir/b.bin');
  extractZipEntryToFile(zfile, entryB, outB);
  ok('extract dir/b.bin', Buffer.compare(fs.readFileSync(outB), Buffer.from([9, 8, 7])) === 0);
}

// 8) writeZipFile 进度
{
  const f = path.join(tmp, 'progress.zip');
  const prog = [];
  writeZipFile(f, [{ name: 'a', data: Buffer.from('a') }, { name: 'b', data: Buffer.from('bb') }], (p) => prog.push(p));
  ok('writeZipFile progress', prog.length === 2 && prog.at(-1).current === 2 && prog.at(-1).total === 2, JSON.stringify(prog.at(-1)));
}

console.log(`\nRESULT: ${pass} pass / ${fail} fail`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);