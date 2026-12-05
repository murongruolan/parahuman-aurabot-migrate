// 恢复：内置格式的 plugins-data/会话用 Aurabot 官方 stageRestore（下次启动生效）；
// extras 的 Core/附件在这里直接恢复（Core 会停→换→起）。
// 全程流式解包：不再把整个备份 zip 读进内存。
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, unlinkSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { listZipEntries, extractZipEntryToFile } from './zip.mjs';
import { dshHome as defaultDshHome, coreRoot, pluginDir } from './paths.mjs';

const WIN = process.platform === 'win32';

function stageInnerFile(innerPath, dataDir, home, log) {
  const pd = pluginDir(home);
  if (!pd) throw new Error('找不到 Aurabot 插件目录，无法使用内置恢复');
  const backupJs = join(pd, 'src', 'core', 'backup.js');
  if (!existsSync(backupJs)) throw new Error('找不到 backup.js：' + backupJs);
  return import(pathToFileURL(backupJs).href).then(async (mod) => {
    if (typeof mod.stageRestore !== 'function') throw new Error('插件版本不支持 stageRestore');
    return mod.stageRestore(innerPath);
  });
}

async function restoreCore({ dbPath, cfgPath }, log, onProgress) {
  if (!dbPath || !existsSync(dbPath)) return { skipped: true };
  try { onProgress?.({ step: 'core', current: 0, total: 1 }); } catch {}
  const cr = coreRoot();
  const dataDir = join(cr, 'data');
  mkdirSync(dataDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const bak = join(cr, 'backup', 'pre-migrate-' + stamp);
  mkdirSync(bak, { recursive: true });
  for (const s of ['memory-core.sqlite', 'memory-core.sqlite-wal', 'memory-core.sqlite-shm']) {
    const f = join(dataDir, s);
    if (existsSync(f)) { try { copyFileSync(f, join(bak, s)); } catch {} }
  }
  if (WIN) { try { execFileSync('taskkill', ['/IM', 'memorycore.exe', '/F'], { stdio: 'ignore' }); } catch {} }
  copyFileSync(dbPath, join(dataDir, 'memory-core.sqlite'));
  if (cfgPath && existsSync(cfgPath)) {
    let txt = readFileSync(cfgPath, 'utf8');
    // 修数据目录反斜杠（历史模板 bug）
    txt = txt.replace(/"C:ParaHumanexperiencememory-coredata"/g, '"C:\\\\ParaHuman\\\\experience\\\\memory-core\\\\data"');
    const target = join(cr, 'config', 'config.json');
    if (existsSync(target)) { try { copyFileSync(target, target + '.bak-migrate-' + stamp); } catch {} }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, txt);
  }
  if (WIN) {
    const exe = join(cr, 'bin', 'memorycore.exe');
    if (existsSync(exe)) {
      const { spawn } = await import('node:child_process');
      const child = spawn(exe, ['-config', join(cr, 'config', 'config.json')], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    }
  }
  try { onProgress?.({ step: 'core', current: 1, total: 1 }); } catch {}
  return { restored: true, backup: bak };
}

function restoreAttachments(entries, home, file, onProgress) {
  let count = 0;
  const list = entries.filter((e) => e.name.startsWith('extras/dsh-attachments/'));
  const attRoot = join(home, 'attachments');
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const rel = entry.name.slice('extras/dsh-attachments/'.length);
    const dest = join(attRoot, rel);
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true });
      extractZipEntryToFile(file, entry, dest);
      count++;
    }
    try { onProgress?.({ step: 'attachments', current: i + 1, total: list.length }); } catch {}
  }
  return count;
}

export async function restorePackage({ file, dataDir, dshHome: home = defaultDshHome(), log = console, onProgress }) {
  const progress = (p) => { try { onProgress?.(p); } catch {} };
  const entries = listZipEntries(file);
  let done = 0;
  const total = entries.length;
  const tick = () => progress({ step: 'unpack', current: ++done, total });
  progress({ step: 'unpack', current: 0, total });
  const find = (name) => entries.find((e) => e.name === name);
  const tmp = join(dataDir, 'restore-tmp-' + Date.now());
  mkdirSync(tmp, { recursive: true });
  try {
    const manifestEntry = find('migrate-manifest.json');
    let manifest = null;
    if (manifestEntry) {
      const p = join(tmp, 'migrate-manifest.json');
      extractZipEntryToFile(file, manifestEntry, p);
      tick();
      manifest = JSON.parse(readFileSync(p, 'utf8'));
    }
    const innerEntry = entries.find((e) => /^aurabot-backup-.*\.zip$/.test(e.name));
    if (!innerEntry) throw new Error('迁移包里找不到 aurabot-backup-*.zip');
    const innerPath = join(tmp, innerEntry.name);
    extractZipEntryToFile(file, innerEntry, innerPath);
    tick();

    const dbEntry = find('extras/core/data/memory-core.sqlite');
    const cfgEntry = find('extras/core/config/config.json');
    const dbPath = dbEntry ? join(tmp, 'memory-core.sqlite') : null;
    const cfgPath = cfgEntry ? join(tmp, 'config.json') : null;
    if (dbEntry) { extractZipEntryToFile(file, dbEntry, dbPath); tick(); }
    if (cfgEntry) { extractZipEntryToFile(file, cfgEntry, cfgPath); tick(); }

    const innerCount = listZipEntries(innerPath).length;
    progress({ step: 'stage', current: 0, total: innerCount });
    const staged = await stageInnerFile(innerPath, dataDir, home, log);
    progress({ step: 'stage', current: innerCount, total: innerCount });
    const core = await restoreCore({ dbPath, cfgPath }, log, progress);
    const attachments = restoreAttachments(entries, home, file, progress);
    return { ok: true, staged, core, attachments, restartRequired: true };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}