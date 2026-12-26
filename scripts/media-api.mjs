// Week — 容器内媒体转码服务（与 nginx 同容器，只监听 127.0.0.1，由 nginx 反代 /api/media/）
// 浏览器普遍不能解码 H.265/HEVC 视频、ALAC/FLAC 音频、HEIC 照片，手机拍的基本都是这些；
// 上传后统一在这里转成 MP4(H.264+AAC) / AAC / JPEG，保证任何浏览器都能直接播放。
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

const DATA_ROOT = path.resolve(process.env.YRJ_DATA_ROOT || '/data');
const IPGEO_DIR = path.resolve(process.env.YRJ_IP2REGION_DIR || '/tmp/ip2region');
const IPGEO_SEED_DIR = process.env.YRJ_IP2REGION_SEED_DIR || '/usr/local/share/ip2region-seeds';
const IP2REGION_DATA_URL = (process.env.IP2REGION_DATA_URL || 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data').replace(/\/$/, '');
const IPGEO_FILES = [
  { name: 'ip2region_v4.xdb', minSize: 1_000_000 },
  { name: 'ip2region_v6.xdb', minSize: 10_000_000 },
];
const IPGEO_DOWNLOAD_TIMEOUT_MS = 600_000;
// 地址库多久检查一次更新：数据本身变动不频繁，默认 3 小时一次，避免弱网环境反复重试占带宽
const IPGEO_REFRESH_INTERVAL_MS = Math.max(60_000, Number(process.env.YRJ_IP2REGION_REFRESH_MS || 3 * 60 * 60 * 1000));
const PORT = Number(process.env.YRJ_MEDIA_PORT || 8788);
const MAX_INPUT = 2 * 1024 * 1024 * 1024;
const FFMPEG_TIMEOUT = 45 * 60 * 1000;
const JOB_TTL = 4 * 3600 * 1000;
const KIND_DIR = { photo: 'image', video: 'video', audio: 'audio' };
// 浏览器通用可播的编码，命中就原样保留，不做无谓的有损二次压缩
const WEB_SAFE = {
  image: new Set(['mjpeg', 'png', 'webp', 'gif', 'bmp']),
  video: new Set(['h264', 'vp8', 'vp9', 'av1']),
  audio: new Set(['aac', 'mp3', 'opus', 'vorbis']),
};
// 这些容器名浏览器也认，转码后沿用原名，工程数据里的路径就不用改
const KEEP_EXT = {
  image: new Set(['.jpg', '.jpeg', '.png', '.webp']),
  audio: new Set(['.m4a', '.mp4', '.aac', '.mp3']),
};
const TARGET_EXT = { image: '.jpg', video: '.mp4', audio: '.m4a' };
const MAX_VIDEO_WIDTH = 1920;
const MAX_IMAGE_WIDTH = 2048;
// 手机直出的 H.264 常常 10Mbps 以上，超过这条线的重编一遍，既省空间又更容易串流播放
const MAX_VIDEO_BITRATE = 6 * 1000 * 1000;

const jobs = new Map();
let running = 0;

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 只接受 /data/<档案>/media/<photo|video|audio>/<文件> 这一层，杜绝目录穿越 */
function resolveMedia(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawUrl.split('?')[0]);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded.replace(/^\/+data\/+/, '');
  const parts = rel.split('/');
  if (parts.length !== 4 || parts[1] !== 'media' || !(parts[2] in KIND_DIR)) return null;
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  const abs = path.resolve(DATA_ROOT, rel);
  if (!abs.startsWith(DATA_ROOT + path.sep)) return null;
  const dirName = parts[0];
  const kind = parts[2];
  return { abs, dirName, kind, type: KIND_DIR[kind], relPath: `${kind}/${parts[3]}` };
}

const HISTORY_VERSION_RE = /^v-(\d+)\.yrp$/;
const HISTORY_MEDIA_MANIFEST_RE = /^v-(\d+)\.media\.json$/;
// 首次产生附件备份时写入 history/ 的标记，记录「从何时起的版本必须带附件清单」。
// 名字刻意不匹配上面两个正则，清理时不会被当成版本或清单删掉。
const HISTORY_BACKUP_MARKER = 'media-backup.marker';
const HISTORY_API_BODY_LIMIT = 2 * 1024 * 1024;
// 历史备份比转码接口多收 avatar：头像不做 ffmpeg 转码，但必须随历史版本留存，
// 否则头像被替换/删除后历史版本只能读到当前 live 文件，甚至导出直接 404
const HISTORY_KINDS = new Set(['photo', 'video', 'audio', 'avatar']);

function resolveHistoryArchiveName(rawName) {
  if (typeof rawName !== 'string' || !rawName) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  if (!decoded || decoded.length > 255 || decoded.includes('\0') || decoded === '.' || decoded === '..') return null;
  if (/[\\/]/.test(decoded)) return null;
  return decoded;
}

function resolveHistoryMediaRel(rawRel) {
  if (typeof rawRel !== 'string' || !rawRel) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawRel.split('?')[0]);
  } catch {
    return null;
  }
  if (!decoded || decoded.length > 512 || decoded.includes('\\') || decoded.includes('\0')) return null;
  const parts = decoded.split('/');
  if (parts.length < 2 || !HISTORY_KINDS.has(parts[0])) return null;
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

function safeDataPath(...segments) {
  const abs = path.resolve(DATA_ROOT, ...segments);
  if (abs !== DATA_ROOT && !abs.startsWith(DATA_ROOT + path.sep)) {
    throw new Error('目标路径超出数据目录');
  }
  return abs;
}

function historyRelPaths(archive, rel) {
  return {
    live: safeDataPath(archive, 'media', rel),
    backup: safeDataPath(archive, 'history', 'media', rel),
  };
}

async function linkOrCopy(src, dest) {
  try {
    await link(src, dest);
    return 'linked';
  } catch (err) {
    if (err && err.code === 'EEXIST') return 'existing';
    if (err && (err.code === 'EXDEV' || err.code === 'EPERM')) {
      await copyFile(src, dest);
      return 'copied';
    }
    throw err;
  }
}

/** 覆盖式落位：先在目标目录建临时名再 rename，避免先删后建之间失败把当前附件弄丢 */
async function replaceByLinkOrCopy(src, dest) {
  const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    try {
      await link(src, tmp);
    } catch (err) {
      if (err && (err.code === 'EXDEV' || err.code === 'EPERM')) await copyFile(src, tmp);
      else throw err;
    }
    await rename(tmp, dest);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function errText(err) {
  if (!err) return 'unknown';
  if (err.code) return err.code;
  return err.message ? String(err.message) : String(err);
}

async function handleHistoryLink(body) {
  const archive = resolveHistoryArchiveName(body.archive);
  if (!archive) throw new Error('只允许处理 /data/<档案名>/history/media 下的附件备份');
  if (!Array.isArray(body.rels) || body.rels.length > 5000) throw new Error('附件清单无效或过长');
  let linked = 0;
  let existing = 0;
  const missing = [];
  const errors = [];
  for (const rawRel of body.rels) {
    const rel = resolveHistoryMediaRel(rawRel);
    if (!rel) {
      missing.push(String(rawRel));
      errors.push(`${String(rawRel)}: 附件路径不被允许`);
      continue;
    }
    const { live, backup } = historyRelPaths(archive, rel);
    try {
      const liveInfo = await lstat(live);
      if (!liveInfo.isFile()) throw new Error('不是普通文件');
      const backupInfo = await lstat(backup).catch(() => null);
      if (backupInfo && backupInfo.isFile()) {
        existing += 1;
        continue;
      }
      if (backupInfo) throw new Error('备份目标已存在但不是普通文件');
      await mkdir(path.dirname(backup), { recursive: true });
      const result = await linkOrCopy(live, backup);
      if (result === 'existing') existing += 1;
      else linked += 1;
    } catch (err) {
      // 权限/磁盘这类真问题不能只当成「附件不存在」，否则历史清单会静默缺项
      missing.push(rel);
      errors.push(`${rel}: ${errText(err)}`);
      console.error('历史附件备份失败:', archive, rel, errText(err));
    }
  }
  await markHistoryBackupStarted(safeDataPath(archive, 'history'));
  return { ok: true, linked, existing, missing, errors: errors.slice(0, 20) };
}

/** 只要开始往 history/media 里放备份，就在 history/ 留下标记（已存在则不覆盖，保留最初的时间）。
 *  标记写失败不影响本次备份，只是清理时少一层「版本缺清单」的检查。 */
async function markHistoryBackupStarted(historyRoot) {
  try {
    await writeFile(
      path.join(historyRoot, HISTORY_BACKUP_MARKER),
      JSON.stringify({ version: 1, since: Date.now() }),
      { flag: 'wx' }
    );
  } catch (err) {
    if (err && err.code === 'EEXIST') return;
    console.error('历史附件备份标记写入失败:', historyRoot, errText(err));
  }
}

async function handleHistoryRestore(body) {
  const archive = resolveHistoryArchiveName(body.archive);
  if (!archive) throw new Error('只允许恢复 /data/<档案名>/history/media 下的附件备份');
  if (!Array.isArray(body.rels) || body.rels.length > 5000) throw new Error('附件清单无效或过长');
  let restored = 0;
  let existing = 0;
  const missing = [];
  const errors = [];
  for (const rawRel of body.rels) {
    const rel = resolveHistoryMediaRel(rawRel);
    if (!rel) {
      missing.push(String(rawRel));
      errors.push(`${String(rawRel)}: 附件路径不被允许`);
      continue;
    }
    const { live, backup } = historyRelPaths(archive, rel);
    try {
      const backupInfo = await lstat(backup);
      if (!backupInfo.isFile()) throw new Error('附件备份不是普通文件');
      const liveInfo = await lstat(live).catch(() => null);
      if (liveInfo && liveInfo.isDirectory()) throw new Error('当前位置是目录');
      if (liveInfo && liveInfo.isFile() && liveInfo.ino === backupInfo.ino && liveInfo.dev === backupInfo.dev) {
        existing += 1;
        continue;
      }
      await mkdir(path.dirname(live), { recursive: true });
      await replaceByLinkOrCopy(backup, live);
      restored += 1;
    } catch (err) {
      missing.push(rel);
      errors.push(`${rel}: ${errText(err)}`);
      console.error('历史附件恢复失败:', archive, rel, errText(err));
    }
  }
  return { ok: true, restored, existing, missing, errors: errors.slice(0, 20) };
}

/** 读取附件备份标记：没有标记返回 null（升级前的老档案，从未备份过附件）；
 *  标记读不出来或内容不对时抛错——无法确定哪些版本必须带清单，同样不能继续清理。 */
async function readBackupMarker(historyRoot) {
  const abs = path.join(historyRoot, HISTORY_BACKUP_MARKER);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(abs, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new Error(`附件备份标记读取失败: ${errText(err)}`);
  }
  if (!Number.isFinite(parsed?.since) || parsed.since <= 0) throw new Error('附件备份标记内容无效');
  return { since: parsed.since };
}

/** 标记之后创建的保留版本必须带附件清单：没有清单，prune 无从知道它引用了哪些附件，
 *  这些附件会被当成孤儿删除。标记之前的版本是老档案，本来就没有清单和备份，不在此列。
 *  首次备份时的那个版本创建于标记之前，同样被豁免，这是刻意的取舍。 */
function assertRetainedVersionsHaveManifests(entries, keepTs, marker) {
  if (!marker) return;
  const names = new Set(entries);
  for (const name of names) {
    const match = HISTORY_VERSION_RE.exec(name);
    if (!match) continue;
    const ts = Number(match[1]);
    if (!keepTs.has(ts) || ts < marker.since) continue;
    if (!names.has(`v-${ts}.media.json`)) {
      throw new Error(`保留版本 v-${ts} 缺少附件清单`);
    }
  }
}

/** 读取历史版本的附件清单。任何读取失败都抛错，让 handleHistoryPrune 中止清理。
 *  调用方只会传入 readdir 时确实存在的清单文件，所以这里不存在「老档案没有清单」的合法情况：
 *  读不到只可能是列目录之后被并发删除，同样不能退化成「零引用」——
 *  那会让仍被历史版本使用的附件被 pruneMediaTree 误删。 */
async function readManifestRels(manifestAbs) {
  const name = path.basename(manifestAbs);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(manifestAbs, 'utf8'));
  } catch (err) {
    throw new Error(`清单读取失败 ${name}: ${errText(err)}`);
  }
  if (!Array.isArray(parsed?.files)) throw new Error(`清单格式无效 ${name}: files 不是数组`);
  const rels = parsed.files.map((rel) => resolveHistoryMediaRel(rel));
  // 不再用 filter(Boolean) 静默丢掉非法条目，否则清单被部分篡改时保留集合会少算
  if (rels.some((rel) => !rel)) throw new Error(`清单含非法路径 ${name}`);
  return rels;
}

async function pruneMediaTree(root, baseRoot, retainedRels) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0;
    throw err;
  }
  let deleted = 0;
  for (const entry of entries) {
    const abs = path.join(root, entry.name);
    if (entry.isDirectory()) {
      deleted += await pruneMediaTree(abs, baseRoot, retainedRels);
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const rel = path.relative(baseRoot, abs).split(path.sep).join('/');
    const validRel = resolveHistoryMediaRel(rel);
    if (!validRel || !retainedRels.has(validRel)) {
      try {
        await unlink(abs);
        deleted += 1;
      } catch (err) {
        // 单个文件删不掉不影响其余清理，留到下次保存
        console.error('历史附件清理失败:', rel, errText(err));
      }
    }
  }
  const remaining = await readdir(root).catch(() => ['kept']);
  if (remaining.length === 0) await rmdir(root).catch(() => {});
  return deleted;
}

async function handleHistoryPrune(body) {
  const archive = resolveHistoryArchiveName(body.archive);
  if (!archive) throw new Error('只允许清理 /data/<档案名>/history');
  if (!Array.isArray(body.keepTs) || body.keepTs.length > 1000) throw new Error('保留版本清单无效');
  const keepTs = new Set(body.keepTs.map((ts) => Number(ts)).filter((ts) => Number.isFinite(ts) && ts > 0));
  // 空的保留清单意味着删光全部历史版本。前端列目录失败时会算出空的保留集合，
  // 这里必须拒绝，不能把「不知道该保留谁」当成「谁都不用保留」。
  if (keepTs.size === 0) throw new Error('保留版本清单为空，已拒绝清理');
  const historyRoot = safeDataPath(archive, 'history');
  let entries;
  try {
    entries = await readdir(historyRoot);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, deletedVersions: 0, deletedManifests: 0, deletedMedia: 0 };
    throw err;
  }

  let deletedVersions = 0;
  let deletedManifests = 0;
  const retainedManifestPaths = [];
  for (const name of entries) {
    const versionMatch = HISTORY_VERSION_RE.exec(name);
    const manifestMatch = HISTORY_MEDIA_MANIFEST_RE.exec(name);
    const match = versionMatch || manifestMatch;
    if (!match) continue;
    const ts = Number(match[1]);
    const abs = path.join(historyRoot, name);
    if (!keepTs.has(ts)) {
      try {
        await unlink(abs);
        if (versionMatch) deletedVersions += 1;
        else deletedManifests += 1;
      } catch (err) {
        console.error('历史版本清理失败:', archive, name, errText(err));
      }
    } else if (manifestMatch) {
      retainedManifestPaths.push(abs);
    }
  }

  // 只有「该带清单的版本都带了清单」且全部清单都能完整读出，才允许清理媒体：
  // 任何一环不可信都宁可跳过本次清理，也不能把「读不出来」当成「没有引用」。
  const retainedRels = new Set();
  try {
    assertRetainedVersionsHaveManifests(entries, keepTs, await readBackupMarker(historyRoot));
    for (const manifestAbs of retainedManifestPaths) {
      for (const rel of await readManifestRels(manifestAbs)) retainedRels.add(rel);
    }
  } catch (err) {
    const reason = `历史附件清单不可信，已跳过本次附件清理: ${errText(err)}`;
    console.error(reason);
    return { ok: true, aborted: true, reason, deletedVersions, deletedManifests, deletedMedia: 0 };
  }
  const historyMediaRoot = path.join(historyRoot, 'media');
  const deletedMedia = await pruneMediaTree(historyMediaRoot, historyMediaRoot, retainedRels);
  return { ok: true, deletedVersions, deletedManifests, deletedMedia };
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} 执行超时`));
    }, timeoutMs || FFMPEG_TIMEOUT);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} 退出码 ${code}：${err.slice(-600)}`));
    });
  });
}

async function probeStreams(abs) {
  const out = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,bit_rate',
    '-of', 'json', abs,
  ], 120000);
  const parsed = JSON.parse(out || '{}');
  return Array.isArray(parsed.streams) ? parsed.streams : [];
}

/** 判断是否需要处理：编码不安全就重编；视频统一归一成 .mp4，编码已兼容且体积不大的只换封装 */
function planConversion(type, ext, streams) {
  const audioCodec = (streams.find((s) => s.codec_type === 'audio') || {}).codec_name || '';
  if (type === 'image') {
    const st = streams.find((s) => s.codec_type === 'video');
    const codec = st ? st.codec_name : '';
    const needCodec = !WEB_SAFE.image.has(codec);
    const needExt = !KEEP_EXT.image.has(ext);
    if (!needCodec && !needExt) return { skip: true, codec };
    return { codec, outExt: needExt ? TARGET_EXT.image : ext, needExt };
  }
  if (type === 'audio') {
    if (!audioCodec) throw new Error('没有音轨，无法转码');
    const needExt = !KEEP_EXT.audio.has(ext);
    const safe = WEB_SAFE.audio.has(audioCodec);
    if (safe && !needExt) return { skip: true, codec: audioCodec };
    return { codec: audioCodec, outExt: TARGET_EXT.audio, needExt, remux: safe };
  }
  const st = streams.find((s) => s.codec_type === 'video');
  const codec = st ? st.codec_name : '';
  if (!codec) throw new Error('没有视频轨，无法转码');
  // 视频一律归一成 .mp4：mov/mkv/avi 这些封装浏览器认不全，改名后工程数据里的引用由前端更新
  const wide = Number(st.width) > MAX_VIDEO_WIDTH;
  const heavy = (Number(st.bit_rate) || 0) > MAX_VIDEO_BITRATE;
  const codecsSafe = WEB_SAFE.video.has(codec) && (!audioCodec || WEB_SAFE.audio.has(audioCodec));
  if (codecsSafe && ext === '.mp4' && !wide && !heavy) return { skip: true, codec };
  // 编码本身没问题、只是封装或体积需要收拾时，先只换封装；超过码率/分辨率门槛才重编
  return {
    codec,
    outExt: TARGET_EXT.video,
    needExt: ext !== '.mp4',
    remux: codec === 'h264' && (!audioCodec || WEB_SAFE.audio.has(audioCodec)) && !wide && !heavy,
    audioCodec,
  };
}

function ffmpegArgs(type, abs, outPath, plan) {
  if (type === 'image') {
    return ['-y', '-i', abs, '-frames:v', '1', '-vf', `scale='min(${MAX_IMAGE_WIDTH},iw)':-2`,
      '-q:v', '3', '-pix_fmt', 'yuvj420p', outPath];
  }
  if (type === 'audio') {
    return plan.remux
      ? ['-y', '-i', abs, '-vn', '-c', 'copy', outPath]
      : ['-y', '-i', abs, '-vn', '-c:a', 'aac', '-b:a', '160k', outPath];
  }
  if (plan.remux) {
    return ['-y', '-i', abs, '-c', 'copy', '-movflags', '+faststart', outPath];
  }
  const args = ['-y', '-i', abs,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-vf', `scale='min(${MAX_VIDEO_WIDTH},iw)':-2`,
    '-movflags', '+faststart'];
  // AAC 之外的音轨一律重编，否则浏览器可能只解得出画面没有声音
  if (WEB_SAFE.audio.has(plan.audioCodec)) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '128k');
  args.push(outPath);
  return args;
}

async function handleJob(job) {
  job.status = 'running';
  let tmp = '';
  let decoded = '';
  try {
    const info = await stat(job.abs);
    if (info.size > MAX_INPUT) throw new Error(`文件过大（${Math.round(info.size / 1048576)} MB），未转码`);
    const streams = await probeStreams(job.abs);
    const ext = path.extname(job.abs).toLowerCase();
    const plan = planConversion(job.type, ext, streams);
    if (plan.skip) {
      job.status = 'done';
      job.skipped = true;
      job.codec = plan.codec;
      return;
    }
    // iPhone 的 HEIC 走 libheif 先解成无损 PNG，再统一交给 ffmpeg 缩放压缩
    let src = job.abs;
    if (job.type === 'image' && /\.(heic|heif)$/.test(ext)) {
      decoded = path.join(path.dirname(job.abs), `.heif-${randomBytes(5).toString('hex')}.png`);
      await run('heif-dec', [job.abs, decoded], 120000);
      src = decoded;
    }
    // 临时文件用最终扩展名，ffmpeg 靠后缀选封装器；原地替换时容器格式与原文件名保持一致
    job.outExt = plan.outExt;
    tmp = path.join(path.dirname(job.abs), `.conv-${randomBytes(5).toString('hex')}${plan.outExt}`);
    await run('ffmpeg', ffmpegArgs(job.type, src, tmp, plan), FFMPEG_TIMEOUT);
    // 输出封装名与原名不一致才算改名，调用方需要更新引用
    const changed = plan.outExt.toLowerCase() !== ext;
    const finalAbs = changed ? path.join(path.dirname(job.abs), path.basename(job.abs, path.extname(job.abs)) + plan.outExt) : job.abs;
    await rename(tmp, finalAbs);
    if (changed) await rm(job.abs, { force: true });
    job.status = 'done';
    job.codec = plan.codec;
    job.changed = changed;
    job.relPath = `${job.kind}/${path.basename(finalAbs)}`;
  } catch (err) {
    job.status = 'error';
    job.message = err && err.message ? err.message : String(err);
    await rm(tmp, { force: true }).catch(() => {});
  } finally {
    if (decoded) await rm(decoded, { force: true }).catch(() => {});
  }
}

const queue = [];
function pump() {
  if (running >= 1 || !queue.length) return;
  const job = queue.shift();
  running += 1;
  handleJob(job).finally(() => {
    running -= 1;
    pump();
  });
}

function sweepJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.status === 'done' || job.status === 'error') {
      if (now - job.createdAt > JOB_TTL) jobs.delete(id);
    }
  }
}

// ---- IP 归属地离线查询（ip2region 双栈 xdb，Apache-2.0）----
// 镜像内置的是 gzip 压缩种子（约 12 MB），启动时解压到 IPGEO_DIR（默认 /tmp/ip2region），
// 离线/弱网也能立即查询；之后默认每 3 小时用 ETag / Last-Modified 检查官方源更新，
// 下载失败时沿用种子解压出的文件，不影响主服务。
let ipGeoQuery = null;

const execFileAsync = promisify(execFile);

async function curlIpGeo(url, tmp, headersPath, resume, conditionalHeaders) {
  const args = [
    '-fsSL', '--connect-timeout', '20', '--max-time', '600',
    '-D', headersPath, '-o', tmp,
  ];
  if (resume) args.push('-C', '-');
  for (const h of conditionalHeaders) args.push('-H', h);
  args.push(url);
  await execFileAsync('curl', args, { timeout: IPGEO_DOWNLOAD_TIMEOUT_MS + 30_000 });
  const text = await readFile(headersPath, 'utf8');
  const blocks = text.split(/\r?\n\r?\n/).filter(Boolean);
  const last = blocks[blocks.length - 1] || '';
  const m = last.match(/^HTTP\/[\d.]+\s+(\d{3})/m);
  return { status: m ? Number(m[1]) : 200, headerText: last };
}

async function ensureIpGeoFile(file) {
  const target = path.join(IPGEO_DIR, file.name);
  const tmp = `${target}.part`;
  const headersPath = `${target}.headers`;
  const partEtagPath = `${tmp}.etag`;
  const metaPath = path.join(IPGEO_DIR, `${file.name}.meta.json`);
  let meta = {};
  try { meta = JSON.parse(await readFile(metaPath, 'utf8')); } catch {}
  const url = `${IP2REGION_DATA_URL}/${file.name}`;
  let headerText = '';

  // 断点续传：仅在 .part 及其 ETag 都有效时续传，避免把两个版本拼在一起
  let partSize = 0;
  try { partSize = (await stat(tmp)).size; } catch {}
  const partEtag = partSize ? (await readFile(partEtagPath, 'utf8').catch(() => '')) : '';
  let resume = partSize > 0 && !!partEtag;
  if (!resume) {
    await rm(tmp, { force: true });
    await rm(partEtagPath, { force: true });
  }

  // 优先用 curl：原生遵循 HTTP(S)_PROXY 等代理环境变量，适合 NAS/代理环境；
  // 无 curl 时退回 Node 内置 fetch。
  let useFetch = false;
  let completed = false;
  for (let attempt = 0; attempt < 2 && !completed; attempt++) {
    const cond = [];
    if (!resume) {
      if (meta.etag) cond.push(`If-None-Match: ${meta.etag}`);
      if (meta.lastModified) cond.push(`If-Modified-Since: ${meta.lastModified}`);
    }
    try {
      const r = await curlIpGeo(url, tmp, headersPath, resume, cond);
      headerText = r.headerText;
      if (r.status === 304) {
        await rm(tmp, { force: true });
        await rm(partEtagPath, { force: true });
        await rm(headersPath, { force: true });
        return false;
      }
      if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
      const etag = (headerText.match(/^etag:\s*(.+)$/im) || [])[1]?.trim() || '';
      // 续传中途远端换了版本：丢弃旧片段，重新完整下载
      if (resume && etag && partEtag && etag !== partEtag) {
        resume = false;
        await rm(tmp, { force: true });
        await rm(partEtagPath, { force: true });
        continue;
      }
      const st = await stat(tmp);
      if (st.size < file.minSize) throw new Error(`文件异常过小（${st.size} 字节）`);
      await rename(tmp, target);
      await rm(partEtagPath, { force: true });
      await rm(headersPath, { force: true });
      completed = true;
    } catch (err) {
      const failedHeaders = await readFile(headersPath, 'utf8').catch(() => '');
      await rm(headersPath, { force: true });
      if (err?.code === 'ENOENT') { useFetch = true; break; }
      // 超时或 416（Range 不满足）：记录当前片段的 ETag 供下次续传，并完整重试一次
      const failedEtag = (failedHeaders.match(/^etag:\s*(.+)$/im) || [])[1]?.trim() || partEtag;
      if (failedEtag) await writeFile(partEtagPath, failedEtag).catch(() => {});
      if (resume && attempt === 0) {
        resume = false;
        await rm(tmp, { force: true });
        await rm(partEtagPath, { force: true });
        continue;
      }
      throw err;
    }
  }

  if (!completed && useFetch) {
    const headers = {};
    if (meta.etag) headers['If-None-Match'] = meta.etag;
    if (meta.lastModified) headers['If-Modified-Since'] = meta.lastModified;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(IPGEO_DOWNLOAD_TIMEOUT_MS) });
    if (res.status === 304) return false;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < file.minSize) throw new Error(`文件异常过小（${buf.length} 字节）`);
    await writeFile(tmp, buf);
    await rename(tmp, target);
    headerText = [...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
    completed = true;
  }
  if (!completed) throw new Error('下载未完成');

  const etag = (headerText.match(/^etag:\s*(.+)$/im) || [])[1]?.trim() || '';
  const lastModified = (headerText.match(/^last-modified:\s*(.+)$/im) || [])[1]?.trim() || '';
  await writeFile(metaPath, JSON.stringify({ etag, lastModified, size: (await stat(target)).size, time: Date.now() }));
  return true;
}

/** 把镜像内的 gzip 种子解压到 IPGEO_DIR：流式解压，避免把 37 MB 的 v6 库整体读进内存。
 *  目标已存在且大小合理就跳过（保留上次下载的最新版本）；种子缺失或损坏时不阻断联网更新。 */
async function seedIpGeoFiles() {
  for (const file of IPGEO_FILES) {
    const target = path.join(IPGEO_DIR, file.name);
    try {
      const existing = await stat(target);
      if (existing.size >= file.minSize) continue;
      await rm(target, { force: true });
    } catch {}
    const seed = path.join(IPGEO_SEED_DIR, `${file.name}.gz`);
    const tmp = `${target}.seed-${randomBytes(5).toString('hex')}`;
    try {
      await pipeline(createReadStream(seed), createGunzip(), createWriteStream(tmp));
      const st = await stat(tmp);
      if (st.size < file.minSize) throw new Error(`种子解压后异常过小（${st.size} 字节）`);
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      // 旧镜像没有 gzip 种子（ENOENT）属正常降级，其余失败才提示
      if (err?.code !== 'ENOENT') console.warn('ip2region seed failed:', file.name, errText(err));
    }
  }
}

async function openIpGeoDatabases() {
  const databases = {};
  for (const [family, file] of [[4, IPGEO_FILES[0]], [6, IPGEO_FILES[1]]]) {
    const target = path.join(IPGEO_DIR, file.name);
    try {
      await stat(target);
      databases[family] = { format: 'xdb', path: target };
    } catch {}
  }
  const families = Object.keys(databases);
  if (!families.length) return '';
  const { IP2Region } = await import('ip2region/node');
  const next = await IP2Region.open({ databases });
  const prev = ipGeoQuery;
  ipGeoQuery = next;
  if (prev) { try { prev.close(); } catch {} }
  return families.join('/');
}

async function refreshIpGeo() {
  await mkdir(IPGEO_DIR, { recursive: true });
  await seedIpGeoFiles();
  const initial = await openIpGeoDatabases();
  if (initial) console.log('ip2region ready:', initial);
  const warnings = [];
  let updated = false;
  for (const file of IPGEO_FILES) {
    try {
      if (await ensureIpGeoFile(file)) updated = true;
    } catch (err) {
      warnings.push(`${file.name}: ${err?.message || err}`);
    }
  }
  if (updated) {
    const loaded = await openIpGeoDatabases();
    if (loaded) console.log('ip2region updated:', loaded);
  }
  if (!ipGeoQuery) throw new Error(`缺少 xdb 文件（${warnings.join('; ')}）`);
  if (warnings.length) console.warn('ip2region update warnings:', warnings.join('; '));
}

// 启动后立即检查一次，之后默认每 3 小时定时重试（弱网首次超时也能在后续周期补齐更新）
let ipGeoRefreshing = false;
async function refreshIpGeoOnce() {
  if (ipGeoRefreshing) return;
  ipGeoRefreshing = true;
  try {
    await refreshIpGeo();
  } catch (err) {
    console.warn('ip2region refresh failed:', err?.message || err);
  } finally {
    ipGeoRefreshing = false;
  }
}
const ipGeoReady = refreshIpGeoOnce();
const ipGeoTimer = setInterval(() => { void refreshIpGeoOnce(); }, IPGEO_REFRESH_INTERVAL_MS);
ipGeoTimer.unref?.();

/** 把 xdb 的 region 文本精简为「省 · 市」（国内）或「国家」（国外），0/空字段视为未知 */
function formatIpGeoLabel(region) {
  if (typeof region !== 'string' || !region) return '';
  const parts = region.split('|').map((s) => s.trim()).filter((s) => s && s !== '0');
  if (!parts.length) return '';
  let countryCode = '';
  if (/^[A-Z]{2}$/.test(parts[parts.length - 1])) countryCode = parts.pop();
  const country = parts[0] || '';
  const isChina = country === '中国' || countryCode === 'CN';
  if (!isChina) return country;
  const labels = [];
  for (const part of parts.slice(1, 3)) {
    if (part && !labels.includes(part)) labels.push(part);
  }
  return labels.join(' · ') || country;
}

function lookupIpGeoLabel(rawIp) {
  if (!ipGeoQuery || typeof rawIp !== 'string') return '';
  const ip = rawIp.trim();
  if (!ip || ip.length > 45 || !/^[0-9a-fA-F:.]+$/.test(ip)) return '';
  try {
    return formatIpGeoLabel(ipGeoQuery.lookup(ip)?.extensions?.region || '');
  } catch {
    return '';
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && url.pathname === '/ip-geo') {
      // 首次启动下载期间最多等 5 秒；超时先返回空 label，前端稍后重试
      await Promise.race([ipGeoReady, new Promise((r) => setTimeout(r, 5000))]);
      send(res, 200, { label: lookupIpGeoLabel(url.searchParams.get('ip') || '') });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      send(res, 200, { ok: true, running, queued: queue.length, ffmpeg: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/history/link') {
      const body = await readBody(req, HISTORY_API_BODY_LIMIT);
      send(res, 200, await handleHistoryLink(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/history/restore') {
      const body = await readBody(req, HISTORY_API_BODY_LIMIT);
      send(res, 200, await handleHistoryRestore(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/history/prune') {
      const body = await readBody(req, HISTORY_API_BODY_LIMIT);
      send(res, 200, await handleHistoryPrune(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/convert') {
      const body = await readBody(req);
      const target = resolveMedia(body.media);
      if (!target) {
        send(res, 400, { error: '只允许转换 /data/<档案>/media/<photo|video|audio>/ 下的文件' });
        return;
      }
      const id = randomBytes(8).toString('hex');
      const job = {
        id,
        createdAt: Date.now(),
        status: 'queued',
        abs: target.abs,
        type: target.type,
        kind: target.kind,
        dirName: target.dirName,
        outExt: '',
      };
      jobs.set(id, job);
      queue.push(job);
      sweepJobs();
      pump();
      send(res, 200, { jobId: id });
      return;
    }
    const m = url.pathname.match(/^\/convert\/([0-9a-f]{16})$/);
    if (req.method === 'GET' && m) {
      const job = jobs.get(m[1]);
      if (!job) {
        send(res, 404, { error: '任务不存在或已过期' });
        return;
      }
      if (job.status === 'error') {
        send(res, 200, { status: 'error', message: job.message });
        return;
      }
      if (job.status === 'done') {
        const changed = !!job.changed;
        const rel = changed ? job.relPath : `${job.kind}/${path.basename(job.abs)}`;
        send(res, 200, { status: 'done', skipped: !!job.skipped, changed, dir: job.dirName, rel, codec: job.codec });
        return;
      }
      send(res, 200, { status: job.status });
      return;
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 500, { error: err && err.message ? err.message : String(err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`media convert api listening on 127.0.0.1:${PORT}, data root ${DATA_ROOT}`);
});
