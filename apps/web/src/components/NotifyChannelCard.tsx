/**
 * 备用外部提醒通道与内置 coding_flow 源目录刷新管理白卡片（apps/web，仅主人挂载）
 * 职责：
 * 1) 管理 ntfy / 飞书 / 企微 / 通用 Webhook 备用提醒（加密存储、脱敏展示、报错不阻塞主审批）；
 * 2) 绑定本地 coding_flow 源目录并支持「一键刷新内置工作流」（缺核心文件保留旧副本并报明缺失原因）。
 */
import { Bell, Eye, Github, Plus, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  NotifyChannelDto,
  NotifyChannelType,
  WorkflowBundleDto,
  WorkflowSourceKind,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';
import { InjectionPreviewModal } from './InjectionPreviewModal';

const CHANNEL_LABEL: Record<NotifyChannelType, string> = {
  ntfy: 'ntfy 推送',
  feishu_webhook: '飞书群机器人 Webhook',
  wecom_webhook: '企业微信机器人 Webhook',
  generic_webhook: '通用自定义 Webhook',
};

const WORKFLOW_SOURCE_LABEL: Record<WorkflowSourceKind, string> = {
  github: 'GitHub',
  cache: '本机缓存',
  builtin: '随仓内置',
  local: '本地源目录',
};

const WORKFLOW_SOURCE_DOT: Record<WorkflowSourceKind, string> = {
  github: 'var(--green)',
  cache: 'var(--orange)',
  builtin: 'var(--muted)',
  local: 'var(--link-blue)',
};

/** 统一展示检查/刷新时间；空值不伪造当前时间 */
function formatWorkflowTime(value: string | null | undefined): string {
  if (!value) return '尚未检查';
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? parsed.toLocaleString('zh-CN')
    : '时间未知';
}

export interface NotifyChannelCardProps {
  onWorkflowsChanged?: (bundle: WorkflowBundleDto) => void;
}

export function NotifyChannelCard({
  onWorkflowsChanged,
}: NotifyChannelCardProps = {}) {
  const { api } = useAuth();
  const [channels, setChannels] = useState<NotifyChannelDto[]>([]);
  const [workflowBundle, setWorkflowBundle] =
    useState<WorkflowBundleDto | null>(null);
  const [sourcePath, setSourcePath] = useState('../AICodingWorkFlow/coding_flow');
  const [refreshingWf, setRefreshingWf] = useState(false);
  const [checkingGithub, setCheckingGithub] = useState(false);
  const [usingBuiltin, setUsingBuiltin] = useState(false);
  const [wfNotice, setWfNotice] = useState<string | null>(null);
  const [wfError, setWfError] = useState<string | null>(null);
  const [injectOpen, setInjectOpen] = useState(false);

  const workflowBusy = refreshingWf || checkingGithub || usingBuiltin;
  const workflowSourceKind: WorkflowSourceKind =
    workflowBundle?.sourceKind ?? 'builtin';
  const workflowSourceLabel =
    WORKFLOW_SOURCE_LABEL[workflowSourceKind] ?? WORKFLOW_SOURCE_LABEL.builtin;
  const workflowSourceDot =
    WORKFLOW_SOURCE_DOT[workflowSourceKind] ?? WORKFLOW_SOURCE_DOT.builtin;
  const workflowError = wfError ?? workflowBundle?.lastError ?? null;

  const [channelType, setChannelType] =
    useState<NotifyChannelType>('feishu_webhook');
  const [name, setName] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [secret, setSecret] = useState('');
  const [savingCh, setSavingCh] = useState(false);
  const [chError, setChError] = useState<string | null>(null);
  const lockRef = useRef(false);

  const loadAll = useCallback(async () => {
    try {
      const [chRes, wfRes] = await Promise.all([
        api.listNotifyChannels(),
        api.getCodeWorkflows(),
      ]);
      setChannels(Array.isArray(chRes?.items) ? chRes.items : []);
      if (wfRes && Array.isArray(wfRes.skills)) {
        setWorkflowBundle(wfRes);
        // 只有本地源目录才把实际路径回填输入框；GitHub/缓存/内置路径不应覆盖用户的本地兜底配置
        if (wfRes.sourceKind === 'local' && typeof wfRes.sourcePath === 'string') {
          setSourcePath(wfRes.sourcePath);
        }
      }
    } catch {
      // 静默容错，页面保持可用
    }
  }, [api]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCheckGithub = async () => {
    if (workflowBusy) return;
    const previousBundle = workflowBundle;
    setCheckingGithub(true);
    setWfNotice(null);
    setWfError(null);
    try {
      const updated = await api.checkCodeWorkflowsGithub();
      setWorkflowBundle(updated);
      onWorkflowsChanged?.(updated);
      const unchanged =
        previousBundle != null &&
        previousBundle.bundleVersion === updated.bundleVersion &&
        (previousBundle.upstreamRef ?? null) ===
          (updated.upstreamRef ?? null);
      if (unchanged) {
        setWfNotice(
          `已是最新（${updated.upstreamRef ?? updated.bundleVersion}）`
        );
      } else {
        const ref = updated.upstreamRef ? `（${updated.upstreamRef}）` : '';
        setWfNotice(
          `已从 GitHub 检查并启用${ref}，版本 ${updated.bundleVersion}，共 ${updated.skills.length} 项`
        );
      }
    } catch (err) {
      setWfError(
        err instanceof ApiClientError
          ? err.userMessage
          : '从 GitHub 检查更新失败，已保留当前版本'
      );
      // 服务端已写入新的 lastCheckedAt/lastError；失败后重新读一次，避免时间停在旧值
      try {
        const latest = await api.getCodeWorkflows();
        if (latest && Array.isArray(latest.skills)) {
          setWorkflowBundle(latest);
        }
      } catch {
        // 保留当前显示，不覆盖已展示的错误
      }
    } finally {
      setCheckingGithub(false);
    }
  };

  const handleUseBuiltin = async () => {
    if (workflowBusy) return;
    setUsingBuiltin(true);
    setWfNotice(null);
    setWfError(null);
    try {
      const updated = await api.useBuiltinCodeWorkflows();
      setWorkflowBundle(updated);
      onWorkflowsChanged?.(updated);
      setWfNotice(`已回滚到随仓内置（版本 ${updated.bundleVersion}）`);
    } catch (err) {
      setWfError(
        err instanceof ApiClientError
          ? err.userMessage
          : '回滚到内置失败，已保留当前版本'
      );
    } finally {
      setUsingBuiltin(false);
    }
  };

  const handleRefreshWorkflow = async () => {
    if (workflowBusy) return;
    setRefreshingWf(true);
    setWfNotice(null);
    setWfError(null);
    try {
      const updated = await api.refreshCodeWorkflows(sourcePath.trim() || undefined);
      setWorkflowBundle(updated);
      onWorkflowsChanged?.(updated);
      setWfNotice(
        `已同步本地工作流（版本 ${updated.bundleVersion}，共 ${updated.skills.length} 项）`
      );
    } catch (err) {
      setWfError(
        err instanceof ApiClientError
          ? err.userMessage
          : '刷新内置工作流失败，已保留原有副本不变'
      );
    } finally {
      setRefreshingWf(false);
    }
  };

  const handleAddChannel = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !endpoint.trim() || lockRef.current) return;
    lockRef.current = true;
    setSavingCh(true);
    setChError(null);
    try {
      const created = await api.upsertNotifyChannel({
        channelType,
        name: name.trim(),
        endpoint: endpoint.trim(),
        secret: secret.trim() || undefined,
        enabled: true,
      });
      setChannels((prev) => [created, ...prev]);
      setName('');
      setEndpoint('');
      setSecret('');
    } catch (err) {
      setChError(
        err instanceof ApiClientError ? err.userMessage : '保存备用提醒通道失败'
      );
    } finally {
      lockRef.current = false;
      setSavingCh(false);
    }
  };

  const handleDeleteChannel = async (id: string) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setChError(null);
    try {
      await api.deleteNotifyChannel(id);
      setChannels((prev) => prev.filter((c) => c.id !== id));
    } catch (err) {
      setChError(
        err instanceof ApiClientError ? err.userMessage : '删除提醒通道失败'
      );
    } finally {
      lockRef.current = false;
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {/* 内置 coding_flow 源目录绑定与一键刷新 */}
      <section
        id="settings-workflow"
        className="scroll-mt-14 md:scroll-mt-2 rounded-3xl border p-5 flex flex-col gap-3.5 text-xs"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
        }}
      >
        <div>
          <h3 className="text-sm font-bold">内置编程工作流（coding_flow）同步</h3>
          <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
            默认采用随仓完整副本并零污染目标项目；可从固定 GitHub 仓库手动检查更新，失败保留当前版本。
          </p>
        </div>

        {workflowBundle && Array.isArray(workflowBundle.skills) && (
          <>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div
                className="rounded-xl px-3 py-2"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  当前来源
                </div>
                <div className="font-semibold inline-flex items-center gap-1.5">
                  <span
                    className="inline-block w-1.5 h-1.5 rounded-full"
                    style={{ backgroundColor: workflowSourceDot }}
                  />
                  {workflowSourceLabel}
                </div>
              </div>
              <div
                className="rounded-xl px-3 py-2"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  当前版本
                </div>
                <div className="font-semibold break-all">
                  {workflowBundle.bundleVersion}
                </div>
              </div>
              <div
                className="rounded-xl px-3 py-2"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  上游提交
                </div>
                <div className="font-semibold break-all">
                  {workflowBundle.upstreamRef ?? '—'}
                </div>
              </div>
              <div
                className="rounded-xl px-3 py-2"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  上次检查
                </div>
                <div className="font-semibold">
                  {formatWorkflowTime(workflowBundle.lastCheckedAt)}
                </div>
              </div>
            </div>
            <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
              共 {workflowBundle.skills.length} 项技能 · 上次成功刷新：
              {formatWorkflowTime(workflowBundle.refreshedAt)}
            </div>
          </>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={workflowBusy}
            onClick={() => void handleCheckGithub()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full font-semibold cursor-pointer disabled:opacity-50"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <Github size={13} />
            <span>{checkingGithub ? '正在检查...' : '从 GitHub 检查更新'}</span>
          </button>
          <button
            type="button"
            disabled={workflowBusy || workflowSourceKind === 'builtin'}
            onClick={() => void handleUseBuiltin()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            <RotateCcw size={12} />
            <span>{usingBuiltin ? '正在回滚...' : '回滚到内置'}</span>
          </button>
          <button
            type="button"
            disabled={workflowBusy}
            onClick={() => setInjectOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-[11px] font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            <Eye size={12} />
            查看注入内容（只读）
          </button>
        </div>

        <div>
          <div className="text-[10.5px] mb-1.5" style={{ color: 'var(--muted)' }}>
            本地源目录兜底（可选）
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              aria-label="本地 coding_flow 源目录"
              value={sourcePath}
              onChange={(e) => setSourcePath(e.target.value)}
              placeholder="例如：../AICodingWorkFlow/coding_flow"
              className="w-full sm:flex-1 px-3 py-2 rounded-xl border text-xs"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            />
            <button
              type="button"
              disabled={workflowBusy}
              onClick={() => void handleRefreshWorkflow()}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full border font-semibold cursor-pointer disabled:opacity-50 shrink-0"
              style={{
                borderColor: 'var(--border)',
                color: 'var(--text-2)',
              }}
            >
              <RefreshCw size={13} />
              <span>{refreshingWf ? '校验同步中...' : '一键刷新本地工作流'}</span>
            </button>
          </div>
        </div>

        {wfNotice && (
          <div
            className="rounded-xl px-3 py-2"
            style={{ backgroundColor: 'var(--green-soft)', color: 'var(--green)' }}
          >
            {wfNotice}
          </div>
        )}
        {workflowError && (
          <div
            role="alert"
            className="rounded-xl px-3 py-2"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            {workflowError}
          </div>
        )}
      </section>

      {/* 可选备用外部提醒通道 */}
      <section
        id="settings-notify"
        className="scroll-mt-14 md:scroll-mt-2 rounded-3xl border p-5 flex flex-col gap-3.5 text-xs"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
        }}
      >
        <div className="flex items-center gap-2">
          <Bell size={15} />
          <div>
            <h3 className="text-sm font-bold">备用外部审批提醒通道（可选）</h3>
            <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
              手机锁屏收不到网页推送时，异步通过飞书/企微/ntfy 发送待审批摘要（地址全程加密存储，推送失败绝不阻塞审批）
            </p>
          </div>
        </div>

        {chError && (
          <div
            role="alert"
            className="rounded-xl px-3 py-2"
            style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
          >
            {chError}
          </div>
        )}

        {channels.length === 0 ? (
          <p style={{ color: 'var(--muted)' }}>
            暂未配置备用外部提醒通道（不配置不影响 NBot 站内实时审批）。
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {channels.map((ch) => (
              <div
                key={ch.id}
                className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-2xl"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="min-w-0 flex flex-col gap-0.5">
                  <div className="font-semibold">
                    {ch.name}（{CHANNEL_LABEL[ch.channelType]}）
                  </div>
                  <div style={{ color: 'var(--muted)' }}>{ch.endpointMask}</div>
                  {ch.lastError && (
                    <div style={{ color: 'var(--red)' }}>
                      最近推送异常：{ch.lastError}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  aria-label={`删除提醒通道 ${ch.name}`}
                  onClick={() => void handleDeleteChannel(ch.id)}
                  className="p-1.5 rounded-lg cursor-pointer shrink-0"
                  style={{
                    backgroundColor: 'var(--red-soft)',
                    color: 'var(--red)',
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}

        <form
          onSubmit={handleAddChannel}
          className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <select
            aria-label="提醒通道类型"
            value={channelType}
            onChange={(e) =>
              setChannelType(e.target.value as NotifyChannelType)
            }
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <option value="feishu_webhook">飞书群机器人 Webhook</option>
            <option value="wecom_webhook">企业微信机器人 Webhook</option>
            <option value="ntfy">ntfy 推送</option>
            <option value="generic_webhook">通用自定义 Webhook</option>
          </select>
          <input
            type="text"
            required
            placeholder="通道名称（如：主人飞书审批提醒）"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <input
            type="url"
            required
            placeholder="Webhook / ntfy URL（提交后加密保存，永不明文回显）"
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs sm:col-span-2"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <input
            type="password"
            placeholder="可选签名密钥 / Bearer Token"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            className="px-3 py-2 rounded-xl border text-xs"
            style={{
              backgroundColor: 'var(--canvas-bg)',
              borderColor: 'var(--border)',
            }}
          />
          <button
            type="submit"
            disabled={savingCh}
            className="inline-flex items-center justify-center gap-1 px-4 py-2 rounded-full font-semibold cursor-pointer disabled:opacity-50"
            style={{
              backgroundColor: 'var(--ink-btn)',
              color: 'var(--ink-btn-text)',
            }}
          >
            <Plus size={13} />
            <span>{savingCh ? '保存中...' : '添加备用提醒通道'}</span>
          </button>
        </form>
      </section>

      <InjectionPreviewModal
        open={injectOpen}
        onClose={() => setInjectOpen(false)}
      />
    </div>
  );
}
