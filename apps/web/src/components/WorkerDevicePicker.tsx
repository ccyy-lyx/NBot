/**
 * 已配对电脑选择器与主人设备清单（apps/web，事项 74 · M2/S11）
 * 职责：
 * 1. WorkerDevicePicker：普通单聊显式选择读取本机文件的目标电脑；当前选择、切换、取消均清晰可见，
 *    离线/失效只给通俗中文提示并保留显式目标，绝不静默改选其他电脑；
 * 2. WorkerDeviceList：展示本主人全部已配对电脑（含等待确认与已停用墓碑），缩写冲突自动多显示几位，
 *    停用前二次确认目标名称与完整安装编号；列表与确认面板由上层按身份键重建，旧身份状态不残留；
 * 3. 所有操作按钮均由上层门控（仅主人桌面端展示设备管理）；不直接持有任何设备凭证或连接票。
 */
import {
  ChevronDown,
  Laptop,
  RefreshCw,
  ShieldAlert,
  Terminal,
} from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type { WorkerDeviceStatus } from '@nbot/shared';
import {
  buildWorkerInstallIdLabels,
  type ChatWorkerTargetOption,
  type ChatWorkerTargetSelection,
  type ChatWorkerTargetState,
  type InstallIdAbbreviation,
} from '../hooks/useChatWorkerTarget';

type BadgeTone = 'ok' | 'warn' | 'danger' | 'neutral';

const badgeToneStyles: Record<BadgeTone, CSSProperties> = {
  ok: { backgroundColor: 'var(--green-soft)', color: 'var(--green)' },
  warn: { backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' },
  danger: { backgroundColor: 'var(--red-soft)', color: 'var(--red)' },
  neutral: { backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' },
};

function selectedStateMessage(
  state: ChatWorkerTargetState,
  selected: ChatWorkerTargetSelection | null
): string | null {
  if (!selected) return null;
  switch (state) {
    case 'offline':
      return '所选电脑当前离线，读取本机文件会提示先在那台电脑上线；不会改用其他电脑。';
    case 'revoked':
      return '所选电脑的配对已停用，读取请求会被拒绝；请重新选择电脑或取消指定。';
    case 'missing':
      return '所选电脑已不在已配对列表中，读取请求会被拒绝；请重新选择电脑。';
    case 'pending':
      return '所选电脑尚未完成配对确认，读取请求会被拒绝；请先在那台电脑上线确认。';
    case 'not_ready':
      return '所选电脑的连接尚未就绪（等待中枢确认执行许可），请确认上线后再读取。';
    default:
      return null;
  }
}

function optionStatusLabel(option: ChatWorkerTargetOption): {
  text: string;
  tone: BadgeTone;
} {
  if (option.kind === 'cli') {
    return option.online
      ? { text: '在线', tone: 'ok' }
      : { text: '离线', tone: 'neutral' };
  }
  if (!option.online) return { text: '离线', tone: 'neutral' };
  if (option.canDispatch === false) return { text: '待确认', tone: 'warn' };
  return { text: '在线', tone: 'ok' };
}

export interface WorkerDevicePickerProps {
  options: ChatWorkerTargetOption[];
  selected: ChatWorkerTargetSelection | null;
  selectedState: ChatWorkerTargetState;
  loaded: boolean;
  loading: boolean;
  loadError: string | null;
  notice: string | null;
  onOpen: () => void;
  onRefresh: () => void;
  onSelect: (option: ChatWorkerTargetOption) => void;
  onClear: () => void;
}

/** 单聊输入框上方的目标电脑选择器（仅主人挂载；Family / 群聊不渲染）。 */
export function WorkerDevicePicker({
  options,
  selected,
  selectedState,
  loaded,
  loading,
  loadError,
  notice,
  onOpen,
  onRefresh,
  onSelect,
  onClear,
}: WorkerDevicePickerProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event:MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const stateWarning = selectedStateMessage(selectedState, selected);
  const displayText = selected
    ? selected.kind === 'desktop'
      ? `${selected.hostname} · ${selected.shortLabel}`
      : `${selected.hostname} · 命令行`
    : loaded
      ? '未指定（自动）'
      : loading
        ? '正在读取电脑列表…'
        : '选择电脑';
  const fullTitle = selected
    ? selected.kind === 'desktop'
      ? `${selected.hostname} · 完整安装编号 ${selected.installId}`
      : `${selected.hostname} · 命令行节点 ${selected.nodeId}`
    : '选择读取本机文件的目标电脑';

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next) onOpen();
  };

  return (
    <div
      ref={containerRef}
      className="relative w-full max-w-3xl mx-auto flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]"
      data-testid="chat-worker-target-picker"
    >
      <span
        className="inline-flex items-center gap-1 font-semibold"
        style={{ color: 'var(--muted)' }}
      >
        <Laptop size={12} />
        <span>读取本机文件的电脑</span>
      </span>

      <button
        ref={triggerRef}
        type="button"
        aria-label="选择读取本机文件的电脑"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={fullTitle}
        onClick={toggleOpen}
        className="inline-flex items-center gap-1.5 max-w-full px-2.5 py-1 rounded-full border font-semibold cursor-pointer"
        style={{
          backgroundColor: selected ? 'var(--active-row)' : 'var(--subtle-bg)',
          borderColor: selected ? 'var(--ink-btn)' : 'var(--border)',
          color: 'var(--text)',
        }}
      >
        {selected?.kind === 'cli' ? (
          <Terminal size={11} />
        ) : selected?.kind === 'desktop' ? (
          <Laptop size={11} />
        ) : null}
        <span className="truncate max-w-[210px]">{displayText}</span>
        <ChevronDown size={11} />
      </button>

      {selected && (
        <button
          type="button"
          aria-label="取消指定读取电脑"
          onClick={() => {
            onClear();
            setOpen(false);
          }}
          className="px-2 py-0.5 rounded-full border font-semibold cursor-pointer"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            color: 'var(--text-2)',
          }}
        >
          取消指定
        </button>
      )}

      {!selected && loaded && options.length === 0 && (
        <span role="status" style={{ color: 'var(--muted)' }}>
          还没有可读取本机文件的已配对电脑
        </span>
      )}
      {!selected && loaded && options.length > 1 && (
        <span role="status" style={{ color: 'var(--warn-text)' }}>
          检测到多台电脑，读取本机文件前请先选择目标
        </span>
      )}

      {(notice || stateWarning) && (
        <p
          role="alert"
          className="w-full m-0 leading-relaxed"
          style={{
            color: selectedState === 'revoked' || selectedState === 'missing' || selectedState === 'pending'
              ? 'var(--red)'
              : 'var(--warn-text)',
          }}
        >
          {stateWarning ?? notice}
        </p>
      )}

      {open && (
        <div
          id={menuId}
          role="listbox"
          aria-label="选择读取本机文件的电脑"
          className="absolute left-0 top-full mt-1 z-50 w-80 max-w-[88vw] rounded-2xl border p-2 flex flex-col gap-1.5 shadow-lg"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-pill)',
          }}
        >
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="font-semibold" style={{ color: 'var(--text-2)' }}>
              读取本机文件的目标电脑
            </span>
            <button
              type="button"
              disabled={loading}
              onClick={onRefresh}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
                color: 'var(--text-2)',
              }}
            >
              <RefreshCw size={10} />
              <span>{loading ? '刷新中…' : '刷新列表'}</span>
            </button>
          </div>

          <button
            type="button"
            role="option"
            aria-selected={!selected}
            onClick={() => {
              onClear();
              setOpen(false);
            }}
            className="w-full px-2.5 py-2 rounded-xl border text-left cursor-pointer flex flex-col gap-0.5"
            style={{
              backgroundColor: !selected ? 'var(--active-row)' : 'var(--subtle-bg)',
              borderColor: !selected ? 'var(--ink-btn)' : 'var(--border-soft)',
              color: 'var(--text)',
            }}
          >
            <span className="font-semibold">未指定（沿用本聊天已确认的电脑或唯一电脑）</span>
            <span style={{ color: 'var(--muted)' }}>
              不携带目标字段；多台电脑时中枢会提示先选择
            </span>
          </button>

          {loading && !loaded && (
            <div role="status" className="px-1 py-2" style={{ color: 'var(--muted)' }}>
              正在读取已配对电脑…
            </div>
          )}

          {loadError && (
            <div role="alert" className="px-1 py-1 flex flex-col gap-1" style={{ color: 'var(--red)' }}>
              <span>{loadError}</span>
              <button
                type="button"
                onClick={onRefresh}
                className="self-start px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                重试读取电脑列表
              </button>
            </div>
          )}

          {loaded && options.length === 0 && (
            <div className="px-1 py-2" style={{ color: 'var(--muted)' }}>
              还没有可读取本机文件的已配对电脑；请先在桌面端确认本机配对上线。
            </div>
          )}

          {options.map((option) => {
            const active = selected?.key === option.key;
            const status = optionStatusLabel(option);
            return (
              <button
                key={option.key}
                type="button"
                role="option"
                aria-selected={active}
                title={
                  option.kind === 'desktop'
                    ? `${option.hostname} · 完整安装编号 ${option.installId}`
                    : `${option.hostname} · 命令行节点 ${option.nodeId}`
                }
                onClick={() => {
                  onSelect(option);
                  setOpen(false);
                }}
                className="w-full px-2.5 py-2 rounded-xl border text-left cursor-pointer flex items-center justify-between gap-2"
                style={{
                  backgroundColor: active ? 'var(--active-row)' : 'var(--card-bg)',
                  borderColor: active ? 'var(--ink-btn)' : 'var(--border-soft)',
                  color: 'var(--text)',
                }}
              >
                <span className="min-w-0 flex flex-col gap-0.5">
                  <span className="font-semibold truncate">
                    {option.hostname}
                    {option.isLocal && (
                      <span
                        className="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px]"
                        style={{ backgroundColor: 'var(--subtle-bg)', color: 'var(--text-2)' }}
                      >
                        本机
                      </span>
                    )}
                  </span>
                  <span className="truncate" style={{ color: 'var(--muted)' }}>
                    {option.kind === 'desktop' ? option.shortLabel : '命令行连接'}
                  </span>
                </span>
                <span
                  className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                  style={badgeToneStyles[status.tone]}
                >
                  {status.text}
                </span>
              </button>
            );
          })}

          <p className="m-0 px-1 pt-0.5 leading-relaxed" style={{ color: 'var(--muted)' }}>
            选定后本次消息和后续读取都会携带这台电脑作为目标；可随时切换或取消指定。
          </p>
        </div>
      )}
    </div>
  );
}

export interface WorkerDeviceRevokeOutcome {
  status: 'success' | 'conflict' | 'error';
  message: string | null;
}

export interface WorkerDeviceListProps {
  /** null 表示列表尚未读取成功或身份刚切换；绝不沿用旧身份记录。 */
  devices: WorkerDeviceStatus[] | null;
  loading: boolean;
  error: string | null;
  localInstallId: string | null;
  onRefresh: () => void;
  onRevoke: (
    installId: string,
    expectedRevision: number
  ) => Promise<WorkerDeviceRevokeOutcome>;
}

function deviceStatusBadge(device: WorkerDeviceStatus): {
  text: string;
  tone: BadgeTone;
} {
  if (device.phase === 'revoked') return { text: '已停用', tone: 'warn' };
  if (device.phase === 'pending') return { text: '等待确认', tone: 'warn' };
  return device.online
    ? { text: '在线', tone: 'ok' }
    : { text: '离线', tone: 'neutral' };
}

/** 主人浮层内的已配对电脑清单：停用需二次确认，提交始终使用完整 installId 与目标 revision。 */
export function WorkerDeviceList({
  devices,
  loading,
  error,
  localInstallId,
  onRefresh,
  onRevoke,
}: WorkerDeviceListProps) {
  const [confirmTarget, setConfirmTarget] = useState<{
    device: WorkerDeviceStatus;
    abbreviation: InstallIdAbbreviation;
  } | null>(null);
  const [busyInstallId, setBusyInstallId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    tone: 'ok' | 'warn' | 'danger';
    text: string;
  } | null>(null);

  const orderedDevices = devices
    ? [...devices].sort((a, b) => {
        const localKey = localInstallId?.trim().toLowerCase() ?? '';
        const aLocal = a.installId.trim().toLowerCase() === localKey ? 0 : 1;
        const bLocal = b.installId.trim().toLowerCase() === localKey ? 0 : 1;
        return aLocal - bLocal;
      })
    : [];
  const labels = buildWorkerInstallIdLabels(
    orderedDevices.map((device) => device.installId)
  );

  const cancelConfirm = () => {
    if (busyInstallId) return;
    setConfirmTarget(null);
  };

  const handleConfirm = async () => {
    if (!confirmTarget || busyInstallId) return;
    const target = confirmTarget;
    setBusyInstallId(target.device.installId);
    setNotice(null);
    try {
      const outcome = await onRevoke(
        target.device.installId,
        target.device.revision
      );
      setBusyInstallId(null);
      setConfirmTarget(null);
      if (outcome.status === 'success') {
        setNotice({
          tone: 'ok',
          text: `已停用「${target.device.hostname}」；这台电脑的旧凭证已失效，其他电脑仍可继续接单。`,
        });
      } else if (outcome.status === 'conflict') {
        setNotice({
          tone: 'warn',
          text:
            outcome.message ??
            '设备状态已变化，已重新读取已配对电脑列表，请核对后再操作。',
        });
      } else {
        setNotice({
          tone: 'danger',
          text: outcome.message ?? '停用失败，请稍后重试。',
        });
      }
    } catch {
      setBusyInstallId(null);
      setConfirmTarget(null);
      setNotice({ tone: 'danger', text: '停用失败，请稍后重试。' });
    }
  };

  return (
    <div
      className="pt-2 border-t flex flex-col gap-2"
      style={{ borderColor: 'var(--border-soft)' }}
      data-testid="worker-device-list"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">已配对电脑</span>
        <button
          type="button"
          aria-label="刷新已配对电脑列表"
          disabled={loading || busyInstallId !== null}
          onClick={onRefresh}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--border)',
            color: 'var(--text-2)',
          }}
        >
          <RefreshCw size={10} />
          <span>{loading ? '读取中…' : '刷新列表'}</span>
        </button>
      </div>

      {devices === null && loading && (
        <div role="status" style={{ color: 'var(--muted)' }}>
          正在读取已配对电脑…
        </div>
      )}

      {devices === null && !loading && error && (
        <div role="alert" className="flex flex-col gap-1" style={{ color: 'var(--red)' }}>
          <span>{error}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="self-start px-2 py-0.5 rounded-full border text-[10px] font-semibold cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            重试读取
          </button>
        </div>
      )}

      {devices !== null && error && (
        <div role="alert" style={{ color: 'var(--red)' }}>
          {error}
        </div>
      )}

      {devices !== null && orderedDevices.length === 0 && (
        <div style={{ color: 'var(--muted)' }}>
          还没有已配对电脑记录。完成桌面端配对后会显示在这里。
        </div>
      )}

      {orderedDevices.length > 0 && (
        <ul
          aria-label="已配对电脑列表"
          className="m-0 p-0 list-none flex flex-col gap-1.5"
        >
          {orderedDevices.map((device) => {
            const abbreviation =
              labels.get(device.installId.trim().toLowerCase()) ?? {
                shortId: device.installId.slice(-4).toUpperCase(),
                length: 4,
                label: `末 4 位 ${device.installId.slice(-4).toUpperCase()}`,
                phrase: `安装编号末四位 ${device.installId.slice(-4).toUpperCase()}`,
              };
            const badge = deviceStatusBadge(device);
            const isLocal =
              Boolean(localInstallId) &&
              device.installId.trim().toLowerCase() ===
                localInstallId!.trim().toLowerCase();
            const rowBusy = busyInstallId === device.installId;
            return (
              <li
                key={device.installId}
                className="rounded-2xl border px-2.5 py-2 flex flex-col gap-1"
                style={{
                  backgroundColor: 'var(--subtle-bg)',
                  borderColor: 'var(--border-soft)',
                }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex flex-col gap-0.5">
                    <span className="font-semibold truncate" title={device.installId}>
                      {isLocal ? '本机 · ' : ''}
                      {device.hostname}
                    </span>
                    <span
                      className="truncate"
                      style={{ color: 'var(--muted)' }}
                      title={`完整安装编号：${device.installId}`}
                    >
                      {abbreviation.phrase} · 修订 {device.revision}
                    </span>
                  </div>
                  <span
                    className="px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                    style={badgeToneStyles[badge.tone]}
                  >
                    {badge.text}
                  </span>
                </div>

                {device.phase !== 'revoked' && (
                  <div className="flex items-center justify-between gap-2">
                    <span style={{ color: 'var(--muted)' }}>
                      完整编号：{device.installId}
                    </span>
                    <button
                      type="button"
                      aria-label={`停用 ${device.hostname}（${abbreviation.shortId}，完整编号 ${device.installId}）`}
                      disabled={busyInstallId !== null}
                      onClick={() => {
                        setNotice(null);
                        setConfirmTarget({ device, abbreviation });
                      }}
                      className="shrink-0 px-2.5 py-1 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--card-bg)',
                        borderColor: 'var(--border)',
                        color: 'var(--red)',
                      }}
                    >
                      {rowBusy ? '处理中…' : '停用这台电脑'}
                    </button>
                  </div>
                )}

                {device.phase === 'revoked' && (
                  <span style={{ color: 'var(--muted)' }}>
                    这台电脑的凭证已失效，需主人在这台电脑明确重新配对。
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {confirmTarget && (
        <div
          role="alertdialog"
          aria-label="确认停用这台电脑"
          className="rounded-2xl border p-2.5 flex flex-col gap-1.5"
          style={{
            backgroundColor: 'var(--card-bg)',
            borderColor: 'var(--red)',
          }}
        >
          <div className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--red)' }}>
            <ShieldAlert size={13} />
            <span>确认停用「{confirmTarget.device.hostname}」？</span>
          </div>
          <div className="break-all" style={{ color: 'var(--text-2)' }}>
            目标：{confirmTarget.abbreviation.phrase}（{confirmTarget.device.hostname}）
            <br />
            完整安装编号：{confirmTarget.device.installId}
            <br />
            当前修订：{confirmTarget.device.revision}（提交按该版本精确校验）
          </div>
          <p className="m-0 leading-relaxed" style={{ color: 'var(--muted)' }}>
            停用后这台电脑的当前凭证立即失效并停止接单；其他电脑不受影响。
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busyInstallId !== null}
              onClick={cancelConfirm}
              className="px-2.5 py-1 rounded-full border text-[10px] font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
                color: 'var(--text)',
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busyInstallId !== null}
              onClick={() => void handleConfirm()}
              className="px-3 py-1 rounded-full text-[10px] font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--red)',
                color: '#fff',
              }}
            >
              {busyInstallId === confirmTarget.device.installId
                ? '正在停用…'
                : '确认停用'}
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div
          role={notice.tone === 'ok' ? 'status' : 'alert'}
          className="rounded-xl px-2.5 py-1.5 leading-relaxed"
          style={
            notice.tone === 'ok'
              ? { backgroundColor: 'var(--green-soft)', color: 'var(--green)' }
              : notice.tone === 'warn'
                ? { backgroundColor: 'var(--warn-bg)', color: 'var(--warn-text)' }
                : { backgroundColor: 'var(--red-soft)', color: 'var(--red)' }
          }
        >
          {notice.text}
        </div>
      )}
    </div>
  );
}
