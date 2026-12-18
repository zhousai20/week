import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useFamilyStore } from '../store/familyStore';
import {
  isTauri,
  selectFilePathForOpen,
  isYrjFileEncrypted,
  selectProjectParentDir,
  createProjectWorkspace,
  deleteProjectWorkspaceFromDisk,
  openUrl,
  installSampleWorkspace,
} from '../utils/tauri';
import { recordAuditLog } from '../utils/auditLog';
import { fetchServerProjects, loadServerProject, createServerProjectDir, unpackYrjBytes, saveYrjProjectAsServerDir, fetchServerHistoryInfo, loadServerHistoryVersion, type ServerProjectEntry, type ServerTarget, type ServerUnlockMode, type ServerHistorySlot } from '../utils/serverViewer';
import { getDefaultSaveDir, shouldShowSampleEntry, dismissSampleEntry } from '../utils/appPrefs';
import { subscribeSettings } from '../utils/appSettings';
import { sha256, grantWebUnlock, grantWebViewUnlock, hasWebUnlock, webUnlockScope, SKIP_AUTO_OPEN_KEY } from '../utils';
import { beginProjectLoad, endProjectLoad } from '../store/projectLoadingStore';
import type { FamilyProject } from '../types';
import './WelcomePage.css';

/**
 * 网页版只读锁：档案设置了编辑密码时，网页默认只读。
 * 打开时已取得编辑权限（输入编辑密码）则视为已解锁；
 * 只读密码在本机长期记住，之后打开同一档案无需重复输入。
 */
function applyWebReadOnly(project: FamilyProject, unlock: ServerUnlockMode) {
  const store = useFamilyStore.getState();
  const scope = webUnlockScope(project.meta?.familyName, store.serverTarget?.name);
  const hasEditPassword = !!project.meta?.hasPassword && !!project.meta?.passwordHash;
  const hasViewPassword = !!project.meta?.viewPasswordHash;
  if (!isTauri()) {
    if (unlock === 'edit' && hasEditPassword) {
      // 打开即取得编辑权限，记录解锁状态供刷新后保活
      grantWebUnlock(scope);
    }
    if (unlock === 'view' && hasViewPassword) {
      // 只读密码本地最长保活，之后打开无需重复输入
      grantWebViewUnlock(scope);
    }
  }
  const locked =
    !isTauri() &&
    (unlock === 'view' ||
      (hasEditPassword && unlock !== 'edit' && !hasWebUnlock(scope)));
  useFamilyStore.setState({ webLocked: locked });
}

export default function WelcomePage() {
  const navigate = useNavigate();
  const {
    createProject,
    openProject,
    openProjectFromFile,
    recentProjects,
    loadRecentProjects,
    removeRecentProject,
    importProjectFromJSON,
    setServerTarget,
  } = useFamilyStore();

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [surname, setSurname] = useState('');
  const [familyName, setFamilyName] = useState('');
  const [password, setPassword] = useState('');
  // 新建档案的父目录：优先使用"设置 → 档案存储"里配置的默认位置
  const [selectedParentDir, setSelectedParentDir] = useState(() => getDefaultSaveDir());

  // 密码解锁相关
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [pendingOpenPath, setPendingOpenPath] = useState<string | null>(null);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlockError, setUnlockError] = useState('');

  // 密码确认对话框（创建时）
  const [showPwdConfirmDialog, setShowPwdConfirmDialog] = useState(false);
  const [pendingCreatePwd, setPendingCreatePwd] = useState('');

  // 网页只读查看器：服务器家谱列表
  const [serverProjects, setServerProjects] = useState<ServerProjectEntry[]>([]);
  const [serverLoading, setServerLoading] = useState(false);
  const [serverError, setServerError] = useState('');
  const [viewerLoadingName, setViewerLoadingName] = useState('');
  const [pendingServerEntry, setPendingServerEntry] = useState<ServerProjectEntry | null>(null);
  const [serverUnlockPassword, setServerUnlockPassword] = useState('');
  const [serverUnlockError, setServerUnlockError] = useState('');

  // 网页查看器：历史版本弹窗（最近一次修改 / 前一天 / 前一周 / 前一个月 / 前一年）
  const [historyEntry, setHistoryEntry] = useState<ServerProjectEntry | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historySlots, setHistorySlots] = useState<ServerHistorySlot[]>([]);
  const [historyEditHash, setHistoryEditHash] = useState<string | undefined>(undefined);
  const [historyFamilyName, setHistoryFamilyName] = useState<string>('');
  const [historySelected, setHistorySelected] = useState<ServerHistorySlot | null>(null);
  const [historyPwd, setHistoryPwd] = useState('');
  const [historyPwdErr, setHistoryPwdErr] = useState('');
  // 改过只读密码后，旧历史版本仍密封在旧口令下：需要单独输入该版本的解密口令
  const [historyKeyNeeded, setHistoryKeyNeeded] = useState(false);
  const [historyKey, setHistoryKey] = useState('');
  const [historyBusy, setHistoryBusy] = useState(false);

  // 首页导入 GEDCOM（.ged）
  const gedInputRef = useRef<HTMLInputElement>(null);
  const [importingGed, setImportingGed] = useState(false);

  // 首页导入 YRJ 档案（.yrj，支持加密档案）
  const yrjInputRef = useRef<HTMLInputElement>(null);
  const [importingYrj, setImportingYrj] = useState(false);
  const [pendingYrjImport, setPendingYrjImport] = useState<{ bytes: Uint8Array<ArrayBuffer>; fileName: string } | null>(null);
  const [yrjUnlockPassword, setYrjUnlockPassword] = useState('');
  const [yrjUnlockError, setYrjUnlockError] = useState('');

  // 是否在首页显示「示例家谱」按钮（首次未点过，或升级新版本后显示）
  const [showSampleButton, setShowSampleButton] = useState(() => shouldShowSampleEntry(__APP_VERSION__));

  useEffect(() => {
    setShowSampleButton(shouldShowSampleEntry(__APP_VERSION__));
    return subscribeSettings(() => {
      setShowSampleButton(shouldShowSampleEntry(__APP_VERSION__));
    });
  }, []);

  // 自定义对话框相关
  const [dialog, setDialog] = useState<{
    show: boolean;
    type: 'alert' | 'confirm';
    title: string;
    message: string;
    onConfirm?: () => void;
    onCancel?: () => void;
  }>({
    show: false,
    type: 'alert',
    title: '',
    message: '',
  });

  const showCustomAlert = (message: string, title = '提示', onConfirm?: () => void) => {
    setDialog({
      show: true,
      type: 'alert',
      title,
      message,
      onConfirm: () => {
        setDialog(prev => ({ ...prev, show: false }));
        onConfirm?.();
      }
    });
  };

  const showCustomConfirm = (message: string, onConfirm: () => void, title = '确认') => {
    setDialog({
      show: true,
      type: 'confirm',
      title,
      message,
      onConfirm: () => {
        onConfirm();
        setDialog(prev => ({ ...prev, show: false }));
      },
      onCancel: () => setDialog(prev => ({ ...prev, show: false }))
    });
  };

  useEffect(() => {
    loadRecentProjects();
  }, [loadRecentProjects]);

  // 网页查看器：拉取服务器数据目录中的家谱清单
  const refreshServerProjects = async () => {
    setServerLoading(true);
    setServerError('');
    try {
      const list = await fetchServerProjects();
      setServerProjects(list);
      tryAutoOpenLatest(list);
    } catch (e: any) {
      setServerError(e?.message || String(e));
    } finally {
      setServerLoading(false);
    }
  };

  useEffect(() => {
    if (!isTauri()) {
      refreshServerProjects();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 网页查看器：首次进入时自动加载最新的家谱档案
  const autoOpenedRef = useRef(false);
  const tryAutoOpenLatest = async (list: ServerProjectEntry[]) => {
    if (autoOpenedRef.current || list.length === 0) return;
    // 退出登录回到首页时跳过自动加载，停留在欢迎页由用户重新选择家谱
    try {
      if (sessionStorage.getItem(SKIP_AUTO_OPEN_KEY)) {
        sessionStorage.removeItem(SKIP_AUTO_OPEN_KEY);
        autoOpenedRef.current = true;
        return;
      }
    } catch {
      // 存储不可用时忽略
    }
    autoOpenedRef.current = true;
    const latest = list[0];
    setViewerLoadingName(latest.title);
    try {
      const { project: serverProject, unlock } = await loadServerProject(latest);
      await importProjectFromJSON(serverProject);
      // 记录服务器保存目标：之后修改会自动保存回服务器
      setServerTarget({ kind: latest.kind, name: latest.fileName });
      applyWebReadOnly(serverProject, unlock);
      void recordAuditLog(
        '打开家谱',
        `自动打开服务器${latest.kind === 'dir' ? '文件夹档案' : '档案'}「${latest.fileName}」`,
        { serverTarget: { kind: latest.kind, name: latest.fileName }, familyName: serverProject.meta.familyName }
      );
      navigate('/tree');
    } catch (e: any) {
      if (e?.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
        // 加密档案：停留在首页并弹出密码框
        setPendingServerEntry(latest);
      }
      // 其它错误静默处理，停在列表页供用户手动点击
    } finally {
      setViewerLoadingName('');
    }
  };

  // 网页查看器：打开服务器上的家谱
  const openServerEntry = async (entry: ServerProjectEntry, pwd?: string) => {
    setViewerLoadingName(entry.title);
    try {
      const { project: serverProject, unlock } = await loadServerProject(entry, pwd);
      await importProjectFromJSON(serverProject);
      // 记录服务器保存目标与解密密码（加密档案保存时沿用同一密码）
      setServerTarget({ kind: entry.kind, name: entry.fileName });
      if (unlock === 'edit' && pwd) useFamilyStore.setState({ projectPassword: pwd });
      applyWebReadOnly(serverProject, unlock);
      setPendingServerEntry(null);
      setServerUnlockPassword('');
      setServerUnlockError('');
      void recordAuditLog(
        '打开家谱',
        `从服务器档案列表打开${entry.kind === 'dir' ? '文件夹档案' : '档案'}「${entry.fileName}」${pwd ? '，已输入访问密码' : ''}`,
        { serverTarget: { kind: entry.kind, name: entry.fileName }, familyName: serverProject.meta.familyName }
      );
      navigate('/tree');
    } catch (e: any) {
      if (e?.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
        setPendingServerEntry(entry);
        setServerUnlockError(pwd ? '密码错误，请重新输入' : '');
        setServerUnlockPassword('');
      } else {
        showCustomAlert(`打开家谱失败：${e?.message || e}`);
      }
    } finally {
      setViewerLoadingName('');
    }
  };

  // 网页查看器：历史版本弹窗
  const resetHistoryModal = () => {
    setHistoryEntry(null);
    setHistorySlots([]);
    setHistoryError('');
    setHistoryEditHash(undefined);
    setHistoryFamilyName('');
    setHistorySelected(null);
    setHistoryPwd('');
    setHistoryPwdErr('');
    setHistoryKeyNeeded(false);
    setHistoryKey('');
  };

  const openHistoryModal = async (entry: ServerProjectEntry) => {
    setHistoryEntry(entry);
    setHistorySlots([]);
    setHistoryError('');
    setHistorySelected(null);
    setHistoryPwd('');
    setHistoryPwdErr('');
    setHistoryEditHash(undefined);
    setHistoryFamilyName('');
    setHistoryKeyNeeded(false);
    setHistoryKey('');
    setHistoryLoading(true);
    try {
      const info = await fetchServerHistoryInfo(entry);
      setHistorySlots(info.slots);
      setHistoryEditHash(info.editPasswordHash);
      setHistoryFamilyName(info.familyName || '');
    } catch (e: any) {
      setHistoryError(e?.message || String(e));
    } finally {
      setHistoryLoading(false);
    }
  };

  // 点击某个历史版本槽位的「预览」：档案有编辑密码时先展开密码输入框
  const handleHistorySlotClick = (slot: ServerHistorySlot) => {
    if (!historyEntry || !slot.version || historyBusy) return;
    if (historyEditHash) {
      setHistorySelected(slot);
      setHistoryPwd('');
      setHistoryPwdErr('');
      setHistoryKeyNeeded(false);
      setHistoryKey('');
      return;
    }
    void enterHistoryPreview(slot);
  };

  // 校验编辑密码后加载历史版本，以只读方式打开家谱树进行预览
  const enterHistoryPreview = async (slot: ServerHistorySlot, pwd?: string, key?: string) => {
    if (!historyEntry || !slot.version || historyBusy) return;
    setHistoryBusy(true);
    setHistoryPwdErr('');
    try {
      if (historyEditHash) {
        const input = (pwd || '').trim();
        if (!input) {
          setHistoryPwdErr('请输入编辑密码');
          return;
        }
        const hash = await sha256(input);
        if (hash !== historyEditHash) {
          setHistoryPwdErr('密码错误，请输入该家谱的编辑密码');
          setHistoryPwd('');
          return;
        }
      }
      const dirName = historyEntry.fileName;
      const project = await loadServerHistoryVersion(dirName, slot.version.url, key);
      // 已通过编辑密码校验：记录解锁状态（与直接打开档案一致）
      if (historyEditHash) {
        grantWebUnlock(webUnlockScope(historyFamilyName || project.meta.familyName, dirName));
      }
      useFamilyStore.getState().startHistoryPreview(project, {
        dirName,
        familyName: project.meta.familyName,
        slotLabel: slot.label,
        ts: slot.version.ts,
        versionUrl: slot.version.url,
        keyPassword: key || undefined,
      });
      const versionTime = new Date(slot.version.ts).toLocaleString();
      resetHistoryModal();
      void recordAuditLog(
        '预览历史版本',
        `只读预览家谱「${project.meta.familyName}」的历史版本「${slot.label}」（${versionTime}）`,
        { serverTarget: { kind: 'dir', name: dirName }, familyName: project.meta.familyName }
      );
      navigate('/tree');
    } catch (e: any) {
      if (e?.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
        // 本机保活的口令解不开：这份快照密封在改密码之前的旧口令下，留着不重密封，
        // 所以要请用户输入当时的只读密码（保住历史不被改口令的人清掉）
        setHistorySelected(slot);
        setHistoryKeyNeeded(true);
        setHistoryKey('');
        setHistoryPwdErr('该版本密封在旧的解密口令下，请输入改密码之前的只读密码。');
      } else {
        setHistoryPwdErr(`加载历史版本失败：${e?.message || e}`);
      }
    } finally {
      setHistoryBusy(false);
    }
  };

  // 首页导入 GEDCOM（.ged）：解析为标准家谱工程，在服务器创建文件夹档案并打开
  const handleGedFileSelected = async (file: File | null | undefined) => {
    if (!file || importingGed) return;
    if (!/\.ged$/i.test(file.name)) {
      showCustomAlert('请选择 .ged 后缀的 GEDCOM 标准家谱文件');
      return;
    }
    setImportingGed(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { importGedcomBytes } = await import('../utils/gedcom');
      const baseName = file.name.replace(/\.ged$/i, '').trim();
      const { project } = importGedcomBytes(bytes, baseName ? { familyName: baseName } : {});
      let target: ServerTarget | null = null;
      if (!isTauri()) {
        target = await createServerProjectDir(project);
      }
      await importProjectFromJSON(project);
      if (target) {
        setServerTarget(target);
        applyWebReadOnly(project, 'edit');
      }
      void recordAuditLog(
        '导入 GEDCOM',
        `导入 GEDCOM 文件「${file.name}」为新家谱「${project.meta.familyName}」${target ? `，保存至服务器目录 ${target.name}` : ''}`,
        { serverTarget: target, familyName: project.meta.familyName }
      );
      navigate('/tree');
    } catch (e: any) {
      showCustomAlert(`导入 GEDCOM 失败：${e?.message || e}`);
    } finally {
      setImportingGed(false);
      if (gedInputRef.current) gedInputRef.current.value = '';
    }
  };

  // 首页导入 YRJ 档案：解包（加密档案需先输入密码），展开为服务器文件夹档案并打开
  const finishYrjImport = async (fileName: string, project: FamilyProject, pwd?: string) => {
    let target: ServerTarget | null = null;
    if (!isTauri()) {
      target = await saveYrjProjectAsServerDir(fileName, project);
    }
    await importProjectFromJSON(project);
    if (target) {
      setServerTarget(target);
      if (pwd) useFamilyStore.setState({ projectPassword: pwd });
      applyWebReadOnly(project, 'edit');
    }
    setPendingYrjImport(null);
    setYrjUnlockPassword('');
    setYrjUnlockError('');
    void recordAuditLog(
      '导入 YRJ 档案',
      `导入 YRJ 档案「${fileName}」为家谱「${project.meta.familyName}」${target ? `，展开保存至服务器目录 ${target.name}` : ''}${pwd ? '（已输入密码解密）' : ''}`,
      { serverTarget: target, familyName: project.meta.familyName }
    );
    navigate('/tree');
  };

  const handleYrjFileSelected = async (file: File | null | undefined) => {
    if (!file || importingYrj) return;
    if (!/\.yrj$/i.test(file.name)) {
      showCustomAlert('请选择 .yrj 后缀的 谱脉 家谱档案文件');
      return;
    }
    setImportingYrj(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      try {
        const project = await unpackYrjBytes(bytes);
        await finishYrjImport(file.name, project);
      } catch (e: any) {
        if (e?.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
          setYrjUnlockPassword('');
          setYrjUnlockError('');
          setPendingYrjImport({ bytes, fileName: file.name });
        } else {
          throw e;
        }
      }
    } catch (e: any) {
      showCustomAlert(`导入 YRJ 档案失败：${e?.message || e}`);
    } finally {
      setImportingYrj(false);
      if (yrjInputRef.current) yrjInputRef.current.value = '';
    }
  };

  const confirmYrjUnlock = async () => {
    if (!pendingYrjImport || importingYrj) return;
    const pwd = yrjUnlockPassword.trim();
    if (!pwd) return;
    setImportingYrj(true);
    setYrjUnlockError('');
    try {
      const project = await unpackYrjBytes(pendingYrjImport.bytes, pwd);
      await finishYrjImport(pendingYrjImport.fileName, project, pwd);
    } catch (e: any) {
      if (e?.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
        setYrjUnlockError('密码错误，请重新输入');
        setYrjUnlockPassword('');
      } else {
        setPendingYrjImport(null);
        showCustomAlert(`导入 YRJ 档案失败：${e?.message || e}`);
      }
    } finally {
      setImportingYrj(false);
    }
  };

  // 当姓氏变化时，智能自动回填默认的家谱名
  useEffect(() => {
    if (surname.trim()) {
      setFamilyName(`${surname.trim()}氏-谱脉`);
    } else {
      setFamilyName('');
    }
  }, [surname]);

  const handleCreate = async () => {
    if (!surname.trim()) return;
    const finalFamilyName = familyName.trim() || `${surname.trim()}氏-谱脉`;

    // 如果用户设置了密码，先校验格式再弹窗确认
    if (password.trim()) {
      const pwd = password.trim();
      if (pwd.length < 4) {
        showCustomAlert('设置的加密密码不能少于 4 位！');
        return;
      }
      setPendingCreatePwd(pwd);
      setShowPwdConfirmDialog(true);
      return;
    }

    await doCreate(surname.trim(), finalFamilyName);
  };

  const doCreate = async (surnameVal: string, finalFamilyName: string, pwd?: string) => {
    let workspacePath: string | undefined = undefined;
    if (isTauri()) {
      // 未显式选择时，回退到设置里的默认保存位置，避免"必须先选目录"的拦路提示
      const parentDir = selectedParentDir || getDefaultSaveDir();
      if (!parentDir) {
        showCustomAlert("请选择家谱保存位置目录！");
        return;
      }
      if (pwd && pwd.length < 4) {
        showCustomAlert("设置的加密密码不能少于 4 位！");
        return;
      }
      try {
        workspacePath = await createProjectWorkspace(parentDir, finalFamilyName);
      } catch (e) {
        showCustomAlert(`创建家谱文件夹失败: ${e}`);
        return;
      }
    } else {
      if (pwd && pwd.length < 4) {
        showCustomAlert("设置的加密密码不能少于 4 位！");
        return;
      }
    }

    try {
      const projectId = await createProject(
        surnameVal,
        pwd || undefined,
        workspacePath,
        finalFamilyName
      );
      if (projectId) {
        setShowCreateModal(false);
        navigate('/tree');
      }
    } catch (e: any) {
      showCustomAlert(`创建家谱失败：${e?.message || e}`);
    }
  };

  // 统一打开文件方法
  const handleOpenFile = async () => {
    try {
      const path = await selectFilePathForOpen();
      if (!path) return; // 用户取消

      const isPackage = path.toLowerCase().endsWith('.yrj');
      if (isPackage) {
        const isEncrypted = await isYrjFileEncrypted(path);
        if (isEncrypted) {
          setPendingOpenPath(path);
          setUnlockPassword('');
          setUnlockError('');
          setShowPasswordModal(true);
          return;
        }
      }

      // 解包 .yrj / 读取工作区期间显示全屏载入画面，避免界面看起来像卡死
      await beginProjectLoad(path, isPackage ? 'unpack' : 'load');
      try {
        const success = await openProjectFromFile(path);
        if (success) navigate('/tree');
      } catch (err: any) {
        if (err.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
          endProjectLoad(true);
          // 优先使用已解包的工作区路径，避免用 .yrj 路径重试时触发二次解包
          setPendingOpenPath(err.workspacePath || path);
          setUnlockPassword('');
          setUnlockError('');
          setShowPasswordModal(true);
        } else {
          throw err;
        }
      } finally {
        endProjectLoad();
      }
    } catch (e) {
      endProjectLoad(true);
      showCustomAlert(`打开工程文件失败: ${e}`);
    }
  };

  // 直接打开家谱文件夹目录
  const handleOpenFolder = async () => {
    try {
      const path = await selectProjectParentDir(selectedParentDir || getDefaultSaveDir() || null);
      if (!path) return; // 用户取消

      await beginProjectLoad(path, 'load');
      try {
        const success = await openProjectFromFile(path);
        if (success) navigate('/tree');
      } catch (err: any) {
        if (err.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
          endProjectLoad(true);
          setPendingOpenPath(err.workspacePath || path);
          setUnlockPassword('');
          setUnlockError('');
          setShowPasswordModal(true);
        } else {
          endProjectLoad(true);
          showCustomAlert(`该文件夹不是有效的谱脉家谱工作区（${err.message || err}）`);
        }
      } finally {
        endProjectLoad();
      }
    } catch (e) {
      endProjectLoad(true);
      showCustomAlert(`打开家谱文件夹失败: ${e}`);
    }
  };


  // 打开随软件发布的示例家谱
  const handleOpenSample = async () => {
    try {
      dismissSampleEntry(__APP_VERSION__);
      setShowSampleButton(false);
      await beginProjectLoad('示例家谱', 'install');
      try {
        const path = await installSampleWorkspace();
        const success = await openProjectFromFile(path);
        if (success) navigate('/tree');
      } finally {
        endProjectLoad();
      }
    } catch (e) {
      endProjectLoad(true);
      showCustomAlert(`打开示例家谱失败: ${e}`);
    }
  };

  // 解锁并打开
  const handleUnlockConfirm = async () => {
    if (!pendingOpenPath) return;
    setUnlockError('');
    const targetPath = pendingOpenPath;
    const trimmedPassword = unlockPassword.trim();
    await beginProjectLoad(
      targetPath,
      targetPath.toLowerCase().endsWith('.yrj') ? 'unpack' : 'load'
    );
    try {
      const success = await openProjectFromFile(
        targetPath,
        trimmedPassword,
        false
      );
      if (success) {
        setShowPasswordModal(false);
        setPendingOpenPath(null);
        navigate('/tree');
      }
    } catch (e: any) {
      endProjectLoad(true);
      console.error('解锁失败详情:', e);
      if (e.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
        setUnlockError('密码错误，请重新输入');
      } else {
        setUnlockError(`解锁失败: ${e.message || e}`);
      }
    } finally {
      endProjectLoad();
    }
  };

  // 从磁盘永久删除家谱文件夹
  const handleDeleteFromDisk = (item: typeof recentProjects[0]) => {
    const isDisk = isTauri() && Boolean(item.filePath);
    const targetPath = item.filePath || '浏览器本地缓存';

    const message = isDisk
      ? `确定要从磁盘永久删除家谱“${item.familyName}”的文件夹吗？\n\n文件路径：\n${targetPath}\n\n注意：此操作将永久删除该文件夹及其所有内容（包括全部谱系数据、照片和多媒体文件），不可撤销！`
      : `确定要永久删除家谱“${item.familyName}”吗？\n\n注意：当前处于网页版，此操作将清除浏览器中保存的该家谱全部本地数据，不可撤销！`;

    showCustomConfirm(
      message,
      async () => {
        try {
          if (isDisk && item.filePath) {
            await deleteProjectWorkspaceFromDisk(item.filePath);
          } else {
            try {
              localStorage.removeItem('yiranji_project_' + item.projectId);
            } catch {}
          }
          removeRecentProject(item.projectId, item.filePath);
          showCustomAlert(`已成功删除家谱“${item.familyName}”！`, '删除成功');
        } catch (err: any) {
          showCustomAlert(`删除家谱文件夹失败: ${err?.message || err}`, '删除失败');
        }
      },
      '从磁盘删除家谱文件夹'
    );
  };

  // 最近项目点击
  const handleOpenRecent = async (item: typeof recentProjects[0]) => {
    if (item.filePath && isTauri()) {
      // 本地文件模式
      try {
        const isPackage = item.filePath.toLowerCase().endsWith('.yrj');
        // 只有以 .yrj 结尾的文件包才需要做加密检测及密码弹窗
        if (isPackage) {
          const isEncrypted = await isYrjFileEncrypted(item.filePath);
          if (isEncrypted) {
            setPendingOpenPath(item.filePath);
            setUnlockPassword('');
            setUnlockError('');
            setShowPasswordModal(true);
            return;
          }
        }

        await beginProjectLoad(item.filePath, isPackage ? 'unpack' : 'load');
        try {
          // 从最近项目进入，直接跳过密码核验，免除重复输入！
          const success = await openProjectFromFile(item.filePath, undefined, true);
          if (success) navigate('/tree');
        } catch (err: any) {
          if (err.message === 'PASSWORD_REQUIRED_OR_INCORRECT') {
            endProjectLoad(true);
            setPendingOpenPath(err.workspacePath || item.filePath);
            setUnlockPassword('');
            setUnlockError('');
            setShowPasswordModal(true);
          } else {
            throw err;
          }
        } finally {
          endProjectLoad();
        }
      } catch (e) {
        endProjectLoad(true);
        showCustomAlert(`打开最近的工程文件失败，文件可能已被移动或删除: ${e}`);
      }
    } else {
      // 降级为 Web localStorage 模式
      const success = openProject(item.projectId);
      if (success) navigate('/tree');
    }
  };

  const formatDate = (dateStr: string) => {
    const date = new Date(dateStr);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();

    // 如果是未来时间，或者极其接近
    if (diffMs <= 0) return '刚刚';

    const diffMins = Math.floor(diffMs / (1000 * 60));
    const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffMins < 1) {
      return '刚刚';
    }
    if (diffMins < 60) {
      return `${diffMins}分钟前`;
    }
    if (diffHours < 24) {
      return `${diffHours}小时前`;
    }
    if (diffDays <= 3) {
      return `${diffDays}天前`;
    }

    // 超过3天且是同一年
    if (date.getFullYear() === now.getFullYear()) {
      return `${date.getMonth() + 1}月${date.getDate()}日`;
    }

    // 去年或更早
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  };

  // 打开记录一多就单列排下去会把首屏撑得很长，按数量切成两列 / 三列
  const recentColumnsClass =
    recentProjects.length >= 9
      ? 'welcome-recent--cols-3'
      : recentProjects.length >= 4
        ? 'welcome-recent--cols-2'
        : '';

  return (
    <div className="welcome-page">
      {/* 装饰文字 */}
      <div className="welcome-decoration">纪</div>

      <div className="welcome-content">
        <div className="welcome-logo">
          <img src="/week-logo.png" alt="谱脉" className="welcome-logo-img" draggable={false} />
          <div className="welcome-app-name">谱脉</div>
          <div className="welcome-tagline">一脉相承，家谱自明</div>
        </div>

        <div className="welcome-actions">
          <button
            className="welcome-btn-create"
            onClick={() => setShowCreateModal(true)}
            style={{ width: '220px', display: 'inline-flex', justifyContent: 'center' }}
          >
            <span>＋</span>
            <span>新建家谱</span>
          </button>

          {!isTauri() && (
            <>
              <button
                className="welcome-btn-open"
                type="button"
                onClick={() => gedInputRef.current?.click()}
                disabled={importingGed}
                style={{ width: '220px', display: 'inline-flex', justifyContent: 'center' }}
                title="导入 GEDCOM 标准家谱文件（.ged），自动在服务器创建家谱"
              >
                <span>📥</span>
                <span>{importingGed ? '正在导入…' : '导入数据 (.ged)'}</span>
              </button>
              <input
                ref={gedInputRef}
                type="file"
                accept=".ged"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  handleGedFileSelected(file);
                }}
              />
              <button
                className="welcome-btn-open"
                type="button"
                onClick={() => yrjInputRef.current?.click()}
                disabled={importingYrj}
                style={{ width: '220px', display: 'inline-flex', justifyContent: 'center' }}
                title="导入 谱脉 YRJ 档案文件（.yrj），解包展开为服务器文件夹档案后打开"
              >
                <span>📜</span>
                <span>{importingYrj ? '正在导入…' : '导入 YRJ 档案'}</span>
              </button>
              <input
                ref={yrjInputRef}
                type="file"
                accept=".yrj"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  handleYrjFileSelected(file);
                }}
              />
            </>
          )}

          {isTauri() ? (
            <>
              <button
                className="welcome-btn-open"
                onClick={handleOpenFolder}
                style={{ width: '220px', display: 'inline-flex', justifyContent: 'center', marginTop: '4px' }}
              >
                <span>📂</span>
                <span>打开文件夹</span>
              </button>
              <button
                className="welcome-btn-open"
                onClick={handleOpenFile}
                style={{ width: '220px', display: 'inline-flex', justifyContent: 'center' }}
              >
                <span>📜</span>
                <span>打开 YRJ 档案</span>
              </button>
              {showSampleButton && (
                <button
                  className="welcome-btn-open"
                  onClick={handleOpenSample}
                  style={{ width: '220px', display: 'inline-flex', justifyContent: 'center' }}
                >
                  <span>📖</span>
                  <span>示例家谱</span>
                </button>
              )}
            </>
          ) : (
            <>
              <div className="viewer-panel">
                <div className="viewer-panel-header">
                  <span>服务器家谱档案</span>
                  <button
                    type="button"
                    className="viewer-refresh"
                    onClick={refreshServerProjects}
                    disabled={serverLoading}
                    title="刷新列表"
                  >
                    {serverLoading ? '刷新中…' : '⟳ 刷新'}
                  </button>
                </div>
                {serverError ? (
                  <div className="viewer-hint viewer-hint-error">
                    无法获取家谱列表：{serverError}
                    <div style={{ marginTop: '8px', fontSize: '12px' }}>
                      请确认服务器数据目录可访问。
                    </div>
                  </div>
                ) : serverLoading ? (
                  <div className="viewer-hint">正在获取家谱列表…</div>
                ) : serverProjects.length === 0 ? (
                  <div className="viewer-hint">
                    服务器上还没有家谱档案。
                    <div style={{ marginTop: '8px', fontSize: '12px' }}>
                      点击上方「新建家谱」「导入数据 (.ged)」或「导入 YRJ 档案」即可在服务器创建家谱。
                    </div>
                  </div>
                ) : (
                  <div className="viewer-list">
                    {serverProjects.map((entry) => (
                      <div key={entry.fileName} className="viewer-item-row">
                        <button
                          type="button"
                          className="viewer-item"
                          disabled={Boolean(viewerLoadingName)}
                          onClick={() => openServerEntry(entry)}
                        >
                          <span className="viewer-item-icon">📜</span>
                          <span className="viewer-item-info">
                            <span className="viewer-item-name">{entry.title}</span>
                            <span className="viewer-item-meta">
                              {viewerLoadingName === entry.title
                                ? '正在加载…'
                                : entry.mtime
                                  ? new Date(entry.mtime).toLocaleString()
                                  : ''}
                              {entry.size > 0 ? ` · ${(entry.size / 1024 / 1024).toFixed(1)} MB` : ''}
                            </span>
                          </span>
                        </button>
                        {entry.kind === 'dir' && (
                          <button
                            type="button"
                            className="viewer-item-history"
                            disabled={Boolean(viewerLoadingName)}
                            title="查看历史版本（输入编辑密码后只读预览，可恢复到所选版本）"
                            onClick={() => openHistoryModal(entry)}
                          >
                            🕘 历史
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div
                style={{
                  marginTop: '12px',
                  fontSize: '13px',
                  color: 'var(--color-text-tertiary)',
                  textAlign: 'center',
                  lineHeight: '1.5',
                }}
              >
                网页版支持在线编辑，修改会自动保存回服务器，刷新即可看到
              </div>
            </>
          )}
        </div>

        {/* 最近项目（仅桌面版本地工作区使用；网页版以服务器档案列表 + 历史版本代替） */}
        {isTauri() && recentProjects.length > 0 && (
          <div className={`welcome-recent ${recentColumnsClass}`}>
            <div className="welcome-recent-title">最近打开</div>
            <div className="welcome-recent-list">
              {recentProjects.map((item) => (
                <div
                  key={item.projectId + (item.filePath || '')}
                  className="welcome-recent-item-container"
                >
                  <button
                    className="welcome-recent-item"
                    onClick={() => handleOpenRecent(item)}
                  >
                    <div className="welcome-recent-item-icon">📜</div>
                    <div className="welcome-recent-item-info" style={{ display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', width: '100%' }}>
                        <span className="welcome-recent-item-name" style={{ margin: 0 }}>{item.familyName}</span>
                        <span style={{ fontSize: '11px', color: 'var(--color-text-tertiary)', fontWeight: 'normal', flexShrink: 0 }}>
                          {formatDate(item.lastOpenedAt)}
                        </span>
                      </div>
                      <div
                        className="welcome-recent-item-date"
                        style={{
                          marginTop: '4px',
                          color: 'var(--color-text-tertiary)',
                          fontSize: '11px',
                          wordBreak: 'break-all',
                          whiteSpace: 'normal',
                          lineHeight: '1.4'
                        }}
                        title={item.filePath || '缓存保存'}
                      >
                        {item.filePath || '缓存保存'}
                      </div>
                    </div>
                  </button>
                  <div className="welcome-recent-actions">
                    <button
                      type="button"
                      className="welcome-recent-action-btn welcome-recent-remove-btn"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        showCustomConfirm(
                          `确定要从打开记录中移除家谱“${item.familyName}”吗？\n（不会删除您的磁盘物理文件夹）`,
                          () => removeRecentProject(item.projectId, item.filePath),
                          '移除打开记录'
                        );
                      }}
                      title="仅从记录中移除（保留磁盘文件）"
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="18" y1="6" x2="6" y2="18"></line>
                        <line x1="6" y1="6" x2="18" y2="18"></line>
                      </svg>
                    </button>
                    <button
                      type="button"
                      className="welcome-recent-action-btn welcome-recent-disk-delete-btn"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleDeleteFromDisk(item);
                      }}
                      title="从磁盘永久删除家谱文件夹"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="3 6 5 6 21 6"></polyline>
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        <line x1="10" y1="11" x2="10" y2="17"></line>
                        <line x1="14" y1="11" x2="14" y2="17"></line>
                      </svg>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 版本信息仅桌面版显示；网页版只保留侧边栏「网页版使用说明」入口 */}
      {isTauri() && (
        <div className="welcome-version">
          <span
            onClick={() => openUrl('https://github.com/hcllmsx/yiranji')}
            style={{ cursor: 'pointer' }}
            role="link"
            title="开源仓库：hcllmsx/yiranji 点击前往"
          >
            谱脉
          </span> v{__APP_VERSION__}
        </div>
      )}

      {/* 新建家谱模态框 */}
      {showCreateModal && (
        <div className="modal-overlay">
          <div className="modal animate-scale-in" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>新建家谱</h3>
            </div>
            <div className="modal-body">
              {/* 姓氏与家谱名称并排同行 */}
              <div style={{ display: 'flex', gap: '16px', marginBottom: '16px' }}>
                <div className="form-group" style={{ flex: '0 0 100px', marginBottom: 0 }}>
                  <label className="form-label">姓氏</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="如：莫"
                    value={surname}
                    onChange={(e) => setSurname(e.target.value)}
                    autoFocus
                    maxLength={4}
                  />
                </div>

                <div className="form-group" style={{ flex: 1, marginBottom: 0 }}>
                  <label className="form-label">家谱名称</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="请输入家谱名称，如：莫氏-谱脉"
                    value={familyName}
                    onChange={(e) => setFamilyName(e.target.value)}
                  />
                </div>
              </div>

              {isTauri() && (
                <div className="form-group">
                  <label className="form-label">保存位置</label>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <input
                      type="text"
                      className="form-input"
                      value={selectedParentDir}
                      placeholder="请点击右侧按钮选择保存目录"
                      readOnly
                      style={{ flex: 1, background: 'var(--color-bg-input)', cursor: 'default' }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={async () => {
                        const dir = await selectProjectParentDir(selectedParentDir || getDefaultSaveDir() || null);
                        if (dir) setSelectedParentDir(dir);
                      }}
                      style={{ padding: '0 16px', fontSize: '18px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                      title="选择保存位置目录"
                    >
                      📂
                    </button>
                  </div>
                  {selectedParentDir && surname.trim() && (
                    <div className="form-hint" style={{ color: 'var(--color-text-secondary)', marginTop: '8px' }}>
                      将自动创建子文件夹：
                      <strong style={{ color: 'var(--color-accent)' }}>
                        ~/{familyName.trim() || `${surname.trim()}氏-谱脉`}
                      </strong>
                    </div>
                  )}
                </div>
              )}

              <div className="form-group">
                <label className="form-label">访问密码（可选）</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="留空则不设密码，输入字符即启用保护"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setShowCreateModal(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={handleCreate}
                disabled={!surname.trim() || (isTauri() && !selectedParentDir)}
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 解锁密码模态框 */}
      {showPasswordModal && (
        <div className="modal-overlay">
          <div className="modal animate-scale-in" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>密码解锁</h3>
            </div>
            <div className="modal-body">
              <div className="form-group">
                <label className="form-label">该工程文件已受密码保护，请输入密码：</label>
                <input
                  type="password"
                  className="form-input"
                  placeholder="访问密码"
                  value={unlockPassword}
                  onChange={(e) => setUnlockPassword(e.target.value)}
                  autoFocus
                  onKeyDown={(e) => { if (e.key === 'Enter') handleUnlockConfirm(); }}
                />
                {unlockError && (
                  <div className="form-hint" style={{ color: 'red', marginTop: '8px' }}>
                    {unlockError}
                  </div>
                )}
              </div>

            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => { setShowPasswordModal(false); setPendingOpenPath(null); }}>
                取消
              </button>
              <button className="btn btn-primary" onClick={handleUnlockConfirm}>
                确定解锁
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 网页查看器：加密档案解锁 */}
      {pendingServerEntry && (
        <div className="modal-overlay">
          <div className="modal animate-scale-in" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>密码解锁</h3>
            </div>
            <div className="modal-body">
              <div className="form-group">
                <label className="form-label">家谱「{pendingServerEntry.title}」已设置访问密码，请输入密码：</label>
                <input
                  type="password"
                  className="form-input"
                  placeholder="访问密码"
                  value={serverUnlockPassword}
                  onChange={(e) => setServerUnlockPassword(e.target.value)}
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && serverUnlockPassword.trim()) {
                      openServerEntry(pendingServerEntry, serverUnlockPassword.trim());
                    }
                  }}
                />
                <div className="form-hint" style={{ marginTop: '8px' }}>
                  只读密码：仅可浏览家谱；编辑密码：可直接进入编辑模式。
                </div>
                {serverUnlockError && (
                  <div className="form-hint" style={{ color: 'red', marginTop: '8px' }}>
                    {serverUnlockError}
                  </div>
                )}
              </div>
            </div>
            <div className="modal-footer">
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setPendingServerEntry(null);
                  setServerUnlockPassword('');
                  setServerUnlockError('');
                }}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={!serverUnlockPassword.trim() || Boolean(viewerLoadingName)}
                onClick={() => openServerEntry(pendingServerEntry, serverUnlockPassword.trim())}
              >
                确定解锁
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 首页历史版本：5 个时间槽位 + 编辑密码校验后只读预览 */}
      {historyEntry && (
        <div className="modal-overlay" onClick={() => { if (!historyBusy) resetHistoryModal(); }}>
          <div className="modal animate-scale-in" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '460px' }}>
            <div className="modal-header">
              <h3>历史版本 · {historyEntry.title}</h3>
            </div>
            <div className="modal-body">
              {historyLoading ? (
                <div className="viewer-hint">正在读取历史版本…</div>
              ) : historyError ? (
                <div className="viewer-hint viewer-hint-error">读取历史版本失败：{historyError}</div>
              ) : (
                <>
                  <div style={{ fontSize: 12.5, color: 'var(--color-text-tertiary)', lineHeight: 1.6, marginBottom: 10 }}>
                    每次保存修改前会自动留存历史版本。选择版本并输入编辑密码后，将以只读方式预览，确认后再决定是否恢复。
                  </div>
                  <div className="history-slot-list">
                    {historySlots.map((slot) => (
                      <div key={slot.key} className="history-slot-row">
                        <div className="history-slot-info">
                          <span className="history-slot-label">{slot.label}</span>
                          <span className="history-slot-time">
                            {slot.version ? new Date(slot.version.ts).toLocaleString() : '暂无该时间段的版本'}
                          </span>
                        </div>
                        {slot.version && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={historyBusy}
                            onClick={() => handleHistorySlotClick(slot)}
                          >
                            预览
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  {historySelected && historySelected.version && (historyEditHash || historyKeyNeeded) && (
                    <div className="history-pwd-box">
                      {historyEditHash && (
                        <>
                          <label className="form-label">
                            预览「{historySelected.label}」（{new Date(historySelected.version.ts).toLocaleString()}）需要输入该家谱的编辑密码：
                          </label>
                          <input
                            type="password"
                            className="form-input"
                            placeholder="编辑密码"
                            autoFocus={!historyKeyNeeded}
                            value={historyPwd}
                            onChange={(e) => {
                              setHistoryPwd(e.target.value);
                              setHistoryPwdErr('');
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && historyPwd.trim() && (!historyKeyNeeded || historyKey.trim())) {
                                void enterHistoryPreview(historySelected, historyPwd.trim(), historyKey.trim() || undefined);
                              }
                            }}
                          />
                        </>
                      )}
                      {historyKeyNeeded && (
                        <>
                          <label className="form-label" style={{ marginTop: historyEditHash ? 10 : 0 }}>
                            该版本密封在旧的解密口令下，请输入改密码之前的只读密码：
                          </label>
                          <input
                            type="password"
                            className="form-input"
                            placeholder="解密口令"
                            autoFocus={!historyEditHash}
                            value={historyKey}
                            onChange={(e) => {
                              setHistoryKey(e.target.value);
                              setHistoryPwdErr('');
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && historyKey.trim() && (!historyEditHash || historyPwd.trim())) {
                                void enterHistoryPreview(historySelected, historyPwd.trim(), historyKey.trim());
                              }
                            }}
                          />
                        </>
                      )}
                      {historyPwdErr && (
                        <div className="form-hint" style={{ color: 'red', marginTop: '6px' }}>
                          {historyPwdErr}
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '10px' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={historyBusy}
                          onClick={() => {
                            setHistorySelected(null);
                            setHistoryPwd('');
                            setHistoryPwdErr('');
                            setHistoryKeyNeeded(false);
                            setHistoryKey('');
                          }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={
                            historyBusy ||
                            (!!historyEditHash && !historyPwd.trim()) ||
                            (historyKeyNeeded && !historyKey.trim())
                          }
                          onClick={() => void enterHistoryPreview(historySelected, historyPwd.trim(), historyKey.trim() || undefined)}
                        >
                          {historyBusy ? '验证中…' : '确定并只读预览'}
                        </button>
                      </div>
                    </div>
                  )}
                  {!historySelected && historyPwdErr && (
                    <div className="form-hint" style={{ color: 'red', marginTop: '8px' }}>
                      {historyPwdErr}
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary" disabled={historyBusy} onClick={resetHistoryModal}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 首页导入 YRJ 档案：加密档案解锁 */}
      {pendingYrjImport && (
        <div className="modal-overlay">
          <div className="modal animate-scale-in" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>密码解锁</h3>
            </div>
            <div className="modal-body">
              <div className="form-group">
                <label className="form-label">YRJ 档案「{pendingYrjImport.fileName}」已加密，请输入密码：</label>
                <input
                  type="password"
                  className="form-input"
                  placeholder="档案密码"
                  value={yrjUnlockPassword}
                  onChange={(e) => setYrjUnlockPassword(e.target.value)}
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && yrjUnlockPassword.trim()) {
                      confirmYrjUnlock();
                    }
                  }}
                />
                {yrjUnlockError && (
                  <div className="form-hint" style={{ color: 'red', marginTop: '8px' }}>
                    {yrjUnlockError}
                  </div>
                )}
              </div>
            </div>
            <div className="modal-footer">
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setPendingYrjImport(null);
                  setYrjUnlockPassword('');
                  setYrjUnlockError('');
                }}
              >
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={!yrjUnlockPassword.trim() || importingYrj}
                onClick={confirmYrjUnlock}
              >
                {importingYrj ? '正在导入…' : '确定解锁'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 密码确认对话框（创建家谱时） */}
      {showPwdConfirmDialog && (
        <div className="modal-overlay" onClick={() => setShowPwdConfirmDialog(false)}>
          <div className="modal animate-scale-in" style={{ maxWidth: '420px' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>密码确认</h3>
            </div>
            <div className="modal-body" style={{ fontSize: '14px', lineHeight: '1.8', color: 'var(--color-text-secondary)' }}>
              <p style={{ marginBottom: '12px' }}>请牢记密码，否则无法恢复！</p>
              <div style={{
                background: 'var(--color-bg-secondary, #f5f5f5)',
                border: '1px solid var(--color-border, #ddd)',
                borderRadius: '6px',
                padding: '10px 14px',
                fontFamily: 'monospace',
                fontSize: '18px',
                fontWeight: 600,
                textAlign: 'center',
                wordBreak: 'break-all',
                color: 'var(--color-text-primary)',
              }}>
                {pendingCreatePwd}
              </div>
            </div>
            <div className="modal-footer" style={{ gap: '12px' }}>
              <button className="btn btn-secondary" onClick={() => setShowPwdConfirmDialog(false)}>
                返回修改
              </button>
              <button className="btn btn-primary" onClick={() => {
                setShowPwdConfirmDialog(false);
                doCreate(surname.trim(), familyName.trim() || `${surname.trim()}氏-谱脉`, pendingCreatePwd);
              }}>
                确认创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 自定义对话框 (Alert / Confirm) */}
      {dialog.show && (
        <div className="modal-overlay">
          <div className="modal animate-scale-in" style={{ maxWidth: '400px' }}>
            <div className="modal-header">
              <h3>{dialog.title}</h3>
            </div>
            <div className="modal-body" style={{ fontSize: '14px', lineHeight: '1.6', color: 'var(--color-text-secondary)', wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>
              {dialog.message}
            </div>
            <div className="modal-footer" style={{ gap: '12px' }}>
              {dialog.type === 'confirm' && (
                <button className="btn btn-secondary" onClick={dialog.onCancel}>
                  取消
                </button>
              )}
              <button className="btn btn-primary" onClick={dialog.onConfirm}>
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
