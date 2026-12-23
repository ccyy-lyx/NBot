/**
 * 添加 Code 工作区弹窗（apps/web，仅主人挂载）
 * 职责：桌面端调用 Tauri 原生文件夹选择器；网页端可手动粘贴绝对路径。
 * 提交后由上层注册到 authorized_projects，并立即刷新工作区列表。
 */
import { Folder, FolderPlus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AuthorizedProjectCreateReq } from '@nbot/shared';
import {
  extractFolderDisplayName,
  isTauriDesktop,
  pickProjectDirectory,
  type LocalDirectoryTargetState,
} from '../lib/desktopBridge';

export interface AddWorkspaceDialogProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (body: AuthorizedProjectCreateReq) => Promise<void>;
  /**
   * 桌面本机目录授权目标状态：blocked 时禁止浏览/提交并展示「本机待确认/离线」；
   * 纯 Web/手机远程入口为 remote，保持原行为不变。
   */
  localDirectoryTarget?: LocalDirectoryTargetState;
}

export function AddWorkspaceDialog({
  open,
  onClose,
  onSubmit,
  localDirectoryTarget,
}: AddWorkspaceDialogProps) {
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const desktopEnv = isTauriDesktop();

  useEffect(() => {
    if (!open) return;
    setPath('');
    setName('');
    setNameTouched(false);
    setSaving(false);
    setBrowsing(false);
    setError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  const blockedLocalDirectory =
    localDirectoryTarget?.kind === 'blocked'
      ? localDirectoryTarget
      : localDirectoryTarget === undefined && desktopEnv
        ? {
            kind: 'blocked' as const,
            message:
              '本机待确认：请先完成本机配对并等待中枢确认后再授权本地目录',
          }
        : null;

  const handleBrowse = async () => {
    if (browsing) return;
    if (blockedLocalDirectory) {
      setError(blockedLocalDirectory.message);
      return;
    }
    setBrowsing(true);
    setError(null);
    try {
      const picked = await pickProjectDirectory();
      if (picked) {
        setPath(picked);
        if (!nameTouched) setName(extractFolderDisplayName(picked));
      }
    } catch {
      setError('打开系统文件夹选择器失败，请手动粘贴绝对路径');
    } finally {
      setBrowsing(false);
    }
  };

  const handleSubmit = async () => {
    // 桌面本机目录在未确认/离线时禁止提交，绝不退回无选择器请求。
    if (blockedLocalDirectory) {
      setError(blockedLocalDirectory.message);
      return;
    }
    const trimmedPath = path.trim();
    if (!trimmedPath) {
      setError('请填写本地项目目录的绝对路径');
      return;
    }
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSubmit({
        absPath: trimmedPath,
        name: name.trim() || extractFolderDisplayName(trimmedPath),
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : '添加工作区失败，请稍后重试'
      );
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(0, 0, 0, 0.32)' }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="添加工作区"
        className="w-full max-w-lg rounded-3xl border p-5 flex flex-col gap-4"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.2)',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-bold">添加工作区</h2>
            <p
              className="text-xs leading-relaxed mt-1"
              style={{ color: 'var(--muted)' }}
            >
              选择一个本地项目目录，Code 会话将在这个目录内运行。工作区内按会话所选权限执行；工作区外操作仍会逐次询问。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭添加工作区"
            disabled={saving}
            onClick={onClose}
            className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
          >
            <X size={14} />
          </button>
        </div>

        {blockedLocalDirectory && (
          <div
            role="status"
            className="rounded-2xl border px-3 py-2 text-[11px] leading-relaxed"
            style={{
              backgroundColor: 'var(--warn-bg)',
              color: 'var(--warn-text)',
              borderColor: 'var(--warn-border)',
            }}
          >
            {blockedLocalDirectory.message}
          </div>
        )}

        <label className="flex flex-col gap-1.5">
          <span className="text-[11px] font-semibold">项目目录</span>
          <div
            className="flex items-center gap-2 px-3 py-2 rounded-2xl border"
            style={{ borderColor: 'var(--border)' }}
          >
            <Folder size={14} style={{ color: 'var(--muted)' }} />
            <input
              aria-label="项目目录路径"
              value={path}
              disabled={saving}
              onChange={(event) => {
                const next = event.target.value;
                setPath(next);
                if (!nameTouched) setName(extractFolderDisplayName(next));
              }}
              placeholder={
                desktopEnv
                  ? '点「浏览…」选择本地项目目录，或手动粘贴绝对路径'
                  : '粘贴本地项目目录的绝对路径，例如 D:\\works\\my-project'
              }
              className="flex-1 min-w-0 bg-transparent outline-none text-xs"
              style={{ color: 'var(--text)' }}
            />
            {desktopEnv && (
              <button
                type="button"
                disabled={saving || browsing || Boolean(blockedLocalDirectory)}
                onClick={() => void handleBrowse()}
                className="shrink-0 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--subtle-bg)',
                }}
              >
                {browsing ? '选择中…' : '浏览…'}
              </button>
            )}
          </div>
          <span className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
            桌面端会调用系统原生文件夹选择器；网页端可直接粘贴路径。
          </span>
        </label>

        <label className="flex flex-col gap-1.5">
          <span className="text-[11px] font-semibold">工作区名称</span>
          <input
            aria-label="工作区名称"
            value={name}
            disabled={saving}
            maxLength={80}
            onChange={(event) => {
              setNameTouched(true);
              setName(event.target.value);
            }}
            placeholder="默认使用目录名"
            className="px-3 py-2 rounded-2xl border text-xs outline-none"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          />
        </label>

        <div
          className="rounded-2xl px-3 py-2.5 text-[11px] leading-relaxed"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            color: 'var(--text-2)',
          }}
        >
          授权目录只代表「允许在这里工作」。完全访问下工作区内可免审批；工作区外操作仍会暂停，等你选择本次同意 / 总是允许 / 不允许。
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-2xl border px-3 py-2 text-[11px]"
            style={{
              backgroundColor: 'var(--red-soft)',
              color: 'var(--red)',
              borderColor: 'var(--red-border)',
            }}
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="px-3 py-1.5 rounded-full border text-xs font-semibold cursor-pointer disabled:opacity-40"
            style={{
              borderColor: 'var(--border)',
              color: 'var(--text-2)',
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving || Boolean(blockedLocalDirectory)}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-40"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <FolderPlus size={13} />
            <span>{saving ? '添加中…' : '添加工作区'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
