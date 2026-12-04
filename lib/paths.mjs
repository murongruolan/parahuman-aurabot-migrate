// 路径与工作区解析（不依赖 Aurabot 内部源码）
// 注意：DSH 的实际 home 不一定是 ~/.dsh（云电脑是 %APPDATA%\dsh-desktop\harness）。
// 模块应优先使用 api.dataDir() 反推真实根，环境变量只作为脚本/兜底。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');
export const dataRoot = () => join(dshHome(), 'plugins-data', 'aurabot');
export const backupsRoot = (dir) => join(dir || dataRoot(), 'backups');

export function pluginDir(home = dshHome()) {
  if (process.env.AURABOT_PLUGIN_DIR) return process.env.AURABOT_PLUGIN_DIR;
  const candidates = [
    join(home, 'plugins', 'dsh-aurabot-qq'),
    join(home, 'profiles', 'desktop', 'node_modules', 'dsh-aurabot-qq'),
    join(homedir(), '.dsh', 'plugins', 'dsh-aurabot-qq'),
    join(home, 'plugins', 'aurabot'),
  ];
  for (const c of candidates) if (existsSync(join(c, 'package.json'))) return c;
  return '';
}

export function coreRoot() {
  return process.env.PARAHUMAN_CORE_ROOT || 'C:\\ParaHuman\\experience\\memory-core';
}

/** 和 Aurabot backup.js 相同的会话目录名编码。 */
export function sessionDirName(cwd) {
  const body = [...String(cwd).replace(/[\\/]+$/, '')].map((ch) => {
    if (/[\\/:]/.test(ch)) return '-';
    return /[A-Za-z0-9._-]/.test(ch) ? ch : '~' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
  }).join('').replace(/-{2,}/g, '-');
  return `--${body}--`;
}

/** Aurabot 的 QQ 工作区目录：config.workspaceDir > legacy C:\Aurabot\qq-chats > ~/Aurabot/qq-chats */
export function aurabotWorkspace(config) {
  const configured = String(config?.workspaceDir || '').trim();
  if (configured) return configured;
  const legacy = 'C:\\Aurabot\\qq-chats';
  if (existsSync(legacy)) return legacy;
  return join(homedir(), 'Aurabot', 'qq-chats');
}

export function sessionsRoot(cwd, home = dshHome()) {
  return join(home, 'sessions', sessionDirName(cwd));
}