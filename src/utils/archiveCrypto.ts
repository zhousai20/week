// 谱脉 — 服务器档案的文本加密信封
//
// 只加密档案里的文本数据（project.yrp / history/v-*.yrp / logs.json），
// 媒体文件仍是明文（浏览器要流式播放、容器内 ffmpeg 转码都要读原文件）。
//
// 信封结构（60 字节头 + AES-256-GCM 密文，末尾含 16 字节认证标签）：
//   [0..8)    MAGIC   "WEEKENV\0"
//   [8..12)   version u32 LE
//   [12..16)  iterations u32 LE（PBKDF2 轮数，随信封保存，改轮数不影响旧档案）
//   [16..48)  salt（32 字节）
//   [48..60)  iv（12 字节）
//   [60..)    密文
//
// 头部带 salt/iv，所以「是否设了口令」这类信息不必留在密文之外——meta 本身
// 就在被加密的 project.yrp 里。口令对错由 GCM 认证标签直接判定：解不开就是错。

import { yrjDecryptGcm, yrjEncryptGcm } from './yrjCrypto';

const MAGIC = [0x57, 0x45, 0x45, 0x4b, 0x45, 0x4e, 0x56, 0x00]; // "WEEKENV\0"
const VERSION = 1;
const HEADER_SIZE = 60;

/** 新写入档案的 PBKDF2 轮数：局域网 HTTP 下没有 crypto.subtle，走纯 JS 派生，轮数太高解锁会明显卡顿 */
const DEFAULT_ITERATIONS = 60000;

/** 与 .yrj 一致：口令缺失或不对时抛出的错误标识，界面据此弹出输入框 */
export const ARCHIVE_DECRYPT_ERROR = 'PASSWORD_REQUIRED_OR_INCORRECT';

/** 该档案是否要求加密（以「解密口令」是否存在为准） */
export function archiveRequiresEncryption(viewPasswordHash?: string): boolean {
  return !!viewPasswordHash;
}

/** 字节流是否是本信封的密文 */
export function isSealed(data: Uint8Array): boolean {
  if (data.length < HEADER_SIZE) return false;
  return MAGIC.every((b, i) => data[i] === b);
}

const SALT_PREFIX = 'week_archive_salt_';
const saltMemo = new Map<string, Uint8Array<ArrayBuffer>>();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** 本机为每个服务器档案固定一份 salt（头部同时携带，清掉也不影响解密旧档案） */
function archiveSalt(targetName: string): Uint8Array<ArrayBuffer> {
  const cached = saltMemo.get(targetName);
  if (cached) return cached;
  const key = SALT_PREFIX + targetName;
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(key);
  } catch {
    stored = null;
  }
  let salt: Uint8Array<ArrayBuffer>;
  if (stored && /^[0-9a-f]{64}$/.test(stored)) {
    salt = hexToBytes(stored);
  } else {
    salt = crypto.getRandomValues(new Uint8Array(32));
    try {
      localStorage.setItem(key, bytesToHex(salt));
    } catch {
      // 存不下就只在本次内存里保留，代价是同一会话内可能多派生一次
    }
  }
  saltMemo.set(targetName, salt);
  return salt;
}

/**
 * 加密文本数据。同一档案的所有文本文件（工程数据、历史版本、日志）共用一份 salt，
 * 即共用一把派生密钥：HTTP 部署下没有 crypto.subtle，PBKDF2 走纯 JS 实现，
 * 每次保存都重新派生会在手机上明显卡顿，共用后只在首次派生一次。
 * salt 本身不保密（每个信封头部都带着），换 salt 需要重写整个档案，因此不随机轮换。
 */
export async function sealBytes(
  targetName: string,
  plain: Uint8Array<ArrayBuffer>,
  password: string
): Promise<Uint8Array> {
  const header = new Uint8Array(HEADER_SIZE);
  header.set(MAGIC, 0);
  const dv = new DataView(header.buffer);
  dv.setUint32(8, VERSION, true);
  dv.setUint32(12, DEFAULT_ITERATIONS, true);
  const salt = archiveSalt(targetName);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  header.set(salt, 16);
  header.set(iv, 48);

  const cipher = await yrjEncryptGcm(password, salt, iv, plain, DEFAULT_ITERATIONS);
  const out = new Uint8Array(HEADER_SIZE + cipher.length);
  out.set(header, 0);
  out.set(cipher, HEADER_SIZE);
  return out;
}

/**
 * 解密密封。口令不对/缺失都抛 ARCHIVE_DECRYPT_ERROR（GCM 认证失败即口令错误），
 * 非密文则原样返回，方便调用方对明文档案复用同一段读取代码。
 */
export async function openSealedBytes(bytes: Uint8Array<ArrayBuffer>, password?: string): Promise<Uint8Array> {
  if (!isSealed(bytes)) return bytes;
  if (!password) throw new Error(ARCHIVE_DECRYPT_ERROR);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const iterations = dv.getUint32(12, true) || DEFAULT_ITERATIONS;
  const salt = bytes.slice(16, 48);
  const iv = bytes.slice(48, HEADER_SIZE);
  const cipher = bytes.slice(HEADER_SIZE);
  try {
    return await yrjDecryptGcm(password, salt, iv, cipher, iterations);
  } catch {
    throw new Error(ARCHIVE_DECRYPT_ERROR);
  }
}

// ==================== 解密口令保管 ====================
//
// 按服务器档案名（目录名 / 文件名）存，不按家谱名：家谱名在密文里，
// 打开前拿不到；改名也不影响已经记住的口令。

const VAULT_PREFIX = 'week_archive_pwd_';
const sessionVault = new Map<string, string>();

function vaultKey(targetName: string): string {
  return VAULT_PREFIX + targetName;
}

/**
 * 记住某个服务器档案的解密口令。
 * persist=false 时只留在内存（本次浏览，刷新后要重新输入）。
 */
export function rememberArchivePassword(targetName: string, password: string, persist = true): void {
  sessionVault.set(targetName, password);
  if (!persist) return;
  try {
    localStorage.setItem(vaultKey(targetName), password);
  } catch {
    // 存储不可用时只在内存里记着，下次刷新重新输入
  }
}

/** 取回口令：内存优先，其次本机保活 */
export function archivePassword(targetName?: string | null): string {
  if (!targetName) return '';
  const inMemory = sessionVault.get(targetName);
  if (inMemory !== undefined) return inMemory;
  try {
    const stored = localStorage.getItem(vaultKey(targetName)) || '';
    if (stored) sessionVault.set(targetName, stored);
    return stored;
  } catch {
    return '';
  }
}

export function forgetArchivePassword(targetName?: string | null): void {
  if (!targetName) return;
  sessionVault.delete(targetName);
  try {
    localStorage.removeItem(vaultKey(targetName));
  } catch {
    // 忽略
  }
}

/** 口令换了之后，本机保活的旧口令要立刻失效，否则下次打开会拿错钥匙 */
export function setArchivePassword(targetName: string, password: string): void {
  forgetArchivePassword(targetName);
  rememberArchivePassword(targetName, password);
}
