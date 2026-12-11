// Week — 工具函数

import { Solar, Lunar } from 'lunar-javascript';
import type { LunarDate, Person, FamilyProject } from '../types';
import { getAdoptiveFathers, getAdoptiveMothers } from '../types';

// ==================== 中文数字工具 ====================

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/**
 * 将正整数转为中文数字字符串（按位直译）
 * 1→零一, 23→二三, 108→一零八, 31→三一
 */
export function numberToChinese(num: number): string {
  if (num <= 0) return '零';
  const digits: number[] = [];
  let n = num;
  while (n > 0) {
    digits.unshift(n % 10);
    n = Math.floor(n / 10);
  }

  if (digits.length === 1) {
    return '零' + CHINESE_DIGITS[digits[0]];
  }

  return digits.map(d => CHINESE_DIGITS[d]).join('');
}

/**
 * 按创建顺序为所有人员生成匿名化名称
 * 规则：姓氏保留原名，按创建顺序编号，数字转为中文汉字
 */
export function generateAnonymizedNames(persons: Record<string, Person>): Record<string, string> {
  const sorted = Object.values(persons).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const names: Record<string, string> = {};
  sorted.forEach((p, i) => {
    names[p.id] = p.surname + numberToChinese(i + 1);
  });
  return names;
}

/**
 * 生成脱敏导出的项目数据
 * 保留：匿名姓名、性别、生卒年月、人员关系（夫妻/子女等）、基础结构字段（id/surname/createdAt等）
 * 剔除：真实姓名（givenName被清空并用匿名name替代）、媒体文件引用、备注、个人描述等敏感字段
 */
export function createAnonymizedExport(project: FamilyProject): FamilyProject {
  const anonymizedNames = generateAnonymizedNames(project.persons);
  const anonPersons: Record<string, any> = {};

  for (const [id, person] of Object.entries(project.persons)) {
    const anonFullName = anonymizedNames[id];
    // 从匿名全名中剥离姓氏，余下部分作为 givenName，确保 getFullName(surname,givenName) 输出完整匿名名
    const anonGivenName = anonFullName.startsWith(person.surname)
      ? anonFullName.substring(person.surname.length)
      : anonFullName;

    anonPersons[id] = {
      id: person.id,
      surname: person.surname,
      givenName: anonGivenName,
      name: anonFullName,
      gender: person.gender,
      birthDateSolar: person.birthDateSolar || undefined,
      deathDateSolar: person.deathDateSolar || undefined,
      isAlive: person.isAlive, // 保留存活状态，确保树节点正确显示年龄而非 "2025—"
      isDefaultPerspective: person.isDefaultPerspective, // 保留默认视角标记
      createdAt: person.createdAt,
      // 保留人员关系结构（夫妻、子女等）
      relations: person.relations ? { ...person.relations } : undefined,
      // 空数组占位，确保加载时 .filter() 等操作不会因 undefined 崩溃
      photos: [],
      audioFiles: [],
      videoFiles: [],
    };
  }

  // 脱敏数据只导出 meta + persons，不携带源项目的 customLayout（避免把错误布局带出去）
  // defaultPerspectiveId 必须保留，否则树形布局算法无法计算代际层级

  return {
    meta: {
      ...project.meta,
      familyName: project.meta.familyName + '（脱敏版本）',
      // 脱敏数据已无敏感信息，自动移除密码保护
      hasPassword: false,
      passwordHash: undefined,
    },
    persons: anonPersons as any,
  };
}

/**
 * 纯 JS SHA-256 回退实现。
 * WebCrypto 的 crypto.subtle 仅在安全上下文（HTTPS / localhost）可用，
 * 局域网 HTTP 部署时浏览器不提供该 API，此时用本实现保证密码哈希与校验可用。
 */
function sha256Fallback(bytes: Uint8Array): string {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const l = bytes.length;
  const total = ((l + 72) >> 6) << 6; // 补 0x80 + 8 字节长度，对齐 64 字节块
  const padded = new Uint8Array(total);
  padded.set(bytes);
  padded[l] = 0x80;
  const dv = new DataView(padded.buffer);
  const bitLen = l * 8;
  dv.setUint32(total - 4, bitLen >>> 0, false);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  const w = new Uint32Array(64);
  for (let i = 0; i < total; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(i + t * 4, false);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map((x) => x.toString(16).padStart(8, '0')).join('');
}

/**
 * SHA-256 哈希辅助函数。
 * 优先使用 WebCrypto；非安全上下文（如局域网 HTTP 部署）回退到纯 JS 实现，
 * 两者输出完全一致，可跨端互通。
 */
export async function sha256(message: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(message);
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    try {
      const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // 极端情况下 WebCrypto 不可用，走回退实现
    }
  }
  return sha256Fallback(msgBuffer);
}

// ==================== 网页版解锁状态（保活 4 小时） ====================

const WEB_UNLOCK_KEY_PREFIX = 'yrj_web_unlock_';
/** 解锁状态有效期：4 小时 */
const WEB_UNLOCK_TTL_MS = 4 * 60 * 60 * 1000;

/** 记录网页版编辑解锁状态（解锁后 4 小时内刷新页面无需重输密码） */
export function grantWebUnlock(scope: string): void {
  try {
    localStorage.setItem(WEB_UNLOCK_KEY_PREFIX + scope, String(Date.now() + WEB_UNLOCK_TTL_MS));
  } catch {
    // 存储不可用时忽略，仅影响下次刷新是否需要重新解锁
  }
}

/** 当前范围是否处于有效解锁期内 */
export function hasWebUnlock(scope: string): boolean {
  try {
    const raw = localStorage.getItem(WEB_UNLOCK_KEY_PREFIX + scope);
    if (!raw) return false;
    return Date.now() < Number(raw);
  } catch {
    return false;
  }
}

/** 解锁作用域：服务器档案名 + 家谱名（区分不同档案各自的解锁状态） */
export function webUnlockScope(familyName?: string | null, serverName?: string | null): string {
  return `${serverName || ''}|${familyName || ''}`;
}

// ==================== 日期工具 ====================

/**
 * 公历日期转农历日期
 * lunar-javascript 的 getMonth() 返回负数表示闰月（如 -3 = 闰三月）
 */
export function solarToLunar(solarDateStr: string): LunarDate | null {
  try {
    const date = new Date(solarDateStr);
    if (isNaN(date.getTime())) return null;
    const solar = Solar.fromYmd(date.getFullYear(), date.getMonth() + 1, date.getDate());
    const lunar = solar.getLunar();
    const rawMonth = lunar.getMonth(); // 负数表示闰月
    return {
      year: lunar.getYear(),
      month: Math.abs(rawMonth),
      day: lunar.getDay(),
      isLeap: rawMonth < 0,
      monthChinese: lunar.getMonthInChinese(),
      dayChinese: lunar.getDayInChinese(),
    };
  } catch {
    return null;
  }
}

/**
 * 农历日期转公历日期字符串
 */
export function lunarToSolar(lunar: LunarDate): string | null {
  try {
    // lunar-javascript 的 fromYmd 中，闰月用负数月份
    const month = lunar.isLeap ? -lunar.month : lunar.month;
    const lunarObj = Lunar.fromYmd(lunar.year, month, lunar.day);
    const solar = lunarObj.getSolar();
    return `${solar.getYear()}-${String(solar.getMonth()).padStart(2, '0')}-${String(solar.getDay()).padStart(2, '0')}`;
  } catch {
    return null;
  }
}

/**
 * 格式化农历日期为中文字符串
 * 优先使用库返回的中文名，兜底使用自行计算
 */
export function formatLunarDate(lunar: LunarDate): string {
  const monthName = lunar.monthChinese
    ? `${lunar.monthChinese}月`
    : `${lunar.isLeap ? '闰' : ''}${getLunarMonthName(lunar.month)}月`;
  const dayName = lunar.dayChinese || getLunarDayName(lunar.day);
  return `${lunar.year}年 ${monthName} ${dayName}`;
}

/**
 * 获取农历月份中文名（兜底用）
 */
function getLunarMonthName(month: number): string {
  const names = ['', '正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
  return names[month] || String(month);
}

/**
 * 获取农历日期中文名（兜底用）
 */
function getLunarDayName(day: number): string {
  const dayNames = [
    '', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
    '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
    '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿7', '廿八', '廿九', '三十'
  ];
  // 修正中国传统“廿七”写为“廿七”而非“廿7”
  dayNames[27] = '廿七';
  return dayNames[day] || String(day);
}

/**
 * 获取农历年的生肖
 */
export function getZodiac(year: number): string {
  const zodiac = ['鼠', '牛', '虎', '兔', '龙', '蛇', '马', '羊', '猴', '鸡', '狗', '猪'];
  return zodiac[(year - 4) % 12];
}

// ==================== 年龄计算 ====================

/**
 * 计算两个日期之间的年龄
 */
export function calculateAge(birthDateStr: string, referenceDateStr?: string): number {
  const birth = new Date(birthDateStr);
  const ref = referenceDateStr ? new Date(referenceDateStr) : new Date();

  let age = ref.getFullYear() - birth.getFullYear();
  const monthDiff = ref.getMonth() - birth.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && ref.getDate() < birth.getDate())) {
    age--;
  }
  return Math.max(0, age);
}

/**
 * 格式化年龄展示：满一岁显示“x岁”，不足一岁显示“x个月”，不足一个月显示“x天”。
 */
export function formatAge(birthDateStr: string, referenceDateStr?: string): string {
  const birth = new Date(birthDateStr);
  const ref = referenceDateStr ? new Date(referenceDateStr) : new Date();

  if (isNaN(birth.getTime()) || isNaN(ref.getTime())) return '';

  const age = calculateAge(birthDateStr, referenceDateStr);
  if (age >= 1) {
    return `${age}岁`;
  }

  let months = (ref.getFullYear() - birth.getFullYear()) * 12 + ref.getMonth() - birth.getMonth();
  if (ref.getDate() < birth.getDate()) {
    months--;
  }

  if (months >= 1) {
    return `${months}个月`;
  }

  const dayMs = 24 * 60 * 60 * 1000;
  const days = Math.max(1, Math.ceil((ref.getTime() - birth.getTime()) / dayMs));
  return `${days}天`;
}

/**
 * 计算照片拍摄时此人的年龄
 */
export function calculatePhotoAge(birthDateStr: string, photoDateStr: string): string {
  return formatAge(birthDateStr, photoDateStr);
}

// ==================== 格式化工具 ====================

/**
 * 格式化日期为展示字符串
 */
export function formatDate(dateStr: string, precision: 'date' | 'time' = 'date'): string {
  if (!dateStr) return '';
  const date = new Date(dateStr);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');

  if (precision === 'time') {
    const h = String(date.getHours()).padStart(2, '0');
    const min = String(date.getMinutes()).padStart(2, '0');
    const s = String(date.getSeconds()).padStart(2, '0');
    if (h === '00' && min === '00' && s === '00') {
      return `${y}年${m}月${d}日`;
    }
    return `${y}年${m}月${d}日 ${h}:${min}:${s}`;
  }

  return `${y}年${m}月${d}日`;
}

/**
 * 获取人员的全名
 */
export function getFullName(surname: string, givenName: string): string {
  return `${surname}${givenName}`;
}

/**
 * 获取人员的年龄描述
 */
export function getAgeDescription(
  birthDateSolar?: string,
  deathDateSolar?: string,
  isAlive?: boolean
): string {
  if (!birthDateSolar) return '';
  if (!isAlive && deathDateSolar) {
    return `享年${formatAge(birthDateSolar, deathDateSolar)}`;
  }
  return formatAge(birthDateSolar);
}

/**
 * 获取生卒年份简写
 */
export function getLifeSpan(birthDateSolar?: string, deathDateSolar?: string, isAlive?: boolean): string {
  if (!birthDateSolar) {
    if (!isAlive && deathDateSolar) {
      return `？—${new Date(deathDateSolar).getFullYear()}`;
    }
    return '';
  }
  const birthYear = new Date(birthDateSolar).getFullYear();
  if (!isAlive) {
    if (deathDateSolar) {
      const deathYear = new Date(deathDateSolar).getFullYear();
      return `${birthYear}—${deathYear}`;
    }
    return `${birthYear}—？`;
  }
  return `${birthYear}—`;
}

// ==================== 中国省份数据 ====================

export const CHINESE_PROVINCES = [
  // 直辖市
  '北京市', '天津市', '上海市', '重庆市',
  // 省
  '河北省', '山西省', '辽宁省', '吉林省', '黑龙江省',
  '江苏省', '浙江省', '安徽省', '福建省', '江西省',
  '山东省', '河南省', '湖北省', '湖南省', '广东省',
  '海南省', '四川省', '贵州省', '云南省', '陕西省',
  '甘肃省', '青海省', '台湾省',
  // 自治区
  '内蒙古自治区', '广西壮族自治区', '西藏自治区',
  '宁夏回族自治区', '新疆维吾尔自治区',
  // 特别行政区
  '香港特别行政区', '澳门特别行政区',
  // 其他
  '海外',
];

// ==================== 日期校验与限制工具 ====================

/**
 * 校验指定公历年月日是否合法
 */
export function isValidSolarDate(year: number, month: number, day: number): boolean {
  if (year < 1800 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && (date.getMonth() + 1) === month && date.getDate() === day;
}

// 兼容浏览器 ES Module 引入形式：从全局或 import 引入 LunarYear 
import { LunarYear } from 'lunar-javascript';

/**
 * 获取农历某年份包含的闰月（返回 0 表示当年无闰月）
 */
export function getLunarLeapMonth(year: number): number {
  try {
    return LunarYear.fromYear(year).getLeapMonth();
  } catch {
    return 0;
  }
}

/**
 * 获取农历某月的天数（29或30天）
 */
export function getLunarMonthDays(year: number, month: number, isLeap: boolean): number {
  try {
    const m = isLeap ? -month : month;
    const lunarObj = Lunar.fromYmd(year, m, 30);
    return lunarObj.getDay() === 30 ? 30 : 29;
  } catch {
    return 29;
  }
}

/**
 * 计算某人在全家庭兄弟姐妹中的排行称呼（支持相对于 selfId 的相对排行）
 */
export function getSiblingRank(
  personId: string,
  persons: Record<string, any>,
  selfId?: string
): string {
  const person = persons[personId];
  if (!person) return '';

  const father = person.relations.father;
  const mother = person.relations.mother;
  const adoptiveFathers = getAdoptiveFathers(person.relations);
  const adoptiveMothers = getAdoptiveMothers(person.relations);

  // 1. 找出包含主体和所有手足在内的集合
  const allSiblings = Object.values(persons).filter((p: any) => {
    const shareFather = father && p.relations.father === father;
    const shareMother = mother && p.relations.mother === mother;
    const shareAdoptiveFather =
      adoptiveFathers.length > 0 && getAdoptiveFathers(p.relations).some((id) => adoptiveFathers.includes(id));
    const shareAdoptiveMother =
      adoptiveMothers.length > 0 && getAdoptiveMothers(p.relations).some((id) => adoptiveMothers.includes(id));

    return p.id === personId || p.id === selfId || shareFather || shareMother || shareAdoptiveFather || shareAdoptiveMother;
  });

  // 去重以防万一
  const uniqueSibs = Array.from(new Map(allSiblings.map(p => [p.id, p])).values());

  if (uniqueSibs.length <= 1) {
    return person.gender === 'male' ? '独子' : '独女';
  }

  // 2. 排序：按出生日期从早到晚（年龄从大到小），未填生日者排在最后
  uniqueSibs.sort((a, b) => {
    const dateA = a.birthDateSolar ? new Date(a.birthDateSolar).getTime() : Infinity;
    const dateB = b.birthDateSolar ? new Date(b.birthDateSolar).getTime() : Infinity;
    if (dateA !== dateB) return dateA - dateB;
    return a.createdAt.localeCompare(b.createdAt);
  });

  // 3. 找到主体 (selfId) 和目标 (personId) 在全排行里的索引和出生早晚
  const selfIdx = uniqueSibs.findIndex((p) => p.id === (selfId || ''));
  const targetIdx = uniqueSibs.findIndex((p) => p.id === personId);

  if (targetIdx === -1) return '';

  // 如果没有提供 selfId，退化为传统同性别大排行逻辑
  if (!selfId || selfIdx === -1) {
    const sameGenderSiblings = uniqueSibs.filter((p) => p.gender === person.gender);
    const gIndex = sameGenderSiblings.findIndex((p) => p.id === personId);
    if (gIndex === -1) return '';
    const chineseNumbers = ['大', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
    const rankNum = gIndex < chineseNumbers.length ? chineseNumbers[gIndex] : `${gIndex + 1}`;
    return person.gender === 'male' ? `${rankNum}哥` : `${rankNum}姐`;
  }

  // 核心相对称呼逻辑
  const isOlderThanSelf = targetIdx < selfIdx;
  const isMale = person.gender === 'male';

  // 两个孩子的情况下，不加“大”、“二”，直接叫“哥哥/姐姐/弟弟/妹妹”
  if (uniqueSibs.length === 2) {
    if (isOlderThanSelf) {
      return isMale ? '哥哥' : '姐姐';
    } else {
      return isMale ? '弟弟' : '妹妹';
    }
  }

  // 三个及以上孩子的情况下，大排行数字作为前缀，结合性别和年龄早晚作为后缀
  const chineseNumbers = ['大', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const rankNum = targetIdx < chineseNumbers.length ? chineseNumbers[targetIdx] : `${targetIdx + 1}`;

  if (isOlderThanSelf) {
    return `${rankNum}${isMale ? '哥' : '姐'}`;
  } else {
    return `${rankNum}${isMale ? '弟' : '妹'}`;
  }
}

/**
 * 智能计算目标人与主视角的家庭关系称呼
 * 实现已迁移至 ./kinship（BFS 路径推导 + 称谓查表），此处保持向后兼容导出
 */
export { getRelationshipText, findKinshipPath, findPathEdgeIds } from './kinship';
export type { KinshipPath } from './kinship';
export {
  compareByAge,
  compareSiblings,
  sortSiblings,
  parentIdsOf,
  areSiblings,
  hasManualOrder,
  applyGroupOrder,
  clearGroupOrder,
  birthTimeOf,
} from './siblingOrder';
export type { SiblingOrderMap } from './siblingOrder';

/**
 * 判断是否为系统自动生成的占位节点（例如为孤立手足连接关系时生成的父母）
 */
export function isAutoGeneratedPerson(person?: Person | null): boolean {
  if (!person) return false;
  // 显式为 false 说明已被用户编辑确认转正
  if (person.isAutoGenerated === false) return false;
  // 显式为 true
  if (person.isAutoGenerated === true) return true;
  // 兼容已有数据（未设置 isAutoGenerated 字段时，通过默认占位姓名判断）
  const gn = person.givenName?.trim();
  return gn === '（父亲）' || gn === '（母亲）' || gn === '(父亲)' || gn === '(母亲)';
}

/**
 * 获取配偶关系展示标签（如：配偶、原配、二婚、三婚）
 * 规则：
 * 1. 只有一个配偶时，一律显示“配偶”，不显示“原配”；
 * 2. 拥有两个及以上配偶时，按显式指定的 orderType 展示；若未指定则依序默认为：第1任原配、第2任二婚、第3任三婚...
 */
export function getSpouseOrderLabel(
  person: Person,
  spouseId: string,
  allPersonsMap?: Record<string, Person>
): string {
  const spouses = person.relations?.spouses || [];
  const validSpouseIds = new Set<string>(spouses.map((s) => s.id));
  if (allPersonsMap) {
    Object.values(allPersonsMap).forEach((p) => {
      if (p.id !== person.id && p.relations?.spouses?.some((s) => s.id === person.id)) {
        validSpouseIds.add(p.id);
      }
    });
  }

  const entry = spouses.find((s) => s.id === spouseId);
  const totalCount = validSpouseIds.size;

  // 只有一个配偶时：一律显示“配偶”，不显示“原配”
  if (totalCount <= 1) {
    if (entry?.orderType === 'second') return '二婚';
    if (entry?.orderType === 'third') return '三婚';
    return '配偶';
  }

  // 两个及以上配偶：
  if (entry?.orderType) {
    if (entry.orderType === 'first') return '原配';
    if (entry.orderType === 'second') return '二婚';
    if (entry.orderType === 'third') return '三婚';
    if (entry.orderType === 'other') return '配偶';
  }

  // 若未显式指定，按正向数组顺序默认推导
  const index = spouses.findIndex((s) => s.id === spouseId);
  if (index === 0) return '原配';
  if (index === 1) return '二婚';
  if (index === 2) return '三婚';
  return '配偶';
}
