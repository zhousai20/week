// Week — 网页端服务器档案读写
//
// 支持两种服务器存储格式：
//   1. 单文件 .yrj（桌面版「另存为 → YRJ 档案」导出的容器格式）
//   2. 文件夹档案 <目录>/project.yrp + media/** + sync.json
//      （即桌面版「多设备同步」的 WebDAV 云端目录格式，两端共用同一份数据）
//
// 网页端编辑后可直接写回服务器（nginx dav_module 提供 PUT）：
//   - .yrj 档案：重新打包整个容器 PUT 覆盖
//   - 文件夹档案：PUT project.yrp + 新增媒体文件 + 更新 sync.json
//     （sync.json 的 projectUpdatedAt 让桌面版同步时能检测到网页端的修改）

import type { FamilyProject, Person } from '../types';

const DATA_BASE = '/data/';
const MAGIC = [0x59, 0x49, 0x52, 0x41, 0x4e, 0x4a, 0x49, 0x00]; // "YIRANJI\0"
const HEADER_SIZE = 57;
const YRP_MAGIC = [0x59, 0x49, 0x52, 0x41, 0x4e, 0x4a, 0x50, 0x00]; // "YIRANJP\0"
const YRP_HEADER_SIZE = 16;
const PBKDF2_ITERATIONS = 10000;

export type ServerTargetKind = 'file' | 'dir';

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

async function deriveDecryptKey(password: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

/** 把工程 JSON 中的媒体路径交给 resolve 改写（加载时→渲染 URL，保存时→包内路径） */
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

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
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
    throw new Error('不是有效的Week YRJ 档案文件');
  }
  const flags = bytes[12];
  const encrypted = (flags & 1) === 1;
  let zipBytes: Uint8Array;

  if (encrypted) {
    if (!password) throw new Error('PASSWORD_REQUIRED_OR_INCORRECT');
    const salt = bytes.slice(13, 45);
    const iv = bytes.slice(45, 57);
    const cipher = bytes.slice(HEADER_SIZE);
    const key = await deriveDecryptKey(password, salt);
    try {
      zipBytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher));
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
      : ext === '.webm' ? 'video/webm'
      : ext === '.mp3' ? 'audio/mpeg'
      : ext === '.wav' ? 'audio/wav'
      : ext === '.m4a' ? 'audio/mp4'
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
    .filter((item) => item.type === 'file' && /\.(yrj|json)$/i.test(item.name))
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

/** 下载并解包服务器上的某个家谱档案 */
export async function loadServerProject(entry: ServerProjectEntry, password?: string): Promise<FamilyProject> {
  if (entry.kind === 'dir') {
    const res = await fetch(entry.url + 'project.yrp', { cache: 'no-store' });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!isYrpMagic(bytes)) throw new Error('工程数据文件头无效');
    const project = JSON.parse(new TextDecoder().decode(bytes.slice(YRP_HEADER_SIZE))) as FamilyProject;
    if (!project.meta || !project.persons) throw new Error('不是有效的Week家谱档案');
    // 媒体直接引用服务器 URL（不占内存），同时记录映射供保存时还原
    rewriteMediaPaths(project, (original) => {
      const rel = extractMediaRel(original);
      if (!rel) return original;
      const src = entry.url + 'media/' + encodeRelPath(rel);
      mediaRefs.set(src, { relPath: rel, originalPath: original });
      return src;
    });
    return project;
  }

  const res = await fetch(entry.url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (entry.fileName.toLowerCase().endsWith('.yrj')) {
    return unpackYrjBytes(bytes, password);
  }
  const project = JSON.parse(new TextDecoder().decode(bytes)) as FamilyProject;
  if (!project.meta || !project.persons) throw new Error('不是有效的Week家谱 JSON 文件');
  return project;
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

  // 工程数据
  const yrpBytes = encodeYrp(packed);
  await putBytes(dirUrl + 'project.yrp', yrpBytes);

  // 同步元信息：更新时间与桌面版同步机制对齐，让它能检测到网页端的修改
  try {
    const metaRes = await fetch(dirUrl + 'sync.json', { cache: 'no-store' });
    const prev = metaRes.ok ? await metaRes.json() : {};
    const meta = {
      revision: (Number(prev?.revision) || 0) + 1,
      updatedAt: new Date().toISOString(),
      projectUpdatedAt: packed.meta.updatedAt || new Date().toISOString(),
      device: '网页版',
      mediaCount: countMediaRefs(packed),
      familyName: packed.meta.familyName || target.name,
      projectSize: yrpBytes.length,
    };
    await putBytes(dirUrl + 'sync.json', new TextEncoder().encode(JSON.stringify(meta, null, 2)));
  } catch {
    // 元信息写入失败不阻塞保存（下次桌面版推送会补上）
  }

  return { savedMedia };
}
