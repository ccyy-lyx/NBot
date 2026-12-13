/**
 * O9 / S9：本次加载能力透视。
 * 展示工作流 / 联网 / 权限 / 技能 / MCP；探测失败显示原因，不伪造 0。
 */
import { CheckCircle2, ChevronDown, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  CodeContextScanDto,
  CodeMcpServerDto,
  CodeSessionDto,
  CodeWorkflowMode,
  CodeWebSearchMode,
} from '@nbot/shared';
import { useIsCompactViewport } from '../hooks/useIsCompactViewport';
import { MobileSheet } from './MobileSheet';

const WORKFLOW_LABELS: Record<CodeWorkflowMode, string> = {
  nbot: 'NBot 工作流',
  native: '跟随助手原生',
  off: '关闭',
};
const WEB_LABELS: Record<CodeWebSearchMode, string> = {
  inherit: '跟随助手',
  on: '开启',
  off: '关闭',
};
const PERMISSION_LABELS: Record<string, string> = {
  full: '完全访问',
  approval: '需审批',
  readonly: '只读分析',
};

export function SessionCapabilitiesPopover({
  session,
  onLoadServers,
  onLoadContext,
}: {
  session: CodeSessionDto;
  onLoadServers?: () => Promise<CodeMcpServerDto[]>;
  onLoadContext?: () => Promise<CodeContextScanDto>;
}) {
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<CodeMcpServerDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [context, setContext] = useState<CodeContextScanDto | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [showAllSkills, setShowAllSkills] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const isCompact = useIsCompactViewport();

  const snapshot = session.capabilitySnapshot ?? null;
  const skills = snapshot?.skills ?? [];

  const refresh = async () => {
    if (!onLoadServers) return;
    setLoading(true);
    setError(null);
    try {
      setServers((await onLoadServers()) ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 MCP 服务失败');
    } finally {
      setLoading(false);
    }
  };

  const refreshContext = async () => {
    if (!onLoadContext) return;
    setContextLoading(true);
    setContextError(null);
    try {
      setContext(await onLoadContext());
    } catch (err) {
      setContextError(
        err instanceof Error ? err.message : '读取仓库规则失败'
      );
    } finally {
      setContextLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void refresh();
    void refreshContext();
    const onMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const content = (
    <div className="flex flex-col gap-3 text-[11px]">
      <div className="grid grid-cols-2 gap-2">
        <Info label="工作流" value={WORKFLOW_LABELS[session.workflowMode ?? 'nbot']} />
        <Info label="联网" value={WEB_LABELS[session.webSearchMode ?? 'inherit']} />
        <Info
          label="权限"
          value={PERMISSION_LABELS[session.permissionMode ?? 'full'] ?? '完全访问'}
        />
        <Info label="助手" value={session.agentId} />
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <b>Codex 技能 · {skills.length}</b>
          {skills.length > 8 && (
            <button
              type="button"
              onClick={() => setShowAllSkills((value) => !value)}
              className="text-[10px] font-semibold cursor-pointer"
              style={{ color: 'var(--link-blue)' }}
            >
              {showAllSkills ? '收起' : `展开全部 ${skills.length}`}
            </button>
          )}
        </div>
        {skills.length === 0 ? (
          <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}>
            {snapshot
              ? snapshot.reason ?? '本次未探测到技能'
              : '尚未探测；发送一条消息后自动读取。'}
          </div>
        ) : (
          <div className="flex flex-wrap gap-1">
            {(showAllSkills ? skills : skills.slice(0, 8)).map((skill) => (
              <span
                key={`${skill.name}-${skill.source ?? ''}`}
                className="px-2 py-0.5 rounded-full border text-[10px]"
                style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
                title={skill.source}
              >
                {skill.name}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <b>MCP 服务 · {servers.length}</b>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="inline-flex items-center gap-1 text-[10px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ color: 'var(--link-blue)' }}
          >
            <RefreshCw size={10} className={loading ? 'animate-spin' : ''} />
            {loading ? '读取中…' : '刷新'}
          </button>
        </div>
        {error ? (
          <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}>
            {error}
          </div>
        ) : servers.length === 0 ? (
          <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}>
            {loading ? '正在读取…' : '未探测到 MCP 服务'}
          </div>
        ) : (
          <ul className="flex flex-col gap-1">
            {servers.map((server) => (
              <li key={server.name} className="flex items-center gap-1.5 truncate">
                <CheckCircle2
                  size={10}
                  style={{ color: server.enabled ? 'var(--green)' : 'var(--muted)' }}
                />
                <span className="truncate">{server.name}</span>
                <span className="ml-auto shrink-0" style={{ color: 'var(--muted)' }}>
                  {server.toolCount} 个工具
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <b>仓库规则 · {context?.files.length ?? 0}</b>
          <button
            type="button"
            onClick={() => void refreshContext()}
            disabled={contextLoading}
            className="inline-flex items-center gap-1 text-[10px] font-semibold cursor-pointer disabled:opacity-50"
            style={{ color: 'var(--link-blue)' }}
          >
            <RefreshCw
              size={10}
              className={contextLoading ? 'animate-spin' : ''}
            />
            {contextLoading ? '读取中…' : '刷新'}
          </button>
        </div>
        {!onLoadContext ? (
          <div
            className="rounded-xl px-2.5 py-2"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}
          >
            当前入口未接入仓库规则扫描
          </div>
        ) : contextError ? (
          <div
            className="rounded-xl px-2.5 py-2"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            {contextError}
          </div>
        ) : !context || context.files.length === 0 ? (
          <div
            className="rounded-xl px-2.5 py-2"
            style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--muted)' }}
          >
            {contextLoading
              ? '正在扫描…'
              : '未发现 AGENTS.md / CLAUDE.md / .cursor/rules 等规则文件'}
          </div>
        ) : (
          <ul className="flex flex-col gap-1">
            {context.files.map((file) => (
              <li key={file.path} className="flex items-center gap-1.5 truncate">
                <CheckCircle2 size={10} style={{ color: 'var(--green)' }} />
                <span className="truncate" title={file.path}>
                  {file.relativePath}
                </span>
                <span
                  className="ml-auto shrink-0"
                  style={{ color: 'var(--muted)' }}
                >
                  {Math.max(1, Math.round(file.size / 1024))}KB
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[10px]" style={{ color: 'var(--muted)' }}>
          只读展示；不会把规则文件内容上传到 Hub。
        </p>
      </div>

      {snapshot?.reason && (
        <div className="rounded-xl px-2.5 py-2 text-[10px]" style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' }}>
          探测提示：{snapshot.reason}
        </div>
      )}
    </div>
  );

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold cursor-pointer"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          color: 'var(--text-2)',
        }}
      >
        <span>本次加载</span>
        <ChevronDown size={11} />
      </button>

      {open && !isCompact && (
        <div
          role="dialog"
          aria-label="本次加载"
          className="absolute right-0 top-full mt-2 w-80 max-w-[92vw] rounded-2xl border p-3 z-40"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pop)',
          }}
        >
          {content}
        </div>
      )}

      {isCompact && (
        <MobileSheet open={open} title="本次加载" onClose={() => setOpen(false)}>
          {content}
        </MobileSheet>
      )}
    </div>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl px-2.5 py-2" style={{ backgroundColor: 'var(--subtle-bg)' }}>
      <div className="text-[9.5px]" style={{ color: 'var(--muted)' }}>
        {label}
      </div>
      <div className="text-[11px] font-semibold truncate">{value}</div>
    </div>
  );
}
