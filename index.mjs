// aurabot-migrate — Aurabot 一键迁移/备份模块
// 不依赖 ParaHuman 模块：Core/附件自动检测，没有就跳过。
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { buildBackup, cleanupBuildDirs, listLocalBackups, pruneLocalBackups } from './lib/backup.mjs';
import { restorePackage } from './lib/restore.mjs';
import { s3Ready, s3PutFile, s3GetFile, s3List, pruneRemote } from './lib/s3.mjs';

export default {
  id: 'aurabot-migrate',
  name: '迁移与备份',
  version: '0.1.7',
  api: 1,
  description: '一键备份/恢复 Aurabot 数据与 DSH 会话；可选包含 Core 记忆和 DSH 附件，支持 S3 兼容存储、定时备份与保留最新 N 份。',
  defaults: {
    enabled: false,
    intervalHours: 24,
    keepLocal: 7,
    keepRemote: 30,
    includeCore: true,
    includeAttachments: true,
    s3Enabled: false,
    s3Endpoint: '',
    s3Region: 'us-east-1',
    s3Bucket: '',
    s3Prefix: 'aurabot-backups/',
    s3AccessKey: '',
    s3SecretKey: '',
    s3PathStyle: true,
  },
  settings: [
    { key: 'enabled', label: '定时备份', type: 'switch', hint: '打开后按下面的间隔自动备份（模块启动后第一次在间隔到期时执行）' },
    { key: 'intervalHours', label: '备份间隔（小时）', type: 'number', min: 1, max: 720, step: 1 },
    { key: 'keepLocal', label: '本地保留份数', type: 'number', min: 1, max: 100, step: 1, hint: '超过这个数量的旧备份会自动删除（只删本模块生成的 aurabot-migrate-*.zip）' },
    { key: 'keepRemote', label: 'S3 保留份数', type: 'number', min: 1, max: 1000, step: 1, hint: '开启 S3 后，远端超过这个数量的旧备份会被删除' },
    { key: 'includeCore', label: '包含 ParaHuman Core', type: 'switch', hint: '检测到 C:\\ParaHuman\\experience\\memory-core 时，把她的长期记忆库一起备份；没装 ParaHuman 会自动跳过' },
    { key: 'includeAttachments', label: '包含 DSH 全局附件', type: 'switch', hint: '主人发过的图片等（.dsh\\attachments），体积可能较大' },
    { key: 's3Enabled', label: '启用 S3 兼容存储', type: 'switch' },
    { key: 's3Endpoint', label: 'S3 Endpoint', type: 'text', placeholder: 'https://s3.example.com 或 http://127.0.0.1:9000' },
    { key: 's3Region', label: 'S3 Region', type: 'text', placeholder: 'us-east-1 / auto' },
    { key: 's3Bucket', label: 'Bucket', type: 'text' },
    { key: 's3Prefix', label: '对象前缀', type: 'text', placeholder: 'aurabot-backups/' },
    { key: 's3PathStyle', label: 'Path-style 访问', type: 'switch', hint: 'MinIO/多数兼容存储用 true；Cloudflare R2 也可用 true' },
    { key: 's3AccessKey', label: 'Access Key', type: 'password' },
    { key: 's3SecretKey', label: 'Secret Key', type: 'password' },
  ],
  panel: 'panel.js',
  setup(api) {
    const backupsDir = api.dataDir('backups');
    // 从模块数据目录反推真实 DSH_HOME（云电脑是 %APPDATA%dsh-desktopharness，不是 ~/.dsh）
    const dataRoot = resolve(backupsDir, '..', '..', '..');
    const dshHome = resolve(dataRoot, '..', '..');
    const stateFile = api.dataDir('state.json');
    const log = api.log;
    let timer = null;
    let job = null;
    let state = { last: null, lastError: '', nextAt: null, running: false };
    let lastProgressSave = 0;

    try { if (existsSync(stateFile)) state = { ...state, ...JSON.parse(readFileSync(stateFile, 'utf8')) }; } catch {}
    const saveState = () => { try { writeFileSync(stateFile, JSON.stringify(state, null, 2)); } catch (e) { log.warn?.('state 写入失败：' + e.message); } };
    const setProgress = (p) => { state.progress = p ? { ...p, at: Date.now() } : null; const now = Date.now(); if (!p || now - lastProgressSave > 500) { lastProgressSave = now; saveState(); } };

    const safeSettings = () => {
      const s = api.settings();
      const out = { ...s };
      out.s3Configured = s3Ready(s);
      out.s3AccessKey = '';
      out.s3SecretKey = '';
      return out;
    };

    async function runBackup(trigger = 'manual') {
      if (job) return { ok: false, message: '已有备份在进行' };
      job = { type: 'backup', trigger, startedAt: Date.now() };
      state.running = true;
      state.lastError = '';
      saveState();
      try {
        const settings = api.settings();
        setProgress({ phase: 'prepare', percent: 0 });
        const result = await buildBackup({ dataDir: backupsDir, dataRoot, dshHome, config: api.config(), settings, log, onProgress: (p) => setProgress({ ...p, percent: p.total ? Math.round(p.current / p.total * 100) : 0 }) });
        let uploaded = null;
        if (s3Ready(settings)) {
          uploaded = await s3PutFile(settings, result.name, result.file, 'application/zip', (sent, total) => setProgress({ phase: 'upload', sent, total, percent: total ? Math.round(sent / total * 100) : 0 }));
          const pruned = await pruneRemote(settings, settings.keepRemote);
          state.remote = pruned;
        }
        const removedLocal = pruneLocalBackups(backupsDir, settings.keepLocal);
        setProgress(null);
        state.last = { at: new Date().toISOString(), name: result.name, bytes: result.bytes, files: result.files, sessions: result.sessions, core: result.core, attachments: result.attachments, uploaded, removedLocal, trigger };
        log.info?.(`备份完成：${result.name}（${(result.bytes / 1024 / 1024).toFixed(1)} MB，${result.files} 文件，${result.sessions} 会话${result.core ? '，含 Core' : ''}${result.attachments ? '，含附件' : ''}）`);
        return { ok: true, result: state.last };
      } catch (error) {
        setProgress(null);
        state.lastError = String(error?.message || error).slice(0, 300);
        log.error?.('备份失败：' + state.lastError);
        return { ok: false, message: state.lastError };
      } finally {
        job = null;
        state.running = false;
        cleanupBuildDirs(backupsDir);
        saveState();
      }
    }

    async function runRestore(name, opts = {}) {
      if (job) return { ok: false, message: '已有备份/恢复在进行' };
      const settings = api.settings();
      let file = '';
      let displayName = '';
      if (opts.s3Key) {
        const key = String(opts.s3Key);
        displayName = basename(key);
        if (!/^aurabot-migrate-.*\.zip$/.test(displayName)) return { ok: false, message: '对象名不合法' };
        if (!s3Ready(settings)) return { ok: false, message: 'S3 未配置完整' };
        file = join(backupsDir, displayName);
        job = { type: 'restore', phase: 'download', startedAt: Date.now(), name: displayName };
        state.running = true;
        state.lastError = '';
        saveState();
        try {
          setProgress({ phase: 's3-download', sent: 0, total: 0, percent: 0 });
          await s3GetFile(settings, key, file, (sent, total) => setProgress({ phase: 's3-download', sent, total, percent: total ? Math.round(sent / total * 100) : 0 }));
        } catch (error) {
          try { unlinkSync(file); } catch {}
          state.lastError = 'S3 下载失败：' + String(error?.message || error).slice(0, 260);
          log.error?.(state.lastError);
          job = null;
          state.running = false;
          setProgress(null);
          saveState();
          return { ok: false, message: state.lastError };
        }
      } else {
        displayName = basename(String(name || ''));
        file = join(backupsDir, displayName);
        if (!existsSync(file)) return { ok: false, message: '找不到备份：' + name };
        job = { type: 'restore', phase: 'restore', startedAt: Date.now(), name: displayName };
        state.running = true;
        state.lastError = '';
        saveState();
      }
      try {
        setProgress({ phase: 'restore', percent: 0 });
        const result = await restorePackage({ file, dataDir: backupsDir, dshHome, log, onProgress: (p) => setProgress({ phase: 'restore', ...p, percent: p.total ? Math.round(p.current / p.total * 100) : 0 }) });
        state.lastRestore = { at: new Date().toISOString(), name: displayName, staged: result.staged, core: result.core, attachments: result.attachments, restartRequired: true };
        log.info?.(`恢复完成：${displayName}；Core=${result.core?.restored ? '已恢复' : '跳过'}；附件=${result.attachments} 个；请重启 DSH 客户端生效`);
        return { ok: true, message: '恢复完成，请重启 DSH 客户端后生效。', result: state.lastRestore };
      } catch (error) {
        state.lastError = String(error?.message || error).slice(0, 300);
        log.error?.('恢复失败：' + state.lastError);
        return { ok: false, message: state.lastError };
      } finally {
        job = null;
        state.running = false;
        setProgress(null);
        saveState();
      }
    }

    function scheduleNext() {
      if (timer) { clearTimeout(timer); timer = null; }
      const s = api.settings();
      if (!s.enabled) { state.nextAt = null; saveState(); return; }
      const ms = Math.max(1, Number(s.intervalHours) || 24) * 3600_000;
      state.nextAt = Date.now() + ms;
      saveState();
      timer = setTimeout(async () => { await runBackup('schedule'); scheduleNext(); }, ms);
      if (timer.unref) timer.unref();
    }
    scheduleNext();
    api.onDispose?.(() => { if (timer) { clearTimeout(timer); timer = null; } });

    api.route('/status', async () => ({
      ok: true,
      state,
      settings: safeSettings(),
      backups: listLocalBackups(backupsDir),
      backupDir: backupsDir,
      s3: { enabled: Boolean(api.settings().s3Enabled), configured: s3Ready(api.settings()) },
    }));

    api.route('/run', async () => {
      if (state.running) return { ok: false, message: '已有任务在进行' };
      runBackup('manual').catch(() => {});
      return { ok: true, message: '备份已开始，稍后刷新状态' };
    });

    api.route('/restore', async (req) => {
      let body = {};
      try { body = await api.core.http.body(req); } catch {}
      if (!body?.name) return { ok: false, message: '缺少备份文件名' };
      runRestore(body.name).catch(() => {});
      return { ok: true, message: '恢复已开始，稍后刷新状态；完成后重启 DSH 生效' };
    });

    api.route('/restore/ack', async () => {
      if (state.lastRestore) state.lastRestore.restartRequired = false;
      saveState();
      return { ok: true, message: '已确认，重启提醒已关闭' };
    });

    api.route('/delete', async (req) => {
      let body = {};
      try { body = await api.core.http.body(req); } catch {}
      const name = basename(String(body?.name || ''));
      if (!/^aurabot-migrate-.*\.zip$/.test(name)) return { ok: false, message: '文件名不合法' };
      try { unlinkSync(join(backupsDir, name)); return { ok: true, message: '已删除 ' + name }; }
      catch (e) { return { ok: false, message: e.message }; }
    });

    api.route('/reschedule', async () => { scheduleNext(); return { ok: true, nextAt: state.nextAt }; });

    api.route('/s3/test', async () => {
      if (!s3Ready(api.settings())) return { ok: false, message: 'S3 未配置完整' };
      try {
        const list = await s3List(api.settings(), 5);
        return { ok: true, message: `S3 连接正常，前缀下现有 ${list.length} 个对象（最多列 5 个）`, list };
      } catch (e) { return { ok: false, message: 'S3 连接失败：' + e.message }; }
    });

    api.route('/s3/list', async () => {
      if (!s3Ready(api.settings())) return { ok: false, message: 'S3 未配置完整', items: [] };
      try {
        const items = (await s3List(api.settings(), 200)).filter((x) => /\.zip$/.test(x.key));
        return { ok: true, items };
      } catch (e) { return { ok: false, message: 'S3 列表失败：' + e.message, items: [] }; }
    });

    api.route('/s3/restore', async (req) => {
      let body = {};
      try { body = await api.core.http.body(req); } catch {}
      if (!s3Ready(api.settings())) return { ok: false, message: 'S3 未配置完整' };
      const key = String(body?.key || '');
      const name = basename(key);
      if (!/^aurabot-migrate-.*\.zip$/.test(name)) return { ok: false, message: '对象名不合法' };
      if (job) return { ok: false, message: '已有备份/恢复在进行' };
      runRestore('', { s3Key: key }).catch(() => {});
      return { ok: true, message: '已开始从 S3 下载；面板会显示下载进度，完成后自动进入恢复' };
    });

    return { runBackup, runRestore, status: () => state };
  },
};