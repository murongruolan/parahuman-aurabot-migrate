// 恢复：内置格式的 plugins-data/会话用 Aurabot 官方 stageRestore（下次启动生效）；
// extras 的 Core/附件在这里直接恢复（Core 会停→换→起）。
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readZip } from './zip.mjs';
import { dshHome as defaultDshHome, coreRoot, pluginDir } from './paths.mjs';

const WIN = process.platform === 'win32';

function stageInner(innerBuf, dataDir, home, log) {
  const pd = pluginDir(home);
  if (!pd) throw new Error('找不到 Aurabot 插件目录，无法使用内置恢复');
  const backupJs = join(pd, 'src', 'core', 'backup.js');
  if (!existsSync(backupJs)) throw new Error('找不到 backup.js：' + backupJs);
  const tmp = join(dataDir, 'restore-inner.zip');
  writeFileSync(tmp, innerBuf);
  return import(pathToFileURL(backupJs).href).then(async (mod) => {
    if (typeof mod.stageRestore !== 'function') throw new Error('插件版本不支持 stageRestore');
    const result = await mod.stageRestore(tmp);
    try { unlinkSync(tmp); } catch {}
    return result;
  });
}

async function restoreCore(entries, log) {
  const dbEntry = entries.get('extras/core/data/memory-core.sqlite');
  if (!dbEntry) return { skipped: true };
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
  writeFileSync(join(dataDir, 'memory-core.sqlite'), dbEntry);
  const cfgEntry = entries.get('extras/core/config/config.json');
  if (cfgEntry) {
    let txt = cfgEntry.toString('utf8');
    // 修数据目录反斜杠（历史模板 bug）
    txt = txt.replace(/"C:ParaHumanexperiencememory-coredata"/g, '"C:\\\\ParaHuman\\\\experience\\\\memory-core\\\\data"');
    const cfgPath = join(cr, 'config', 'config.json');
    if (existsSync(cfgPath)) { try { copyFileSync(cfgPath, cfgPath + '.bak-migrate-' + stamp); } catch {} }
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, txt);
  }
  if (WIN) {
    const exe = join(cr, 'bin', 'memorycore.exe');
    if (existsSync(exe)) {
      const { spawn } = await import('node:child_process');
      const child = spawn(exe, ['-config', join(cr, 'config', 'config.json')], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    }
  }
  return { restored: true, backup: bak };
}

function restoreAttachments(entries, home) {
  let count = 0;
  const attRoot = join(home, 'attachments');
  for (const [name, data] of entries) {
    if (!name.startsWith('extras/dsh-attachments/')) continue;
    const rel = name.slice('extras/dsh-attachments/'.length);
    const dest = join(attRoot, rel);
    if (existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
    count++;
  }
  return count;
}

export async function restorePackage({ file, dataDir, dshHome: home = defaultDshHome(), log = console }) {
  const outer = readZip(readFileSync(file));
  const manifestBuf = outer.get('migrate-manifest.json');
  const manifest = manifestBuf ? JSON.parse(manifestBuf.toString('utf8')) : null;
  const innerName = manifest?.inner || [...outer.keys()].find((n) => /^aurabot-backup-.*\.zip$/.test(n));
  if (!innerName || !outer.get(innerName)) throw new Error('迁移包里找不到 aurabot-backup-*.zip');
  const staged = await stageInner(outer.get(innerName), dataDir, home, log);
  const core = await restoreCore(outer, log);
  const attachments = restoreAttachments(outer, home);
  return { ok: true, staged, core, attachments, restartRequired: true };
}