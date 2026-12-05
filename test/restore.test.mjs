// 恢复流程测试：假插件 stageRestore + 流式解包 + 附件恢复（不碰真实 Core）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildBackup } from '../lib/backup.mjs';
import { restorePackage } from '../lib/restore.mjs';
import { sessionDirName } from '../lib/paths.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aurabot-migrate-restore-'));
let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass++; console.log('PASS', name, detail); } else { fail++; console.log('FAIL', name, detail); } };

// 源 DSH home
const srcDsh = path.join(tmp, 'src-dsh');
const srcData = path.join(srcDsh, 'plugins-data', 'aurabot');
fs.mkdirSync(path.join(srcData, 'chatlog'), { recursive: true });
fs.mkdirSync(path.join(srcData, 'imagegen'), { recursive: true });
fs.writeFileSync(path.join(srcData, 'config.json'), JSON.stringify({ workspaceDir: 'C:\\Users\\x\\Aurabot\\qq-chats' }));
fs.writeFileSync(path.join(srcData, 'chatlog', '2026-12-05.jsonl'), '{"t":1}\n');
fs.writeFileSync(path.join(srcData, 'imagegen', 'a.png'), Buffer.from([1, 2, 3]));
const db = new DatabaseSync(path.join(srcData, 'memory.sqlite'));
db.exec("CREATE TABLE items(id TEXT PRIMARY KEY, json TEXT); INSERT INTO items VALUES('1','{\"text\":\"x\"}'); CREATE TABLE kv(key TEXT PRIMARY KEY, json TEXT); INSERT INTO kv VALUES('profiles','{\"2843467603\":{\"text\":\"hi\"}}'); CREATE TABLE meta(key TEXT PRIMARY KEY, json TEXT);");
db.close();
const ws = 'C:\\Users\\x\\Aurabot\\qq-chats';
const sr = path.join(srcDsh, 'sessions', sessionDirName(ws));
fs.mkdirSync(path.join(sr, 'session-abc'), { recursive: true });
fs.writeFileSync(path.join(sr, 'session-abc', 'session.v4.jsonl.zstd'), Buffer.from('zstd'));
// 附件
fs.mkdirSync(path.join(srcDsh, 'attachments', 'v1', 'objects', 'aa'), { recursive: true });
fs.writeFileSync(path.join(srcDsh, 'attachments', 'v1', 'objects', 'aa', 'one.png'), Buffer.from([7, 7]));

const backupDir = path.join(tmp, 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const built = await buildBackup({
  dataDir: backupDir,
  dataRoot: srcData,
  dshHome: srcDsh,
  config: { workspaceDir: ws },
  settings: { includeCore: false, includeAttachments: true },
  log: console,
});
ok('backup built', fs.existsSync(built.file), built.name);

// 假插件：stageRestore 记录 inner zip 是否存在
const fakePlugin = path.join(tmp, 'fake-plugin');
fs.mkdirSync(path.join(fakePlugin, 'src', 'core'), { recursive: true });
fs.writeFileSync(path.join(fakePlugin, 'package.json'), '{"name":"dsh-aurabot-qq"}');
fs.writeFileSync(path.join(fakePlugin, 'src', 'core', 'backup.js'),
  "import fs from 'node:fs'; export async function stageRestore(p){ fs.copyFileSync(p, process.env.FAKE_STAGE_MARKER); return { ok: true, bytes: fs.statSync(p).size, path: p }; }");
const marker = path.join(tmp, 'staged-inner.zip');
process.env.FAKE_STAGE_MARKER = marker;
process.env.AURABOT_PLUGIN_DIR = fakePlugin;

// 目标 DSH home
const dstDsh = path.join(tmp, 'dst-dsh');
fs.mkdirSync(dstDsh, { recursive: true });
const restoreData = path.join(tmp, 'restore-data');
fs.mkdirSync(restoreData, { recursive: true });

const progress = [];
const res = await restorePackage({
  file: built.file,
  dataDir: restoreData,
  dshHome: dstDsh,
  log: console,
  onProgress: (p) => progress.push(p),
});
ok('restore ok', res.ok === true);
ok('stage called', res.staged?.ok === true, JSON.stringify(res.staged));
ok('inner staged file exists', fs.existsSync(marker));
ok('attachment restored', fs.existsSync(path.join(dstDsh, 'attachments', 'v1', 'objects', 'aa', 'one.png')));
ok('core skipped', res.core?.skipped === true, JSON.stringify(res.core));
ok('no temp dir left', fs.readdirSync(restoreData).every((n) => !n.startsWith('restore-tmp-')));
ok('restore progress steps', ['unpack', 'stage', 'attachments'].every((s) => progress.some((p) => p.step === s)), JSON.stringify(progress.slice(0, 4)));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nRESULT: ${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);