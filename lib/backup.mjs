// 备份构建：Aurabot 数据 + DSH 会话（内置兼容格式）+ 可选 Core/附件（外层 extras）
// 流式写 ZIP：不把所有文件同时读进内存，避免大备份 OOM。
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync, unlinkSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { writeZipFile } from './zip.mjs';
import { dshHome as defaultDshHome, dataRoot as defaultDataRoot, coreRoot, aurabotWorkspace, sessionsRoot } from './paths.mjs';

const SKIP = ['backups', '.restore', '.restore-sessions', '.restore-pending.json', '.restore-modules.json', 'logs', 'tmp', 'voice-cache', 'archive-cache', 'douyin/edge-profile', 'modules-data/aurabot-migrate'];
const skipped = (rel) => SKIP.some((s) => rel === s || rel.startsWith(s + '/')) || rel.split('/').includes('node_modules') || rel.split('/').includes('.aurabot-cache') || rel.endsWith('.tmp') || rel === 'memory.sqlite-shm' || rel.startsWith('memory.sqlite.migrating');

function walk(root, rel = '', out = []) {
  for (const item of readdirSync(join(root, rel || '.'), { withFileTypes: true })) {
    const p = rel ? rel + '/' + item.name : item.name;
    if (skipped(p)) continue;
    if (item.isDirectory()) walk(root, p, out);
    else if (item.isFile()) out.push(p);
  }
  return out;
}

function snapshotSqlite(src, dst) {
  const db = new DatabaseSync(src, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${String(dst).replace(/'/g, "''")}'`);
  } finally { db.close(); }
}

function addPath(entries, name, path) {
  if (!existsSync(path)) return false;
  entries.push({ name, path });
  return true;
}

const sizeOf = (entries) => entries.reduce((n, e) => n + (e.path ? statSync(e.path).size : (e.data ? e.data.length : 0)), 0);

export function cleanupBuildDirs(dataDir) {
  try {
    for (const name of readdirSync(dataDir)) {
      if (!/^build-/.test(name)) continue;
      try { rmSync(join(dataDir, name), { recursive: true, force: true }); } catch {}
    }
  } catch {}
}

function freeBytes(dir) {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return null; }
}

function needSpace(bytes, free, what) {
  if (free === null) return;
  if (free < bytes) {
    const mb = (n) => (n / 1048576).toFixed(0);
    throw new Error(`磁盘空间不足：${what}预计需要约 ${mb(bytes)} MB，当前可用 ${mb(free)} MB。请清理旧备份/附件，或在设置里关闭「包含 DSH 全局附件」。`);
  }
}

/**
 * @returns {{file,name,bytes,innerBytes,files,sessions,core,attachments}}
 */
export async function buildBackup({ dataDir, dataRoot: root = defaultDataRoot(), dshHome: home = defaultDshHome(), config, settings, log = console, onProgress }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const innerName = `aurabot-backup-${stamp}.zip`;
  const outerName = `aurabot-migrate-${stamp}.zip`;
  const work = join(dataDir, 'build-' + stamp);
  cleanupBuildDirs(dataDir);
  mkdirSync(work, { recursive: true });

  const innerEntries = [];
  let memorySnapshot = false;
  try {
    snapshotSqlite(join(root, 'memory.sqlite'), join(work, 'memory.sqlite'));
    addPath(innerEntries, 'data/memory.sqlite', join(work, 'memory.sqlite'));
    memorySnapshot = true;
  } catch (error) {
    log.warn?.('memory.sqlite 快照失败，退回文件直拷：' + error.message);
  }
  for (const rel of walk(root)) {
    if (/^memory\.sqlite(-wal|-shm)?$/.test(rel)) continue;
    addPath(innerEntries, 'data/' + rel, join(root, rel));
  }
  if (!memorySnapshot) {
    for (const suffix of ['memory.sqlite', 'memory.sqlite-wal', 'memory.sqlite-shm']) {
      addPath(innerEntries, 'data/' + suffix, join(root, suffix));
    }
  }

  const ws = aurabotWorkspace(config);
  const sessionRoot = sessionsRoot(ws, home);
  const sessionFiles = existsSync(sessionRoot) ? walk(sessionRoot) : [];
  for (const rel of sessionFiles) addPath(innerEntries, 'dsh-sessions/' + rel, join(sessionRoot, rel));

  const innerBytesRaw = sizeOf(innerEntries);
  const manifest = {
    schema: 1, app: 'aurabot', version: 'aurabot-migrate', createdAt: new Date().toISOString(),
    dataDir: root, home: homedir(), workspaceDir: ws, market: [], sessions: sessionFiles.length,
    platform: platform(), files: innerEntries.length, bytes: innerBytesRaw, skipped: [],
  };
  innerEntries.push({ name: 'aurabot-backup.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });

  needSpace(sizeOf(innerEntries) + 128 * 1024 * 1024, freeBytes(dataDir), '备份临时文件');
  const innerPath = join(work, innerName);
  const innerWritten = writeZipFile(innerPath, innerEntries, onProgress ? (p) => onProgress({ phase: 'zip-inner', ...p }) : undefined);

  // ---- extras（不属于内置恢复格式）----
  const extras = [];
  let coreIncluded = false;
  if (settings.includeCore) {
    const cr = coreRoot();
    const coreDb = join(cr, 'data', 'memory-core.sqlite');
    if (existsSync(coreDb)) {
      try {
        snapshotSqlite(coreDb, join(work, 'memory-core.sqlite'));
        addPath(extras, 'extras/core/data/memory-core.sqlite', join(work, 'memory-core.sqlite'));
        addPath(extras, 'extras/core/config/config.json', join(cr, 'config', 'config.json'));
        coreIncluded = true;
      } catch (error) { log.warn?.('Core DB 快照失败：' + error.message); }
    }
  }
  let attachmentsIncluded = false;
  if (settings.includeAttachments) {
    const att = join(home, 'attachments');
    if (existsSync(att)) {
      for (const rel of walk(att)) addPath(extras, 'extras/dsh-attachments/' + rel, join(att, rel));
      attachmentsIncluded = true;
    }
  }

  const outerManifest = {
    schema: 'aurabot-migrate-v2', createdAt: new Date().toISOString(),
    inner: innerName, innerFiles: innerEntries.length, innerBytes: innerWritten.bytes,
    sessions: sessionFiles.length, core: coreIncluded, attachments: attachmentsIncluded,
    workspaceDir: ws, sourceHome: homedir().replace(/\\/g, '/'), sourcePlatform: platform(),
  };
  const outerEntries = [
    { name: innerName, path: innerPath, store: true },
    ...extras,
    { name: 'migrate-manifest.json', data: Buffer.from(JSON.stringify(outerManifest, null, 2)) },
  ];
  needSpace(innerWritten.bytes + sizeOf(extras) + 32 * 1024 * 1024, freeBytes(dataDir), '外层备份包');
  mkdirSync(dataDir, { recursive: true });
  const final = join(dataDir, outerName);
  const outerWritten = writeZipFile(final, outerEntries, onProgress ? (p) => onProgress({ phase: 'zip-outer', ...p }) : undefined);

  // 清理临时目录
  try { rmSync(work, { recursive: true, force: true }); } catch {}

  return {
    file: final, name: outerName, bytes: outerWritten.bytes, innerBytes: innerWritten.bytes,
    files: innerEntries.length, sessions: sessionFiles.length, core: coreIncluded, attachments: attachmentsIncluded,
  };
}

export function listLocalBackups(dataDir) {
  try {
    return readdirSync(dataDir).filter((n) => /^aurabot-migrate-.*\.zip$/.test(n)).map((name) => {
      const st = statSync(join(dataDir, name));
      return { name, bytes: st.size, at: st.mtimeMs };
    }).sort((a, b) => b.at - a.at);
  } catch { return []; }
}

export function pruneLocalBackups(dataDir, keep) {
  const files = listLocalBackups(dataDir);
  const n = Math.max(1, Number(keep) || 1);
  let removed = 0;
  for (const f of files.slice(n)) { try { unlinkSync(join(dataDir, f.name)); removed++; } catch {} }
  return removed;
}