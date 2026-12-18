// Week — 无用照片/音视频等媒体清理（后台执行，切换页面不中断）
//
// 清理前会检查数据引用，只有「完全没有被调用」的媒体才会被删除：
//   1. 当前打开的家谱数据（实时状态）
//   2. 服务器上已保存的工程数据（project.yrp / .yrj 内嵌工程）
//   3. 页面 DOM 中正在显示/播放的媒体 URL
// 支持服务器文件夹档案（/data/<目录>/media/**）与单文件 .yrj 档案（重打包并保持加密）。

import type { FamilyProject } from '../types';
import { useFamilyStore } from '../store/familyStore';
import { useMediaCleanupStore, type MediaCleanupState } from '../store/mediaCleanupStore';
import { recordAuditLog, type AuditLogContext } from './auditLog';
import { fetchArchiveBytes, type ServerTarget } from './serverViewer';
import { yrjDecryptGcm, yrjEncryptGcm } from './yrjCrypto';
import { ARCHIVE_DECRYPT_ERROR } from './archiveCrypto';

const DATA_BASE = '/data/';
const MAGIC = [0x59, 0x49, 0x52, 0x41, 0x4e, 0x4a, 0x49, 0x00]; // "YIRANJI\0"
const YRP_MAGIC = [0x59, 0x49, 0x52, 0x41, 0x4e, 0x4a, 0x50, 0x00]; // "YIRANJP\0"
const HEADER_SIZE = 57;
const YRP_HEADER_SIZE = 16;

interface RemoteMediaFile {
  rel: string;
  url: string;
  size: number;
}

let running = false;

function patchCleanup(patch: Partial<MediaCleanupState>): void {
  useMediaCleanupStore.getState().patch(patch);
}

/** 让出主线程，保证界面进度刷新且切换页面后后台任务继续推进 */
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

export function formatCleanupBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function hasMagic(data: Uint8Array, magic: number[]): boolean {
  if (data.length < magic.length) return false;
  return magic.every((b, i) => data[i] === b);
}

// ==================== 引用提取 ====================

/** 把任意媒体路径/URL 归一化为 media/ 之后的相对路径（如 photo/xxx.jpg） */
function normalizeMediaRel(value: string): string {
  let v = value.trim();
  if (!v) return '';
  if (/^(data:|blob:)/i.test(v)) return '';
  v = v.replace(/\\/g, '/');
  const qIdx = v.indexOf('?');
  if (qIdx >= 0) v = v.slice(0, qIdx);
  const hIdx = v.indexOf('#');
  if (hIdx >= 0) v = v.slice(0, hIdx);
  const lower = v.toLowerCase();
  const idx = lower.lastIndexOf('/media/');
  if (idx >= 0) {
    v = v.slice(idx + '/media/'.length);
  } else if (lower.startsWith('media/')) {
    v = v.slice(6);
  } else if (/^(photo|audio|video|avatar)\//i.test(v)) {
    // 已是相对路径
  } else {
    return '';
  }
  v = v
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join('/');
  return v.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
}

/** 遍历工程数据中的所有字符串，收集被引用的媒体相对路径（小写） */
function collectMediaRefs(project: FamilyProject | null | undefined): Set<string> {
  const refs = new Set<string>();
  if (!project) return refs;
  const stack: unknown[] = [project];
  let guard = 0;
  while (stack.length > 0 && guard < 300000) {
    guard++;
    const cur = stack.pop();
    if (typeof cur === 'string') {
      if (!cur || cur.length > 2048) continue;
      if (/^(data:|blob:)/i.test(cur)) continue;
      const rel = normalizeMediaRel(cur);
      if (rel) refs.add(rel.toLowerCase());
    } else if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
    } else if (cur && typeof cur === 'object') {
      for (const item of Object.values(cur as Record<string, unknown>)) stack.push(item);
    }
  }
  return refs;
}

function isRelReferenced(rel: string, refs: Set<string>): boolean {
  if (refs.has(rel.toLowerCase())) return true;
  const norm = normalizeMediaRel(`media/${rel}`);
  return !!norm && refs.has(norm.toLowerCase());
}

// ==================== 页面调用检查 ====================

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function canonicalUrl(src: string): string {
  try {
    const u = new URL(src, window.location.href);
    return u.pathname + u.search;
  } catch {
    return src;
  }
}

/** 检查页面当前是否正在加载/显示该媒体（img / video / audio / source / poster） */
function isUsedByDom(url: string): boolean {
  if (typeof document === 'undefined') return false;
  const target = canonicalUrl(url);
  const targetDecoded = safeDecode(target);
  const els = document.querySelectorAll('img[src], video[src], video[poster], audio[src], source[src]');
  for (const el of Array.from(els)) {
    const raw = el.getAttribute('src') || el.getAttribute('poster') || '';
    if (!raw || raw.startsWith('data:') || raw.startsWith('blob:')) continue;
    const cur = canonicalUrl(raw);
    if (cur === target || safeDecode(cur) === targetDecoded) return true;
  }
  return false;
}

// ==================== 服务器目录枚举 ====================

async function listRemoteMedia(dirUrl: string, relPrefix: string, out: RemoteMediaFile[]): Promise<void> {
  const res = await fetch(dirUrl, { cache: 'no-store' });
  if (res.status === 404) return;
  if (!res.ok) throw new Error(`无法列出媒体目录（HTTP ${res.status}）`);
  let list: Array<{ name?: string; type?: string; size?: number }>;
  try {
    list = (await res.json()) as Array<{ name?: string; type?: string; size?: number }>;
  } catch {
    throw new Error('无法解析媒体目录列表');
  }
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const name = item?.name;
    if (!name || name === '.' || name === '..') continue;
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    if (item.type === 'directory') {
      await listRemoteMedia(dirUrl + encodeURIComponent(name) + '/', rel, out);
    } else if (item.type === 'file') {
      out.push({
        rel,
        url: dirUrl + encodeURIComponent(name),
        size: Number(item.size) || 0,
      });
    }
  }
}

// ==================== 文件夹档案清理 ====================

async function runDirCleanup(
  liveProject: FamilyProject,
  target: ServerTarget,
  ctx: AuditLogContext
): Promise<void> {
  const base = DATA_BASE + encodeURIComponent(target.name) + '/';

  patchCleanup({ phase: 'scan', message: '正在扫描媒体目录…' });
  await yieldToUi();
  const files: RemoteMediaFile[] = [];
  await listRemoteMedia(base + 'media/', '', files);

  patchCleanup({
    phase: 'check',
    totalFiles: files.length,
    message: `正在检查数据引用（共扫描到 ${files.length} 个媒体文件）…`,
  });
  await yieldToUi();

  // 已保存的工程数据：读取失败时取消清理，避免误删
  let yrpBytes: Uint8Array;
  try {
    yrpBytes = (await fetchArchiveBytes(base + 'project.yrp', target.name)).bytes;
  } catch (err) {
    if (err instanceof Error && err.message === ARCHIVE_DECRYPT_ERROR) {
      throw new Error('该家谱已加密且本机没有解密口令，已取消清理。');
    }
    throw new Error('无法读取已保存的工程数据，已取消清理。');
  }
  if (!hasMagic(yrpBytes, YRP_MAGIC)) {
    throw new Error('已保存的工程数据文件头无效，已取消清理');
  }
  let savedProject: FamilyProject;
  try {
    savedProject = JSON.parse(new TextDecoder().decode(yrpBytes.slice(YRP_HEADER_SIZE))) as FamilyProject;
  } catch {
    throw new Error('已保存的工程数据解析失败，已取消清理');
  }
  const savedRefs = collectMediaRefs(savedProject);
  const liveRefs = collectMediaRefs(useFamilyStore.getState().project || liveProject);

  const referenced: RemoteMediaFile[] = [];
  const orphans: RemoteMediaFile[] = [];
  for (const f of files) {
    if (isRelReferenced(f.rel, liveRefs) || isRelReferenced(f.rel, savedRefs) || isUsedByDom(f.url)) {
      referenced.push(f);
    } else {
      orphans.push(f);
    }
  }

  const basePatch: Partial<MediaCleanupState> = {
    totalFiles: files.length,
    referencedFiles: referenced.length,
    orphanFiles: orphans.length,
    orphanPaths: orphans.map((f) => f.rel),
    processedFiles: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    failedFiles: 0,
  };

  if (orphans.length === 0) {
    const summary = `文件夹档案「${target.name}」：扫描媒体文件 ${files.length} 个，全部存在数据引用，无需清理；检查依据：当前家谱数据引用、已保存 project.yrp、页面正在调用的媒体。`;
    patchCleanup({ ...basePatch, status: 'done', phase: '', message: `清理完成：${summary}`, finishedAt: Date.now() });
    await recordAuditLog('清理无用媒体', summary, ctx);
    return;
  }

  patchCleanup({
    ...basePatch,
    phase: 'delete',
    message: `检查完成：共 ${files.length} 个媒体文件，${referenced.length} 个有引用保留，正在后台清理 ${orphans.length} 个无用文件…`,
  });
  await yieldToUi();

  let processedFiles = 0;
  let deletedFiles = 0;
  let deletedBytes = 0;
  let failedFiles = 0;
  let skippedActive = 0;

  for (const f of orphans) {
    // 删除前再次检查：清理过程中新产生引用的文件不删除
    const liveNow = collectMediaRefs(useFamilyStore.getState().project);
    if (isRelReferenced(f.rel, liveNow) || isUsedByDom(f.url)) {
      skippedActive++;
    } else {
      try {
        const res = await fetch(f.url, { method: 'DELETE' });
        if (res.ok || res.status === 404) {
          deletedFiles++;
          deletedBytes += f.size;
        } else {
          failedFiles++;
        }
      } catch {
        failedFiles++;
      }
    }
    processedFiles++;
    patchCleanup({
      processedFiles,
      deletedFiles,
      deletedBytes,
      failedFiles,
      message: `正在后台清理无用媒体 ${processedFiles}/${orphans.length}…`,
    });
    await yieldToUi();
  }

  const kept = files.length - deletedFiles - failedFiles;
  const parts = [
    `文件夹档案「${target.name}」`,
    `扫描媒体文件 ${files.length} 个`,
    `引用检查保留 ${kept} 个`,
    `清理无用文件 ${deletedFiles} 个${deletedBytes > 0 ? `（释放 ${formatCleanupBytes(deletedBytes)}）` : ''}`,
  ];
  if (skippedActive > 0) parts.push(`执行时发现 ${skippedActive} 个正被调用已跳过`);
  if (failedFiles > 0) parts.push(`失败 ${failedFiles} 个`);
  const summary = parts.join('，') + '；检查依据：当前家谱数据引用、已保存 project.yrp、页面正在调用的媒体。';

  patchCleanup({
    status: 'done',
    phase: '',
    processedFiles: orphans.length,
    deletedFiles,
    deletedBytes,
    failedFiles,
    referencedFiles: kept,
    message: `清理完成：${summary}`,
    finishedAt: Date.now(),
  });
  await recordAuditLog('清理无用媒体', summary, ctx);
}

// ==================== 单文件 .yrj 档案清理 ====================

async function runFileCleanup(
  liveProject: FamilyProject,
  target: ServerTarget,
  ctx: AuditLogContext
): Promise<void> {
  const url = DATA_BASE + encodeURIComponent(target.name);

  if (!/\.yrj$/i.test(target.name)) {
    const summary = `单文件档案「${target.name}」不包含独立媒体文件，无需清理。`;
    patchCleanup({ status: 'done', phase: '', message: `清理完成：${summary}`, finishedAt: Date.now() });
    await recordAuditLog('清理无用媒体', summary, ctx);
    return;
  }

  patchCleanup({ phase: 'scan', message: '正在读取档案并检查媒体引用…' });
  await yieldToUi();

  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`无法下载档案（HTTP ${res.status}）`);
  const raw = new Uint8Array(await res.arrayBuffer());
  if (!hasMagic(raw, MAGIC) || raw.length < HEADER_SIZE) {
    throw new Error('档案文件头无效，已取消清理');
  }
  const version = new DataView(raw.buffer, raw.byteOffset, HEADER_SIZE).getUint32(8, true) || 2;
  const encrypted = (raw[12] & 1) === 1;
  const body = raw.slice(HEADER_SIZE);

  let zipBytes: Uint8Array;
  let password: string | undefined;
  if (encrypted) {
    const pwd = useFamilyStore.getState().projectPassword;
    if (!pwd) {
      throw new Error('该档案已加密，请重新打开档案并输入密码解锁后再清理');
    }
    password = pwd;
    const plain = await yrjDecryptGcm(pwd, raw.slice(13, 45), raw.slice(45, 57), body);
    zipBytes = plain;
  } else {
    zipBytes = body;
  }

  const JSZip = (await import('jszip')).default;
  let zip: Awaited<ReturnType<typeof JSZip.loadAsync>>;
  try {
    zip = await JSZip.loadAsync(zipBytes);
  } catch {
    throw new Error('档案内容解包失败，已取消清理');
  }

  const projectEntry = zip.file('project.yrp');
  if (!projectEntry) throw new Error('档案内缺少工程数据，已取消清理');
  const yrpBytes = await projectEntry.async('uint8array');
  if (!hasMagic(yrpBytes, YRP_MAGIC)) throw new Error('档案内工程数据文件头无效，已取消清理');
  let savedProject: FamilyProject;
  try {
    savedProject = JSON.parse(new TextDecoder().decode(yrpBytes.slice(YRP_HEADER_SIZE))) as FamilyProject;
  } catch {
    throw new Error('档案内工程数据解析失败，已取消清理');
  }
  const savedRefs = collectMediaRefs(savedProject);
  const liveRefs = collectMediaRefs(useFamilyStore.getState().project || liveProject);

  const mediaEntries = Object.values(zip.files).filter((f) => !f.dir && f.name.startsWith('media/'));
  const orphans: typeof mediaEntries = [];
  let referencedCount = 0;
  for (const f of mediaEntries) {
    const rel = f.name.slice('media/'.length);
    if (isRelReferenced(rel, savedRefs) || isRelReferenced(rel, liveRefs)) referencedCount++;
    else orphans.push(f);
  }
  const totalFiles = mediaEntries.length;

  patchCleanup({
    phase: 'check',
    totalFiles,
    referencedFiles: referencedCount,
    orphanFiles: orphans.length,
    orphanPaths: orphans.map((f) => f.name.slice('media/'.length)),
    processedFiles: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    failedFiles: 0,
    message: `检查完成：档案内共 ${totalFiles} 个媒体文件，${referencedCount} 个有引用保留，${orphans.length} 个无用待清理`,
  });
  await yieldToUi();

  if (orphans.length === 0) {
    const summary = `档案「${target.name}」：检查媒体文件 ${totalFiles} 个，全部存在数据引用，无需清理；检查依据：档案内工程数据引用与当前家谱数据引用。`;
    patchCleanup({ status: 'done', phase: '', message: `清理完成：${summary}`, finishedAt: Date.now() });
    await recordAuditLog('清理无用媒体', summary, ctx);
    return;
  }

  patchCleanup({ phase: 'delete', message: `正在后台清理档案内 ${orphans.length} 个无用媒体…` });
  await yieldToUi();

  let processedFiles = 0;
  let deletedFiles = 0;
  let deletedBytes = 0;
  let skippedActive = 0;
  for (const f of orphans) {
    const liveNow = collectMediaRefs(useFamilyStore.getState().project);
    const rel = f.name.slice('media/'.length);
    if (isRelReferenced(rel, liveNow)) {
      skippedActive++;
      processedFiles++;
      patchCleanup({ processedFiles, message: `正在后台清理无用媒体 ${processedFiles}/${orphans.length}…` });
      await yieldToUi();
      continue;
    }
    try {
      const data = await f.async('uint8array');
      deletedBytes += data.length;
    } catch {
      // 读取大小失败不影响删除
    }
    zip.remove(f.name);
    deletedFiles++;
    processedFiles++;
    patchCleanup({
      processedFiles,
      deletedFiles,
      deletedBytes,
      message: `正在后台清理无用媒体 ${processedFiles}/${orphans.length}…`,
    });
    await yieldToUi();
  }

  patchCleanup({ phase: 'write', message: '正在重新打包并写回档案…' });
  await yieldToUi();

  const newZip = (await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })) as Uint8Array<ArrayBuffer>;

  const header = new Uint8Array(HEADER_SIZE);
  header.set(MAGIC, 0);
  new DataView(header.buffer).setUint32(8, version, true);
  let output: Uint8Array;
  if (encrypted && password) {
    header[12] = 1;
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    header.set(salt, 13);
    header.set(iv, 45);
    const cipher = await yrjEncryptGcm(password, salt, iv, newZip);
    output = concatBytes(header, new Uint8Array(cipher));
  } else {
    output = concatBytes(header, newZip);
  }

  const put = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: output as unknown as BodyInit,
  });
  if (!put.ok) throw new Error(`写回档案失败（HTTP ${put.status}），原档案未被修改`);

  const kept = totalFiles - deletedFiles;
  const parts = [
    `档案「${target.name}」`,
    `检查媒体文件 ${totalFiles} 个`,
    `引用检查保留 ${kept} 个`,
    `清理无用文件 ${deletedFiles} 个${deletedBytes > 0 ? `（释放 ${formatCleanupBytes(deletedBytes)}）` : ''}`,
  ];
  if (skippedActive > 0) parts.push(`执行时发现 ${skippedActive} 个正被调用已跳过`);
  parts.push(encrypted ? '已重新写回档案（保持加密）' : '已重新写回档案');
  const summary = parts.join('，') + '；检查依据：档案内工程数据引用与当前家谱数据引用。';

  patchCleanup({
    status: 'done',
    phase: '',
    processedFiles: orphans.length,
    deletedFiles,
    deletedBytes,
    failedFiles: 0,
    referencedFiles: kept,
    message: `清理完成：${summary}`,
    finishedAt: Date.now(),
  });
  await recordAuditLog('清理无用媒体', summary, ctx);
}

// ==================== 对外入口 ====================

/**
 * 启动后台清理：立即返回，清理在模块级 Promise 中继续执行，
 * 切换页面或关闭设置页都不会中断。返回 false 表示未启动（正在清理或当前档案不支持）。
 */
export function startMediaCleanup(): boolean {
  if (running) return false;
  const state = useFamilyStore.getState();
  const project = state.project;
  const target = state.serverTarget;

  if (!project) return false;
  if (!target) {
    const targetLabel = state.currentFilePath ? '本地工作区档案' : '本地缓存档案';
    patchCleanup({
      status: 'error',
      phase: '',
      targetLabel,
      message: '清理失败：当前家谱不是服务器档案，没有独立的服务器媒体目录可供清理。',
      error: '当前家谱不是服务器档案',
      startedAt: Date.now(),
      finishedAt: Date.now(),
      orphanPaths: [],
    });
    return false;
  }

  running = true;
  const targetLabel = target.kind === 'dir' ? `文件夹档案「${target.name}」` : `档案「${target.name}」`;
  patchCleanup({
    status: 'running',
    phase: 'scan',
    message: '正在准备后台清理…',
    targetLabel,
    targetKey: `${target.kind}:${target.name}`,
    totalFiles: 0,
    referencedFiles: 0,
    orphanFiles: 0,
    processedFiles: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    failedFiles: 0,
    orphanPaths: [],
    startedAt: Date.now(),
    finishedAt: 0,
    error: '',
  });

  const ctx: AuditLogContext = {
    serverTarget: target,
    workspacePath: state.currentFilePath,
    familyName: project.meta?.familyName,
  };

  void (async () => {
    try {
      if (target.kind === 'dir') {
        await runDirCleanup(project, target, ctx);
      } else {
        await runFileCleanup(project, target, ctx);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      patchCleanup({
        status: 'error',
        phase: '',
        error: msg,
        message: `清理失败：${msg}`,
        finishedAt: Date.now(),
      });
      await recordAuditLog('清理无用媒体失败', msg, ctx);
    } finally {
      running = false;
    }
  })();

  return true;
}
