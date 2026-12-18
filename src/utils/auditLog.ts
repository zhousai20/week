// Week — 操作日志（按家谱保存最近 3000 条）
//
// 服务器档案：日志写入对应家谱数据目录
//   - 文件夹档案：/data/<家谱目录>/logs.json
//   - 单文件档案：/data/<档案名>.logs.json
// 桌面版工作区：<工作区>/logs.json（并镜像一份到本地存储兜底）
// 其它环境：浏览器本地存储
// 服务器档案启用了文本加密（本机存有解密口令）时，日志同样密封写入，
// 否则日志里的成员姓名与来源 IP 会成为密文档案旁边的明文泄露口。
//
// 每条记录包含：修改人、日期时间（ISO）、操作类型、内容、登录 IP、终端来源。

import type { ServerTarget } from './serverViewer';
import { getOperatorName } from './appPrefs';
import { isTauri, convertLocalSrc, writeBinaryFile } from './tauri';
import { bytesToBase64 } from './yrjBrowser';
import { fetchArchiveBytes } from './serverViewer';
import { archivePassword, sealBytes } from './archiveCrypto';

export const AUDIT_LOG_LIMIT = 3000;
export const AUDIT_LOG_UPDATED_EVENT = 'week:audit-log-updated';

export interface AuditLogEntry {
  id: string;
  /** ISO 时间 */
  time: string;
  /** 修改人署名 */
  operator: string;
  /** 操作类型，如 新增人员 / 修改人员 / 清理无用媒体 */
  action: string;
  /** 操作内容详情 */
  content: string;
  /** 登录/操作来源 IP */
  ip: string;
  /** 终端来源，如 网页版 · Windows */
  source: string;
}

export interface AuditLogFile {
  version: number;
  familyName?: string;
  limit: number;
  updatedAt: string;
  entries: AuditLogEntry[];
}

export interface AuditLogContext {
  serverTarget?: ServerTarget | null;
  workspacePath?: string | null;
  familyName?: string;
}

interface LogStorage {
  key: string;
  kind: 'server' | 'workspace' | 'local';
  /** 服务器 URL 或 Tauri asset URL */
  url?: string;
  filePath?: string;
  /** 服务器档案名（目录名/文件名），用于取本机保活的解密口令 */
  targetName?: string;
  localKey: string;
  location: string;
}

function resolveStorage(ctx: AuditLogContext): LogStorage {
  const target = ctx.serverTarget;
  if (target && target.name) {
    if (target.kind === 'dir') {
      const fileUrl = `/data/${encodeURIComponent(target.name)}/logs.json`;
      return {
        key: `server-dir:${target.name}`,
        kind: 'server',
        url: fileUrl,
        targetName: target.name,
        localKey: `week_audit_logs_dir_${target.name}`,
        location: `家谱数据目录 ${target.name}/logs.json（${fileUrl}）`,
      };
    }
    const fileUrl = `/data/${encodeURIComponent(target.name)}.logs.json`;
    return {
      key: `server-file:${target.name}`,
      kind: 'server',
      url: fileUrl,
      targetName: target.name,
      localKey: `week_audit_logs_file_${target.name}`,
      location: `家谱数据目录 ${target.name}.logs.json（${fileUrl}）`,
    };
  }
  const ws = (ctx.workspacePath || '').trim();
  if (isTauri() && ws) {
    const normalized = ws.replace(/[\\/]+$/, '');
    const sep = normalized.includes('\\') ? '\\' : '/';
    const filePath = `${normalized}${sep}logs.json`;
    return {
      key: `workspace:${normalized}`,
      kind: 'workspace',
      url: convertLocalSrc(filePath),
      filePath,
      localKey: `week_audit_logs_ws_${normalized}`,
      location: `${filePath}`,
    };
  }
  const fam = ctx.familyName || 'default';
  return {
    key: `local:${fam}`,
    kind: 'local',
    localKey: `week_audit_logs_${fam}`,
    location: '浏览器本地存储（仅当前设备）',
  };
}

/** 日志文件在界面上的展示位置 */
export function getAuditLogLocation(ctx: AuditLogContext = {}): string {
  return resolveStorage(ctx).location;
}

// ==================== 客户端 IP ====================

let ipPromise: Promise<string> | null = null;

/** 查询当前访问来源 IP（由 nginx /api/client-ip 返回），失败返回空字符串 */
export function getClientIp(force = false): Promise<string> {
  if (!ipPromise || force) {
    ipPromise = (async () => {
      try {
        const res = await fetch('/api/client-ip', { cache: 'no-store' });
        if (!res.ok) return '';
        const data = (await res.json()) as { ip?: unknown; xff?: unknown };
        const xff = typeof data.xff === 'string' ? data.xff.split(',')[0].trim() : '';
        const direct = typeof data.ip === 'string' ? data.ip.trim() : '';
        const candidate = xff || direct;
        return /^[0-9a-fA-F:.]+$/.test(candidate) ? candidate : '';
      } catch {
        return '';
      }
    })();
  }
  return ipPromise;
}

/** 从 UA 判断操作设备（iPhone / iPad / Android 机型 / 电脑），识别不出返回空 */
function getDeviceLabel(ua: string): string {
  const touch = typeof navigator !== 'undefined' && (navigator.maxTouchPoints || 0) > 1;
  if (/iPhone|iPod/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  const android = ua.match(/Android\s+[\d.]+;\s*([^;)]+)\s*(?:Build\/[^)]*)?\)/i);
  if (/Android/i.test(ua)) {
    // Android 的 UA 通常带机型代号，能精确定位到具体设备
    const model = android ? android[1].trim().replace(/\s+/g, ' ') : '';
    const tablet = !/Mobile/i.test(ua);
    if (model && !/wv/i.test(model)) return `${tablet ? 'Android 平板' : 'Android 手机'} ${model}`;
    return tablet ? 'Android 平板' : 'Android 手机';
  }
  if (/Mac OS X|Macintosh/i.test(ua)) return touch ? 'iPad' : 'Mac 电脑';
  if (/Windows/i.test(ua)) return touch ? 'Windows 触屏设备' : 'Windows 电脑';
  if (/Linux/i.test(ua)) return 'Linux 设备';
  return '';
}

/** 从 UA 判断浏览器（微信内置浏览器会单独标出，便于排查兼容问题） */
function getBrowserLabel(ua: string): string {
  if (/MicroMessenger/i.test(ua)) return '微信';
  if (/EdgA?\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/SamsungBrowser/i.test(ua)) return '三星浏览器';
  if (/MiuiBrowser|XiaoMi\/MiuiBrowser/i.test(ua)) return '小米浏览器';
  if (/QQBrowser/i.test(ua)) return 'QQ 浏览器';
  if (/UCBrowser/i.test(ua)) return 'UC 浏览器';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/CriOS/i.test(ua)) return 'Chrome iOS';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return '';
}

function getSourceLabel(): string {
  const env = isTauri() ? '桌面版' : '网页版';
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let os = '';
  if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  // 设备优先于系统：日志里能直接看出是哪台机器/手机操作的
  const who = getDeviceLabel(ua) || os;
  const parts = [env];
  if (who) parts.push(who);
  if (!isTauri()) {
    const browser = getBrowserLabel(ua);
    if (browser) parts.push(browser);
  }
  return parts.join(' · ');
}

// ==================== 读写与队列 ====================

function sanitizeEntries(raw: unknown): AuditLogEntry[] {
  let list: unknown = raw;
  if (raw && !Array.isArray(raw) && typeof raw === 'object') {
    list = (raw as { entries?: unknown }).entries;
  }
  if (!Array.isArray(list)) return [];
  const out: AuditLogEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const time = typeof r.time === 'string' ? r.time : '';
    if (!time) continue;
    out.push({
      id: typeof r.id === 'string' && r.id ? r.id : `${time}-${out.length}`,
      time,
      operator: typeof r.operator === 'string' && r.operator ? r.operator : '未知',
      action: typeof r.action === 'string' ? r.action : '',
      content: typeof r.content === 'string' ? r.content : '',
      ip: typeof r.ip === 'string' && r.ip ? r.ip : '未知',
      source: typeof r.source === 'string' ? r.source : '',
    });
  }
  return out;
}

async function readFileText(storage: LogStorage): Promise<string | null> {
  if (!storage.url) return null;
  if (storage.kind === 'server' && storage.targetName) {
    // 服务器日志可能是密封的：fetchArchiveBytes 会用本机保活的解密口令自动解开
    const { bytes } = await fetchArchiveBytes(storage.url, storage.targetName, undefined, true);
    if (!bytes.length) return null;
    return new TextDecoder().decode(bytes);
  }
  const res = await fetch(storage.url, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`读取日志失败（HTTP ${res.status}）`);
  return await res.text();
}

function readLocal(storage: LogStorage): AuditLogEntry[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(storage.localKey) : null;
    if (!raw) return [];
    return sanitizeEntries(JSON.parse(raw));
  } catch {
    return [];
  }
}

function writeLocal(storage: LogStorage, payload: AuditLogFile): void {
  try {
    localStorage.setItem(storage.localKey, JSON.stringify(payload.entries));
  } catch {
    // 本地存储不可用或空间不足时忽略（文件仍是主存储）
  }
}

async function readEntries(storage: LogStorage): Promise<AuditLogEntry[]> {
  if (storage.kind === 'server') {
    const text = await readFileText(storage);
    return text ? sanitizeEntries(JSON.parse(text)) : [];
  }
  if (storage.kind === 'workspace') {
    try {
      const text = await readFileText(storage);
      if (text !== null) return sanitizeEntries(JSON.parse(text));
    } catch {
      // 桌面端读取失败时退回本地镜像
    }
    return readLocal(storage);
  }
  return readLocal(storage);
}

async function writeEntries(storage: LogStorage, payload: AuditLogFile): Promise<void> {
  if (storage.kind === 'server') {
    const text = JSON.stringify(payload, null, 2);
    // 本机存有该档案的解密口令即说明档案是密文的，日志一起密封，别留明文尾巴
    const vault = storage.targetName ? archivePassword(storage.targetName) : '';
    const body: BlobPart =
      vault && storage.targetName
        ? (await sealBytes(
            storage.targetName,
            new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>,
            vault
          )) as unknown as BlobPart
        : text;
    const res = await fetch(storage.url as string, {
      method: 'PUT',
      headers: { 'Content-Type': vault ? 'application/octet-stream' : 'application/json' },
      body,
    });
    if (!res.ok) throw new Error(`写入日志失败（HTTP ${res.status}）`);
    return;
  }
  if (storage.kind === 'workspace') {
    writeLocal(storage, payload);
    const text = JSON.stringify(payload, null, 2);
    await writeBinaryFile(storage.filePath as string, bytesToBase64(new TextEncoder().encode(text)));
    return;
  }
  writeLocal(storage, payload);
}

/** 同一日志文件的写入串行化，避免并发操作互相覆盖 */
const queues = new Map<string, Promise<void>>();

function enqueue(key: string, task: () => Promise<void>): Promise<void> {
  const prev = queues.get(key) || Promise.resolve();
  const run = prev.catch(() => undefined).then(task);
  const tracked = run.catch(() => undefined).finally(() => {
    if (queues.get(key) === tracked) queues.delete(key);
  });
  queues.set(key, tracked);
  return run;
}

function notifyUpdated(storage: LogStorage, familyName?: string): void {
  try {
    window.dispatchEvent(
      new CustomEvent(AUDIT_LOG_UPDATED_EVENT, { detail: { key: storage.key, familyName } })
    );
  } catch {
    // 环境不支持 CustomEvent 时忽略
  }
}

/** 追加一条操作日志（自动裁剪到最近 3000 条） */
export async function recordAuditLog(
  action: string,
  content: string,
  ctx: AuditLogContext = {}
): Promise<void> {
  try {
    const storage = resolveStorage(ctx);
    const operator = getOperatorName(ctx.familyName);
    const source = getSourceLabel();
    const ip = (await getClientIp()) || '未知';
    const entry: AuditLogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      time: new Date().toISOString(),
      operator,
      action,
      content,
      ip,
      source,
    };
    await enqueue(storage.key, async () => {
      let existing: AuditLogEntry[];
      try {
        existing = await readEntries(storage);
      } catch (err) {
        if (storage.kind === 'server') throw err;
        existing = [];
      }
      const entries = existing.concat(entry);
      if (entries.length > AUDIT_LOG_LIMIT) {
        entries.splice(0, entries.length - AUDIT_LOG_LIMIT);
      }
      const payload: AuditLogFile = {
        version: 1,
        familyName: ctx.familyName,
        limit: AUDIT_LOG_LIMIT,
        updatedAt: entry.time,
        entries,
      };
      await writeEntries(storage, payload);
    });
    notifyUpdated(storage, ctx.familyName);
  } catch (err) {
    console.warn('记录操作日志失败:', err);
  }
}

/** 读取日志（按时间正序，最旧的在前） */
export async function readAuditLogs(ctx: AuditLogContext = {}): Promise<AuditLogEntry[]> {
  const storage = resolveStorage(ctx);
  return await readEntries(storage);
}

/** 日志时间显示：YYYY-MM-DD HH:mm:ss */
export function formatAuditTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
