// Week — Zustand 状态管理

import { create } from 'zustand';
import { v4 as uuidv4 } from 'uuid';
import type {
  FamilyProject,
  FamilyMeta,
  Person,
  RecentProject,
} from '../types';
import {
  createDefaultPerson,
  createDefaultMeta as makeDefaultMeta,
  createAdoptiveGroupId,
  removePersonFromAdoptiveGroups,
} from '../types';
import { sha256, generateAnonymizedNames, grantWebUnlock, webUnlockScope } from '../utils';
import type { TreeLayoutMode } from '../utils/appPrefs';
import {
  isTauri,
  selectFilePathForSave,
  saveProjectFile as invokeSaveProjectFile,
  backupProjectFile,
  unpackYrj,
  loadProjectFile,
  packToYrj,
  resolveWorkspaceDir,
  writeBinaryFile,
} from '../utils/tauri';
import { rebaseMediaPathsToWorkspace } from '../utils/projectPortable';
import { recordAuditLog } from '../utils/auditLog';
import { createServerProjectDir, resealServerArchive, type ServerTarget } from '../utils/serverViewer';
import { archivePassword, forgetArchivePassword, rememberArchivePassword } from '../utils/archiveCrypto';
import { saveRecentProjectsList } from '../utils/appSettings';
import { migrateProjectData, type MigrationReport } from '../utils/dataMigration';
import {
  useProjectLoadingStore,
  type ProjectLoadStage,
} from './projectLoadingStore';

/** 更新全屏载入画面的阶段文案（未显示时自动忽略） */
function setLoadStage(stage: ProjectLoadStage) {
  useProjectLoadingStore.getState().setStage(stage);
}

// ==================== 持久化工具 ====================

const STORAGE_PREFIX = 'yiranji_project_';
const RECENT_KEY = 'yiranji_recent_projects';

function saveProject(projectId: string, project: FamilyProject) {
  localStorage.setItem(STORAGE_PREFIX + projectId, JSON.stringify(project));
}

// 所有工作区保存按调用顺序落盘，切换工程时也能等待此前的自动保存完成。
let projectSaveQueue: Promise<void> = Promise.resolve();
function saveProjectFile(workspacePath: string, jsonContent: string): Promise<void> {
  const task = projectSaveQueue
    .catch(() => undefined)
    .then(() => invokeSaveProjectFile(workspacePath, jsonContent));
  projectSaveQueue = task;
  return task;
}

/** 自动持久化：在每次 set() 修改 project 后立即写入（支持 Web 端和 Tauri 端） */
function autoSave(get: () => FamilyStore) {
  const { currentProjectId, project, currentFilePath, serverTarget } = get();
  if (!currentProjectId || !project) return;
  if (isTauri() && currentFilePath) {
    saveProjectFile(currentFilePath, JSON.stringify(project, null, 2))
      .catch((e) => console.error('自动保存文件失败:', e));
  } else if (!serverTarget) {
    // 服务器档案以服务器数据为准，不再把含大体积 base64 的工程冗余写入 localStorage
    try {
      saveProject(currentProjectId, project);
    } catch (e) {
      console.warn('本地缓存写入失败（不影响服务器保存）:', e);
    }
  } else {
    // 服务器档案：变更后防抖自动保存回服务器，
    // 避免「照片/编辑后未手动保存，刷新即丢失」
    scheduleServerAutoSave(get);
  }
}

let serverAutoSaveTimer: number | null = null;
let serverAutoSavePending = false;
// 服务器保存按调用顺序串行执行，确保退出登录 / 返回首页时能等待全部写入完成
let serverSaveQueue: Promise<void> = Promise.resolve();
function enqueueServerSave(task: () => Promise<void>): Promise<void> {
  const run = serverSaveQueue.catch(() => undefined).then(task);
  serverSaveQueue = run;
  return run;
}

function scheduleServerAutoSave(get: () => FamilyStore) {
  serverAutoSavePending = true;
  if (serverAutoSaveTimer !== null) {
    window.clearTimeout(serverAutoSaveTimer);
  }
  serverAutoSaveTimer = window.setTimeout(() => {
    serverAutoSaveTimer = null;
    void flushServerAutoSave(get).catch((e) => {
      console.warn('自动保存到服务器失败:', e);
    });
  }, 1800);
}

/** 立即落盘尚未执行的防抖保存，并等待已提交的服务器保存完成 */
function flushServerAutoSave(get: () => FamilyStore): Promise<void> {
  if (serverAutoSaveTimer !== null) {
    window.clearTimeout(serverAutoSaveTimer);
    serverAutoSaveTimer = null;
  }
  const pending = serverAutoSavePending;
  serverAutoSavePending = false;
  const state = get();
  let latest: Promise<void> = Promise.resolve();
  if (pending && state.project && state.serverTarget && !state.webLocked) {
    latest = state.saveCurrentProject({ silent: true });
  }
  return Promise.all([serverSaveQueue.catch(() => undefined), latest]).then(() => undefined);
}

function loadProject(projectId: string): FamilyProject | null {
  const raw = localStorage.getItem(STORAGE_PREFIX + projectId);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as FamilyProject;
  } catch {
    return null;
  }
}

/** 自动升级旧版养父母数据结构为新版数组格式（已并入 dataMigration，保留入口注释） */

function normalizeNativePath(p?: string | null): string {
  if (!p) return '';
  if (/^[a-zA-Z]:[\\/]/.test(p)) {
    return p.replace(/\//g, '\\');
  }
  return p;
}

function getRecentProjects(): RecentProject[] {
  const raw = localStorage.getItem(RECENT_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as RecentProject[];
    return list.map((item) => ({
      ...item,
      filePath: normalizeNativePath(item.filePath),
    }));
  } catch {
    return [];
  }
}

function saveRecentProjects(projects: RecentProject[]) {
  localStorage.setItem(RECENT_KEY, JSON.stringify(projects));
  saveRecentProjectsList(projects);
}

// ==================== 操作日志辅助 ====================

function personDisplayName(p?: Person | null): string {
  if (!p) return '未知成员';
  const name = `${p.surname || ''}${p.givenName || ''}`.trim();
  return name || '未命名成员';
}

function personNameById(project: FamilyProject, id?: string | null): string {
  if (!id) return '无';
  const p = project.persons[id];
  return p ? personDisplayName(p) : '未知成员';
}

function genderLabel(g?: string): string {
  if (g === 'male') return '男';
  if (g === 'female') return '女';
  return g ? '其他' : '未设置';
}

/** 记录一条操作日志（异步落盘，不阻塞界面） */
function writeAudit(
  get: () => FamilyStore,
  action: string,
  content: string,
  targetOverride?: ServerTarget | null
): void {
  const s = get();
  void recordAuditLog(action, content, {
    serverTarget: targetOverride !== undefined ? targetOverride : s.serverTarget,
    workspacePath: s.currentFilePath,
    familyName: s.project?.meta.familyName,
  });
}

function describeMediaArrayChange(
  label: string,
  beforeArr: Array<{ id?: string }>,
  afterArr: Array<{ id?: string }>
): string | null {
  if (JSON.stringify(beforeArr) === JSON.stringify(afterArr)) return null;
  const beforeIds = new Set(beforeArr.map((x) => x.id || ''));
  const afterIds = new Set(afterArr.map((x) => x.id || ''));
  let added = 0;
  let removed = 0;
  let updated = 0;
  for (const item of afterArr) {
    const id = item.id || '';
    if (!beforeIds.has(id)) {
      added++;
    } else {
      const old = beforeArr.find((y) => (y.id || '') === id);
      if (old && JSON.stringify(old) !== JSON.stringify(item)) updated++;
    }
  }
  for (const item of beforeArr) {
    if (!afterIds.has(item.id || '')) removed++;
  }
  const parts: string[] = [];
  if (added > 0) parts.push(`新增 ${added} 项`);
  if (removed > 0) parts.push(`移除 ${removed} 项`);
  if (updated > 0) parts.push(`修改 ${updated} 项`);
  return parts.length > 0 ? `${label}${parts.join('、')}` : `${label}已更新`;
}

function describePersonChanges(before: Person, after: Person, updates: Partial<Person>): string[] {
  const out: string[] = [];
  const has = (k: keyof Person) => Object.prototype.hasOwnProperty.call(updates, k);

  if (has('surname') || has('givenName')) {
    const oldName = personDisplayName(before);
    const newName = personDisplayName(after);
    if (oldName !== newName) out.push(`姓名：${oldName} → ${newName}`);
  }
  if (has('gender') && before.gender !== after.gender) {
    out.push(`性别：${genderLabel(before.gender)} → ${genderLabel(after.gender)}`);
  }
  if (has('isAlive') && before.isAlive !== after.isAlive) {
    out.push(`状态：${before.isAlive ? '在世' : '已故'} → ${after.isAlive ? '在世' : '已故'}`);
  }

  const scalarFields: Array<{ key: string; label: string; get: (p: Person) => unknown }> = [
    { key: 'birthDateSolar', label: '出生日期', get: (p) => p.birthDateSolar ?? '' },
    { key: 'birthTimePrecision', label: '出生日期精度', get: (p) => p.birthTimePrecision ?? '' },
    { key: 'deathDateSolar', label: '逝世日期', get: (p) => p.deathDateSolar ?? '' },
    { key: 'deathTimePrecision', label: '逝世日期精度', get: (p) => p.deathTimePrecision ?? '' },
    { key: 'birthPlace', label: '出生地', get: (p) => p.birthPlace ?? '' },
    { key: 'residencePlace', label: '居住地', get: (p) => p.residencePlace ?? '' },
    { key: 'bio', label: '个人简介', get: (p) => p.bio ?? '' },
    { key: 'avatarPhotoDate', label: '头像拍摄日期', get: (p) => p.avatarPhotoDate ?? '' },
    { key: 'avatarRectPhotoDate', label: '形象照拍摄日期', get: (p) => p.avatarRectPhotoDate ?? '' },
    { key: 'birthDateLunar', label: '农历出生日期', get: (p) => JSON.stringify(p.birthDateLunar ?? null) },
    { key: 'deathDateLunar', label: '农历逝世日期', get: (p) => JSON.stringify(p.deathDateLunar ?? null) },
  ];
  for (const f of scalarFields) {
    if (!has(f.key as keyof Person)) continue;
    if (String(f.get(before)) !== String(f.get(after))) out.push(`${f.label}已更新`);
  }

  if (has('avatar') && before.avatar !== after.avatar) {
    out.push(after.avatar ? '更新头像' : '移除头像');
  }
  if (has('avatarRect') && before.avatarRect !== after.avatarRect) {
    out.push(after.avatarRect ? '更新形象照' : '移除形象照');
  }
  if (has('photos')) {
    const diff = describeMediaArrayChange('照片', before.photos || [], after.photos || []);
    if (diff) out.push(diff);
  }
  if (has('audioFiles')) {
    const diff = describeMediaArrayChange('音频', before.audioFiles || [], after.audioFiles || []);
    if (diff) out.push(diff);
  }
  if (has('videoFiles')) {
    const diff = describeMediaArrayChange('视频', before.videoFiles || [], after.videoFiles || []);
    if (diff) out.push(diff);
  }
  if (has('relations') && JSON.stringify(before.relations) !== JSON.stringify(after.relations)) {
    out.push('亲属关系已更新');
  }
  if (has('isDefaultPerspective') && before.isDefaultPerspective !== after.isDefaultPerspective) {
    out.push(after.isDefaultPerspective ? '设为主视角' : '取消主视角');
  }
  return out;
}

// ==================== Store 定义 ====================

/** 网页版历史版本只读预览状态（不落盘：预览期间不会保存到服务器或本地缓存） */
export interface HistoryPreview {
  /** 档案文件夹名（服务器目录名） */
  dirName: string;
  familyName: string;
  /** 槽位名：最近一次修改 / 前一天修改 / … */
  slotLabel: string;
  /** 该历史版本的修改时间（毫秒） */
  ts: number;
  /** 历史版本快照文件 URL */
  versionUrl: string;
  /** 预览时现填的旧解密口令（改过只读密码的旧版本用），恢复时要带上同一把 */
  keyPassword?: string;
}

interface FamilyStore {
  // 当前项目状态
  currentProjectId: string | null;
  project: FamilyProject | null;
  isDirty: boolean;
  recentProjects: RecentProject[];
  currentFilePath: string | null;
  projectPassword: string | null;
  /** 网页版：当前档案在服务器上的保存目标（null 表示仅存浏览器本地缓存） */
  serverTarget: ServerTarget | null;
  setServerTarget: (target: ServerTarget | null) => void;
  /** 网页版只读锁定：档案设置了编辑密码时默认只读，输入正确密码后解锁编辑 */
  webLocked: boolean;
  setWebLocked: (locked: boolean) => void;
  /** 网页版历史版本只读预览（非空表示当前展示的是历史版本，未恢复前不保存任何修改） */
  historyPreview: HistoryPreview | null;
  /** 进入历史版本只读预览 */
  startHistoryPreview: (project: FamilyProject, preview: HistoryPreview) => void;
  /** 完成历史版本恢复：切回正常可编辑/只读状态并绑定服务器档案 */
  completeHistoryRestore: (project: FamilyProject, dirName: string, locked: boolean) => void;
  /** 最近一次打开旧档案时的数据迁移报告（有断链才非空） */
  dataMigrationReport: MigrationReport | null;
  clearDataMigrationReport: () => void;
  /** 旧 project.json 转 YRP 后，原始 JSON 的缓存备份路径。 */
  formatBackupPath: string | null;
  clearFormatBackupPath: () => void;

  // 开发者工具状态
  isAnonymized: boolean;
  anonymizedNames: Record<string, string>;

  // 项目操作
  createProject: (
    surname: string,
    password?: string,
    filePath?: string,
    customFamilyName?: string
  ) => Promise<string>;
  openProject: (projectId: string) => boolean;
  openProjectFromFile: (
    path: string,
    password?: string,
    skipPasswordCheck?: boolean
  ) => Promise<boolean>;
  importProjectFromJSON: (project: FamilyProject) => Promise<string>;
  saveCustomLayout: (layout: Record<string, { x: number; y: number }>, mode?: TreeLayoutMode) => void;
  clearCustomLayout: (mode?: TreeLayoutMode) => void;
  closeProject: () => void;
  saveCurrentProject: (options?: { silent?: boolean }) => Promise<void>;
  /** 等待尚未落盘的自动保存全部完成（退出登录 / 返回首页前调用） */
  flushPendingSave: () => Promise<void>;
  saveProjectAs: (onProgress?: (stageText: string, fileName?: string) => void) => Promise<boolean>;
  /** 档案已整体迁移到新的工作区目录后，切换当前指向并刷新最近列表 */
  relocateProject: (newWorkspacePath: string) => Promise<void>;
  loadRecentProjects: () => void;
  removeRecentProject: (projectId: string, filePath?: string) => void;

  // 元数据操作
  updateMeta: (updates: Partial<FamilyMeta>) => void;
  changeProjectPassword: (newPassword: string | null) => Promise<void>;
  /** 设置只读密码：网页端打开家谱时校验；传 null 取消 */
  changeViewPassword: (newPassword: string | null, oldPassword?: string) => Promise<void>;

  // 人员操作
  addPerson: (personData?: Partial<Person>) => string;
  updatePerson: (id: string, updates: Partial<Person>) => void;
  deletePerson: (id: string) => void;
  getPerson: (id: string) => Person | undefined;
  getPersonsList: () => Person[];
  setDefaultPerspective: (id: string) => void;
  /** 更新同辈手动排序（personId → 组内位次），同时影响树布局与称谓推导 */
  setSiblingOrder: (order: Record<string, number>) => void;

  // 关系操作
  setRelation: (personId: string, relationType: string, targetId: string | null) => void;
  addSpouse: (personId: string, spouseId: string, type?: string) => void;
  removeSpouse: (personId: string, spouseId: string) => void;
  addChild: (personId: string, childId: string, type?: string) => void;
  removeChild: (personId: string, childId: string) => void;

  // 开发者工具操作
  toggleAnonymization: () => void;
}

export const useFamilyStore = create<FamilyStore>((set, get) => ({
  currentProjectId: null,
  project: null,
  isDirty: false,
  recentProjects: [],
  currentFilePath: null,
  projectPassword: null,
  serverTarget: null,
  webLocked: false,
  historyPreview: null,
  dataMigrationReport: null,
  formatBackupPath: null,
  isAnonymized: false,
  anonymizedNames: {},

  clearDataMigrationReport: () => set({ dataMigrationReport: null }),
  clearFormatBackupPath: () => set({ formatBackupPath: null }),

  // ==================== 项目操作 ====================

  createProject: async (
    surname: string,
    password?: string,
    filePath?: string,
    customFamilyName?: string
  ) => {
    const projectId = uuidv4();
    const now = new Date().toISOString();
    const passwordHash = password ? await sha256(password) : undefined;

    const meta: FamilyMeta = {
      ...makeDefaultMeta(surname),
      familyName: customFamilyName || `${surname}氏-谱脉`,
      hasPassword: !!password,
      passwordHash,
      createdAt: now,
      updatedAt: now,
    };
    const project: FamilyProject = {
      meta,
      persons: {},
    };

    let serverTarget: ServerTarget | null = null;

    if (isTauri() && filePath) {
      // 必须调用 saveProjectFile 写入到工作文件夹根下的 project.json 中！
      saveProjectFile(filePath, JSON.stringify(project, null, 2))
        .catch((e) => console.error('新建时保存 project.json 失败:', e));
    } else if (!isTauri()) {
      // 网页版：新建家谱直接写入服务器数据目录（同名目录自动追加序号），避免只存在浏览器里服务器找不到
      serverTarget = await createServerProjectDir(project, password || undefined);
      if (password) {
        grantWebUnlock(webUnlockScope(meta.familyName, serverTarget.name));
      }
      try {
        saveProject(projectId, project);
      } catch (e) {
        console.error('新建时写入浏览器缓存失败:', e);
      }
    } else {
      saveProject(projectId, project);
    }

    // 更新最近项目
    const recent = getRecentProjects();
    const recentItem: RecentProject = {
      familyName: meta.familyName,
      surname: meta.surname,
      lastOpenedAt: now,
      projectId,
    };
    if (filePath) {
      recentItem.filePath = filePath;
    }

    const filteredRecent = recent.filter((r) => !filePath || r.filePath !== filePath);
    filteredRecent.unshift(recentItem);
    saveRecentProjects(filteredRecent.slice(0, 10));

    set({
      currentProjectId: projectId,
      currentFilePath: filePath || null,
      projectPassword: password || null,
      serverTarget,
      project,
      isDirty: false,
      recentProjects: filteredRecent.slice(0, 10),
    });

    const targetText = serverTarget
      ? `保存至服务器${serverTarget.kind === 'dir' ? '目录' : '档案'} ${serverTarget.name}`
      : filePath
        ? '保存至本地工作区'
        : '保存至浏览器本地存储';
    writeAudit(
      get,
      '新建家谱',
      `新建家谱「${meta.familyName}」（${targetText}）${password ? '，已设置编辑密码' : ''}`,
      serverTarget
    );

    return projectId;
  },

  removeRecentProject: (projectId: string, filePath?: string) => {
    const recent = getRecentProjects();
    // 有 filePath 时以路径精确匹配；无 filePath（纯 Web localStorage 模式）时才以 projectId 匹配
    const filtered = recent.filter(
      (r) => (filePath ? r.filePath !== filePath : r.projectId !== projectId)
    );
    saveRecentProjects(filtered);
    set({ recentProjects: filtered });
  },

  openProject: (projectId: string) => {
    // 该方法一般用于 Web 版 localStorage 的历史文件
    const rawProject = loadProject(projectId);
    if (!rawProject) return false;
    // 迁移前的快照：断链时才写入 localStorage 备份
    const snapshot = JSON.stringify(rawProject);
    const migration = migrateProjectData(rawProject);
    const project = migration.project;
    const report = migration.report;
    if (report.brokenRelations.length > 0) {
      try {
        localStorage.setItem(`${STORAGE_PREFIX}${projectId}_bak_v${report.fromVersion}`, snapshot);
      } catch {
        // 存储空间不足时不影响打开
      }
    }
    if (report.versionBumped) {
      saveProject(projectId, project);
    }

    // 更新最近项目
    const recent = getRecentProjects();
    const filtered = recent.filter((r) => r.projectId !== projectId);
    filtered.unshift({
      familyName: project.meta.familyName,
      surname: project.meta.surname,
      lastOpenedAt: new Date().toISOString(),
      projectId,
    });
    saveRecentProjects(filtered.slice(0, 10));

    set({
      currentProjectId: projectId,
      currentFilePath: null,
      projectPassword: null,
      serverTarget: null,
      project,
      isDirty: false,
      recentProjects: filtered.slice(0, 10),
      dataMigrationReport: report.brokenRelations.length > 0 ? report : null,
    });
    writeAudit(get, '打开家谱', `打开家谱「${project.meta.familyName}」`);
    return true;
  },

  openProjectFromFile: async (
    path: string,
    password?: string,
    skipPasswordCheck?: boolean
  ) => {
    try {
      let workspacePath = path;

      // 1. 如果用户打开的是 .yrj 文件包，则自动解压至同级同名的工作区文件夹下
      if (path.toLowerCase().endsWith('.yrj')) {
        setLoadStage('unpack');
        const normalized = path.replace(/\\/g, '/');
        const lastSlash = normalized.lastIndexOf('/');
        const parentDir = lastSlash !== -1 ? normalized.substring(0, lastSlash) : '.';
        const fileName = lastSlash !== -1 ? normalized.substring(lastSlash + 1) : normalized;
        const folderName = fileName.toLowerCase().endsWith('.yrj')
          ? fileName.substring(0, fileName.length - 4)
          : fileName;

        workspacePath = await unpackYrj(path, parentDir, folderName, password);
      } else {
        // 普通文件夹 / 任意 .json：先规范化成真正包含工程数据的目录
        // （容忍用户选了上一级目录，或把导出的「某某族谱.json」直接丢进文件夹）
        setLoadStage('load');
        workspacePath = await resolveWorkspaceDir(path);
      }
      workspacePath = normalizeNativePath(workspacePath);

      // 2. 读取 YRP；旧版标准 JSON 会由后端先备份再自动转换。
      setLoadStage('load');
      const loaded = await loadProjectFile(workspacePath);
      // 格式迁移在密码校验前已由后端完成，备份提示不能因解锁失败而丢失。
      if (loaded.formatBackupPath) {
        set({ formatBackupPath: loaded.formatBackupPath });
      }
      const rawProject = JSON.parse(loaded.json) as FamilyProject;
      setLoadStage('prepare');
      const migration = migrateProjectData(rawProject);
      let project = migration.project;
      const migrationReport = migration.report;
      // 从外部文件/文件夹打开时，总生成新的 projectId，避免与源项目或其他历史记录冲突
      const projectId = uuidv4();

      // 3. 校验密码保护（当 skipPasswordCheck 为 true 时跳过核验，极速进树）
      if (project.meta.hasPassword && !skipPasswordCheck) {
        const inputHash = password ? await sha256(password) : '';
        if (project.meta.passwordHash && inputHash !== project.meta.passwordHash) {
          const error = new Error('PASSWORD_REQUIRED_OR_INCORRECT');
          // 将已解包的工作区路径附带在错误上，避免调用方用 .yrj 路径重试导致二次解包
          (error as any).workspacePath = workspacePath;
          throw error;
        }
      }

      // 4. 换电脑打开时，project.yrp 里仍是原电脑的绝对路径（如 C:\Users\A\...\media\photo.jpg），
      //     必须重新指向本机工作区的 media/，否则照片、音频、视频全部显示不出来。
      let rebasedCount = 0;
      project = rebaseMediaPathsToWorkspace(project, workspacePath, () => {
        rebasedCount += 1;
      });

      // 兼容旧数据 / 脱敏数据中媒体数组可能缺失的情况
      Object.values(project.persons).forEach((person) => {
        person.photos = person.photos || [];
        person.audioFiles = person.audioFiles || [];
        person.videoFiles = person.videoFiles || [];
      });

      // 4.5 数据迁移备份：先在 project.yrp 旁复制一份旧版本快照，再落盘新数据
      if (migrationReport.brokenRelations.length > 0) {
        try {
          migrationReport.backupPath = await backupProjectFile(workspacePath, migrationReport.fromVersion);
        } catch (e) {
          console.error('迁移前备份 project.yrp 失败:', e);
        }
      }
      if (rebasedCount > 0 || migrationReport.versionBumped) {
        setLoadStage('save');
        await saveProjectFile(workspacePath, JSON.stringify(project, null, 2));
      }

      // 更新最近项目，绑定解压后的工作文件夹路径
      const recent = getRecentProjects();
      const filtered = recent.filter((r) => r.filePath !== workspacePath);
      filtered.unshift({
        familyName: project.meta.familyName,
        surname: project.meta.surname,
        lastOpenedAt: new Date().toISOString(),
        projectId,
        filePath: workspacePath,
      });
      saveRecentProjects(filtered.slice(0, 10));

      set({
        currentProjectId: projectId,
        currentFilePath: workspacePath,
        projectPassword: password || null,
        serverTarget: null,
        project,
        isDirty: false,
        recentProjects: filtered.slice(0, 10),
        dataMigrationReport: migrationReport.brokenRelations.length > 0 ? migrationReport : null,
      });
      writeAudit(
        get,
        '打开家谱',
        `打开家谱「${project.meta.familyName}」（工作区：${workspacePath}）${password ? '，已输入编辑密码' : ''}`
      );
      return true;
    } catch (err) {
      console.error('从工作区加载项目失败:', err);
      throw err;
    }
  },

  importProjectFromJSON: async (rawProject: FamilyProject) => {
    const migration = migrateProjectData(rawProject);
    const project = migration.project;
    const report = migration.report;
    // 导入 JSON 时总生成新的 projectId，避免与已有项目冲突
    const projectId = uuidv4();
    const now = new Date().toISOString();

    const recent = getRecentProjects();
    const filtered = recent.filter((r) => r.projectId !== projectId);
    filtered.unshift({
      familyName: project.meta.familyName,
      surname: project.meta.surname,
      lastOpenedAt: now,
      projectId,
    });
    saveRecentProjects(filtered.slice(0, 10));

    try {
      saveProject(projectId, project);
    } catch (e) {
      console.warn('本地缓存写入失败（不影响打开）:', e);
    }

    set({
      currentProjectId: projectId,
      currentFilePath: null,
      projectPassword: null,
      serverTarget: null,
      project,
      isDirty: false,
      recentProjects: filtered.slice(0, 10),
      dataMigrationReport: report.brokenRelations.length > 0 ? report : null,
    });

    return projectId;
  },

  setServerTarget: (target) => set({ serverTarget: target }),
  setWebLocked: (locked) => set({ webLocked: locked }),

  startHistoryPreview: (project, preview) =>
    set({
      currentProjectId: null,
      project,
      isDirty: false,
      currentFilePath: null,
      projectPassword: null,
      serverTarget: null,
      webLocked: true,
      historyPreview: preview,
      dataMigrationReport: null,
    }),

  completeHistoryRestore: (project, dirName, locked) => {
    const projectId = uuidv4();
    try {
      saveProject(projectId, project);
    } catch (e) {
      // 服务器已恢复成功；本地缓存失败不影响使用
      console.warn('本地缓存写入失败（服务器已恢复）:', e);
    }
    set({
      currentProjectId: projectId,
      project,
      isDirty: false,
      currentFilePath: null,
      projectPassword: null,
      serverTarget: { kind: 'dir', name: dirName },
      webLocked: locked,
      historyPreview: null,
      dataMigrationReport: null,
    });
  },

  saveCustomLayout: (layout: Record<string, { x: number; y: number }>, mode?: TreeLayoutMode) => {
    const { project } = get();
    if (!project) return;
    const isAligned = mode === 'aligned';
    const updated: FamilyProject = {
      ...project,
      customLayout: layout,
      ...(isAligned ? { customLayoutAligned: layout } : { customLayoutClassic: layout }),
      // 快照由用户当前的完整布局生成（含侧栏卡坐标），恢复时原样应用
      sideCardsPinned: true,
    };
    set({ project: updated, isDirty: true });
    autoSave(get);
  },

  clearCustomLayout: (mode?: TreeLayoutMode) => {
    const { project } = get();
    if (!project) return;
    const updated = { ...project };
    if (mode === 'aligned') {
      delete updated.customLayoutAligned;
    } else if (mode === 'classic') {
      delete updated.customLayoutClassic;
    } else {
      delete updated.customLayoutClassic;
      delete updated.customLayoutAligned;
    }

    if (!updated.customLayoutClassic && !updated.customLayoutAligned) {
      delete updated.customLayout;
      delete updated.sideCardsPinned;
    } else {
      updated.customLayout = mode === 'aligned' ? updated.customLayoutClassic : updated.customLayoutAligned;
    }
    set({ project: updated as FamilyProject, isDirty: true });
    autoSave(get);
  },

  closeProject: () => {
    const state = get();
    if (state.isDirty && state.currentProjectId && state.project) {
      if (isTauri() && state.currentFilePath) {
        saveProjectFile(state.currentFilePath, JSON.stringify(state.project, null, 2))
          .catch((e) => console.error('关闭时保存工作区失败:', e));
      } else {
        saveProject(state.currentProjectId, state.project);
      }
    }
    set({
      currentProjectId: null,
      project: null,
      isDirty: false,
      currentFilePath: null,
      projectPassword: null,
      serverTarget: null,
      webLocked: false,
      historyPreview: null,
      dataMigrationReport: null,
    });
  },

  saveCurrentProject: async (options?: { silent?: boolean }) => {
    const { currentProjectId, project, currentFilePath, serverTarget, projectPassword } = get();
    if (!currentProjectId || !project) return;
    const updated = {
      ...project,
      meta: { ...project.meta, updatedAt: new Date().toISOString() },
    };
    const logSave = () => {
      if (options?.silent) return;
      const where = isTauri() && currentFilePath
        ? '本地工作区'
        : serverTarget
          ? `服务器${serverTarget.kind === 'dir' ? '目录' : '档案'} ${serverTarget.name}`
          : '浏览器本地存储';
      writeAudit(get, '保存档案', `保存家谱「${updated.meta.familyName}」到${where}`);
    };

    if (isTauri() && currentFilePath) {
      try {
        await saveProjectFile(currentFilePath, JSON.stringify(updated, null, 2));
        set({ project: updated, isDirty: false });
        logSave();
      } catch (err) {
        console.error('保存工作区 project.yrp 失败:', err);
        throw err;
      }
    } else {
      // 网页版：若当前档案来自服务器，则直接写回服务器（PUT），否则仅存浏览器缓存
      if (serverTarget) {
        await enqueueServerSave(async () => {
          const { saveServerProject } = await import('../utils/serverViewer');
          await saveServerProject(serverTarget, updated, projectPassword || undefined);
        });
        try {
          saveProject(currentProjectId, updated);
        } catch (e) {
          // 服务器保存已成功；本地缓存失败（典型为照片 base64 超 localStorage 配额）不应报错
          console.warn('本地缓存写入失败（服务器已保存）:', e);
        }
      } else {
        try {
          saveProject(currentProjectId, updated);
        } catch (e) {
          console.warn('本地缓存写入失败:', e);
        }
      }
      set({ project: updated, isDirty: false });
      logSave();
    }
  },

  flushPendingSave: async () => {
    if (isTauri()) {
      await projectSaveQueue.catch(() => undefined);
    }
    await flushServerAutoSave(get);
  },

  saveProjectAs: async (onProgress?: (stageText: string, fileName?: string) => void) => {
    const { project, currentFilePath, projectPassword } = get();
    if (!project) return false;

    const updated = {
      ...project,
      meta: { ...project.meta, updatedAt: new Date().toISOString() },
    };

    // 另存为文件名，默认用家谱名
    const defaultName = `${project.meta.familyName}.yrj`;

    // 网页版：没有文件系统，直接下载与原版同格式的 .yrj 单文件
    if (!isTauri()) {
      try {
        const { exportYrjInBrowser } = await import('../utils/yrjBrowser');
        await exportYrjInBrowser(updated, defaultName, projectPassword || undefined);
        set({ project: updated, isDirty: false });
        writeAudit(
          get,
          '导出 YRJ 档案',
          `导出家谱「${updated.meta.familyName}」为 ${defaultName}${projectPassword ? '（加密）' : ''}`
        );
        return true;
      } catch (err) {
        console.error('浏览器端打包导出 YRJ 失败:', err);
        throw err;
      }
    }

    // 桌面版：弹出对话框让用户指定打包好的 YRJ 文件名及保存位置
    onProgress?.('请在系统弹窗中选择保存位置并确认…', defaultName);
    const path = await selectFilePathForSave(defaultName);
    if (!path) return false;

    const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
    const exportFileName = parts[parts.length - 1] || defaultName;

    try {
      if (currentFilePath) {
        onProgress?.('正在保存当前工作区工程数据…', exportFileName);
        // 先确保工作区 project.yrp 处于最新状态
        await saveProjectFile(currentFilePath, JSON.stringify(updated, null, 2));
        // 将整个工作区目录（包括 project.yrp 与 media/ 照片）一并进行 ZIP 压缩加密打包导出为单文件
        onProgress?.(
          projectPassword ? '正在压缩并加密档案与媒体文件…' : '正在压缩并打包档案与媒体文件…',
          exportFileName
        );
        await packToYrj(currentFilePath, path, projectPassword || undefined);
      } else {
        onProgress?.('正在打包 YRJ 归档数据…', exportFileName);
        // 档案还没落地到工作区（极少见）：直接用同一套容器格式写单文件
        const { buildYrjBytes, bytesToBase64 } = await import('../utils/yrjBrowser');
        const bytes = await buildYrjBytes(updated, projectPassword || undefined);
        onProgress?.('正在写入 YRJ 文件…', exportFileName);
        await writeBinaryFile(path, bytesToBase64(bytes));
      }
      onProgress?.('YRJ 档案打包导出完成！', exportFileName);

      set({
        project: updated,
        isDirty: false,
      });
      writeAudit(
        get,
        '导出 YRJ 档案',
        `导出家谱「${updated.meta.familyName}」为 ${exportFileName}${projectPassword ? '（加密）' : ''}`
      );
      return true;
    } catch (err) {
      console.error('打包导出另存为 YRJ 失败:', err);
      return false;
    }
  },

  relocateProject: async (newWorkspacePath: string) => {
    const { project, currentProjectId, currentFilePath } = get();
    if (!project || !currentProjectId) return;

    const oldPath = currentFilePath || '';

    // 头像/音视频在 project.yrp 里是绝对路径，内存中的对象也要同步改写前缀
    let updatedProject = project;
    if (oldPath && oldPath !== newWorkspacePath) {
      const fromEscaped = JSON.stringify(oldPath).slice(1, -1);
      const toEscaped = JSON.stringify(newWorkspacePath).slice(1, -1);
      try {
        updatedProject = JSON.parse(
          JSON.stringify(project).split(fromEscaped).join(toEscaped)
        ) as FamilyProject;
      } catch (e) {
        console.error('迁移后改写内存路径失败:', e);
        updatedProject = project;
      }
    }

    set({
      project: updatedProject,
      currentFilePath: newWorkspacePath,
      isDirty: false,
    });

    // 最近打开列表里的路径也要指向新位置，否则下次会打开旧目录
    const recent = getRecentProjects();
    const target = recent.find((r) => r.projectId === currentProjectId);
    if (target) {
      target.filePath = newWorkspacePath;
      saveRecentProjects(recent);
      set({ recentProjects: recent });
    }

    if (isTauri()) {
      // 立即在新位置落盘一次，确保 project.yrp 与当前内存状态一致
      await saveProjectFile(newWorkspacePath, JSON.stringify(updatedProject, null, 2));
    } else {
      saveProject(currentProjectId, updatedProject);
    }
  },

  loadRecentProjects: () => {
    set({ recentProjects: getRecentProjects() });
  },
  // ==================== 元数据操作 ====================

  updateMeta: (updates: Partial<FamilyMeta>) => {
    const { project, currentProjectId, currentFilePath } = get();
    if (!project || !currentProjectId) return;
    
    const prevMeta = project.meta;
    const updatedMeta = { ...project.meta, ...updates, updatedAt: new Date().toISOString() };
    const updatedProject = {
      ...project,
      meta: updatedMeta,
    };

    // 同步更新最近打开项目列表中的本条数据
    const recent = getRecentProjects();
    const targetIdx = recent.findIndex(r => r.projectId === currentProjectId || (currentFilePath && r.filePath === currentFilePath));
    if (targetIdx !== -1) {
      if (updates.familyName) recent[targetIdx].familyName = updates.familyName;
      if (updates.surname) recent[targetIdx].surname = updates.surname;
      saveRecentProjects(recent);
    }

    set({
      project: updatedProject,
      isDirty: true,
      recentProjects: recent,
    });
    
    autoSave(get);

    const metaChanges: string[] = [];
    if (prevMeta.familyName !== updatedMeta.familyName) {
      metaChanges.push(`家谱名称：「${prevMeta.familyName}」→「${updatedMeta.familyName}」`);
    }
    if (prevMeta.surname !== updatedMeta.surname) {
      metaChanges.push(`姓氏：「${prevMeta.surname}」→「${updatedMeta.surname}」`);
    }
    if ((prevMeta.description || '') !== (updatedMeta.description || '')) {
      metaChanges.push(updatedMeta.description ? '更新家谱简介' : '清空家谱简介');
    }
    if (metaChanges.length > 0) {
      writeAudit(get, '修改家谱信息', `修改家谱「${updatedMeta.familyName}」：${metaChanges.join('；')}`);
    }
  },

  changeProjectPassword: async (newPassword: string | null) => {
    const { project, currentProjectId } = get();
    if (!project || !currentProjectId) return;

    const wasProtected = !!project.meta.hasPassword;
    const passwordHash = newPassword ? await sha256(newPassword) : undefined;
    
    const updatedMeta = {
      ...project.meta,
      hasPassword: !!newPassword,
      passwordHash,
      updatedAt: new Date().toISOString(),
    };
    
    const updatedProject = {
      ...project,
      meta: updatedMeta,
    };

    // 同步更新最近项目里面的 hasPassword 标识状态（如果最近项目有存储的话）
    // 我们的 RecentProject 结构中暂不需要 hasPassword 标识，如果有未来拓展需要也可同步

    set({
      project: updatedProject,
      projectPassword: newPassword || null,
      isDirty: true,
    });
    
    autoSave(get);

    const action = newPassword ? (wasProtected ? '修改密码保护' : '设置密码保护') : '取消密码保护';
    const content = newPassword
      ? `${wasProtected ? '修改' : '设置'}家谱「${updatedProject.meta.familyName}」的编辑密码`
      : `取消家谱「${updatedProject.meta.familyName}」的编辑密码`;
    writeAudit(get, action, content);
  },

  changeViewPassword: async (newPassword: string | null, oldPassword?: string) => {
    const { project, currentProjectId, serverTarget } = get();
    if (!project || !currentProjectId) return;

    const hadViewPassword = !!project.meta.viewPasswordHash;
    const viewPasswordHash = newPassword ? await sha256(newPassword) : undefined;

    // 只读密码即服务器档案的解密口令：口令一换，服务器上已有的工程数据、历史版本、
    // 操作日志必须同步换钥，否则新口令解不开旧密文。换钥失败就整体中止，不改哈希。
    if (!isTauri() && serverTarget?.kind === 'dir' && serverTarget.name) {
      const current = archivePassword(serverTarget.name) || oldPassword || '';
      await resealServerArchive(serverTarget, current, newPassword);
      if (!newPassword) forgetArchivePassword(serverTarget.name);
      else rememberArchivePassword(serverTarget.name, newPassword);
    }

    const updatedProject = {
      ...project,
      meta: {
        ...project.meta,
        viewPasswordHash,
        updatedAt: new Date().toISOString(),
      },
    };

    set({ project: updatedProject, isDirty: true });

    autoSave(get);

    const action = newPassword ? (hadViewPassword ? '修改只读密码' : '设置只读密码') : '取消只读密码';
    const content = newPassword
      ? `${hadViewPassword ? '修改' : '设置'}家谱「${updatedProject.meta.familyName}」的只读密码`
      : `取消家谱「${updatedProject.meta.familyName}」的只读密码`;
    writeAudit(get, action, content);
  },

  // ==================== 人员操作 ====================
  addPerson: (personData?: Partial<Person>) => {
    const { project } = get();
    if (!project) return '';

    const id = personData?.id || uuidv4();
    const now = new Date().toISOString();
    const defaults = createDefaultPerson(project.meta.surname);
    const isFirst = Object.keys(project.persons).length === 0;

    const person: Person = {
      ...defaults,
      ...personData,
      id,
      surname: personData?.surname ?? defaults.surname,
      givenName: personData?.givenName ?? defaults.givenName,
      gender: personData?.gender ?? defaults.gender,
      birthTimePrecision: personData?.birthTimePrecision ?? defaults.birthTimePrecision,
      deathTimePrecision: personData?.deathTimePrecision ?? defaults.deathTimePrecision,
      isAlive: personData?.isAlive ?? defaults.isAlive,
      photos: personData?.photos ?? [],
      audioFiles: personData?.audioFiles ?? [],
      videoFiles: personData?.videoFiles ?? [],
      relations: personData?.relations ?? { spouses: [], children: [] },
      isDefaultPerspective: isFirst,
      createdAt: now,
      updatedAt: now,
    };

    const newPersons = { ...project.persons, [id]: person };
    const newMeta = {
      ...project.meta,
      updatedAt: now,
      ...(isFirst ? { defaultPerspectiveId: id } : {}),
    };

    set({
      project: { meta: newMeta, persons: newPersons },
      isDirty: false,
    });
    autoSave(get);
    writeAudit(
      get,
      '新增人员',
      `新增成员「${personDisplayName(person)}」（${genderLabel(person.gender)}）`
    );

    return id;
  },

  updatePerson: (id: string, updates: Partial<Person>) => {
    const { project } = get();
    if (!project || !project.persons[id]) return;
    const before = project.persons[id];

    const updated: Person = {
      ...before,
      ...updates,
      id, // 确保 id 不被覆盖
      updatedAt: new Date().toISOString(),
    };

    set({
      project: {
        ...project,
        persons: { ...project.persons, [id]: updated },
        meta: { ...project.meta, updatedAt: new Date().toISOString() },
      },
      isDirty: false,
    });
    autoSave(get);

    const changes = describePersonChanges(before, updated, updates);
    if (changes.length > 0) {
      writeAudit(get, '修改人员', `修改成员「${personDisplayName(updated)}」：${changes.join('；')}`);
    }
  },

  deletePerson: (id: string) => {
    const { project } = get();
    if (!project) return;
    const deletedName = personDisplayName(project.persons[id]);

    const newPersons = { ...project.persons };
    delete newPersons[id];

    // 清理所有人员中对该人员的关系引用
    Object.values(newPersons).forEach((p) => {
      const r = p.relations;
      if (r.father === id) r.father = undefined;
      if (r.mother === id) r.mother = undefined;
      if (r.adoptiveFather === id) r.adoptiveFather = undefined;
      if (r.adoptiveMother === id) r.adoptiveMother = undefined;
      if (r.adoptiveFathers) r.adoptiveFathers = r.adoptiveFathers.filter(fid => fid !== id);
      if (r.adoptiveMothers) r.adoptiveMothers = r.adoptiveMothers.filter(mid => mid !== id);
      r.adoptiveParents = removePersonFromAdoptiveGroups(r.adoptiveParents, id);
      if (r.stepFather === id) r.stepFather = undefined;
      if (r.stepMother === id) r.stepMother = undefined;
      r.spouses = r.spouses.filter((s) => s.id !== id);
      r.children = r.children.filter((c) => c.id !== id);
    });

    const newMeta = { ...project.meta, updatedAt: new Date().toISOString() };
    if (newMeta.defaultPerspectiveId === id) {
      const remaining = Object.keys(newPersons);
      newMeta.defaultPerspectiveId = remaining.length > 0 ? remaining[0] : undefined;
    }

    set({
      project: { meta: newMeta, persons: newPersons },
      isDirty: false,
    });
    autoSave(get);
    writeAudit(get, '删除人员', `删除成员「${deletedName}」`);
  },

  getPerson: (id: string) => {
    return get().project?.persons[id];
  },

  getPersonsList: () => {
    const { project } = get();
    if (!project) return [];
    return Object.values(project.persons);
  },

  setDefaultPerspective: (id: string) => {
    const { project } = get();
    if (!project || !project.persons[id]) return;

    // 取消旧的默认视角
    const newPersons = { ...project.persons };
    Object.values(newPersons).forEach((p) => {
      if (p.isDefaultPerspective) {
        newPersons[p.id] = { ...p, isDefaultPerspective: false };
      }
    });

    // 设置新的默认视角
    newPersons[id] = { ...newPersons[id], isDefaultPerspective: true };

    set({
      project: {
        ...project,
        persons: newPersons,
        meta: {
          ...project.meta,
          defaultPerspectiveId: id,
          updatedAt: new Date().toISOString(),
        },
      },
      isDirty: true,
    });
    autoSave(get);
    writeAudit(get, '设置主视角', `将「${personDisplayName(newPersons[id])}」设为主视角`);
  },

  setSiblingOrder: (order: Record<string, number>) => {
    const { project } = get();
    if (!project) return;

    set({
      project: {
        ...project,
        meta: {
          ...project.meta,
          siblingOrder: { ...order },
          updatedAt: new Date().toISOString(),
        },
      },
      isDirty: true,
    });
    autoSave(get);
    writeAudit(get, '调整同辈排序', `调整家谱「${project.meta.familyName}」的同辈长幼排序`);
  },

  // ==================== 关系操作 ====================

  setRelation: (personId: string, relationType: string, targetId: string | null) => {
    const { project } = get();
    if (!project || !project.persons[personId]) return;

    const oldRelations = project.persons[personId].relations;
    const person = { ...project.persons[personId] };
    const relations = { ...person.relations };

    const validKeys = ['father', 'mother', 'stepFather', 'stepMother'];
    if (validKeys.includes(relationType)) {
      (relations as any)[relationType] = targetId ?? undefined;
    }

    // 养父母走分组结构：已在任何一组里则忽略，否则补进第一组空缺槽位（没有组就新建一组）
    if ((relationType === 'adoptiveFather' || relationType === 'adoptiveMother') && targetId) {
      const groups = [...(relations.adoptiveParents || [])];
      const occupied = groups.some((group) => group.fatherId === targetId || group.motherId === targetId);
      if (!occupied) {
        const slotKey = relationType === 'adoptiveFather' ? 'fatherId' : 'motherId';
        const emptyIndex = groups.findIndex((group) => !group[slotKey]);
        if (emptyIndex >= 0) {
          groups[emptyIndex] = { ...groups[emptyIndex], [slotKey]: targetId };
        } else {
          groups.push({ id: createAdoptiveGroupId(), [slotKey]: targetId });
        }
        relations.adoptiveParents = groups;
      }
    }

    person.relations = relations;
    person.updatedAt = new Date().toISOString();

    const newPersons = { ...project.persons, [personId]: person };

    // 双向写入：自动将当前子女加到对应的父母 children 列表中
    if (targetId && newPersons[targetId]) {
      const parent = { ...newPersons[targetId] };
      const pRels = { ...parent.relations };
      pRels.children = pRels.children || [];
      if (!pRels.children.some((c: any) => c.id === personId)) {
        let childType: 'biological' | 'adopted' | 'step' = 'biological';
        if (relationType.startsWith('adoptive')) childType = 'adopted';
        if (relationType.startsWith('step')) childType = 'step';

        pRels.children = [...pRels.children, { id: personId, type: childType }];
        parent.relations = pRels;
        parent.updatedAt = new Date().toISOString();
        newPersons[targetId] = parent;
      }
    }

    set({
      project: {
        ...project,
        persons: newPersons,
        meta: { ...project.meta, updatedAt: new Date().toISOString() },
      },
      isDirty: false,
    });
    autoSave(get);

    const relationLabels: Record<string, string> = {
      father: '父亲',
      mother: '母亲',
      stepFather: '继父',
      stepMother: '继母',
      adoptiveFather: '养父',
      adoptiveMother: '养母',
    };
    const label = relationLabels[relationType] || relationType;
    let oldTargetText = '无';
    if (relationType === 'adoptiveFather' || relationType === 'adoptiveMother') {
      const oldNames = (oldRelations.adoptiveParents || [])
        .map((g) => (relationType === 'adoptiveFather' ? g.fatherId : g.motherId))
        .filter((x): x is string => !!x)
        .map((x) => personNameById(project, x));
      if (oldNames.length > 0) oldTargetText = oldNames.join('、');
    } else {
      const oldId = (oldRelations as unknown as Record<string, unknown>)[relationType];
      if (typeof oldId === 'string' && oldId) oldTargetText = personNameById(project, oldId);
    }
    const newTargetText = targetId ? personNameById(project, targetId) : '无';
    writeAudit(
      get,
      '修改亲属关系',
      `「${personDisplayName(project.persons[personId])}」的${label}：${oldTargetText} → ${newTargetText}`
    );
  },

  addSpouse: (personId: string, spouseId: string, type = 'married') => {
    const { project } = get();
    if (!project || !project.persons[personId]) return;

    const person = { ...project.persons[personId] };
    const relations = { ...person.relations };
    if (!relations.spouses.find((s) => s.id === spouseId)) {
      relations.spouses = [...relations.spouses, { id: spouseId, type: type as any }];
    }
    person.relations = relations;
    person.updatedAt = new Date().toISOString();

    // 同时在配偶那边也添加关系
    const spouse = { ...project.persons[spouseId] };
    if (spouse && !spouse.relations.spouses.find((s) => s.id === personId)) {
      spouse.relations = {
        ...spouse.relations,
        spouses: [...spouse.relations.spouses, { id: personId, type: type as any }],
      };
      spouse.updatedAt = new Date().toISOString();
    }

    set({
      project: {
        ...project,
        persons: {
          ...project.persons,
          [personId]: person,
          [spouseId]: spouse,
        },
        meta: { ...project.meta, updatedAt: new Date().toISOString() },
      },
      isDirty: false,
    });
    autoSave(get);
    writeAudit(
      get,
      '添加配偶关系',
      `「${personDisplayName(project.persons[personId])}」与「${personNameById(project, spouseId)}」登记为配偶`
    );
  },

  removeSpouse: (personId: string, spouseId: string) => {
    const { project } = get();
    if (!project || !project.persons[personId]) return;

    const person = { ...project.persons[personId] };
    person.relations = {
      ...person.relations,
      spouses: person.relations.spouses.filter((s) => s.id !== spouseId),
    };

    const spouse = { ...project.persons[spouseId] };
    if (spouse) {
      spouse.relations = {
        ...spouse.relations,
        spouses: spouse.relations.spouses.filter((s) => s.id !== personId),
      };
    }

    set({
      project: {
        ...project,
        persons: {
          ...project.persons,
          [personId]: person,
          [spouseId]: spouse,
        },
        meta: { ...project.meta, updatedAt: new Date().toISOString() },
      },
      isDirty: false,
    });
    autoSave(get);
    writeAudit(
      get,
      '解除配偶关系',
      `解除「${personDisplayName(project.persons[personId])}」与「${personNameById(project, spouseId)}」的配偶关系`
    );
  },

  addChild: (personId: string, childId: string, type = 'biological') => {
    const { project } = get();
    if (!project || !project.persons[personId]) return;

    const person = { ...project.persons[personId] };
    const relations = { ...person.relations };
    if (!relations.children.find((c) => c.id === childId)) {
      relations.children = [...relations.children, { id: childId, type: type as any }];
    }
    person.relations = relations;
    person.updatedAt = new Date().toISOString();

    set({
      project: {
        ...project,
        persons: { ...project.persons, [personId]: person },
        meta: { ...project.meta, updatedAt: new Date().toISOString() },
      },
      isDirty: false,
    });
    autoSave(get);
    const childTypeLabel = type === 'adopted' ? '收养' : type === 'step' ? '继子女' : '亲生';
    writeAudit(
      get,
      '添加子女关系',
      `为「${personDisplayName(project.persons[personId])}」添加子女「${personNameById(project, childId)}」（${childTypeLabel}）`
    );
  },

  removeChild: (personId: string, childId: string) => {
    const { project } = get();
    if (!project || !project.persons[personId]) return;

    const person = { ...project.persons[personId] };
    person.relations = {
      ...person.relations,
      children: person.relations.children.filter((c) => c.id !== childId),
    };

    set({
      project: {
        ...project,
        persons: { ...project.persons, [personId]: person },
        meta: { ...project.meta, updatedAt: new Date().toISOString() },
      },
      isDirty: false,
    });
    autoSave(get);
    writeAudit(
      get,
      '移除子女关系',
      `移除「${personDisplayName(project.persons[personId])}」与子女「${personNameById(project, childId)}」的关系`
    );
  },

  // ==================== 开发者工具操作 ====================

  toggleAnonymization: () => {
    const { isAnonymized, project } = get();
    if (!project) return;

    if (isAnonymized) {
      // 取消匿名化
      set({ isAnonymized: false });
    } else {
      // 开启匿名化：按创建顺序生成匿名名称
      const names = generateAnonymizedNames(project.persons);
      set({ isAnonymized: true, anonymizedNames: names });
    }
  },
}));
