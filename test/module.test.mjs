// 模块级测试：Fake API 加载 index.mjs，跑 /status /run /delete
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sessionDirName } from '../lib/paths.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-migrate-mod-'));
const dsh = path.join(tmp, 'dsh');
const dataRoot = path.join(dsh, 'plugins-data', 'aurabot');
fs.mkdirSync(path.join(dataRoot, 'chatlog'), { recursive: true });
fs.mkdirSync(path.join(dataRoot, 'imagegen'), { recursive: true });
fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ workspaceDir: 'C:\\Users\\x\\Aurabot\\qq-chats' }));
fs.writeFileSync(path.join(dataRoot, 'chatlog', '2026-12-04.jsonl'), '{"t":1}\n');
fs.writeFileSync(path.join(dataRoot, 'imagegen', 'a.png'), Buffer.from([1]));
const db = new DatabaseSync(path.join(dataRoot, 'memory.sqlite'));
db.exec("CREATE TABLE items(id TEXT PRIMARY KEY, json TEXT); INSERT INTO items VALUES('1','{}'); CREATE TABLE kv(key TEXT PRIMARY KEY, json TEXT); CREATE TABLE meta(key TEXT PRIMARY KEY, json TEXT);");
db.close();
const ws = 'C:\\Users\\x\\Aurabot\\qq-chats';
const sr = path.join(dsh, 'sessions', sessionDirName(ws));
fs.mkdirSync(path.join(sr, 'session-abc'), { recursive: true });
fs.writeFileSync(path.join(sr, 'session-abc', 'session.v4.jsonl.zstd'), Buffer.from('zstd'));

process.env.DSH_HOME = dsh;

const routes = {};
const disposers = [];
const moduleDir = path.join(dsh, 'plugins-data', 'aurabot', 'modules-data', 'aurabot-migrate');
fs.mkdirSync(moduleDir, { recursive: true });
const settings = {
  enabled: false, intervalHours: 24, keepLocal: 7, keepRemote: 30,
  includeCore: false, includeAttachments: false,
  s3Enabled: false, s3Endpoint: '', s3Region: 'us-east-1', s3Bucket: '', s3Prefix: 'aurabot-backups/',
  s3AccessKey: '', s3SecretKey: '', s3PathStyle: true,
};
const api = {
  id: 'aurabot-migrate',
  dataDir: (...p) => { const d = path.join(moduleDir, ...p); fs.mkdirSync(d, { recursive: true }); return d; },
  settings: () => ({ ...settings }),
  config: () => ({ workspaceDir: ws }),
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  route: (p, fn) => { routes[p] = fn; },
  onDispose: (fn) => disposers.push(fn),
  core: { http: { body: async (req) => req.body || {} } },
};
const mod = (await import('../index.mjs')).default;
const exportsObj = mod.setup(api);

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass++; console.log('PASS', name, detail); } else { fail++; console.log('FAIL', name, detail); } };
ok('setup returns exports', typeof exportsObj?.runBackup === 'function');
ok('routes registered', ['/status', '/run', '/restore', '/delete', '/reschedule', '/s3/test'].every((p) => typeof routes[p] === 'function'), Object.keys(routes).join(','));

const st0 = await routes['/status']();
ok('status ok', st0.ok === true && st0.settings.s3Configured === false);
ok('no backups initially', Array.isArray(st0.backups) && st0.backups.length === 0);

const run = await routes['/run']();
ok('run accepted', run.ok === true);
// 等备份结束
for (let i = 0; i < 100; i++) {
  await new Promise((r) => setTimeout(r, 100));
  const s = await routes['/status']();
  if (!s.state.running && s.backups.length > 0) break;
}
const st1 = await routes['/status']();
ok('backup created', st1.backups.length === 1, st1.backups[0]?.name);
ok('last result recorded', Boolean(st1.state.last?.name));
const del = await routes['/delete']({ body: { name: st1.backups[0].name } });
ok('delete ok', del.ok === true);
const st2 = await routes['/status']();
ok('backup removed', st2.backups.length === 0);

disposers.forEach((fn) => { try { fn(); } catch {} });
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nRESULT: ${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);