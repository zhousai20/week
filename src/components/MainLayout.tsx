import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useFamilyStore } from '../store/familyStore';
import { isTauri, openUrl } from '../utils/tauri';
import { sha256, grantWebUnlock, grantWebViewUnlock, webUnlockScope, revokeWebUnlock, SKIP_AUTO_OPEN_KEY } from '../utils';
import { recordAuditLog } from '../utils/auditLog';
import { formatCleanupBytes } from '../utils/mediaCleanup';
import { useMediaCleanupStore } from '../store/mediaCleanupStore';
import { exportTreeImage, type RenderScale } from '../utils/imageExport';
import { exportTreeGraphHtml } from '../utils/htmlGraphExport';
import { exportTreeHtml } from '../utils/htmlExport';
import { exportFamilyBook, BOOK_STYLE_INFO, type BookLayoutStyle, type BookExportOptions } from '../utils/bookExport';
import { waitTreeCanvasReady } from '../utils/exportUtils';
import MediaImportProgress from './MediaImportProgress';
import SaveAsDialog, { type NotifyFn, type HtmlExportStyle } from './SaveAsDialog';
import DataMigrationDialog from './DataMigrationDialog';
import './MainLayout.css';

/** 问题反馈表单地址 */
const FEEDBACK_URL = 'https://docs.qq.com/form/page/DRHJ3bmd6Q3RqaENT';

export default function MainLayout() {
  const {
    project,
    currentFilePath,
    saveProjectAs,
    flushPendingSave,
    closeProject,
    serverTarget,
    webLocked,
    setWebLocked,
    historyPreview,
    completeHistoryRestore,
  } = useFamilyStore();
  const cleanup = useMediaCleanupStore();
  const navigate = useNavigate();
  const location = useLocation();

  const [showWebNotice, setShowWebNotice] = useState(false);

  // 只读解锁弹窗
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPwd, setUnlockPwd] = useState('');
  const [unlockErr, setUnlockErr] = useState('');
  const [unlocking, setUnlocking] = useState(false);

  // 家谱导出弹窗与结果通知（toast）
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  // 无用媒体清理结束后，右下角结果提示 5 秒后自动关闭（设置页的详细记录保留）
  const [cleanupPillDismissed, setCleanupPillDismissed] = useState(false);

  // 退出登录后停留在当前页面，侧边栏按钮切换为「返回首页」，再次点击才返回欢迎页
  const [loggedOut, setLoggedOut] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // 历史版本预览：恢复确认弹窗与恢复中状态
  const [confirmRestoreOpen, setConfirmRestoreOpen] = useState(false);
  const [restoringHistory, setRestoringHistory] = useState(false);

  // 未登录（只读锁定）或已退出登录时，整个家谱导出不可使用
  const exportLocked = webLocked || loggedOut;

  // 打开解锁密码弹窗（每次打开重置输入与错误提示）；历史版本预览期间不允许解锁编辑
  const openUnlockDialog = useCallback(() => {
    if (useFamilyStore.getState().historyPreview) {
      setToast({ text: '历史版本预览模式下仅可只读浏览，请先恢复该版本或退出预览。', type: 'info' });
      return;
    }
    setUnlockPwd('');
    setUnlockErr('');
    setUnlockOpen(true);
  }, []);

  // 只读模式下禁止进入软件设置：直接访问地址时退回家谱树并提示解锁
  useEffect(() => {
    if (webLocked && location.pathname === '/settings') {
      setToast({ text: '只读模式下暂不能进入软件设置，请先输入密码解锁编辑。', type: 'error' });
      navigate('/tree', { replace: true });
    }
  }, [webLocked, location.pathname, navigate]);

  // 未登录或只读锁定时，若导出弹窗处于打开状态则立即关闭
  useEffect(() => {
    if (exportLocked && saveAsOpen) {
      setSaveAsOpen(false);
    }
  }, [exportLocked, saveAsOpen]);

  useEffect(() => {
    if (toast) {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setToast(null), 6000);
    }
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [toast]);

  useEffect(() => {
    if (cleanup.status === 'running' || cleanup.status === 'idle') {
      setCleanupPillDismissed(false);
      return;
    }
    const timer = window.setTimeout(() => setCleanupPillDismissed(true), 5000);
    return () => window.clearTimeout(timer);
  }, [cleanup.status, cleanup.startedAt, cleanup.finishedAt]);

  const notify: NotifyFn = (text, type) => {
    setToast({ text, type });
  };

  const familyName = project?.meta.familyName || '家谱';

  // 若当前不在家谱树页面，先切换过去并等待画布挂载完成
  const ensureTreeCanvas = useCallback(async () => {
    if (!document.querySelector('.react-flow__viewport')) {
      navigate('/tree');
    }
    await waitTreeCanvasReady();
  }, [navigate]);

  const handleExportImage = useCallback(
    async (format: 'jpg' | 'png', renderScale: RenderScale, options?: { includePlaceholders?: boolean }) => {
      await ensureTreeCanvas();
      return exportTreeImage(format, renderScale, `${familyName}-家谱图.${format}`, options);
    },
    [ensureTreeCanvas, familyName]
  );

  // HTML 导出不依赖页面 DOM（自己算布局），因此无需先切到家谱树
  const handleExportHtml = useCallback(
    async (style: HtmlExportStyle, options?: { includePlaceholders?: boolean }) => {
      if (style === 'outline') {
        return exportTreeHtml(`${familyName}-家谱大纲.html`, `${familyName} · 家谱大纲`, options);
      }
      return exportTreeGraphHtml(`${familyName}-家谱图.html`, `${familyName} · 家谱图`, options);
    },
    [familyName]
  );

  // 族谱排版导出（欧式/苏式/宝塔式/牒记式/现代式/图谱式）：传统五种为 A4 分页书册，图谱式为单页树形图谱
  const handleExportBook = useCallback(
    async (style: BookLayoutStyle, options?: BookExportOptions) => {
      if (useFamilyStore.getState().webLocked) {
        setToast({ text: '请先输入编辑密码解锁登录后再使用家谱导出。', type: 'error' });
        return 'cancelled' as const;
      }
      const label = BOOK_STYLE_INFO[style].label;
      return exportFamilyBook(style, `${familyName}-族谱-${label}.pdf`, options);
    },
    [familyName]
  );

  // 无活动项目时（如直接访问 /tree），在 effect 中重定向，避免渲染期调用 navigate 被 React 忽略
  useEffect(() => {
    if (!project) navigate('/');
  }, [project, navigate]);

  if (!project) {
    return null;
  }

  // 家谱导出入口：未登录或已退出登录时整体锁定；只读锁定直接弹出解锁密码弹窗
  const handleOpenExport = () => {
    if (exportLocked) {
      if (webLocked) {
        openUnlockDialog();
      } else {
        setToast({ text: '已退出登录，暂不能使用家谱导出，请先返回首页重新进入家谱。', type: 'error' });
      }
      return;
    }
    setSaveAsOpen(true);
  };

  const closeUnlockDialog = () => {
    setUnlockOpen(false);
    setUnlockPwd('');
    setUnlockErr('');
  };

  // 输入软件中设置的「编辑密码」解锁编辑（与桌面版加密密码同源：meta.passwordHash）
  const handleUnlock = async () => {
    if (useFamilyStore.getState().historyPreview) {
      closeUnlockDialog();
      setToast({ text: '历史版本预览模式下仅可只读浏览，请先恢复该版本或退出预览。', type: 'info' });
      return;
    }
    const editHash = project?.meta.passwordHash;
    const viewHash = project?.meta.viewPasswordHash;
    if (!editHash && !viewHash) return;
    if (!unlockPwd.trim()) {
      setUnlockErr('请输入密码');
      return;
    }
    setUnlocking(true);
    try {
      const hash = await sha256(unlockPwd.trim());
      const isEdit = !!editHash && hash === editHash;
      const isView = !isEdit && !!viewHash && hash === viewHash;
      if (!isEdit && !isView) {
        setUnlockErr('密码错误，请重试');
        return;
      }
      if (!isEdit) {
        // 只读密码只授予浏览权限，不能解锁编辑
        grantWebViewUnlock(webUnlockScope(project.meta.familyName, serverTarget?.name));
        setUnlockErr('');
        closeUnlockDialog();
        setToast({ text: '只读密码验证通过，当前仍为只读浏览模式。', type: 'info' });
        return;
      }
      setWebLocked(false);
      setLoggedOut(false);
      // 记录编辑解锁状态
      grantWebUnlock(webUnlockScope(project.meta.familyName, serverTarget?.name));
      closeUnlockDialog();
      setToast({ text: '已解锁，现在可以编辑，修改会自动保存。', type: 'success' });
      void recordAuditLog('解锁编辑', `输入编辑密码解锁家谱「${project.meta.familyName}」的编辑权限`, {
        serverTarget,
        workspacePath: currentFilePath,
        familyName: project.meta.familyName,
      });
    } finally {
      setUnlocking(false);
    }
  };

  // 退出登录：只落盘修改、记录日志、清理解锁状态并停留在当前页面，不返回首页
  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      const ctx = {
        serverTarget,
        workspacePath: currentFilePath,
        familyName: project?.meta.familyName,
      };
      try {
        await flushPendingSave();
      } catch (err) {
        console.error('退出登录前保存失败:', err);
        notify(`未提交的修改保存失败，暂未退出登录：${(err as Error)?.message || '未知错误'}`, 'error');
        return;
      }
      await recordAuditLog('退出登录', `退出家谱「${project?.meta.familyName || '家谱'}」`, ctx);
      revokeWebUnlock(webUnlockScope(project?.meta.familyName, serverTarget?.name));
      const latest = useFamilyStore.getState();
      const lockedByPassword = !isTauri() && !!latest.project?.meta.hasPassword;
      if (lockedByPassword) {
        latest.setWebLocked(true);
      }
      setLoggedOut(true);
      notify(
        `${lockedByPassword ? '已退出登录并进入只读浏览模式，输入编辑密码可重新解锁编辑' : '已退出登录'}；再次点击「返回首页」回到欢迎页`,
        'info'
      );
    } finally {
      setLoggingOut(false);
    }
  };

  // 返回首页：落盘未提交修改、清空当前家谱并回到欢迎页（不自动打开最新家谱）
  const handleReturnHome = async () => {
    try {
      await flushPendingSave();
    } catch (err) {
      console.error('返回首页前保存失败:', err);
      notify(`未提交的修改保存失败，暂未返回首页：${(err as Error)?.message || '未知错误'}`, 'error');
      return;
    }
    try {
      sessionStorage.setItem(SKIP_AUTO_OPEN_KEY, '1');
    } catch {
      // 存储不可用时忽略
    }
    closeProject();
    navigate('/');
  };

  // 退出历史版本预览：不保存任何内容，直接回首页（不自动打开最新家谱）
  const handleExitHistoryPreview = () => {
    try {
      sessionStorage.setItem(SKIP_AUTO_OPEN_KEY, '1');
    } catch {
      // 存储不可用时忽略
    }
    closeProject();
    navigate('/');
  };

  // 将家谱恢复到当前预览的历史版本（当前版本会先自动存入历史，可再次回退）
  const handleRestoreHistory = async () => {
    if (!historyPreview || restoringHistory) return;
    setRestoringHistory(true);
    try {
      const { restoreServerHistoryVersion } = await import('../utils/serverViewer');
      const preview = historyPreview;
      const restored = await restoreServerHistoryVersion(preview.dirName, preview.versionUrl, preview.keyPassword);
      const hasEditPassword = !!restored.meta.hasPassword && !!restored.meta.passwordHash;
      if (!isTauri() && hasEditPassword) {
        grantWebUnlock(webUnlockScope(restored.meta.familyName, preview.dirName));
      }
      const locked = !isTauri() && !hasEditPassword && !!restored.meta.viewPasswordHash;
      completeHistoryRestore(restored, preview.dirName, locked);
      setConfirmRestoreOpen(false);
      const versionTime = new Date(preview.ts).toLocaleString();
      void recordAuditLog(
        '恢复历史版本',
        `将家谱「${restored.meta.familyName}」恢复到历史版本「${preview.slotLabel}」（${versionTime}）`,
        { serverTarget: { kind: 'dir', name: preview.dirName }, familyName: restored.meta.familyName }
      );
      notify(
        locked
          ? `已恢复到「${preview.slotLabel}」版本（${versionTime}），当前为只读浏览。`
          : `已恢复到「${preview.slotLabel}」版本（${versionTime}），修改会自动保存。`,
        'success'
      );
    } catch (e: any) {
      setConfirmRestoreOpen(false);
      notify(`恢复历史版本失败：${e?.message || e}`, 'error');
    } finally {
      setRestoringHistory(false);
    }
  };

  return (
    <div className="main-layout">
      {/* 侧边栏 */}
      <aside className="sidebar">
        <div className="sidebar-header">
          <img src="/week-logo.png" alt="谱脉" className="sidebar-logo" draggable={false} />
          <div className="sidebar-brand-text">
            <div className="sidebar-app-name">谱脉</div>
            <div className="sidebar-tagline">一脉相承，家谱自明</div>
            <div className="sidebar-family-name">{project.meta.familyName}</div>
          </div>
        </div>

        <nav className="sidebar-nav">
          <NavLink
            to="/tree"
            className={({ isActive }) =>
              `sidebar-nav-item nav-item-tree ${isActive ? 'active' : ''}`
            }
          >
            <span className="nav-icon">🌳</span>
            <span>家谱树</span>
          </NavLink>

          <NavLink
            to="/persons"
            className={({ isActive }) =>
              `sidebar-nav-item nav-item-persons ${isActive ? 'active' : ''}`
            }
          >
            <span className="nav-icon">👤</span>
            <span>人员列表</span>
          </NavLink>

          <button
            type="button"
            className={`sidebar-nav-item nav-item-export${exportLocked ? ' nav-item-locked' : ''}`}
            title={
              exportLocked
                ? webLocked
                  ? '只读模式下暂不能使用家谱导出，请先输入编辑密码解锁登录'
                  : '已退出登录，暂不能使用家谱导出'
                : undefined
            }
            onClick={handleOpenExport}
          >
            <span className="nav-icon">📤</span>
            <span>家谱导出</span>
          </button>

          <hr className="divider" style={{ margin: '8px 12px' }} />

          {webLocked ? (
            <button
              type="button"
              className="sidebar-nav-item nav-item-settings nav-item-locked"
              title="只读模式下暂不能进入软件设置，请先输入编辑密码解锁登录"
              onClick={openUnlockDialog}
            >
              <span className="nav-icon">⚙️</span>
              <span>软件设置</span>
            </button>
          ) : (
            <NavLink
              to="/settings"
              className={({ isActive }) =>
                `sidebar-nav-item nav-item-settings ${isActive ? 'active' : ''}`
              }
            >
              <span className="nav-icon">⚙️</span>
              <span>软件设置</span>
            </NavLink>
          )}

          {/* 未登录（只读锁定）或已退出登录时只显示「返回首页」；登录状态下才显示「退出登录」 */}
          {loggedOut || webLocked ? (
            <button className="sidebar-nav-item nav-item-home" onClick={handleReturnHome}>
              <span className="nav-icon">🏠</span>
              <span>返回首页</span>
            </button>
          ) : (
            <button className="sidebar-nav-item nav-item-home" disabled={loggingOut} onClick={handleLogout}>
              <span className="nav-icon">🚪</span>
              <span>{loggingOut ? '退出中…' : '退出登录'}</span>
            </button>
          )}
        </nav>

        {/* 侧边栏底部：网页版只保留「网页版使用说明」，反馈/仓库入口仅桌面版显示 */}
        <div className="sidebar-footer">
          {!isTauri() && (
            <span
              className="sidebar-web-notice-btn"
              onClick={() => setShowWebNotice(true)}
              style={{ cursor: 'pointer' }}
              role="button"
              title="网页版使用说明（在线编辑、自动保存到服务器、与桌面版互通）"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="16" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12.01" y2="8" />
              </svg>
            </span>
          )}
          {isTauri() && (
            <span
              className="sidebar-feedback-link"
              onClick={() => openUrl(FEEDBACK_URL)}
              style={{ cursor: 'pointer' }}
              role="link"
              title="问题反馈"
            >
              <img src="/feedback.svg" alt="问题反馈" className="sidebar-feedback-icon" />
            </span>
          )}
          {isTauri() && (
            <span
              className="sidebar-github-link"
              onClick={() => openUrl('https://github.com/hcllmsx/yiranji')}
              style={{ cursor: 'pointer' }}
              role="link"
              title="开源仓库：hcllmsx/yiranji 点击前往"
            >
              <img src="/github.svg" alt="GitHub" className="sidebar-github-icon" />
            </span>
          )}
        </div>
      </aside>

      {/* 主内容区 */}
      <main className="main-content">
        {historyPreview ? (
          <div className="web-lock-banner history-preview-banner">
            <span className="web-lock-banner-icon">🕘</span>
            <div className="web-lock-banner-text">
              历史版本预览（只读）：{project?.meta.familyName || historyPreview.familyName} · {historyPreview.slotLabel}（{new Date(historyPreview.ts).toLocaleString()}）。确认无误后可恢复到此版本，预览期间的修改不会保存。
            </div>
            <button
              className="btn btn-primary btn-sm"
              disabled={restoringHistory}
              onClick={() => setConfirmRestoreOpen(true)}
            >
              恢复此版本
            </button>
            <button
              className="btn btn-secondary btn-sm"
              disabled={restoringHistory}
              onClick={handleExitHistoryPreview}
            >
              退出预览
            </button>
          </div>
        ) : webLocked ? (
          <div className="web-lock-banner">
            <span className="web-lock-banner-icon">🔒</span>
            <div className="web-lock-banner-text">
              只读浏览模式：{project?.meta.passwordHash
                ? '该家谱设置了编辑密码，输入编辑密码后才能编辑与保存'
                : '当前为只读浏览，可查看家谱但不能修改保存'}
            </div>
            {project?.meta.passwordHash && (
              <button className="btn btn-primary btn-sm" onClick={openUnlockDialog}>
                输入密码解锁编辑
              </button>
            )}
          </div>
        ) : !isTauri() && serverTarget?.kind === 'dir' && !project?.meta.viewPasswordHash ? (
          <div className="web-lock-banner">
            <span className="web-lock-banner-icon">⚠️</span>
            <div className="web-lock-banner-text">
              该家谱尚未设置只读密码，服务器上的文字数据仍是明文：设置后家谱文字、历史版本与操作日志会用它加密保存。
            </div>
            <button
              className="btn btn-primary btn-sm"
              onClick={() => navigate('/settings#password-section')}
            >
              去设置只读密码
            </button>
          </div>
        ) : null}
        <Outlet />
      </main>

      {/* 媒体文件导入进度浮层 */}
      <MediaImportProgress />

      {/* 无用媒体后台清理进度浮层（切换页面后仍持续显示） */}
      {!cleanupPillDismissed &&
        cleanup.status !== 'idle' &&
        (cleanup.status === 'running' ||
          (!!serverTarget && cleanup.targetKey === `${serverTarget.kind}:${serverTarget.name}`)) && (
        <div
          className={`cleanup-bg-pill ${cleanup.status}`}
          title={cleanup.message}
          onClick={() => {
            if (!webLocked) navigate('/settings#cleanup-section');
          }}
        >
          {cleanup.status === 'running' ? (
            <span className="cleanup-bg-spinner" aria-hidden="true" />
          ) : (
            <span className="cleanup-bg-icon">{cleanup.status === 'done' ? '✓' : '!'}</span>
          )}
          <span className="cleanup-bg-text">
            {cleanup.status === 'running'
              ? `后台清理无用媒体中${cleanup.orphanFiles > 0 ? ` ${cleanup.processedFiles}/${cleanup.orphanFiles}` : '…'}`
              : cleanup.status === 'done'
                ? `无用媒体清理完成：删除 ${cleanup.deletedFiles} 个${cleanup.deletedBytes > 0 ? `（${formatCleanupBytes(cleanup.deletedBytes)}）` : ''}`
                : `无用媒体清理失败：${cleanup.error || '请到软件设置查看'}`}
          </span>
          {cleanup.status !== 'running' && (
            <button
              type="button"
              className="cleanup-bg-close"
              aria-label="关闭"
              onClick={(e) => {
                e.stopPropagation();
                cleanup.reset();
              }}
            >
              ✕
            </button>
          )}
        </div>
      )}

      {/* 旧版档案升级提示（断过关系才会弹） */}
      <DataMigrationDialog />

      {/* 家谱导出弹窗 */}
      <SaveAsDialog
        open={saveAsOpen && !exportLocked}
        familyName={familyName}
        onClose={() => setSaveAsOpen(false)}
        onExportYrj={saveProjectAs}
        onExportImage={handleExportImage}
        onExportHtml={handleExportHtml}
        onExportBook={handleExportBook}
        notify={notify}
      />

      {/* 导出结果 Toast 通知 */}
      {toast && (
        <div
          className={`saveas-toast ${toast.type}`}
          onClick={() => setToast(null)}
        >
          <span className="saveas-toast-icon">
            {toast.type === 'success' ? '✓' : toast.type === 'error' ? '✕' : 'ℹ'}
          </span>
          <span className="saveas-toast-text">{toast.text}</span>
          <button className="saveas-toast-close" aria-label="关闭">✕</button>
        </div>
      )}

      {/* 恢复到历史版本确认弹窗 */}
      {confirmRestoreOpen && historyPreview && (
        <div className="custom-dialog-overlay" onClick={() => { if (!restoringHistory) setConfirmRestoreOpen(false); }}>
          <div className="custom-dialog-box animate-scale-in" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '400px' }}>
            <div className="custom-dialog-header">
              <span className="custom-dialog-icon">🕘</span>
              <span className="custom-dialog-title">恢复到历史版本</span>
            </div>
            <div className="custom-dialog-message" style={{ textAlign: 'left', lineHeight: 1.7, fontSize: '13.5px' }}>
              确定将家谱「{project?.meta.familyName || historyPreview.familyName}」恢复到「{historyPreview.slotLabel}」版本（{new Date(historyPreview.ts).toLocaleString()}）吗？
              <br />
              恢复前，当前版本会自动存入历史版本，恢复后仍可再次回退。
            </div>
            <div className="custom-dialog-buttons">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={restoringHistory}
                onClick={() => setConfirmRestoreOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={restoringHistory}
                onClick={handleRestoreHistory}
              >
                {restoringHistory ? '恢复中…' : '确定恢复'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 只读解锁弹窗 */}
      {unlockOpen && (
        <div className="custom-dialog-overlay" onClick={closeUnlockDialog}>
          <div className="custom-dialog-box animate-scale-in" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '380px' }}>
            <div className="custom-dialog-header">
              <span className="custom-dialog-icon">🔒</span>
              <span className="custom-dialog-title">解锁编辑</span>
            </div>
            <div className="custom-dialog-message" style={{ textAlign: 'left' }}>
              <p style={{ margin: '0 0 10px 0', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
                请输入软件「设置」中为该家谱设置的<strong>编辑密码</strong>（与加密密码相同）；只读密码只能浏览，不能解锁编辑：
              </p>
              <input
                type="password"
                className="form-input"
                autoFocus
                value={unlockPwd}
                onChange={(e) => {
                  setUnlockPwd(e.target.value);
                  setUnlockErr('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleUnlock();
                }}
                placeholder="编辑密码"
              />
              {unlockErr && (
                <div style={{ marginTop: '8px', fontSize: '12.5px', color: 'var(--color-danger, #ef4444)' }}>
                  {unlockErr}
                </div>
              )}
            </div>
            <div className="custom-dialog-buttons">
              <button type="button" className="btn btn-secondary btn-sm" onClick={closeUnlockDialog}>
                取消
              </button>
              <button type="button" className="btn btn-primary btn-sm" disabled={unlocking} onClick={handleUnlock}>
                {unlocking ? '验证中…' : '解锁'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 网页版数据保存说明弹窗 */}
      {showWebNotice && (
        <div className="custom-dialog-overlay" onClick={() => setShowWebNotice(false)}>
          <div className="custom-dialog-box animate-scale-in" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '440px' }}>
            <div className="custom-dialog-header">
              <span className="custom-dialog-icon">ℹ️</span>
              <span className="custom-dialog-title">网页版使用说明</span>
            </div>
            <div className="custom-dialog-message" style={{ textAlign: 'left', lineHeight: '1.6', fontSize: '13.5px' }}>
              <p style={{ margin: '0 0 10px 0' }}>
                1. <strong>在线编辑</strong>：网页版支持新建、编辑人员与上传照片，修改会<strong>自动保存回服务器</strong>，刷新或其他设备打开即可看到；也可以从侧边栏「家谱导出」导出族谱 PDF、家谱树图片、HTML 网页或档案备份。
              </p>
              <p style={{ margin: '0 0 10px 0' }}>
                2. <strong>服务器档案</strong>：当前家谱的工程数据、照片等媒体、操作日志都保存在服务器数据目录中；在「软件设置 → 高级设置」可清理无用的照片等媒体、查看操作日志。
              </p>
              <p style={{ margin: '0 0 10px 0' }}>
                3. <strong>自动加载</strong>：打开网页时系统会自动加载服务器上最新的家谱档案。
              </p>
              <p style={{ margin: '0 0 10px 0' }}>
                4. <strong>开源仓库</strong>：
                <a
                  href="https://github.com/zhousai20/week"
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: 'var(--color-accent)', wordBreak: 'break-all' }}
                >
                  github.com/zhousai20/week
                </a>
                ，欢迎 Star 与反馈问题。
              </p>
              <p style={{ margin: 0 }}>
                关于技术支持或家谱的问题,请联系周赛（Week)
              </p>
            </div>
            <div className="custom-dialog-buttons">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setShowWebNotice(false)}
              >
                我知道了
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
