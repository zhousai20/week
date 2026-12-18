// 谱脉 — 网页端服务器档案读写
//
// 支持两种服务器存储格式：
//   1. 单文件 .yrj（桌面版「另存为 → YRJ 档案」导出的容器格式）
//   2. 文件夹档案 <目录>/project.yrp + media/** + sync.json
//      （与桌面版本地工作区目录格式相同，两端共用同一份数据）
//
// 网页端编辑后可直接写回服务器（nginx dav_module 提供 PUT）：
//   - .yrj 档案：重新打包整个容器 PUT 覆盖
//   - 文件夹档案：PUT project.yrp + 新增媒体文件 + 更新 sync.json
//     （sync.json 的 projectUpdatedAt 让桌面版同步时能检测到网页端的修改）

import type { FamilyProject, Person } from '../types';
import { yrjDecryptGcm } from './yrjCrypto';
import { sha256, hasWebUnlock, hasWebViewUnlock, webUnlockScope } from './index';
import {
  ARCHIVE_DECRYPT_ERROR,
  archivePassword,
  archiveRequiresEncryption,
  forgetArchivePassword,
  isSealed,
  openSealedBytes,
  rememberArchivePassword,
  sealBytes,
} from './archiveCrypto';

const DATA_BASE = '/data/';
const MAGIC = [0x59, 0x49, 0x52, 0x41, 0x4e, 0x4a, 0x49, 0x00]; // "YIRANJI\0"
const HEADER_SIZE = 57;
const YRP_MAGIC = [0x59, 0x49, 0x52, 0x41, 0x4e, 0x4a, 0x50, 0x00]; // "YIRANJP\0"
const YRP_HEADER_SIZE = 16;

/** 文件夹档案内的历史版本快照目录与文件名（v-<旧版本修改时间戳毫秒>.yrp） */
const HISTORY_DIR = 'history/';
const HISTORY_NAME_RE = /^v-(\d+)\.yrp$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 首页历史版本 5 个时间槽位（minAgeMs：快照至少经过这么久才算该槽位） */
const HISTORY_SLOTS: Array<{ key: HistorySlotKey; label: string; minAgeMs: number }> = [
  { key: 'latest', label: '最近一次修改', minAgeMs: 0 },
  { key: 'day', label: '前一天修改', minAgeMs: DAY_MS },
  { key: 'week', label: '前一周修改', minAgeMs: 7 * DAY_MS },
  { key: 'month', label: '前一个月修改', minAgeMs: 30 * DAY_MS },
  { key: 'year', label: '前一年修改', minAgeMs: 365 * DAY_MS },
];

export type HistorySlotKey = 'latest' | 'day' | 'week' | 'month' | 'year';

export interface ServerHistoryVersion {
  /** 该版本修改时间（旧 project.yrp 的 Last-Modified，毫秒） */
  ts: number;
  url: string;
  size: number;
}

export interface ServerHistorySlot {
  key: HistorySlotKey;
  label: string;
  version: ServerHistoryVersion | null;
}

export interface ServerHistoryInfo {
  /** 当前档案的编辑密码哈希（未设置编辑密码时为空） */
  editPasswordHash?: string;
  /** 当前档案的家谱名（用于解锁 scope 计算） */
  familyName?: string;
  slots: ServerHistorySlot[];
}

export type ServerTargetKind = 'file' | 'dir';

/** 打开服务器家谱后获得的权限：view=只读浏览，edit=可编辑 */
export type ServerUnlockMode = 'view' | 'edit';

export interface LoadedServerProject {
  project: FamilyProject;
  unlock: ServerUnlockMode;
}

export interface ServerProjectEntry {
  kind: ServerTargetKind;
  fileName: string;
  title: string;
  url: string;
  mtime: string;
  size: number;
}

/** 服务器上的保存目标（导入后记录，保存时使用） */
export interface ServerTarget {
  kind: ServerTargetKind;
  name: string;
}

interface MediaRef {
  relPath: string;
  originalPath: string;
}

/** 渲染用 src（blob: 或 /data/...）→ 包内原始路径，保存时据此还原媒体引用 */
const mediaRefs = new Map<string, MediaRef>();

/** data URL 去重缓存：`档案目录名|dataURL` → 已上传的 media 相对路径（避免重复保存时同一张照片被复制成多个文件） */
const uploadedDataUrls = new Map<string, string>();

function isYrpMagic(data: Uint8Array): boolean {
  if (data.length < YRP_HEADER_SIZE) return false;
  return YRP_MAGIC.every((b, i) => data[i] === b);
}

/** 从任意媒体路径中提取 media/ 之后的相对路径 */
function extractMediaRel(value: string): string {
  const posix = value.replace(/\\/g, '/');
  const idx = posix.lastIndexOf('/media/');
  const rel = idx >= 0 ? posix.slice(idx + '/media/'.length) : posix.split('/').pop() || '';
  return rel.replace(/^\/+/, '');
}

/** 相对路径逐段编码（保留 / 分隔） */
function encodeRelPath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

function encodeYrp(project: FamilyProject): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(project, null, 2));
  const out = new Uint8Array(YRP_HEADER_SIZE + json.length);
  out.set(YRP_MAGIC, 0);
  new DataView(out.buffer).setUint32(8, 1, true);
  out.set(json, YRP_HEADER_SIZE);
  return out;
}

/**
 * 读取服务器上的档案字节；若为加密信封则用口令解开（明文档案原样返回）。
 * 档案名用目录名/文件名，口令按档案名保活；用新输入的口令解开后写回保活。
 */
export async function fetchArchiveBytes(
  url: string,
  targetName: string,
  password?: string,
  allowMissing = false
): Promise<{ bytes: Uint8Array; sealed: boolean }> {
  const res = await fetch(url, { cache: 'no-store' });
  if (allowMissing && res.status === 404) return { bytes: new Uint8Array(0), sealed: false };
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
  const raw = new Uint8Array(await res.arrayBuffer());
  if (!isSealed(raw)) return { bytes: raw, sealed: false };

  const vault = archivePassword(targetName);
  const candidate = password || vault;
  if (!candidate) throw new Error(ARCHIVE_DECRYPT_ERROR);
  try {
    const plain = await openSealedBytes(raw, candidate);
    if (!password || password !== vault) rememberArchivePassword(targetName, candidate);
    return { bytes: plain, sealed: true };
  } catch (err) {
    // 保活的口令失效（例如别的设备改了口令）：清掉，让界面重新弹框
    if (vault && (!password || password === vault)) {
      forgetArchivePassword(targetName);
      throw new Error(ARCHIVE_DECRYPT_ERROR);
    }
    throw err;
  }
}

/**
 * 按档案要求决定是否加密文本：设了解密口令的档案一律密封保存。
 * 只用「解密口令」（打开档案时进保活的那把）；外部传入的口令必须能对上
 * meta.viewPasswordHash 才采信，避免误用编辑密码把密文换成另一把钥匙。
 * 密封但拿不到口令时拒绝保存，避免把明文写回覆盖服务器上的密文档案。
 */
export async function sealTextForWrite(
  targetName: string,
  viewPasswordHash: string | undefined,
  bytes: Uint8Array,
  password?: string
): Promise<Uint8Array> {
  if (!archiveRequiresEncryption(viewPasswordHash)) return bytes;
  let candidate = archivePassword(targetName);
  if (!candidate && password && (await sha256(password)) === viewPasswordHash) candidate = password;
  if (!candidate) {
    throw new Error('该家谱已启用解密口令，但本机没有可用口令：请重新打开家谱并输入解密口令后再保存。');
  }
  rememberArchivePassword(targetName, candidate);
  return sealBytes(targetName, bytes as Uint8Array<ArrayBuffer>, candidate);
}

/**
 * 换解密口令时重写服务器上的文本数据，返回各类文件的处理数量。
 *
 * 换钥只针对「持续读写」的两份：project.yrp 与 logs.json——它们必须跟新口令一致，
 * 否则新口令打不开当前档案。**已密封的历史版本一律原样保留**：历史是快照，
 * 跟着换钥没有好处，却有明确坏处——拿到解锁状态的人一改口令，旧历史就被改写成
 * 只有新口令能开，等于借改口令把历史清掉；不重密封，历史就仍然绑定在它当时的
 * 口令上，知情人随时解得开。明文的历史版本（加密启用前的老快照）补密封，别在
 * 密文档案旁边留明文口。取消口令时也不删旧密文，只是它们需要当时的口令才能打开。
 */
export async function resealServerArchive(
  target: ServerTarget,
  oldPassword: string,
  newPassword: string | null
): Promise<{ resealed: number; sealedHistory: number; keptHistory: number }> {
  if (target.kind !== 'dir') return { resealed: 0, sealedHistory: 0, keptHistory: 0 };
  const dirUrl = serverDirUrl(target.name);
  const versions = await listHistoryVersions(dirUrl);

  let resealed = 0;
  for (const url of [dirUrl + 'project.yrp', dirUrl + 'logs.json']) {
    let res: Response;
    try {
      res = await fetch(url, { cache: 'no-store' });
    } catch {
      throw new Error('无法连接服务器数据目录，口令未修改。');
    }
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`读取 ${url.split('/').pop()} 失败（HTTP ${res.status}），口令未修改。`);
    const raw = new Uint8Array(await res.arrayBuffer());
    let plain: Uint8Array = raw;
    if (isSealed(raw)) {
      try {
        plain = await openSealedBytes(raw, oldPassword);
      } catch {
        throw new Error('原解密口令不正确，无法重新加密档案。');
      }
    }
    if (!newPassword) {
      if (!isSealed(raw)) continue;
      await putBytes(url, plain);
      resealed++;
      continue;
    }
    if (bytesEqual(plain, raw)) continue;
    await putBytes(url, await sealBytes(target.name, plain as Uint8Array<ArrayBuffer>, newPassword));
    resealed++;
  }

  let sealedHistory = 0;
  let keptHistory = 0;
  for (const v of versions) {
    try {
      const res = await fetch(v.url, { cache: 'no-store' });
      if (!res.ok) continue;
      const raw = new Uint8Array(await res.arrayBuffer());
      if (isSealed(raw)) {
        keptHistory++;
        continue;
      }
      if (!newPassword) {
        keptHistory++;
        continue;
      }
      await putBytes(v.url, await sealBytes(target.name, raw as Uint8Array<ArrayBuffer>, newPassword));
      sealedHistory++;
    } catch {
      // 单个历史版本处理失败不影响口令已改这件事，下次保存的快照逻辑仍会密封
    }
  }

  if (newPassword) rememberArchivePassword(target.name, newPassword);
  else forgetArchivePassword(target.name);
  return { resealed, sealedHistory, keptHistory };
}

function rewriteMediaPaths(project: FamilyProject, resolve: (value: string) => string): void {
  const fix = (value?: string): string | undefined => {
    if (!value) return value;
    if (value.startsWith('data:') || value.startsWith('blob:') || value.startsWith('http')) return value;
    return resolve(value);
  };

  Object.values(project.persons || {}).forEach((person: Person) => {
    person.avatar = fix(person.avatar);
    person.avatarRect = fix(person.avatarRect);
    (person.photos || []).forEach((photo) => {
      photo.path = fix(photo.path) as string;
    });
    (person.audioFiles || []).forEach((audio) => {
      audio.path = fix(audio.path) as string;
    });
    (person.videoFiles || []).forEach((video) => {
      video.path = fix(video.path) as string;
      video.thumbnail = fix(video.thumbnail);
    });
  });
}

/** 异步版：保存前遍历媒体字段做还原（blob → 包内路径 / data: → 新 media 文件） */
async function rewriteMediaPathsAsync(project: FamilyProject, resolve: (value: string) => Promise<string>): Promise<void> {
  const fix = async (value?: string): Promise<string | undefined> => {
    if (!value) return value;
    return resolve(value);
  };

  for (const person of Object.values(project.persons || {}) as Person[]) {
    person.avatar = await fix(person.avatar);
    person.avatarRect = await fix(person.avatarRect);
    for (const photo of person.photos || []) {
      photo.path = (await fix(photo.path)) as string;
    }
    for (const audio of person.audioFiles || []) {
      audio.path = (await fix(audio.path)) as string;
    }
    for (const video of person.videoFiles || []) {
      video.path = (await fix(video.path)) as string;
      video.thumbnail = await fix(video.thumbnail);
    }
  }
}

/**
 * MIME → 服务器上的文件扩展名。
 * 必须是 nginx mime.types 认识、且浏览器能直接播放的常见扩展名：
 * iOS 录制/拍摄的 video/quicktime 若按子类型写成 .quicktime，服务端只能返回
 * application/octet-stream，手机浏览器就不会播放视频。
 */
export const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'video/mp4': 'mp4',
  'video/mpeg': 'mpg',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/x-msvideo': 'avi',
  'video/x-matroska': 'mkv',
  'video/webm': 'webm',
  'video/3gpp': '3gp',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/basic': 'au',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/amr': 'amr',
  'audio/ogg': 'ogg',
  'audio/quicktime': 'mov',
};

/** data URL → media 相对路径 + 字节 */
function dataUrlToMediaFile(dataUrl: string): { relPath: string; bytes: Uint8Array } {  const match = dataUrl.match(/^data:([^;,]+)[^,]*,(.*)$/s);
  const mime = match ? match[1].toLowerCase() : 'image/jpeg';
  const payload = match ? match[2] : dataUrl;
  const isB64 = /;base64/.test(dataUrl.slice(0, 100)) || dataUrl.includes(';base64,');
  let bytes: Uint8Array;
  if (isB64) {
    const binary = atob(payload);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(payload));
  }
  const kind = mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'photo';
  const ext = MIME_EXT[mime] || 'bin';
  const id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 12);
  return { relPath: `${kind}/${id}.${ext}`, bytes };
}

function countMediaRefs(project: FamilyProject): number {
  let n = 0;
  Object.values(project.persons || {}).forEach((person: Person) => {
    if (person.avatar) n++;
    if (person.avatarRect) n++;
    n += (person.photos || []).length;
    n += (person.audioFiles || []).length;
    n += (person.videoFiles || []).length;
  });
  return n;
}

async function putBytes(url: string, bytes: Uint8Array): Promise<void> {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes as unknown as BlobPart,
  });
  if (!res.ok) {
    throw new Error(`保存失败（HTTP ${res.status}），请检查服务器数据目录是否允许写入`);
  }
}

/** 文件夹档案中媒体文件在服务器上的渲染 URL */
export function serverMediaUrl(dirName: string, relPath: string): string {
  return DATA_BASE + encodeURIComponent(dirName) + '/media/' + encodeRelPath(relPath);
}

/**
 * 网页版：把新添加的媒体直接上传到服务器档案的 media 目录。
 * 返回可直接渲染的 /data/ URL；工程里引用该 URL 后，保存时无需再搬运字节，
 * 也避免把大体积 base64 留在工程状态/本地缓存中。
 */
export async function uploadServerMedia(
  target: ServerTarget,
  relPath: string,
  bytes: Uint8Array
): Promise<string> {
  const url = serverMediaUrl(target.name, relPath);
  await putBytes(url, bytes);
  mediaRefs.set(url, { relPath, originalPath: `/media/${relPath}` });
  return url;
}

/**
 * 网页版：登记服务器上已存在的媒体文件（转码换了文件名后指向新路径），返回渲染 URL。
 * 不搬运字节，只建立 URL → 工程内 /media/ 引用的映射，保存时才能正确回填。
 */
export function bindServerMedia(target: ServerTarget, relPath: string): string {
  const url = serverMediaUrl(target.name, relPath);
  mediaRefs.set(url, { relPath, originalPath: `/media/${relPath}` });
  return url;
}

/** 网页版：删除服务器上的媒体文件（尽力而为，失败仅记录日志） */
export async function deleteServerMedia(renderUrl: string): Promise<void> {
  if (!renderUrl.startsWith(DATA_BASE)) return;
  try {
    const res = await fetch(renderUrl, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      console.warn(`删除服务器媒体失败（HTTP ${res.status}）:`, renderUrl);
    }
  } catch (err) {
    console.warn('删除服务器媒体失败:', err);
  } finally {
    mediaRefs.delete(renderUrl);
  }
}

/** 解包 .yrj 字节流（必要时用密码解密），返回可直接渲染的工程数据 */
export async function unpackYrjBytes(bytes: Uint8Array<ArrayBuffer>, password?: string): Promise<FamilyProject> {
  if (bytes.length <= HEADER_SIZE || !MAGIC.every((b, i) => bytes[i] === b)) {
    throw new Error('不是有效的谱脉 YRJ 档案文件');
  }
  const flags = bytes[12];
  const encrypted = (flags & 1) === 1;
  let zipBytes: Uint8Array;

  if (encrypted) {
    if (!password) throw new Error('PASSWORD_REQUIRED_OR_INCORRECT');
    const salt = bytes.slice(13, 45);
    const iv = bytes.slice(45, 57);
    const cipher = bytes.slice(HEADER_SIZE);
    try {
      zipBytes = await yrjDecryptGcm(password, salt, iv, cipher);
    } catch {
      throw new Error('PASSWORD_REQUIRED_OR_INCORRECT');
    }
  } else {
    zipBytes = bytes.slice(HEADER_SIZE);
  }

  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(zipBytes);
  const yrpFile = zip.file('project.yrp');
  if (!yrpFile) throw new Error('YRJ 档案中缺少工程数据（project.yrp）');
  const yrpBytes = await yrpFile.async('uint8array');
  if (!isYrpMagic(yrpBytes)) throw new Error('工程数据文件头无效');
  const project = JSON.parse(new TextDecoder().decode(yrpBytes.slice(YRP_HEADER_SIZE))) as FamilyProject;

  // 内嵌媒体 → blob URL（按 media/ 之后的相对路径索引，兼顾 Windows/POSIX 来源）
  const mediaUrls = new Map<string, string>();
  const mediaFiles = Object.keys(zip.files).filter((name) => name.startsWith('media/') && !zip.files[name].dir);
  for (const name of mediaFiles) {
    const data = await zip.files[name].async('uint8array');
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    const mime =
      ext === '.png' ? 'image/png'
      : ext === '.webp' ? 'image/webp'
      : ext === '.gif' ? 'image/gif'
      : ext === '.svg' ? 'image/svg+xml'
      : ext === '.mp4' ? 'video/mp4'
      : ext === '.mov' || ext === '.m4v' || ext === '.quicktime' ? 'video/quicktime'
      : ext === '.webm' ? 'video/webm'
      : ext === '.mp3' ? 'audio/mpeg'
      : ext === '.wav' ? 'audio/wav'
      : ext === '.m4a' ? 'audio/mp4'
      : ext === '.aac' ? 'audio/aac'
      : ext === '.ogg' ? 'audio/ogg'
      : 'image/jpeg';
    const url = URL.createObjectURL(new Blob([data as unknown as BlobPart], { type: mime }));
    mediaUrls.set(name.slice('media/'.length), url);
  }
  rewriteMediaPaths(project, (original) => {
    const rel = extractMediaRel(original);
    const url = mediaUrls.get(rel);
    if (!url) return original;
    mediaRefs.set(url, { relPath: rel, originalPath: original });
    return url;
  });

  return project;
}

/** 列出服务器数据目录中的家谱档案：
 *  - 单文件 .yrj / .json
 *  - 含 project.yrp 的子目录（桌面版 WebDAV 同步的文件夹档案）
 */
export async function fetchServerProjects(): Promise<ServerProjectEntry[]> {
  const res = await fetch(DATA_BASE, { cache: 'no-store' });
  if (!res.ok) throw new Error(`无法连接数据目录（HTTP ${res.status}）`);
  const list = (await res.json()) as Array<{ name: string; type: string; mtime?: string; size?: number }>;

  const entries: ServerProjectEntry[] = list
    .filter(
      (item) =>
        item.type === 'file' &&
        /\.(yrj|json)$/i.test(item.name) &&
        !/\.logs\.json$/i.test(item.name)
    )
    .map((item) => ({
      kind: 'file' as const,
      fileName: item.name,
      title: item.name.replace(/\.(yrj|json)$/i, ''),
      url: DATA_BASE + encodeURIComponent(item.name),
      mtime: item.mtime || '',
      size: item.size || 0,
    }));

  // 探测子目录是否为文件夹档案（含 project.yrp）
  const dirs = list.filter((item) => item.type === 'directory');
  const dirEntries = await Promise.all(
    dirs.map(async (dir): Promise<ServerProjectEntry | null> => {
      const dirUrl = DATA_BASE + encodeURIComponent(dir.name) + '/';
      try {
        const head = await fetch(dirUrl + 'project.yrp', { method: 'HEAD', cache: 'no-store' });
        if (!head.ok) return null;
        return {
          kind: 'dir',
          fileName: dir.name,
          title: dir.name,
          url: dirUrl,
          mtime: head.headers.get('Last-Modified') || dir.mtime || '',
          size: Number(head.headers.get('Content-Length')) || 0,
        };
      } catch {
        return null;
      }
    })
  );

  return [...entries, ...dirEntries.filter((e): e is ServerProjectEntry => e !== null)].sort((a, b) =>
    (b.mtime || '').localeCompare(a.mtime || '')
  );
}

/**
 * 判定打开服务器家谱后能获得的权限：
 * - 设置了只读密码：打开时必须输入密码；只读密码 → 只读浏览，编辑密码 → 可编辑
 * - 未设置只读密码：直接进入家谱树；设有编辑密码时先只读浏览（编辑需输入编辑密码）
 */
async function resolveUnlockMode(
  project: FamilyProject,
  password: string | undefined,
  serverName: string
): Promise<ServerUnlockMode> {
  const viewHash = project.meta.viewPasswordHash;
  const editHash = project.meta.hasPassword ? project.meta.passwordHash : undefined;
  const scope = webUnlockScope(project.meta.familyName, serverName);
  // 本地已用编辑密码解锁：直接获得编辑权限
  if (hasWebUnlock(scope)) return 'edit';
  if (!viewHash) {
    return editHash ? 'view' : 'edit';
  }
  // 本地已记住只读密码（最长保活）：直接只读浏览
  if (hasWebViewUnlock(scope)) return 'view';
  if (!password) throw new Error('PASSWORD_REQUIRED_OR_INCORRECT');
  const inputHash = await sha256(password);
  if (inputHash === viewHash) return 'view';
  if (editHash && inputHash === editHash) return 'edit';
  throw new Error('PASSWORD_REQUIRED_OR_INCORRECT');
}

/** 下载并解包服务器上的某个家谱档案 */
export async function loadServerProject(entry: ServerProjectEntry, password?: string): Promise<LoadedServerProject> {
  if (entry.kind === 'dir') {
    const { bytes, sealed } = await fetchArchiveBytes(entry.url + 'project.yrp', entry.fileName, password);
    if (!isYrpMagic(bytes)) throw new Error('工程数据文件头无效');
    const project = JSON.parse(new TextDecoder().decode(bytes.slice(YRP_HEADER_SIZE))) as FamilyProject;
    if (!project.meta || !project.persons) throw new Error('不是有效的谱脉家谱档案');
    const unlock = await resolveUnlockMode(project, password, entry.fileName);
    // 密文档案：能解开即已拿到读取权，本机按只读保活（口令本身另存，供保存与历史版本使用）
    if (sealed) rememberArchivePassword(entry.fileName, password || archivePassword(entry.fileName));
    // 媒体直接引用服务器 URL（不占内存），同时记录映射供保存时还原
    rewriteMediaPaths(project, (original) => {
      const rel = extractMediaRel(original);
      if (!rel) return original;
      const src = entry.url + 'media/' + encodeRelPath(rel);
      mediaRefs.set(src, { relPath: rel, originalPath: original });
      return src;
    });
    return { project, unlock };
  }

  const res = await fetch(entry.url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (entry.fileName.toLowerCase().endsWith('.yrj')) {
    // 加密档案解密即拥有编辑权
    const project = await unpackYrjBytes(bytes, password);
    return { project, unlock: 'edit' };
  }
  const project = JSON.parse(new TextDecoder().decode(bytes)) as FamilyProject;
  if (!project.meta || !project.persons) throw new Error('不是有效的谱脉家谱 JSON 文件');
  const unlock = await resolveUnlockMode(project, password, entry.fileName);
  return { project, unlock };
}

/**
 * 保存前整理工程数据：
 *  - blob:（.yrj 加载的媒体）→ 取回字节，路径还原为包内原始路径
 *  - /data/ 媒体（文件夹档案）→ 无需上传，路径还原为原绝对路径
 *  - data:（网页新上传的媒体）→ 转成 media 新文件，路径写为 /media/<相对>
 */
async function packProjectForSave(
  project: FamilyProject,
  /** 目录型档案的目录名；null 表示文件型档案（整包保存，不做 data URL 去重） */
  mediaScope: string | null
): Promise<{
  packed: FamilyProject;
  media: Map<string, Uint8Array>;
  freshMedia: Set<string>;
}> {
  const packed = JSON.parse(JSON.stringify(project)) as FamilyProject;
  const media = new Map<string, Uint8Array>();
  const freshMedia = new Set<string>();

  await rewriteMediaPathsAsync(packed, async (value) => {
    if (value.startsWith('blob:')) {
      const ref = mediaRefs.get(value);
      if (!ref) return value;
      if (!media.has(ref.relPath)) {
        const buf = new Uint8Array(await (await fetch(value)).arrayBuffer());
        media.set(ref.relPath, buf);
      }
      return ref.originalPath;
    }
    if (value.startsWith('/data/') && value.includes('/media/')) {
      const ref = mediaRefs.get(value);
      if (ref) return ref.originalPath;
      const rel = extractMediaRel(value);
      return rel ? `/media/${rel}` : value;
    }
    if (value.startsWith('data:')) {
      // 同一档案的同一 data URL 只上传一次：重复保存时复用已上传的相对路径
      const cacheKey = mediaScope ? `${mediaScope}|${value}` : null;
      if (cacheKey) {
        const cached = uploadedDataUrls.get(cacheKey);
        if (cached) return `/media/${cached}`;
      }
      const { relPath, bytes } = dataUrlToMediaFile(value);
      if (cacheKey) uploadedDataUrls.set(cacheKey, relPath);
      media.set(relPath, bytes);
      freshMedia.add(relPath);
      return `/media/${relPath}`;
    }
    return value;
  });

  return { packed, media, freshMedia };
}

/**
 * 保存前把服务器上当前的 project.yrp 留存为历史版本，并按时间桶清理多余快照。
 * 档案要求加密时留存副本也必须是密文：正常情况服务器上的旧文件本来就是密文，
 * 原样留存即可；只有「旧文件还是明文、而档案已启用只读密码」这个转换窗口
 * （刚设口令的那次保存、或换钥中途失败）需要先密封再写，密封不了就跳过留存，
 * 绝不在密文档案旁边留一份可直接读出的旧家谱。
 */
async function snapshotHistoryBeforeSave(
  dirName: string,
  dirUrl: string,
  newYrpBytes: Uint8Array,
  viewPasswordHash?: string,
  password?: string
): Promise<void> {
  try {
    const res = await fetch(dirUrl + 'project.yrp', { cache: 'no-store' });
    if (!res.ok) return;
    const oldBytes = new Uint8Array(await res.arrayBuffer());
    // 密文档案每次密封的 salt/iv 都不同，内容比较要在明文之间做，留存仍保存原密文
    let compareBase: Uint8Array = oldBytes;
    let storeBytes: Uint8Array = oldBytes;
    if (isSealed(oldBytes)) {
      try {
        compareBase = await openSealedBytes(oldBytes, archivePassword(dirName));
      } catch {
        compareBase = oldBytes;
      }
    } else if (archiveRequiresEncryption(viewPasswordHash)) {
      // 明文旧内容 + 档案已要求加密：密封后才允许进历史目录
      storeBytes = await sealTextForWrite(dirName, viewPasswordHash, oldBytes, password);
    }
    if (bytesEqual(compareBase, newYrpBytes)) return;
    let ts = Date.parse(res.headers.get('Last-Modified') || '');
    if (!Number.isFinite(ts) || ts <= 0) ts = Date.now();
    if (ts > Date.now()) ts = Date.now();
    await putBytes(dirUrl + HISTORY_DIR + `v-${ts}.yrp`, storeBytes);
    await pruneHistoryVersions(dirUrl);
  } catch (err) {
    // 历史版本只是兜底，失败不影响正常保存
    console.warn('保存历史版本失败（不影响正常保存）:', err);
  }
}

/** 写入 sync.json：更新时间与桌面版同步机制对齐 */
async function updateServerSyncMeta(
  dirUrl: string,
  familyName: string,
  project: FamilyProject,
  projectSize: number
): Promise<void> {
  try {
    const metaRes = await fetch(dirUrl + 'sync.json', { cache: 'no-store' });
    const prev = metaRes.ok ? await metaRes.json() : {};
    const meta = {
      revision: (Number(prev?.revision) || 0) + 1,
      updatedAt: new Date().toISOString(),
      projectUpdatedAt: project.meta.updatedAt || new Date().toISOString(),
      device: '网页版',
      mediaCount: countMediaRefs(project),
      familyName,
      projectSize,
    };
    await putBytes(dirUrl + 'sync.json', new TextEncoder().encode(JSON.stringify(meta, null, 2)));
  } catch {
    // 元信息写入失败不阻塞保存（下次桌面版推送会补上）
  }
}

/** 把当前工程保存回服务器（file 格式整包 PUT；dir 格式写 project.yrp + 新媒体 + sync.json） */
export async function saveServerProject(
  target: ServerTarget,
  project: FamilyProject,
  password?: string
): Promise<{ savedMedia: number }> {
  const { packed, media, freshMedia } = await packProjectForSave(
    project,
    target.kind === 'dir' ? target.name : null
  );

  if (target.kind === 'file') {
    const { buildYrjBytes } = await import('./yrjBrowser');
    const bytes = await buildYrjBytes(packed, password, media);
    await putBytes(DATA_BASE + encodeURIComponent(target.name), bytes);
    return { savedMedia: media.size };
  }

  const dirUrl = DATA_BASE + encodeURIComponent(target.name) + '/';

  // 新增媒体逐个上传（已存在的服务器文件不动）；失败时清空去重缓存，保证重试会重新上传
  let savedMedia = 0;
  try {
    for (const rel of freshMedia) {
      const bytes = media.get(rel);
      if (!bytes) continue;
      await putBytes(dirUrl + 'media/' + encodeRelPath(rel), bytes);
      savedMedia++;
    }
  } catch (err) {
    uploadedDataUrls.clear();
    throw err;
  }

  // 工程数据：覆盖前先把旧版本存入历史版本
  const yrpBytes = encodeYrp(packed);
  await snapshotHistoryBeforeSave(target.name, dirUrl, yrpBytes, packed.meta?.viewPasswordHash, password);
  // 密封只用「解密口令」（打开档案时存进保活），不能用传进来的编辑密码，
  // 否则编辑后写回的密文换了一把钥匙，下次用解密口令反而打不开。
  await putBytes(
    dirUrl + 'project.yrp',
    await sealTextForWrite(target.name, packed.meta?.viewPasswordHash, yrpBytes, password)
  );

  await updateServerSyncMeta(dirUrl, packed.meta.familyName || target.name, packed, yrpBytes.length);

  return { savedMedia };
}

/** 清理为可用的档案目录名（去掉路径分隔符与非法字符） */
function sanitizeDirName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const name = cleaned.slice(0, 60).trim() || '谱脉家谱';
  return name === '.' || name === '..' ? '谱脉家谱' : name;
}

/** 读取服务器数据目录已有名称（失败时返回空列表，不阻塞创建） */
async function listServerDataNames(): Promise<string[]> {
  try {
    const res = await fetch(DATA_BASE, { cache: 'no-store' });
    if (res.ok) {
      const list = (await res.json()) as Array<{ name?: string }>;
      return list.map((item) => String(item?.name || '')).filter(Boolean);
    }
  } catch {
    // 列目录失败时不阻塞创建，直接尝试使用基础名称
  }
  return [];
}

/** 选一个未占用的目录名：重名时自动追加序号（-2、-3…） */
async function pickServerDirName(base: string): Promise<string> {
  const existingNames = await listServerDataNames();
  const existingLower = new Set(existingNames.map((n) => n.toLowerCase()));
  const isTaken = (name: string) => existingLower.has(name.toLowerCase()) || existingNames.includes(name);
  let name = base;
  for (let i = 2; isTaken(name) && i < 1000; i++) {
    name = `${base}-${i}`;
  }
  return name;
}

/**
 * 网页版新建家谱：在服务器数据目录创建新的文件夹档案
 * （<家谱名>/project.yrp + sync.json），目录重名时自动追加序号（-2、-3…）。
 */
export async function createServerProjectDir(project: FamilyProject, password?: string): Promise<ServerTarget> {
  const fallbackName = project.meta?.surname ? `${project.meta.surname}氏家谱` : '谱脉家谱';
  const name = await pickServerDirName(sanitizeDirName(project.meta?.familyName || fallbackName));
  const target: ServerTarget = { kind: 'dir', name };
  await saveServerProject(target, project, password);
  return target;
}

/**
 * 网页版导入本地 .yrj 档案：解包展开为服务器文件夹档案
 * （<目录>/project.yrp + media/** + sync.json），而不是把 .yrj 原样存成单文件。
 * 目录以导入文件名命名（重名时自动追加序号，如 周氏-2）。
 */
export async function saveYrjProjectAsServerDir(
  fileName: string,
  project: FamilyProject,
  password?: string
): Promise<ServerTarget> {
  const base = sanitizeDirName(fileName.replace(/\.yrj$/i, '').trim() || project.meta?.familyName || '');
  const name = await pickServerDirName(base);
  const target: ServerTarget = { kind: 'dir', name };

  // 档案自带的只读密码即服务器上的解密口令：先确认口令对得上，再上传任何媒体，
  // 否则宁可中断，也不要出现「明文写回 + 口令校验不过」的半导入状态。
  if (project.meta?.viewPasswordHash) {
    if (!password || (await sha256(password)) !== project.meta.viewPasswordHash) {
      throw new Error('导入的档案设有只读密码，请用该密码打开后再导入（它会作为服务器档案的解密口令）。');
    }
    rememberArchivePassword(name, password);
  }
  const dirUrl = DATA_BASE + encodeURIComponent(name) + '/';

  // 解包出的媒体（blob: / data:）上传到 <目录>/media/**，并把工程里的路径改写为服务器 URL
  const uploadedBlobs = new Map<string, string>();
  const uploadedDataUrls = new Map<string, string>();
  await rewriteMediaPathsAsync(project, async (value) => {
    if (value.startsWith('blob:')) {
      const cached = uploadedBlobs.get(value);
      if (cached) return cached;
      const ref = mediaRefs.get(value);
      if (!ref) return value;
      const bytes = new Uint8Array(await (await fetch(value)).arrayBuffer());
      const url = dirUrl + 'media/' + encodeRelPath(ref.relPath);
      await putBytes(url, bytes);
      uploadedBlobs.set(value, url);
      mediaRefs.set(url, { relPath: ref.relPath, originalPath: ref.originalPath });
      return url;
    }
    if (value.startsWith('data:')) {
      const cached = uploadedDataUrls.get(value);
      if (cached) return cached;
      const { relPath, bytes } = dataUrlToMediaFile(value);
      const url = dirUrl + 'media/' + encodeRelPath(relPath);
      await putBytes(url, bytes);
      uploadedDataUrls.set(value, url);
      mediaRefs.set(url, { relPath, originalPath: `/media/${relPath}` });
      return url;
    }
    return value;
  });
  // 全部改写完成后释放解包时创建的 blob URL
  for (const blobUrl of uploadedBlobs.keys()) {
    mediaRefs.delete(blobUrl);
    URL.revokeObjectURL(blobUrl);
  }

  await saveServerProject(target, project, password);
  return target;
}

// ==================== 文件夹档案的历史版本 ====================

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function serverDirUrl(dirName: string): string {
  return DATA_BASE + encodeURIComponent(dirName) + '/';
}

/** 把工程中的媒体路径改写为服务器文件夹档案 URL，并登记保存时的还原映射 */
function rewriteMediaPathsToServer(project: FamilyProject, dirUrl: string): void {
  rewriteMediaPaths(project, (original) => {
    const rel = extractMediaRel(original);
    if (!rel) return original;
    const src = dirUrl + 'media/' + encodeRelPath(rel);
    mediaRefs.set(src, { relPath: rel, originalPath: original });
    return src;
  });
}

async function listHistoryVersions(dirUrl: string): Promise<ServerHistoryVersion[]> {
  try {
    const res = await fetch(dirUrl + HISTORY_DIR, { cache: 'no-store' });
    if (!res.ok) return [];
    const list = (await res.json()) as Array<{ name?: string; type?: string; size?: number }>;
    return list
      .filter((item) => item.type === 'file' && !!item.name && HISTORY_NAME_RE.test(item.name))
      .map((item) => {
        const name = item.name as string;
        const ts = Number(HISTORY_NAME_RE.exec(name)?.[1] || 0);
        return { ts, url: dirUrl + HISTORY_DIR + encodeURIComponent(name), size: item.size || 0 };
      })
      .filter((v) => v.ts > 0)
      .sort((a, b) => b.ts - a.ts);
  } catch {
    return [];
  }
}

/**
 * 历史版本保留策略（versions 按 ts 倒序）：
 *  - 最新一份始终保留（对应「最近一次修改」）
 *  - 1 天内的其余快照丢弃
 *  - 1~35 天：每个自然日保留最新一份（覆盖「前一天」「前一周」「前一个月」）
 *  - 35~400 天：每个自然月保留最新一份（→「前一年」）
 *  - 400 天以上：每个自然年保留最新一份，最多 5 年
 */
function selectHistoryKeep(versions: ServerHistoryVersion[], now: number): Set<ServerHistoryVersion> {
  const sorted = [...versions].sort((a, b) => b.ts - a.ts);
  const keep = new Set<ServerHistoryVersion>();
  const dayKeys = new Set<string>();
  const monthKeys = new Set<string>();
  const yearKeys = new Set<string>();
  sorted.forEach((v, idx) => {
    if (idx === 0) {
      keep.add(v);
      return;
    }
    const age = now - v.ts;
    if (age < DAY_MS) return;
    const d = new Date(v.ts);
    if (age < 35 * DAY_MS) {
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      if (!dayKeys.has(key)) {
        dayKeys.add(key);
        keep.add(v);
      }
    } else if (age < 400 * DAY_MS) {
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      if (!monthKeys.has(key)) {
        monthKeys.add(key);
        keep.add(v);
      }
    } else if (yearKeys.size < 5) {
      const key = `${d.getFullYear()}`;
      if (!yearKeys.has(key)) {
        yearKeys.add(key);
        keep.add(v);
      }
    }
  });
  return keep;
}

async function pruneHistoryVersions(dirUrl: string): Promise<void> {
  const versions = await listHistoryVersions(dirUrl);
  const keep = selectHistoryKeep(versions, Date.now());
  for (const v of versions) {
    if (keep.has(v)) continue;
    try {
      await fetch(v.url, { method: 'DELETE' });
    } catch {
      // 单个删除失败忽略，下次保存时再清理
    }
  }
}

function pickHistorySlots(versions: ServerHistoryVersion[], now: number): ServerHistorySlot[] {
  const sorted = [...versions].sort((a, b) => b.ts - a.ts);
  const used = new Set<ServerHistoryVersion>();
  return HISTORY_SLOTS.map((slot) => {
    const version = sorted.find((v) => !used.has(v) && now - v.ts >= slot.minAgeMs) || null;
    if (version) used.add(version);
    return { key: slot.key, label: slot.label, version };
  });
}

/** 首页历史版本弹窗数据：当前档案的编辑密码哈希 + 5 个时间槽位 */
export async function fetchServerHistoryInfo(entry: ServerProjectEntry): Promise<ServerHistoryInfo> {
  const dirUrl = entry.url;
  const [versions, loaded] = await Promise.all([
    listHistoryVersions(dirUrl),
    fetchArchiveBytes(dirUrl + 'project.yrp', entry.fileName),
  ]);
  const bytes = loaded.bytes;
  if (!isYrpMagic(bytes)) throw new Error('工程数据文件头无效');
  const project = JSON.parse(new TextDecoder().decode(bytes.slice(YRP_HEADER_SIZE))) as FamilyProject;
  const editPasswordHash =
    project.meta?.hasPassword && project.meta?.passwordHash ? project.meta.passwordHash : undefined;
  return {
    editPasswordHash,
    familyName: project.meta?.familyName,
    slots: pickHistorySlots(versions, Date.now()),
  };
}

/**
 * 读取历史版本快照的明文。历史可能密封在旧一代表口令下（改口令时刻意不重密封），
 * 所以先试本机保活口令，再试用户现填的口令；**解开成功也不写回保活**——旧口令一旦
 * 被当作当前解密口令，下一次自动保存就按它重新密封，档案会被换成另一把钥匙锁死。
 */
async function fetchHistoryBytes(url: string, dirName: string, password?: string): Promise<Uint8Array> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
  const raw = new Uint8Array(await res.arrayBuffer());
  if (!isSealed(raw)) return raw;
  const candidates = [...new Set([archivePassword(dirName), password].filter((c): c is string => !!c))];
  for (const candidate of candidates) {
    try {
      return await openSealedBytes(raw, candidate);
    } catch {
      // 这把不对，试下一个候选
    }
  }
  throw new Error(ARCHIVE_DECRYPT_ERROR);
}

/** 读取某个历史版本用于只读预览（媒体改写到服务器 URL） */
export async function loadServerHistoryVersion(
  dirName: string,
  versionUrl: string,
  password?: string
): Promise<FamilyProject> {
  const bytes = await fetchHistoryBytes(versionUrl, dirName, password);
  if (!isYrpMagic(bytes)) throw new Error('历史版本文件头无效');
  const project = JSON.parse(new TextDecoder().decode(bytes.slice(YRP_HEADER_SIZE))) as FamilyProject;
  if (!project.meta || !project.persons) throw new Error('不是有效的谱脉家谱档案');
  rewriteMediaPathsToServer(project, serverDirUrl(dirName));
  return project;
}

/**
 * 恢复到历史版本：先把当前版本存入历史（保证恢复本身也可回退），
 * 再把选中版本写回 project.yrp 并更新 sync.json。返回恢复后的工程（媒体为服务器 URL）。
 * 恢复的是当年的内容，不是当年的口令：口令字段一律沿用服务器当前档案的，
 * 否则把旧版本写回去会连同哈希一起回退，档案就换成旧钥匙锁死了。
 */
export async function restoreServerHistoryVersion(
  dirName: string,
  versionUrl: string,
  password?: string
): Promise<FamilyProject> {
  const bytes = await fetchHistoryBytes(versionUrl, dirName, password);
  if (!isYrpMagic(bytes)) throw new Error('历史版本文件头无效');
  const parsed = JSON.parse(new TextDecoder().decode(bytes.slice(YRP_HEADER_SIZE))) as FamilyProject;
  if (!parsed.meta || !parsed.persons) throw new Error('不是有效的谱脉家谱档案');

  const dirUrl = serverDirUrl(dirName);
  let currentMeta: FamilyProject['meta'] | undefined;
  try {
    const cur = await fetchArchiveBytes(dirUrl + 'project.yrp', dirName, undefined, true);
    if (cur.bytes.length && isYrpMagic(cur.bytes)) {
      currentMeta = (JSON.parse(new TextDecoder().decode(cur.bytes.slice(YRP_HEADER_SIZE))) as FamilyProject).meta;
    }
  } catch {
    // 读不到当前档案时按快照自带的口令字段处理，不阻断恢复
  }

  const restored: FamilyProject = {
    ...parsed,
    meta: {
      ...parsed.meta,
      updatedAt: new Date().toISOString(),
      viewPasswordHash: currentMeta ? currentMeta.viewPasswordHash : parsed.meta.viewPasswordHash,
      hasPassword: currentMeta ? currentMeta.hasPassword : parsed.meta.hasPassword,
      passwordHash: currentMeta ? currentMeta.passwordHash : parsed.meta.passwordHash,
    },
  };
  const yrpBytes = encodeYrp(restored);
  await snapshotHistoryBeforeSave(dirName, dirUrl, yrpBytes, restored.meta?.viewPasswordHash);
  await putBytes(
    dirUrl + 'project.yrp',
    await sealTextForWrite(dirName, restored.meta?.viewPasswordHash, yrpBytes)
  );
  await updateServerSyncMeta(dirUrl, restored.meta.familyName || dirName, restored, yrpBytes.length);
  rewriteMediaPathsToServer(restored, dirUrl);
  return restored;
}
