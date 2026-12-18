// Week — YRJ 档案加解密（PBKDF2-HMAC-SHA256 + AES-256-GCM）
//
// 优先使用 WebCrypto；局域网 HTTP 部署时浏览器不提供 crypto.subtle，
// 回退到纯 JS 实现（输出与 WebCrypto / Rust 侧完全一致，可跨端互通）。

const PBKDF2_ITERATIONS = 10000;
const AES_KEY_LEN = 32;

function getSubtle(): SubtleCrypto | null {
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.importKey === 'function') {
    return crypto.subtle;
  }
  return null;
}

// ==================== SHA-256 / HMAC / PBKDF2 ====================

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const H256 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function sha256Compress(h: Uint32Array, data: Uint8Array, offset: number, w: Uint32Array): void {
  for (let i = 0; i < 16; i++) {
    const j = offset + i * 4;
    w[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) >>> 0;
  }
  for (let i = 16; i < 64; i++) {
    const x = w[i - 15];
    const y = w[i - 2];
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }
  let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
  for (let i = 0; i < 64; i++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const t1 = (hh + s1 + ch + K256[i] + w[i]) >>> 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) >>> 0;
    hh = g; g = f; f = e; e = (d + t1) >>> 0;
    d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  h[0] = (h[0] + a) >>> 0;
  h[1] = (h[1] + b) >>> 0;
  h[2] = (h[2] + c) >>> 0;
  h[3] = (h[3] + d) >>> 0;
  h[4] = (h[4] + e) >>> 0;
  h[5] = (h[5] + f) >>> 0;
  h[6] = (h[6] + g) >>> 0;
  h[7] = (h[7] + hh) >>> 0;
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const h = new Uint32Array(H256);
  const w = new Uint32Array(64);
  const len = data.length;
  let pos = 0;
  while (len - pos >= 64) {
    sha256Compress(h, data, pos, w);
    pos += 64;
  }
  const rem = len - pos;
  const padLen = rem < 56 ? 64 : 128;
  const pad = new Uint8Array(padLen);
  pad.set(data.subarray(pos));
  pad[rem] = 0x80;
  const dv = new DataView(pad.buffer);
  dv.setUint32(padLen - 8, Math.floor(len / 0x20000000) >>> 0, false);
  dv.setUint32(padLen - 4, (len << 3) >>> 0, false);
  sha256Compress(h, pad, 0, w);
  if (padLen === 128) sha256Compress(h, pad, 64, w);
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, h[i], false);
  return out;
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const k = key.length > 64 ? sha256Bytes(key) : key;
  const inner = new Uint8Array(64 + data.length);
  for (let i = 0; i < 64; i++) inner[i] = (k[i] || 0) ^ 0x36;
  inner.set(data, 64);
  const innerHash = sha256Bytes(inner);
  const outer = new Uint8Array(96);
  for (let i = 0; i < 64; i++) outer[i] = (k[i] || 0) ^ 0x5c;
  outer.set(innerHash, 64);
  return sha256Bytes(outer);
}

function pbkdf2Sha256(password: Uint8Array, salt: Uint8Array, iterations: number, dkLen: number): Uint8Array {
  const out = new Uint8Array(dkLen);
  const blockCount = Math.ceil(dkLen / 32);
  const msg = new Uint8Array(salt.length + 4);
  msg.set(salt);
  for (let block = 1; block <= blockCount; block++) {
    msg[salt.length] = (block >>> 24) & 0xff;
    msg[salt.length + 1] = (block >>> 16) & 0xff;
    msg[salt.length + 2] = (block >>> 8) & 0xff;
    msg[salt.length + 3] = block & 0xff;
    let u = hmacSha256(password, msg);
    const t = new Uint8Array(u);
    for (let iter = 1; iter < iterations; iter++) {
      u = hmacSha256(password, u);
      for (let j = 0; j < 32; j++) t[j] ^= u[j];
    }
    const start = (block - 1) * 32;
    out.set(t.subarray(0, Math.min(32, dkLen - start)), start);
  }
  return out;
}

// ==================== AES-256 ====================

const SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);
function xtime(b: number): number {
  return ((b << 1) ^ ((b & 0x80) ? 0x1b : 0)) & 0xff;
}

function subWord(word: number): number {
  return (
    ((SBOX[(word >>> 24) & 0xff] << 24) |
      (SBOX[(word >>> 16) & 0xff] << 16) |
      (SBOX[(word >>> 8) & 0xff] << 8) |
      SBOX[word & 0xff]) >>> 0
  );
}

function expandKey256(key: Uint8Array): Uint32Array {
  const w = new Uint32Array(60);
  for (let i = 0; i < 8; i++) {
    w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0;
  }
  let rcon = 0x01;
  for (let i = 8; i < 60; i++) {
    let t = w[i - 1];
    if (i % 8 === 0) {
      t = ((t << 8) | (t >>> 24)) >>> 0;
      t = (subWord(t) ^ (rcon << 24)) >>> 0;
      rcon = xtime(rcon);
    } else if (i % 8 === 4) {
      t = subWord(t);
    }
    w[i] = (w[i - 8] ^ t) >>> 0;
  }
  return w;
}

interface AesScratch {
  s: Uint8Array;
  t: Uint8Array;
}

function aesEncryptBlock(w: Uint32Array, input: Uint8Array, out: Uint8Array, sc: AesScratch): void {
  const s = sc.s;
  const t = sc.t;
  for (let i = 0; i < 16; i++) {
    s[i] = input[i] ^ ((w[i >> 2] >>> (24 - (i & 3) * 8)) & 0xff);
  }
  for (let round = 1; round <= 14; round++) {
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        t[c * 4 + r] = SBOX[s[(((c + r) & 3) * 4) + r]];
      }
    }
    if (round < 14) {
      for (let c = 0; c < 4; c++) {
        const i = c * 4;
        const a0 = t[i], a1 = t[i + 1], a2 = t[i + 2], a3 = t[i + 3];
        const x0 = xtime(a0), x1 = xtime(a1), x2 = xtime(a2), x3 = xtime(a3);
        s[i] = x0 ^ x1 ^ a1 ^ a2 ^ a3;
        s[i + 1] = a0 ^ x1 ^ x2 ^ a2 ^ a3;
        s[i + 2] = a0 ^ a1 ^ x2 ^ x3 ^ a3;
        s[i + 3] = x0 ^ a0 ^ a1 ^ a2 ^ x3;
      }
    } else {
      s.set(t);
    }
    for (let c = 0; c < 4; c++) {
      const word = w[round * 4 + c];
      s[c * 4] ^= (word >>> 24) & 0xff;
      s[c * 4 + 1] ^= (word >>> 16) & 0xff;
      s[c * 4 + 2] ^= (word >>> 8) & 0xff;
      s[c * 4 + 3] ^= word & 0xff;
    }
  }
  out.set(s);
}

// ==================== GCM ====================

function gfMul(x: Uint8Array, y: Uint8Array): Uint8Array {
  const z = new Uint8Array(16);
  const v = new Uint8Array(y);
  for (let i = 0; i < 128; i++) {
    if ((x[i >> 3] >>> (7 - (i & 7))) & 1) {
      for (let j = 0; j < 16; j++) z[j] ^= v[j];
    }
    const lsb = v[15] & 1;
    for (let j = 15; j > 0; j--) {
      v[j] = ((v[j] >>> 1) | ((v[j - 1] & 1) << 7)) & 0xff;
    }
    v[0] = v[0] >>> 1;
    if (lsb) v[0] ^= 0xe1;
  }
  return z;
}

function ghash(h: Uint8Array, data: Uint8Array): Uint8Array {
  const y = new Uint8Array(16);
  const full = Math.floor(data.length / 16);
  for (let b = 0; b < full; b++) {
    for (let j = 0; j < 16; j++) y[j] ^= data[b * 16 + j];
    y.set(gfMul(y, h));
  }
  const rem = data.length - full * 16;
  if (rem > 0) {
    for (let j = 0; j < rem; j++) y[j] ^= data[full * 16 + j];
    y.set(gfMul(y, h));
  }
  return y;
}

function computeGcmTag(w: Uint32Array, h: Uint8Array, j0: Uint8Array, cipher: Uint8Array, sc: AesScratch): Uint8Array {
  const y = ghash(h, cipher);
  const lenBlock = new Uint8Array(16);
  const dv = new DataView(lenBlock.buffer);
  const byteLen = cipher.length;
  dv.setUint32(8, Math.floor(byteLen / 0x20000000) >>> 0, false);
  dv.setUint32(12, (byteLen << 3) >>> 0, false);
  for (let j = 0; j < 16; j++) y[j] ^= lenBlock[j];
  const ghashFinal = gfMul(y, h);
  const ej0 = new Uint8Array(16);
  aesEncryptBlock(w, j0, ej0, sc);
  for (let j = 0; j < 16; j++) ghashFinal[j] ^= ej0[j];
  return ghashFinal;
}

function inc32(block: Uint8Array): void {
  for (let i = 15; i >= 12; i--) {
    block[i] = (block[i] + 1) & 0xff;
    if (block[i] !== 0) break;
  }
}

function gctr(w: Uint32Array, icb: Uint8Array, input: Uint8Array, len: number, out: Uint8Array, outOffset: number, sc: AesScratch): void {
  const cb = new Uint8Array(icb);
  const ks = new Uint8Array(16);
  let off = 0;
  while (off < len) {
    aesEncryptBlock(w, cb, ks, sc);
    const n = Math.min(16, len - off);
    for (let j = 0; j < n; j++) out[outOffset + off + j] = input[off + j] ^ ks[j];
    off += 16;
    inc32(cb);
  }
}

function aesGcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const w = expandKey256(key);
  const sc: AesScratch = { s: new Uint8Array(16), t: new Uint8Array(16) };
  const h = new Uint8Array(16);
  aesEncryptBlock(w, new Uint8Array(16), h, sc);
  const j0 = new Uint8Array(16);
  j0.set(iv.subarray(0, 12), 0);
  j0[15] = 1;
  const out = new Uint8Array(plaintext.length + 16);
  const icb = new Uint8Array(j0);
  inc32(icb);
  gctr(w, icb, plaintext, plaintext.length, out, 0, sc);
  const cipher = out.subarray(0, plaintext.length);
  const tag = computeGcmTag(w, h, j0, cipher, sc);
  out.set(tag, plaintext.length);
  return out;
}

function aesGcmDecrypt(key: Uint8Array, iv: Uint8Array, cipherWithTag: Uint8Array): Uint8Array {
  if (cipherWithTag.length < 16) throw new Error('GCM 密文长度无效');
  const w = expandKey256(key);
  const sc: AesScratch = { s: new Uint8Array(16), t: new Uint8Array(16) };
  const h = new Uint8Array(16);
  aesEncryptBlock(w, new Uint8Array(16), h, sc);
  const j0 = new Uint8Array(16);
  j0.set(iv.subarray(0, 12), 0);
  j0[15] = 1;
  const cipherLen = cipherWithTag.length - 16;
  const cipher = cipherWithTag.subarray(0, cipherLen);
  const tag = cipherWithTag.subarray(cipherLen);
  const expected = computeGcmTag(w, h, j0, cipher, sc);
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= expected[i] ^ tag[i];
  if (diff !== 0) throw new Error('GCM 认证失败');
  const plain = new Uint8Array(cipherLen);
  const icb = new Uint8Array(j0);
  inc32(icb);
  gctr(w, icb, cipher, cipherLen, plain, 0, sc);
  return plain;
}

// ==================== 对外接口 ====================

/** 派生结果：HTTP 部署下没有 crypto.subtle，缓存的是纯 JS 算出的密钥字节 */
interface DerivedKey {
  subtleKey?: CryptoKey;
  bytes?: Uint8Array;
}

const keyCache = new Map<string, DerivedKey>();
const KEY_CACHE_LIMIT = 8;

/**
 * 口令 + salt 相同的派生结果复用：档案保存是高频操作（autoSave），
 * 每次都跑满 PBKDF2 轮数会在手机上明显卡顿。
 */
async function deriveYrjKey(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  subtle: SubtleCrypto | null
): Promise<DerivedKey> {
  const cacheId = `${iterations}|${subtle ? 'w' : 'j'}|${password}|${Array.from(salt)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')}`;
  const cached = keyCache.get(cacheId);
  if (cached) {
    keyCache.delete(cacheId);
    keyCache.set(cacheId, cached);
    return cached;
  }

  let derived: DerivedKey;
  if (subtle) {
    const baseKey = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
      'deriveKey',
    ]);
    derived = {
      subtleKey: await subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      ),
    };
  } else {
    derived = { bytes: pbkdf2Sha256(new TextEncoder().encode(password), salt, iterations, AES_KEY_LEN) };
  }

  if (keyCache.size >= KEY_CACHE_LIMIT) keyCache.delete(keyCache.keys().next().value as string);
  keyCache.set(cacheId, derived);
  return derived;
}

/** PBKDF2 + AES-256-GCM 加密，返回密文（末尾含 16 字节认证标签） */
export async function yrjEncryptGcm(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  plaintext: Uint8Array<ArrayBuffer>,
  iterations = PBKDF2_ITERATIONS
): Promise<Uint8Array> {
  const subtle = getSubtle();
  const { subtleKey, bytes } = await deriveYrjKey(password, salt, iterations, subtle);
  if (subtle && subtleKey) {
    const cipher = await subtle.encrypt({ name: 'AES-GCM', iv }, subtleKey, plaintext);
    return new Uint8Array(cipher);
  }
  return aesGcmEncrypt(bytes!, iv, plaintext);
}

/** PBKDF2 + AES-256-GCM 解密，认证失败时抛出异常 */
export async function yrjDecryptGcm(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  cipherWithTag: Uint8Array<ArrayBuffer>,
  iterations = PBKDF2_ITERATIONS
): Promise<Uint8Array> {
  const subtle = getSubtle();
  const { subtleKey, bytes } = await deriveYrjKey(password, salt, iterations, subtle);
  if (subtle && subtleKey) {
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv }, subtleKey, cipherWithTag);
    return new Uint8Array(plain);
  }
  return aesGcmDecrypt(bytes!, iv, cipherWithTag);
}
