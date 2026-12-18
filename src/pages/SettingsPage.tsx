import { useState, useEffect, useRef } from 'react';
import { useFamilyStore } from '../store/familyStore';
import {
  isTauri,
  selectFilePathForSaveZip,
  writeBinaryFile,
  getAppLogs,
  openUrl,
} from '../utils/tauri';
import {
  getTreeLayoutMode,
  setTreeLayoutMode,
  getLockPersonPositions,
  setLockPersonPositions,
  getOperatorName,
  setOperatorName,
  hasManualOperatorName,
  type TreeLayoutMode,
} from '../utils/appPrefs';
import {
  readAuditLogs,
  getAuditLogLocation,
  formatAuditTime,
  AUDIT_LOG_UPDATED_EVENT,
  AUDIT_LOG_LIMIT,
  type AuditLogEntry,
} from '../utils/auditLog';
import { startMediaCleanup, formatCleanupBytes } from '../utils/mediaCleanup';
import { useMediaCleanupStore } from '../store/mediaCleanupStore';
import { subscribeSettings } from '../utils/appSettings';
import { checkForUpdate } from '../utils/updateChecker';
import { useUpdateStore } from '../store/updateStore';
import { createAnonymizedExport, sha256 } from '../utils';
import './SettingsPage.css';

type SettingsTab = 'basic' | 'advanced';

/** 本次运行会话内记忆选中的设置选项卡（仅在软件彻底关闭重启后才重置回 'basic'） */
let sessionActiveTab: SettingsTab = 'basic';

export default function SettingsPage() {
  const {
    project,
    updateMeta,
    changeProjectPassword,
    changeViewPassword,
    isAnonymized,
    toggleAnonymization,
    currentFilePath,
    serverTarget,
    webLocked,
  } = useFamilyStore();
  const cleanup = useMediaCleanupStore();

  // 只读模式下拦截所有会修改档案的操作
  const blockedByLock = () => {
    if (webLocked) {
      showToast('当前为只读浏览模式，请先在页面顶部输入编辑密码解锁编辑。', 'error');
      return true;
    }
    return false;
  };

  const [activeTab, setActiveTabState] = useState<SettingsTab>(() => sessionActiveTab);
  const setActiveTab = (tab: SettingsTab) => {
    sessionActiveTab = tab;
    setActiveTabState(tab);
  };
  const [familyName, setFamilyName] = useState(project?.meta.familyName || '');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswordSection, setShowPasswordSection] = useState(false);
  const [viewPassword, setViewPassword] = useState('');
  const [confirmViewPassword, setConfirmViewPassword] = useState('');
  const [showViewPasswordSection, setShowViewPasswordSection] = useState(false);
  // 通过身份校验时输入的口令，用于换解密口令时重新密封服务器数据
  const ownerPasswordRef = useRef('');
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);

  // 家谱树节点布局（全局偏好）：classic=经典模式，aligned=同辈齐平
  const [treeLayoutMode, setTreeLayoutModeState] = useState<TreeLayoutMode>(() => getTreeLayoutMode());
  const handleTreeLayoutModeChange = (mode: TreeLayoutMode) => {
    setTreeLayoutModeState(mode);
    setTreeLayoutMode(mode);
  };

  // 锁定人员位置：开启后家谱树中的人员卡片不可拖动
  const [lockPersonPositions, setLockPersonPositionsState] = useState<boolean>(() => getLockPersonPositions());
  const handleToggleLockPositions = (locked: boolean) => {
    setLockPersonPositions(locked);
    setLockPersonPositionsState(locked);
    showToast(locked ? '已锁定人员位置，家谱树中的人员卡片不可拖动' : '已解除人员位置锁定，可拖动卡片调整位置', 'success');
  };

  // 操作日志：修改人署名与日志列表
  const [operatorInput, setOperatorInput] = useState(() => getOperatorName(project?.meta.familyName));
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');

  const refreshAuditLogs = async (silent = false) => {
    const s = useFamilyStore.getState();
    if (!s.project) return;
    if (!silent) {
      setAuditLoading(true);
      setAuditError('');
    }
    try {
      const entries = await readAuditLogs({
        serverTarget: s.serverTarget,
        workspacePath: s.currentFilePath,
        familyName: s.project.meta.familyName,
      });
      setAuditLogs(entries);
      setAuditError('');
    } catch (err) {
      if (!silent) setAuditError(`读取操作日志失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (!silent) setAuditLoading(false);
    }
  };

  useEffect(() => {
    void refreshAuditLogs(true);
    const onUpdated = () => {
      void refreshAuditLogs(true);
    };
    window.addEventListener(AUDIT_LOG_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(AUDIT_LOG_UPDATED_EVENT, onUpdated);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverTarget, currentFilePath, project?.meta.familyName]);

  // 换家谱时自动署名跟着变；手动指定过就不再覆盖
  const operatorFamilyKey = project?.meta.familyName || '';
  useEffect(() => {
    if (hasManualOperatorName()) return;
    setOperatorInput(getOperatorName(operatorFamilyKey));
  }, [operatorFamilyKey]);

  const handleSaveOperator = () => {
    const saved = setOperatorName(operatorInput, project?.meta.familyName);
    setOperatorInput(saved);
    showToast(`修改人署名已保存为「${saved}」`, 'success');
  };

  useEffect(() => {
    return subscribeSettings(() => {
      setLockPersonPositionsState(getLockPersonPositions());
      setTreeLayoutModeState(getTreeLayoutMode());
    });
  }, []);

  // -------------------- Toast --------------------
  const [toast, setToast] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [toastKey, setToastKey] = useState(0);

  useEffect(() => {
    if (toast) {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setToast(null), 6000);
    }
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [toast, toastKey]);

  const showToast = (text: string, type: 'success' | 'error') => {
    setToast({ text, type });
    setToastKey(k => k + 1);
  };

  // 从侧边栏等外部链接进来时，自动切换到高级设置标签并滚动到对应区块
  useEffect(() => {
    let timer: number | null = null;
    const applyHash = () => {
      const hash = window.location.hash;
      if (
        hash === '#sync-section' ||
        hash === '#cleanup-section' ||
        hash === '#audit-log-section' ||
        hash === '#password-section'
      ) {
        setActiveTab('advanced');
        const targetId = hash === '#sync-section' ? 'cleanup-section' : hash.slice(1);
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 150);
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => {
      window.removeEventListener('hashchange', applyHash);
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  // -------------------- 自定义对话框 --------------------
  interface DialogState {
    show: boolean;
    title: string;
    message: string;
    requirePassword?: boolean;
    confirmText?: string;
    tone?: 'danger' | 'primary';
    onConfirm: (password?: string) => Promise<boolean>;
  }
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [dialogPassword, setDialogPassword] = useState('');
  const [dialogPasswordError, setDialogPasswordError] = useState('');

  const closeDialog = () => {
    setDialog(null);
    setDialogPassword('');
    setDialogPasswordError('');
  };

  const handleDialogConfirm = async () => {
    if (!dialog) return;
    if (dialog.requirePassword && !dialogPassword.trim()) {
      setDialogPasswordError('请输入当前密码');
      return;
    }
    setDialogPasswordError('');
    const closed = await dialog.onConfirm(dialog.requirePassword ? dialogPassword : undefined);
    if (closed) {
      closeDialog();
    }
  };

  // -------------------- 表单提交 --------------------
  if (!project) return null;

  const handleFamilyNameSave = () => {
    if (blockedByLock()) return;
    setMessage(null);
    const trimmedName = familyName.trim();
    if (!trimmedName) {
      setFamilyName(project.meta.familyName || '');
      showToast('家谱名称不能为空，已恢复原名称', 'error');
      return;
    }

    try {
      if (trimmedName !== project.meta.familyName) {
        updateMeta({ familyName: trimmedName });
        showToast('家谱名称已更新！已自动同步工作区。', 'success');
      }
    } catch (err) {
      console.error(err);
      showToast('家谱名称更新失败，请重试', 'error');
    }
  };

  // -------------------- 点击"修改加密密码"：先验证原密码 --------------------
  const handleStartChangePassword = () => {
    if (blockedByLock()) return;
    setDialogPassword('');
    setDialogPasswordError('');
    setDialog({
      show: true,
      title: '验证原密码',
      message: '修改密码前，请先输入原密码以确认身份。',
      requirePassword: true,
      onConfirm: async (pswd?: string) => {
        const inputHash = await sha256(pswd || '');
        if (inputHash !== project.meta.passwordHash) {
          setDialogPasswordError('原密码错误，请重试');
          return false;
        }
        // 验证通过，展开密码输入区域
        setShowPasswordSection(true);
        return true;
      },
    });
  };

  // -------------------- 密码修改/设置确认 --------------------
  const handleConfirmPasswordChange = async () => {
    if (blockedByLock()) return;
    setMessage(null);

    if (newPassword !== confirmPassword) {
      setMessage({ text: '两次输入的密码不一致', type: 'error' });
      return;
    }
    if (!newPassword) {
      setMessage({ text: '密码不能为空', type: 'error' });
      return;
    }
    if (newPassword.length < 4) {
      setMessage({ text: '密码长度不能少于 4 位', type: 'error' });
      return;
    }

    // 首次设置密码（无需验证原密码）
    if (!project.meta.hasPassword) {
      try {
        await changeProjectPassword(newPassword);
        showToast('密码设置成功！', 'success');
        setNewPassword('');
        setConfirmPassword('');
        setShowPasswordSection(false);
      } catch {
        setMessage({ text: '设置密码失败，请重试', type: 'error' });
      }
      return;
    }

    // 修改密码（原密码已在上一步验证通过，此处直接修改）
    try {
      await changeProjectPassword(newPassword);
      showToast('密码修改成功！', 'success');
      setNewPassword('');
      setConfirmPassword('');
      setShowPasswordSection(false);
    } catch {
      setMessage({ text: '修改密码失败，请重试', type: 'error' });
    }
  };

  // -------------------- 取消密码保护 (含验证对话框) --------------------
  const handleRemovePassword = () => {
    if (blockedByLock()) return;
    setDialogPassword('');
    setDialogPasswordError('');
    setDialog({
      show: true,
      title: '取消密码保护',
      message: '确认要取消此家谱的密码保护吗？取消后，任何人都可以直接打开此家谱。',
      requirePassword: true,
      onConfirm: async (pswd?: string) => {
        const inputHash = await sha256(pswd || '');
        if (inputHash !== project.meta.passwordHash) {
          setDialogPasswordError('密码错误，请重试');
          return false;
        }
        try {
          await changeProjectPassword(null);
          showToast('成功取消密码保护！', 'success');
          setShowPasswordSection(false);
          return true;
        } catch {
          setDialogPasswordError('操作失败，请重试');
          return false;
        }
      },
    });
  };

  // -------------------- 只读密码：设置 / 修改 / 取消 --------------------

  /** 管理只读密码时的身份校验：优先用编辑密码，没有编辑密码则用当前只读密码 */
  const verifyOwnerPassword = async (pswd?: string) => {
    const inputHash = await sha256(pswd || '');
    // 记下这次验证通过的口令：换解密口令时要用它把服务器上的密文重新密封
    ownerPasswordRef.current = pswd || '';
    if (project.meta.hasPassword && project.meta.passwordHash) {
      return inputHash === project.meta.passwordHash;
    }
    if (project.meta.viewPasswordHash) {
      return inputHash === project.meta.viewPasswordHash;
    }
    return true;
  };

  const handleStartChangeViewPassword = () => {
    if (blockedByLock()) return;
    ownerPasswordRef.current = '';
    if (!project.meta.viewPasswordHash) {
      setShowViewPasswordSection(true);
      return;
    }
    setDialogPassword('');
    setDialogPasswordError('');
    setDialog({
      show: true,
      title: '验证身份',
      message:
        project.meta.hasPassword && project.meta.passwordHash
          ? '修改只读密码前，请先输入编辑密码以确认身份。'
          : '修改只读密码前，请先输入当前只读密码。',
      requirePassword: true,
      onConfirm: async (pswd?: string) => {
        if (!(await verifyOwnerPassword(pswd))) {
          setDialogPasswordError('密码错误，请重试');
          return false;
        }
        setShowViewPasswordSection(true);
        return true;
      },
    });
  };

  const handleConfirmViewPasswordChange = async () => {
    if (blockedByLock()) return;
    setMessage(null);
    if (!viewPassword || !confirmViewPassword) {
      setMessage({ text: '请填写只读密码与确认密码', type: 'error' });
      return;
    }
    if (viewPassword !== confirmViewPassword) {
      setMessage({ text: '两次输入的密码不一致', type: 'error' });
      return;
    }
    if (viewPassword.length < 4) {
      setMessage({ text: '密码长度不能少于 4 位', type: 'error' });
      return;
    }
    try {
      await changeViewPassword(viewPassword, ownerPasswordRef.current);
      showToast(
        !isTauri() && serverTarget?.kind === 'dir'
          ? '只读密码已设置，本家谱的文字数据已在服务器上加密保存'
          : '只读密码设置成功！',
        'success'
      );
      setViewPassword('');
      setConfirmViewPassword('');
      setShowViewPasswordSection(false);
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : '只读密码设置失败，请重试', type: 'error' });
    }
  };

  const handleRemoveViewPassword = () => {
    if (blockedByLock()) return;
    setDialogPassword('');
    setDialogPasswordError('');
    setDialog({
      show: true,
      title: '取消只读密码',
      message:
        '确认取消只读密码吗？取消后任何人都能直接打开此家谱，服务器上的文字数据也会改回明文保存；之前已加密的历史版本会保留，但要用取消前的只读密码才能打开。',
      requirePassword: true,
      onConfirm: async (pswd?: string) => {
        if (!(await verifyOwnerPassword(pswd))) {
          setDialogPasswordError('密码错误，请重试');
          return false;
        }
        try {
          await changeViewPassword(null, pswd || ownerPasswordRef.current);
          showToast('已取消只读密码', 'success');
          setShowViewPasswordSection(false);
          return true;
        } catch {
          setDialogPasswordError('操作失败，请重试');
          return false;
        }
      },
    });
  };

  // -------------------- 导出脱敏数据 --------------------
  const handleExportAnonymized = async () => {
    if (!project || isExporting) return;
    setIsExporting(true);
    setMessage(null);

    try {
      const anonProject = createAnonymizedExport(project);
      const curFamilyName = project.meta.familyName || '家谱';
      const exportFolderName = curFamilyName + '_脱敏数据';

      const JSZip = (await import('jszip')).default;
      const zip = new JSZip();
      const folder = zip.folder(exportFolderName);

      if (folder) {
        folder.file('project.json', JSON.stringify(anonProject, null, 2));

        const logs = await getAppLogs();
        if (logs.length > 0) {
          const logsFolder = folder.folder('logs');
          if (logsFolder) {
            logs.forEach((log) => {
              logsFolder.file(log.filename, log.content);
            });
          }
        }
      }

      const zipBlob = await zip.generateAsync({ type: 'blob' });

      if (isTauri()) {
        const savePath = await selectFilePathForSaveZip(`${curFamilyName}_脱敏数据.zip`);
        if (!savePath) {
          setIsExporting(false);
          return;
        }
        const arrayBuffer = await zipBlob.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const base64 = btoa(binary);
        await writeBinaryFile(savePath, base64);
        showToast('脱敏数据已成功导出！', 'success');
      } else {
        const url = URL.createObjectURL(zipBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${curFamilyName}_脱敏数据.zip`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast('脱敏数据已成功导出下载', 'success');
      }
    } catch (err: any) {
      console.error('导出脱敏数据失败:', err);
      setMessage({ text: `导出失败：${err?.message || '未知错误'}`, type: 'error' });
    } finally {
      setIsExporting(false);
    }
  };

  // -------------------- 检查更新 --------------------
  const handleCheckUpdate = async () => {
    if (isCheckingUpdate) return;
    setIsCheckingUpdate(true);
    try {
      const result = await checkForUpdate();
      if (result.status === 'update-available' && result.latestVersion) {
        useUpdateStore.getState().openUpdateDialog(result.latestVersion);
      } else if (result.status === 'up-to-date') {
        showToast(`当前已是最新版本（v${__APP_VERSION__}）`, 'success');
      } else {
        showToast('检查更新失败，请检查网络连接后重试', 'error');
      }
    } catch (err) {
      console.error('检查更新失败:', err);
      showToast('检查更新失败，请检查网络连接后重试', 'error');
    } finally {
      setIsCheckingUpdate(false);
    }
  };

  // ==================== 无用媒体清理 ====================
  const handleStartCleanup = () => {
    if (blockedByLock()) return;
    if (!serverTarget) {
      showToast('当前家谱不是服务器档案，暂不支持自动清理无用媒体', 'error');
      return;
    }
    if (cleanup.status === 'running') {
      showToast('后台清理正在进行中，可在右下角查看进度', 'error');
      return;
    }
    setDialog({
      show: true,
      title: '清理无用媒体',
      message:
        '将检查当前家谱数据引用、服务器已保存的工程数据以及页面正在调用的媒体，只删除完全没有被引用的照片、头像、音频、视频等文件。清理在后台执行，期间可以继续其他操作或切换页面。确认开始清理吗？',
      confirmText: '开始后台清理',
      tone: 'danger',
      onConfirm: async () => {
        const started = startMediaCleanup();
        if (started) {
          showToast('已开始后台清理无用媒体，可继续操作或切换页面', 'success');
        } else {
          const st = useMediaCleanupStore.getState();
          showToast(st.message || st.error || '无法启动清理', 'error');
        }
        return true;
      },
    });
  };

  // ==================== 渲染 ====================
  return (
    <div className="settings-page">
      {/* ---- Toast 通知 ---- */}
      {toast && (
        <div
          className={`settings-toast ${toast.type}`}
          onClick={() => setToast(null)}
        >
          <span className="settings-toast-icon">{toast.type === 'success' ? '✓' : '✕'}</span>
          <span className="settings-toast-text">{toast.text}</span>
          <button className="settings-toast-close" aria-label="关闭">✕</button>
        </div>
      )}

      {/* ---- 确认 / 密码验证对话框 ---- */}
      {dialog && (
        <div className="custom-dialog-overlay" onClick={closeDialog}>
          <div
            className="custom-dialog-box"
            style={{ position: 'relative', overflow: 'hidden' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="custom-dialog-header">
              <span className="custom-dialog-icon">🔒</span>
              <span className="custom-dialog-title">{dialog.title}</span>
            </div>
            <div className="custom-dialog-message">{dialog.message}</div>
            {dialog.requirePassword && (
              <div className="custom-dialog-password">
                <input
                  type="password"
                  className="form-input"
                  value={dialogPassword}
                  onChange={(e) => { setDialogPassword(e.target.value); setDialogPasswordError(''); }}
                  placeholder="请输入当前密码以确认身份"
                  autoFocus
                  onKeyDown={(e) => { if (e.key === 'Enter') handleDialogConfirm(); }}
                />
                {dialogPasswordError && (
                  <p className="custom-dialog-error">{dialogPasswordError}</p>
                )}
              </div>
            )}
            <div className="custom-dialog-buttons">
              <button className="btn btn-secondary btn-sm" onClick={closeDialog}>
                取消
              </button>
              <button
                className={`btn ${dialog.tone === 'primary' ? 'btn-primary' : 'btn-danger'} btn-sm`}
                onClick={handleDialogConfirm}
              >
                {dialog.confirmText || '确认取消'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- 页面主体顶部 ---- */}
      <div className="settings-header">
        <h2>⚙️ 软件设置</h2>
      </div>

      <div className="settings-layout">
        {/* 左侧分类导航菜单 */}
        <aside className="settings-sidebar">
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'basic' ? 'active' : ''}`}
            onClick={() => setActiveTab('basic')}
          >
            <span className="settings-nav-icon">🏷️</span>
            <span className="settings-nav-label">家谱设置</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${activeTab === 'advanced' ? 'active' : ''}`}
            onClick={() => setActiveTab('advanced')}
          >
            <span className="settings-nav-icon">⚙️</span>
            <span className="settings-nav-label">高级设置</span>
          </button>
        </aside>

        {/* 右侧配置面板 */}
        <div className="settings-content">
          <div className="settings-form">
            {/* 1. 家谱设置与信息显示 */}
            {activeTab === 'basic' && (
              <div className="settings-section">
                <div className="settings-section-title settings-section-title--with-badge">
                  <span>家谱设置与信息显示</span>
                  <span className="settings-data-version" title="家谱数据结构版本，打开旧档案时会自动升级">
                    当前家谱数据版本：{project?.meta.version || '—'}
                  </span>
                </div>

                <div className="form-group">
                  <label className="form-label" htmlFor="familyName">家谱名称</label>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <input
                      id="familyName"
                      type="text"
                      className="form-input"
                      style={{ flex: 1 }}
                      value={familyName}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => setFamilyName(e.target.value)}
                      onBlur={handleFamilyNameSave}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.currentTarget.blur();
                        }
                      }}
                      placeholder="请输入家谱名称"
                      maxLength={50}
                    />
                    {familyName.trim() !== (project.meta.familyName || '') && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={handleFamilyNameSave}
                      >
                        保存名称
                      </button>
                    )}
                  </div>
                </div>

                {/* 家谱树排版方式 */}
                <div className="settings-subgroup" style={{ marginTop: '24px', paddingTop: '20px', borderTop: '1px dashed var(--color-border-light)' }}>
                  <label className="form-label" style={{ marginBottom: '14px' }}>家谱树卡片排版方式</label>
                  
                  <div className="toggle-setting-row">
                    <div className="toggle-setting-info">
                      <span className="toggle-setting-title">经典模式</span>
                      <span className="toggle-setting-desc">
                        以主视角一脉为中心，其他脉左右交替排开；同辈成员按长幼顺序上下阶梯错落排布，尊卑有序、层级分明。
                      </span>
                    </div>
                    <label className="ios-switch" title="切换为经典模式">
                      <input
                        type="checkbox"
                        checked={treeLayoutMode === 'classic'}
                        onChange={() => handleTreeLayoutModeChange('classic')}
                      />
                      <span className="ios-slider" />
                    </label>
                  </div>

                  <div className="toggle-setting-row" style={{ marginTop: '14px' }}>
                    <div className="toggle-setting-info">
                      <span className="toggle-setting-title">同辈齐平</span>
                      <span className="toggle-setting-desc">
                        同辈所有成员在同一水平线严格拉齐，从左到右平铺排列（支持手动调整排行），紧凑规整。
                      </span>
                    </div>
                    <label className="ios-switch" title="切换为同辈齐平">
                      <input
                        type="checkbox"
                        checked={treeLayoutMode === 'aligned'}
                        onChange={() => handleTreeLayoutModeChange('aligned')}
                      />
                      <span className="ios-slider" />
                    </label>
                  </div>
                </div>

                {/* 锁定人员位置开关 */}
                <div className="settings-subgroup" style={{ marginTop: '24px', paddingTop: '20px', borderTop: '1px dashed var(--color-border-light)' }}>
                  <div className="toggle-setting-row">
                    <div className="toggle-setting-info">
                      <span className="toggle-setting-title">锁定人员位置</span>
                      <span className="toggle-setting-desc">
                        开启后家谱树中的人员卡片将被固定，无法通过拖拽移动位置，避免误触打乱排布；关闭后可正常拖动调整。
                      </span>
                    </div>
                    <label className="ios-switch" title="锁定或解除锁定家谱树人员位置">
                      <input
                        type="checkbox"
                        checked={lockPersonPositions}
                        onChange={(e) => handleToggleLockPositions(e.target.checked)}
                      />
                      <span className="ios-slider" />
                    </label>
                  </div>
                </div>
              </div>
            )}

            {/* 3. 高级设置 */}
            {activeTab === 'advanced' && (
              <>
                {/* 密码设置卡片 */}
                <div className="settings-section" id="password-section">
                  <div className="settings-section-title">密码设置</div>

                  <div className="password-status-bar">
                    {project.meta.hasPassword ? (
                      <div className="status-container encrypted">
                        <span className="status-icon">🔒</span>
                        <div className="status-text">
                          <strong>已启用编辑密码</strong>
                          <p>网页端打开后为只读浏览，输入编辑密码才能编辑与保存。</p>
                        </div>
                        <div className="password-actions-row" style={{ marginLeft: 'auto', display: 'flex', gap: '8px', flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={handleStartChangePassword}
                          >
                            修改编辑密码
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost danger-text-hover"
                            onClick={handleRemovePassword}
                          >
                            取消编辑密码
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="status-container clear">
                        <span className="status-icon">🔓</span>
                        <div className="status-text">
                          <strong>未启用编辑密码</strong>
                          <p>未设置编辑密码时，打开家谱即可直接编辑与保存。</p>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          style={{ marginLeft: 'auto', flexShrink: 0 }}
                          onClick={() => setShowPasswordSection(true)}
                        >
                          设置编辑密码
                        </button>
                      </div>
                    )}
                  </div>

                  {showPasswordSection && (
                    <div className="password-inputs-area" style={{ marginTop: '16px', padding: '16px', background: 'var(--color-bg-input)', borderRadius: 'var(--radius-md)' }}>
                      <div className="password-inputs-row">
                        <div className="form-group">
                          <label className="form-label" htmlFor="newPassword">
                            {project.meta.hasPassword ? '新编辑密码' : '设置编辑密码'}
                          </label>
                          <input
                            id="newPassword"
                            type="password"
                            className="form-input"
                            value={newPassword}
                            autoComplete="new-password"
                            spellCheck={false}
                            onChange={(e) => setNewPassword(e.target.value)}
                            placeholder={project.meta.hasPassword ? '请输入新编辑密码' : '请输入编辑密码'}
                          />
                        </div>
                        <div className="form-group">
                          <label className="form-label" htmlFor="confirmPassword">确认新编辑密码</label>
                          <input
                            id="confirmPassword"
                            type="password"
                            className="form-input"
                            value={confirmPassword}
                            autoComplete="new-password"
                            spellCheck={false}
                            onChange={(e) => setConfirmPassword(e.target.value)}
                            placeholder="请再次输入新编辑密码"
                          />
                        </div>
                      </div>
                      <div className="password-buttons-row">
                        <button
                          type="button"
                          className="btn btn-bordered btn-sm"
                          onClick={() => {
                            setShowPasswordSection(false);
                            setNewPassword('');
                            setConfirmPassword('');
                            setMessage(null);
                          }}
                        >
                          取消修改
                        </button>
                        <button
                          type="button"
                          className="btn btn-bordered btn-sm btn-primary-outline"
                          onClick={handleConfirmPasswordChange}
                        >
                          确认修改
                        </button>
                        <span style={{ marginLeft: 'auto', fontSize: '13px', color: 'var(--color-warning, #c2752e)', lineHeight: 1.5 }}>
                          ⚠️ 请牢记密码，否则无法恢复！
                        </span>
                      </div>
                    </div>
                  )}

                  {/* 只读密码：可选，用于网页端打开家谱时的访问校验 */}
                  <div className="password-status-bar" style={{ marginTop: '16px' }}>
                    {project.meta.viewPasswordHash ? (
                      <div className="status-container encrypted">
                        <span className="status-icon">🔑</span>
                        <div className="status-text">
                          <strong>已设置只读密码</strong>
                          <p>
                            {isTauri() || serverTarget?.kind !== 'dir'
                              ? '打开本家谱需要输入密码：只读密码仅可浏览，编辑密码可直接编辑。'
                              : '打开本家谱必须输入此密码：家谱文字、历史版本与操作日志已用它加密保存在服务器，忘记后无法找回；编辑密码仍单独校验。'}
                          </p>
                        </div>
                        <div className="password-actions-row" style={{ marginLeft: 'auto', display: 'flex', gap: '8px', flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={handleStartChangeViewPassword}
                          >
                            修改只读密码
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost danger-text-hover"
                            onClick={handleRemoveViewPassword}
                          >
                            取消只读密码
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="status-container clear">
                        <span className="status-icon">👁️</span>
                        <div className="status-text">
                          <strong>未设置只读密码</strong>
                          <p>
                            {isTauri() || serverTarget?.kind !== 'dir'
                              ? '任何人打开本家谱都会直接进入只读浏览（编辑仍需编辑密码）。'
                              : '任何人打开本家谱都能直接读到文字数据。设置只读密码后，家谱文字会以它加密保存（至少 4 位），照片视频仍按原样存放。'}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          style={{ marginLeft: 'auto', flexShrink: 0 }}
                          onClick={() => setShowViewPasswordSection(true)}
                        >
                          设置只读密码
                        </button>
                      </div>
                    )}
                  </div>

                  {showViewPasswordSection && (
                    <div className="password-inputs-area" style={{ marginTop: '16px', padding: '16px', background: 'var(--color-bg-input)', borderRadius: 'var(--radius-md)' }}>
                      <div className="password-inputs-row">
                        <div className="form-group">
                          <label className="form-label" htmlFor="viewPassword">
                            {project.meta.viewPasswordHash ? '新只读密码' : '设置只读密码'}
                          </label>
                          <input
                            id="viewPassword"
                            type="password"
                            className="form-input"
                            value={viewPassword}
                            autoComplete="new-password"
                            spellCheck={false}
                            onChange={(e) => setViewPassword(e.target.value)}
                            placeholder={project.meta.viewPasswordHash ? '请输入新只读密码' : '请输入只读密码'}
                          />
                        </div>
                        <div className="form-group">
                          <label className="form-label" htmlFor="confirmViewPassword">确认新只读密码</label>
                          <input
                            id="confirmViewPassword"
                            type="password"
                            className="form-input"
                            value={confirmViewPassword}
                            autoComplete="new-password"
                            spellCheck={false}
                            onChange={(e) => setConfirmViewPassword(e.target.value)}
                            placeholder="请再次输入新只读密码"
                          />
                        </div>
                      </div>
                      <div className="password-buttons-row">
                        <button
                          type="button"
                          className="btn btn-bordered btn-sm"
                          onClick={() => {
                            setShowViewPasswordSection(false);
                            setViewPassword('');
                            setConfirmViewPassword('');
                            setMessage(null);
                          }}
                        >
                          取消修改
                        </button>
                        <button
                          type="button"
                          className="btn btn-bordered btn-sm btn-primary-outline"
                          onClick={handleConfirmViewPasswordChange}
                        >
                          确认修改
                        </button>
                        <span style={{ marginLeft: 'auto', fontSize: '13px', color: 'var(--color-warning, #c2752e)', lineHeight: 1.5 }}>
                          ⚠️ 请牢记密码，否则无法恢复！
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                {/* 数据脱敏卡片 */}
                <div className="settings-section">
                  <div className="settings-section-title">数据脱敏</div>
                  <p className="dev-tool-desc">
                    匿名化：将所有人员姓名临时替换为数字编号，仅供截图反馈使用，不修改底层数据。
                    <br />
                    导出脱敏数据：导出脱敏后的ZIP压缩包，不含任何隐私文件或信息，并附带运行日志（如有）。
                  </p>
                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '16px' }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${isAnonymized ? 'btn-warning' : 'btn-secondary'}`}
                      onClick={() => toggleAnonymization()}
                      title={isAnonymized ? '点击恢复原始姓名' : '点击临时匿名化所有姓名'}
                    >
                      {isAnonymized ? '🔓 取消匿名化' : '🔒 临时匿名化姓名'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={handleExportAnonymized}
                      disabled={isExporting}
                    >
                      {isExporting ? '⏳ 正在导出...' : '📦 导出脱敏数据'}
                    </button>
                  </div>
                </div>

                {/* 无用数据清理卡片 */}
                <div className="settings-section" id="cleanup-section">
                  <div className="settings-section-title">无用数据清理</div>
                  <p className="dev-tool-desc">
                    扫描当前服务器家谱的媒体目录（或 .yrj 档案包），清理没有被任何人员资料引用的照片、头像、音频、视频等文件。
                    <br />
                    清理前会检查：当前家谱数据引用、服务器上已保存的工程数据、页面正在调用的媒体（数据连接）；只有完全没有被调用的文件才会删除。
                    <br />
                    清理在后台执行，切换页面或继续编辑都不会中断，右下角会显示后台进度。
                  </p>
                  <div className="cleanup-info-box">
                    <div className="cleanup-info-row">
                      <span className="cleanup-info-key">当前档案</span>
                      <span className="cleanup-info-val">
                        {serverTarget
                          ? serverTarget.kind === 'dir'
                            ? `服务器文件夹档案「${serverTarget.name}」（媒体目录 media/）`
                            : `服务器档案「${serverTarget.name}」`
                          : '非服务器档案，暂不支持自动清理'}
                      </span>
                    </div>
                    <div className="cleanup-info-row">
                      <span className="cleanup-info-key">日志与数据位置</span>
                      <span className="cleanup-info-val">{getAuditLogLocation({ serverTarget, workspacePath: currentFilePath, familyName: project.meta.familyName })}</span>
                    </div>
                  </div>
                  <div className="cleanup-action-row">
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={handleStartCleanup}
                      disabled={!serverTarget || cleanup.status === 'running'}
                    >
                      {cleanup.status === 'running' && <span className="btn-spinner" />}
                      {cleanup.status === 'running' ? '后台清理中…' : '🧹 检查并清理无用媒体'}
                    </button>
                    {cleanup.status === 'running' && (
                      <span className="cleanup-bg-hint">正在后台执行，可切换页面，右下角会持续显示进度</span>
                    )}
                    {cleanup.status === 'done' && cleanup.finishedAt > 0 && (
                      <span className="cleanup-bg-hint">上次清理完成于 {formatAuditTime(new Date(cleanup.finishedAt).toISOString())}</span>
                    )}
                  </div>
                  {cleanup.status !== 'idle' && (
                    <div className={`cleanup-status-card ${cleanup.status}`}>
                      {cleanup.status === 'running' && (
                        <div className="cleanup-progress-track" aria-hidden="true">
                          <span
                            className="cleanup-progress-bar"
                            style={{
                              width: `${
                                cleanup.phase === 'delete' && cleanup.orphanFiles > 0
                                  ? Math.min(100, Math.round((cleanup.processedFiles / cleanup.orphanFiles) * 100))
                                  : 30
                              }%`,
                            }}
                          />
                        </div>
                      )}
                      <div className="cleanup-status-message">
                        {cleanup.targetLabel ? <strong>{cleanup.targetLabel}：</strong> : null}
                        {cleanup.message}
                      </div>
                      <div className="cleanup-stats">
                        <span>扫描文件：{cleanup.totalFiles}</span>
                        <span>引用保留：{cleanup.referencedFiles}</span>
                        <span>无用文件：{cleanup.orphanFiles}</span>
                        <span>
                          已清理：{cleanup.deletedFiles}
                          {cleanup.deletedBytes > 0 ? `（${formatCleanupBytes(cleanup.deletedBytes)}）` : ''}
                        </span>
                        {cleanup.failedFiles > 0 && <span className="cleanup-failed">失败：{cleanup.failedFiles}</span>}
                      </div>
                      {cleanup.orphanPaths.length > 0 && (
                        <details className="cleanup-orphan-list">
                          <summary>查看检查出的无用文件（{cleanup.orphanPaths.length} 个）</summary>
                          <ul>
                            {cleanup.orphanPaths.map((p) => (
                              <li key={p}>{p}</li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  )}
                </div>

                {/* 操作日志卡片 */}
                <div className="settings-section" id="audit-log-section">
                  <div className="settings-section-title">操作日志</div>
                  <p className="dev-tool-desc">
                    自动记录新建、导入、保存、人员与亲属关系修改、清理无用媒体等操作，每条包含修改人、日期时间、操作内容、登录 IP 与来源设备（系统 / 机型 / 浏览器），
                    保存在当前家谱数据目录中，最多保留最近 {AUDIT_LOG_LIMIT} 条。
                    未填写署名时，修改人按「家谱名称宗亲-4 位数字」生成（如 测试家谱宗亲-1234），后缀本机随机一次后固定沿用。
                  </p>
                  <div className="audit-operator-row">
                    <div className="form-group" style={{ marginBottom: 0, flex: 1 }}>
                      <label className="form-label" htmlFor="auditOperator">修改人署名</label>
                      <input
                        id="auditOperator"
                        type="text"
                        className="form-input"
                        value={operatorInput}
                        maxLength={30}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="清空则使用「家谱名称宗亲-4位数字」自动署名"
                        onChange={(e) => setOperatorInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleSaveOperator();
                          }
                        }}
                      />
                    </div>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={handleSaveOperator}>
                      保存署名
                    </button>
                  </div>
                  <div className="audit-log-meta-row">
                    <div className="audit-log-location">
                      日志保存位置：<code>{getAuditLogLocation({ serverTarget, workspacePath: currentFilePath, familyName: project.meta.familyName })}</code>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => { void refreshAuditLogs(); }}
                      disabled={auditLoading}
                    >
                      {auditLoading ? '刷新中…' : '🔄 刷新日志'}
                    </button>
                  </div>
                  {auditError && <div className="settings-alert-message error">{auditError}</div>}
                  <div className="audit-log-count">
                    当前共 {auditLogs.length} 条日志（最多保留最近 {AUDIT_LOG_LIMIT} 条，最新在上；下方仅展示最近 200 条，完整日志保存在日志文件中）
                  </div>
                  {auditLogs.length === 0 ? (
                    <div className="audit-log-empty">{auditLoading ? '正在读取日志…' : '暂无操作日志'}</div>
                  ) : (
                    <div className="audit-log-list">
                      {auditLogs
                        .slice()
                        .reverse()
                        .slice(0, 200)
                        .map((entry) => (
                          <div className="audit-log-item" key={entry.id}>
                            <div className="audit-log-item-head">
                              <span className="audit-log-action">{entry.action}</span>
                              <span className="audit-log-time">{formatAuditTime(entry.time)}</span>
                            </div>
                            <div className="audit-log-content">{entry.content}</div>
                            <div className="audit-log-foot">
                              <span>修改人：{entry.operator}</span>
                              <span>登录 IP：{entry.ip}</span>
                              {entry.source && <span>来源：{entry.source}</span>}
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {/* 内联错误提示 */}
            {message && (
              <div className={`settings-alert-message ${message.type}`}>
                {message.text}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 纯净页脚（桌面版保留版本与链接；网页版只保留侧边栏「网页版使用说明」入口） */}
      {isTauri() && (
      <footer className="settings-about-footer">
        <div className="settings-footer-update-line">
          <span>谱脉 v{__APP_VERSION__}</span>
          <span className="footer-dot">·</span>
          <button
            type="button"
            className="footer-link-btn"
            onClick={handleCheckUpdate}
            disabled={isCheckingUpdate}
          >
            {isCheckingUpdate ? '⏳ 检查中…' : '检查更新'}
          </button>
        </div>
        <div className="settings-footer-links-line">
          <button
            type="button"
            className="footer-link-btn"
            onClick={() => openUrl('https://space.bilibili.com/255947051')}
          >
            作者B站
          </button>
          <span className="footer-dot">·</span>
          <button
            type="button"
            className="footer-link-btn"
            onClick={() => openUrl('https://github.com/hcllmsx/yiranji')}
          >
            GitHub 仓库
          </button>
          <span className="footer-dot">·</span>
          <button
            type="button"
            className="footer-link-btn"
            onClick={() => openUrl('https://docs.qq.com/form/page/DRHJ3bmd6Q3RqaENT')}
          >
            我要反馈
          </button>
        </div>
        <div className="settings-footer-copyright">
          © 2026 Week · 基于 GPL-3.0 协议开源
        </div>
      </footer>
      )}
    </div>
  );
}
