/**
 * 家庭成员与邀请码管理白卡片（apps/web，仅主人挂载）
 * 职责：生成一次性邀请码与真实可扫描的 ISO/IEC 18004 二维码弹窗、作废邀请码、停用或按「保留归档 / 永久清空」二选一移除成员。
 */
import { Ban, Check, Copy, QrCode, Trash2, UserPlus, UserX } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { encode as encodeQr } from 'uqr';
import type { InviteSummary, UserSummary } from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

/**
 * 标准 ISO/IEC 18004 二维码内联 SVG（由纯 JS 库 uqr 离线编码，支持微信/手机相机/安卓端直接扫码识别）。
 */
function RealInviteQrSvg({ value }: { value: string }) {
  const { size, modules } = useMemo(() => {
    const result = encodeQr(value, { ecc: 'M', border: 2 });
    return { size: result.size, modules: result.data };
  }, [value]);

  return (
    <svg
      width={168}
      height={168}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={`家庭邀请二维码 ${value}`}
      className="rounded-2xl bg-white border p-1"
      style={{ borderColor: 'var(--border)' }}
    >
      <rect width={size} height={size} fill="#FFFFFF" />
      {modules.map((row, y) =>
        row.map((cell, x) =>
          cell ? (
            <rect
              key={`${x}-${y}`}
              x={x}
              y={y}
              width={1}
              height={1}
              fill="#111114"
            />
          ) : null
        )
      )}
    </svg>
  );
}

/** 根据状态字段判定邀请码当前有效状态与文案 */
function getInviteStatus(inv: InviteSummary): {
  label: string;
  active: boolean;
} {
  if (inv.revokedAt) {
    return { label: '已作废', active: false };
  }
  if (inv.usedCount >= inv.maxUses) {
    return { label: '已用完', active: false };
  }
  if (new Date(inv.expiresAt).getTime() <= Date.now()) {
    return { label: '已过期', active: false };
  }
  return { label: '有效', active: true };
}

/** 构造手机浏览器可直接扫码打开并自动预填的邀请链接 */
function buildJoinWebUrl(code: string): string {
  const origin =
    window.location.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'http://localhost:5173';
  return `${origin}/?code=${encodeURIComponent(code)}`;
}

export function FamilyMemberCard() {
  const { api } = useAuth();
  const [members, setMembers] = useState<UserSummary[]>([]);
  const [invites, setInvites] = useState<InviteSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [activeInviteModal, setActiveInviteModal] =
    useState<InviteSummary | null>(null);
  const [removingMember, setRemovingMember] = useState<UserSummary | null>(
    null
  );
  const [removePolicy, setRemovePolicy] = useState<'archive' | 'purge'>(
    'archive'
  );
  const [busy, setBusy] = useState(false);
  const [hasMemberHistory, setHasMemberHistory] = useState(false);
  const [hasInviteHistory, setHasInviteHistory] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyMembers, setHistoryMembers] = useState<UserSummary[] | null>(
    null
  );
  const [historyInvites, setHistoryInvites] = useState<InviteSummary[] | null>(
    null
  );

  // 请求序号防并发覆写：丢弃晚到的旧拉取响应
  const loadSeqRef = useRef(0);

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const [mRes, iRes] = await Promise.all([
        api.listMembers(),
        api.listInvites(),
      ]);
      if (seq !== loadSeqRef.current) return;
      setMembers(mRes.items);
      setInvites(iRes.items);
      setHasMemberHistory(Boolean(mRes.hasHistory));
      setHasInviteHistory(Boolean(iRes.hasHistory));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '加载家庭成员失败'
      );
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [api]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  /** 历史记录按需加载：默认不请求；点「历史记录」才拉 includeRemoved/includeHistory */
  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const [mRes, iRes] = await Promise.all([
        api.listMembers(true),
        api.listInvites(true),
      ]);
      setHistoryMembers(mRes.items.filter((m) => m.status === 'removed'));
      setHistoryInvites(
        iRes.items.filter((inv) => !getInviteStatus(inv).active)
      );
    } catch (err) {
      setHistoryError(
        err instanceof ApiClientError
          ? err.userMessage
          : '加载历史记录失败'
      );
    } finally {
      setHistoryLoading(false);
    }
  }, [api]);

  const toggleHistory = () => {
    if (historyOpen) {
      setHistoryOpen(false);
      return;
    }
    setHistoryOpen(true);
    if (historyMembers === null || historyInvites === null) {
      void loadHistory();
    }
  };

  const handleGenerateInvite = async () => {
    if (busy || loading) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const created = await api.createInvite({ expiresHours: 24, maxUses: 1 });
      // 递增序号确保任何未决的初始加载不会回滚覆盖刚创建的邀请码
      loadSeqRef.current += 1;
      setInvites((prev) => [created, ...prev]);
      setActiveInviteModal(created);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '生成邀请码失败'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await api.revokeInvite(inviteId);
      setInvites((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
      if (historyOpen) void loadHistory();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '作废邀请码失败'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!removingMember || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await api.removeMember(removingMember.id, { dataPolicy: removePolicy });
      setRemovingMember(null);
      await loadData();
      if (historyOpen) await loadHistory();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '移除成员失败'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (member: UserSummary) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await api.disableMember(member.id);
      await loadData();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.userMessage : '停用成员失败'
      );
    } finally {
      setBusy(false);
    }
  };

  const copyCode = async (code: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
        setCopiedCode(code);
        setTimeout(() => {
          setCopiedCode((cur) => (cur === code ? null : cur));
        }, 2000);
      } else {
        setErrorMsg('当前浏览器环境不支持自动复制，请长按邀请码手动复制');
      }
    } catch {
      setErrorMsg('自动复制受限，请直接手动选中邀请码复制');
    }
  };

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold">家庭成员与邀请码管理</h3>
          <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
            生成邀请码让家人注册自己的账号和密码；注册后退出可直接登录。停用或移除成员后其全部设备立即下线
          </p>
        </div>
        <button
          type="button"
          onClick={handleGenerateInvite}
          disabled={busy || loading}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-50"
          style={{
            backgroundColor: 'var(--ink-btn)',
            color: 'var(--ink-btn-text)',
          }}
        >
          <UserPlus size={14} />
          <span>生成邀请码</span>
        </button>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {errorMsg}
        </div>
      )}

      {loading ? (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          正在读取家庭成员...
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {members.map((m) => (
            <div
              key={m.id}
              className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl"
              style={{ backgroundColor: 'var(--subtle-bg)' }}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold truncate">
                    {m.displayName}
                  </span>
                  <span
                    className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                    style={{
                      backgroundColor: 'var(--card-bg)',
                      color: 'var(--text-2)',
                    }}
                  >
                    {m.role === 'owner' ? '主人管理员' : '家庭成员'}
                  </span>
                  {m.status && m.status !== 'active' && (
                    <span
                      className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                      style={{
                        backgroundColor: 'var(--red-soft)',
                        color: 'var(--red)',
                      }}
                    >
                      {m.status === 'disabled' ? '已停用' : '已移除'}
                    </span>
                  )}
                </div>
                <p className="text-xs" style={{ color: 'var(--muted)' }}>
                  账号标识：{m.username}
                </p>
              </div>

              {/* 已停用的成员同样允许主人继续执行归档或清空移除 */}
              {m.role === 'family' && m.status !== 'removed' && (
                <div className="flex items-center gap-1.5 shrink-0">
                  {m.status === 'active' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleDisable(m)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs border cursor-pointer disabled:opacity-50"
                      style={{
                        borderColor: 'var(--border)',
                        backgroundColor: 'var(--card-bg)',
                      }}
                    >
                      <UserX size={13} />
                      <span>停用</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setRemovingMember(m);
                      setRemovePolicy('archive');
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-xs cursor-pointer disabled:opacity-50"
                    style={{
                      backgroundColor: 'var(--red-soft)',
                      color: 'var(--red)',
                    }}
                  >
                    <Trash2 size={13} />
                    <span>移除</span>
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {!loading && invites.length === 0 && (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          暂无可用邀请码，点右上角「生成邀请码」创建一个。
        </p>
      )}

      {/* 可用邀请码清单（默认只显示当前有效，支持一键作废） */}
      {invites.length > 0 && (
        <div
          className="pt-2 border-t flex flex-col gap-2"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <span
            className="text-xs font-semibold"
            style={{ color: 'var(--text-2)' }}
          >
            可用邀请码
          </span>
          {invites.slice(0, 8).map((inv) => {
            const st = getInviteStatus(inv);
            return (
              <div
                key={inv.id}
                className="flex items-center justify-between gap-2 text-xs px-3 py-2 rounded-xl"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono font-bold tracking-wider">
                    {inv.code}
                  </span>
                  <span
                    className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                    style={{
                      backgroundColor: st.active
                        ? 'var(--green-soft)'
                        : 'var(--card-bg)',
                      color: st.active ? 'var(--green)' : 'var(--muted)',
                    }}
                  >
                    {st.label}
                  </span>
                </div>
                <span style={{ color: 'var(--muted)' }}>
                  已用 {inv.usedCount}/{inv.maxUses}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setActiveInviteModal(inv)}
                    aria-label="查看二维码"
                    className="p-1.5 rounded-lg cursor-pointer"
                    style={{ backgroundColor: 'var(--card-bg)' }}
                  >
                    <QrCode size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyCode(inv.code)}
                    aria-label="复制邀请码"
                    className="p-1.5 rounded-lg cursor-pointer"
                    style={{ backgroundColor: 'var(--card-bg)' }}
                  >
                    {copiedCode === inv.code ? (
                      <Check size={13} />
                    ) : (
                      <Copy size={13} />
                    )}
                  </button>
                  {st.active && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRevokeInvite(inv.id)}
                      aria-label={`作废邀请码 ${inv.code}`}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] cursor-pointer disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--red-soft)',
                        color: 'var(--red)',
                      }}
                    >
                      <Ban size={12} />
                      <span>作废</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 历史记录：默认不展示、不请求；点底部低调入口才按需加载 */}
      {!historyOpen && (hasMemberHistory || hasInviteHistory) && (
        <button
          type="button"
          onClick={toggleHistory}
          className="self-start text-[11px] underline underline-offset-2 cursor-pointer"
          style={{ color: 'var(--muted)' }}
        >
          历史记录
        </button>
      )}

      {historyOpen && (
        <div
          className="pt-2 border-t flex flex-col gap-2"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="flex items-center justify-between">
            <span
              className="text-xs font-semibold"
              style={{ color: 'var(--text-2)' }}
            >
              历史记录
            </span>
            <button
              type="button"
              onClick={toggleHistory}
              className="text-[11px] underline underline-offset-2 cursor-pointer"
              style={{ color: 'var(--muted)' }}
            >
              收起
            </button>
          </div>

          {historyLoading ? (
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              正在读取历史记录...
            </p>
          ) : historyError ? (
            <div
              role="alert"
              className="rounded-xl px-3 py-2 text-xs"
              style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
            >
              {historyError}
            </div>
          ) : (
            <>
              {historyMembers && historyMembers.length > 0 && (
                <div className="flex flex-col gap-2">
                  <span
                    className="text-[11px] font-semibold"
                    style={{ color: 'var(--muted)' }}
                  >
                    已移除成员
                  </span>
                  {historyMembers.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl"
                      style={{ backgroundColor: 'var(--subtle-bg)' }}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold truncate">
                            {m.displayName}
                          </span>
                          <span
                            className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                            style={{
                              backgroundColor: 'var(--red-soft)',
                              color: 'var(--red)',
                            }}
                          >
                            已移除
                          </span>
                        </div>
                        <p
                          className="text-xs"
                          style={{ color: 'var(--muted)' }}
                        >
                          账号标识：{m.username}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {historyInvites && historyInvites.length > 0 && (
                <div className="flex flex-col gap-2">
                  <span
                    className="text-[11px] font-semibold"
                    style={{ color: 'var(--muted)' }}
                  >
                    失效邀请码
                  </span>
                  {historyInvites.map((inv) => (
                    <div
                      key={inv.id}
                      className="flex items-center justify-between gap-2 text-xs px-3 py-2 rounded-xl"
                      style={{ backgroundColor: 'var(--subtle-bg)' }}
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold tracking-wider">
                          {inv.code}
                        </span>
                        <span
                          className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                          style={{
                            backgroundColor: 'var(--card-bg)',
                            color: 'var(--muted)',
                          }}
                        >
                          {getInviteStatus(inv).label}
                        </span>
                      </div>
                      <span style={{ color: 'var(--muted)' }}>
                        已用 {inv.usedCount}/{inv.maxUses}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {historyMembers?.length === 0 &&
                historyInvites?.length === 0 && (
                  <p className="text-xs" style={{ color: 'var(--muted)' }}>
                    暂无历史记录
                  </p>
                )}
            </>
          )}
        </div>
      )}

      {/* 邀请码与可扫描二维码弹窗 */}
      {activeInviteModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="家庭邀请码"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
        >
          <div
            className="w-full max-w-xs rounded-3xl border p-6 flex flex-col items-center gap-4 text-center"
            style={{
              backgroundColor: 'var(--card-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <h4 className="text-sm font-bold">分享给家人加入 NBot</h4>
            <RealInviteQrSvg value={buildJoinWebUrl(activeInviteModal.code)} />
            <div
              className="w-full py-2.5 px-4 rounded-2xl font-mono text-lg font-bold tracking-widest"
              style={{ backgroundColor: 'var(--subtle-bg)' }}
            >
              {activeInviteModal.code}
            </div>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              手机扫码自动带入邀请码。家人注册时自己设置登录账号和密码，之后可反复登录（可用{' '}
              {activeInviteModal.maxUses} 次）
            </p>
            <button
              type="button"
              onClick={() => setActiveInviteModal(null)}
              className="w-full py-2 rounded-full text-xs font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              完成
            </button>
          </div>
        </div>
      )}

      {/* 移除成员二选一确认弹窗（严格遵循 01 §3.1 归档 vs 永久清空） */}
      {removingMember && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="确认移除家庭成员"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
        >
          <div
            className="w-full max-w-sm rounded-3xl border p-6 flex flex-col gap-4"
            style={{
              backgroundColor: 'var(--card-bg)',
              borderColor: 'var(--border)',
            }}
          >
            <h4 className="text-sm font-bold">
              移除成员「{removingMember.displayName}」
            </h4>
            <p
              className="text-xs leading-relaxed"
              style={{ color: 'var(--text-2)' }}
            >
              确认后该成员已登录的手机与网页端将立刻下线，请选择历史数据处理方式：
            </p>

            <label
              className="flex items-start gap-2.5 p-3 rounded-2xl border cursor-pointer text-xs"
              style={{
                borderColor:
                  removePolicy === 'archive' ? 'var(--text)' : 'var(--border)',
              }}
            >
              <input
                type="radio"
                name="removePolicy"
                checked={removePolicy === 'archive'}
                onChange={() => setRemovePolicy('archive')}
              />
              <div>
                <div className="font-semibold">保留历史记录归档（推荐）</div>
                <div style={{ color: 'var(--muted)' }}>
                  停止访问权限，但保留既有聊天与档案供主人查阅
                </div>
              </div>
            </label>

            <label
              className="flex items-start gap-2.5 p-3 rounded-2xl border cursor-pointer text-xs"
              style={{
                borderColor:
                  removePolicy === 'purge' ? 'var(--red)' : 'var(--border)',
              }}
            >
              <input
                type="radio"
                name="removePolicy"
                checked={removePolicy === 'purge'}
                onChange={() => setRemovePolicy('purge')}
              />
              <div>
                <div className="font-semibold" style={{ color: 'var(--red)' }}>
                  一并永久清空聊天与个人私密记忆
                </div>
                <div style={{ color: 'var(--muted)' }}>
                  彻底删除该成员单聊消息、个人私密记忆与档案，不可恢复
                </div>
              </div>
            </label>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setRemovingMember(null)}
                className="px-4 py-2 rounded-full text-xs border cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleConfirmRemove}
                className="px-4 py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--red)', color: '#FFFFFF' }}
              >
                确认移除并立即下线
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
