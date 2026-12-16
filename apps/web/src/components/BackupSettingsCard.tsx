/**
 * 异地加密备份与换机一键恢复设置白卡片（apps/web，M6 S12，仅主人挂载）
 * 职责：配置 R2/S3/WebDAV 异地加密存储（密钥加密存库、编辑留空保原密文）、触发立即加密备份、
 * 展示近期备份时间/大小/SHA-256 摘要，以及带二次确认的校验恢复流程。
 */
import {
  AlertTriangle,
  CloudUpload,
  HardDriveDownload,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BackupConfigDto,
  BackupRunDto,
  BackupTargetType,
  RestoreRequestState,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';
import {
  listPendingRestoreRequests,
  removePendingRestoreRequest,
  restoreRequestScope,
  savePendingRestoreRequest,
  type PendingRestoreRequest,
} from '../lib/backupRestoreRequests';

export interface BackupSettingsCardProps {
  /** 手动加密备份成功时通知父层消除顶部备份失败告警条 */
  onBackupSucceeded?: () => void;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BackupSettingsCard({
  onBackupSucceeded,
}: BackupSettingsCardProps) {
  const { api, user, accessToken } = useAuth();
  const scope = user?.role === 'owner' ? restoreRequestScope(user.id) : null;
  const identityRef = useRef(scope);
  const epochRef = useRef(0);
  if (identityRef.current !== scope) {
    identityRef.current = scope;
    epochRef.current += 1;
  }
  const capabilityRef = useRef<'unknown' | 'legacy' | 'current'>('unknown');
  const querySequenceRef = useRef(new Map<string, number>());
  const boundRequestsRef = useRef(new Set<string>());
  const refreshSequenceRef = useRef(0);
  const restoreFeedbackSequenceRef = useRef(0);
  const restoringRef = useRef<object | null>(null);
  const mountedRef = useRef(false);
  const [config, setConfig] = useState<BackupConfigDto | null>(null);
  const [runs, setRuns] = useState<BackupRunDto[]>([]);
  const [lastFailedRun, setLastFailedRun] = useState<BackupRunDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [runsError, setRunsError] = useState(false);

  const [targetType, setTargetType] = useState<BackupTargetType>('s3_r2');
  const [endpoint, setEndpoint] = useState('');
  const [bucket, setBucket] = useState('');
  const [region, setRegion] = useState('auto');
  const [prefix, setPrefix] = useState('nbot-backups');
  const [accessKey, setAccessKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [cronExpr, setCronExpr] = useState('0 3 * * *');
  const [retentionDays, setRetentionDays] = useState(14);
  const [enabled, setEnabled] = useState(false);

  const [saving, setSaving] = useState(false);
  const [runningBackup, setRunningBackup] = useState(false);
  const [restoreTargetKey, setRestoreTargetKey] = useState<string | null>(null);
  const [restoreChecked, setRestoreChecked] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [capability, setCapability] = useState<'unknown' | 'legacy' | 'current'>('unknown');
  const [pending, setPending] = useState<PendingRestoreRequest[]>([]);
  const [storageError, setStorageError] = useState(false);
  const [restoreStates, setRestoreStates] = useState<Record<string, RestoreRequestState | 'unknown'>>({});
  const [restoreOutcome, setRestoreOutcome] = useState<{
    requestId: string;
    kind: 'success' | 'failure';
    text: string;
  } | null>(null);
  const [cleanupWarnings, setCleanupWarnings] = useState<Record<string, boolean>>({});

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const stillCurrent = useCallback((epoch: number) =>
    Boolean(scope && identityRef.current === scope && epochRef.current === epoch &&
      user?.role === 'owner' && restoreRequestScope(user.id) === scope), [scope, user?.id, user?.role]);

  const queryPending = useCallback(async (entry: PendingRestoreRequest) => {
    const epoch = epochRef.current;
    if (!scope || !stillCurrent(epoch) || capabilityRef.current !== 'current') return;
    const seq = (querySequenceRef.current.get(entry.requestId) ?? 0) + 1;
    querySequenceRef.current.set(entry.requestId, seq);
    const feedbackSeq = ++restoreFeedbackSequenceRef.current;
    setRestoreOutcome((previous) => previous?.requestId === entry.requestId ? null : previous);
    setRestoreStates((previous) => ({
      ...previous,
      [entry.requestId]: previous[entry.requestId] === 'confirmed_success' || previous[entry.requestId] === 'confirmed_not_committed'
        ? 'unknown' : previous[entry.requestId] ?? 'unknown',
    }));
    const isCurrentQuery = () => stillCurrent(epoch) && capabilityRef.current === 'current' &&
      querySequenceRef.current.get(entry.requestId) === seq;
    try {
      const result = await api.getRestoreRequestStatus(entry.requestId, accessToken);
      if (!isCurrentQuery()) return;
      // 迟到回复和不同请求身份不能改变当前请求的结果。
      const request = result?.request;
      if (!request || request.requestId !== entry.requestId ||
          !['accepted_running', 'confirmed_success', 'confirmed_not_committed', 'pending_verification'].includes(request.state)) {
        throw new Error('invalid restore status');
      }
      if (!listPendingRestoreRequests(scope).some((item) =>
        item.requestId === entry.requestId && item.objectKey === entry.objectKey)) return;
      boundRequestsRef.current.add(entry.requestId);
      setRestoreStates((previous) => ({ ...previous, [entry.requestId]: request.state }));
      if (request.state === 'confirmed_success' || request.state === 'confirmed_not_committed') {
        // 只有该凭证的精确查询可以证明终态；错误详情只接受服务端固定字典值。
        const detail = request.run?.errorDetail;
        const success = request.state === 'confirmed_success';
        const text = success ? '本次恢复已完成'
          : detail === '备份校验未通过，已拒绝恢复，当前数据未改动' ? '备份校验未通过，已拒绝恢复，当前数据未改动'
            : detail === '恢复未完成，原有记录保留' ? '恢复未完成，原有记录保留'
              : '本次恢复未完成，请检查备份后重试';
        if (restoreFeedbackSequenceRef.current === feedbackSeq) {
          setNotice(null);
          setRestoreOutcome({ requestId: entry.requestId, kind: success ? 'success' : 'failure', text });
        }
        try {
          removePendingRestoreRequest(scope, entry);
          setPending((previous) => previous.filter((item) => item.requestId !== entry.requestId));
          setCleanupWarnings((previous) => ({ ...previous, [entry.requestId]: false }));
        } catch {
          setStorageError(true);
          setCleanupWarnings((previous) => ({ ...previous, [entry.requestId]: true }));
        }
        // 近期记录只作展示，不参与本次归属判断。
        const listSeq = refreshSequenceRef.current;
        void api.listBackupRuns().then((runsRes) => {
          if (stillCurrent(epoch) && refreshSequenceRef.current === listSeq && Array.isArray(runsRes.items)) {
            setRuns(runsRes.items);
            setLastFailedRun(runsRes.lastFailedRun ?? null);
          }
        }).catch(() => undefined);
      }
    } catch (err) {
      if (!isCurrentQuery()) return;
      if (err instanceof ApiClientError && (err.status === 401 || err.status === 403)) {
        capabilityRef.current = 'unknown';
        setCapability('unknown');
        setErrorMsg(err.status === 401 ? '登录状态已失效，请重新登录后查询恢复结果' : '当前账号无权查询恢复结果');
      }
      setRestoreStates((previous) => ({
        ...previous,
        [entry.requestId]: previous[entry.requestId] === 'pending_verification' ? 'pending_verification' : 'unknown',
      }));
    }
  }, [accessToken, api, scope, stillCurrent]);

  const refresh = useCallback(async () => {
    const epoch = epochRef.current;
    if (!scope || !stillCurrent(epoch)) return;
    const seq = ++refreshSequenceRef.current;
    const isCurrentRefresh = () => stillCurrent(epoch) && refreshSequenceRef.current === seq;
    setLoading(true);
    setErrorMsg(null);
    // 配置和记录独立读取，维护期间配置失败不会挡住精确查询。
    void api.getBackupConfig().then((cfgRes) => {
      if (!isCurrentRefresh() || !cfgRes || typeof cfgRes.targetType !== 'string') return;
      setConfig(cfgRes);
      setTargetType(cfgRes.targetType);
      setBucket(cfgRes.bucket || '');
      setRegion(cfgRes.region || 'auto');
      setPrefix(cfgRes.prefix || 'nbot-backups');
      setCronExpr(cfgRes.cronExpr || '0 3 * * *');
      setRetentionDays(cfgRes.retentionDays || 14);
      setEnabled(Boolean(cfgRes.enabled));
    }).catch(() => {
      if (isCurrentRefresh()) setErrorMsg((previous) => previous ?? '读取备份配置失败，可刷新状态重试');
    });
    try {
      const entries = listPendingRestoreRequests(scope);
      setPending(entries);
      if (entries.length) {
        setRestoreOutcome((previous) => previous && entries.some((entry) => entry.requestId !== previous.requestId) ? null : previous);
      }
      setStorageError(false);
      const runsRes = await api.listBackupRuns();
      if (!isCurrentRefresh()) return;
      if (!runsRes || !Array.isArray(runsRes.items)) throw new Error('invalid backup list');
      setRuns(runsRes.items);
      setLastFailedRun(runsRes.lastFailedRun ?? null);
      setRunsError(false);
      const version = runsRes.restoreRequestVersion === 1
        ? 'current'
        : !Object.hasOwn(runsRes, 'restoreRequestVersion') ? 'legacy' : 'unknown';
      capabilityRef.current = version;
      setCapability(version);
      if (version === 'current') {
        // 重新读本设备记录，避免列表请求期间的新增或删除被旧快照覆盖。
        const latest = listPendingRestoreRequests(scope);
        setPending(latest);
        for (const entry of latest) void queryPending(entry);
      }
    } catch {
      if (!isCurrentRefresh()) return;
      capabilityRef.current = 'unknown';
      setCapability('unknown');
      setRunsError(true);
      try {
        setPending(listPendingRestoreRequests(scope));
      } catch {
        setStorageError(true);
      }
      setErrorMsg('读取备份记录或待查凭证失败，请刷新状态重试');
    } finally {
      if (isCurrentRefresh()) setLoading(false);
    }
  }, [api, queryPending, scope, stillCurrent]);

  useEffect(() => {
    restoreFeedbackSequenceRef.current += 1;
    capabilityRef.current = 'unknown';
    setCapability('unknown');
    setPending([]);
    setRestoreStates({});
    setRestoreOutcome(null);
    setCleanupWarnings({});
    setRuns([]);
    setLastFailedRun(null);
    setRunsError(false);
    setConfig(null);
    setTargetType('s3_r2');
    setEndpoint('');
    setBucket('');
    setRegion('auto');
    setPrefix('nbot-backups');
    setAccessKey('');
    setSecretKey('');
    setUsername('');
    setPassword('');
    setCronExpr('0 3 * * *');
    setRetentionDays(14);
    setEnabled(false);
    setNotice(null);
    setErrorMsg(null);
    setRestoreTargetKey(null);
    setRestoreChecked(false);
    setRestoring(false);
    restoringRef.current = null;
    boundRequestsRef.current.clear();
  }, [scope]);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    const onOnline = () => { void refresh(); };
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    const onStorage = () => { void refresh(); };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('storage', onStorage);
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('storage', onStorage);
    };
  }, [refresh]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config) return;
    restoreFeedbackSequenceRef.current += 1;
    setSaving(true);
    setRestoreOutcome(null);
    setNotice(null);
    setErrorMsg(null);
    try {
      const saved = await api.saveBackupConfig({
        targetType,
        endpoint: endpoint.trim(),
        bucket: bucket.trim(),
        region: region.trim() || 'auto',
        prefix: prefix.trim() || 'nbot-backups',
        accessKey: accessKey.trim() || undefined,
        secretKey: secretKey.trim() || undefined,
        username: username.trim() || undefined,
        password: password.trim() || undefined,
        cronExpr: cronExpr.trim() || '0 3 * * *',
        retentionDays,
        enabled,
      });
      setConfig(saved);
      setAccessKey('');
      setSecretKey('');
      setUsername('');
      setPassword('');
      setNotice('已加密保存异地备份配置（敏感凭据不回显明文）');
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '保存备份配置失败，请检查地址与必填项'
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRunBackupNow = async () => {
    restoreFeedbackSequenceRef.current += 1;
    setRunningBackup(true);
    setRestoreOutcome(null);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await api.runBackupNow();
      setNotice(
        `加密备份已完成（${formatBytes(res.run.sizeBytes)}，SHA-256: ${res.run.sha256Hex?.slice(0, 12) ?? '—'}）`
      );
      onBackupSucceeded?.();
      await refresh();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '立即加密备份失败，请检查异地存储连通性'
      );
      await refresh();
    } finally {
      setRunningBackup(false);
    }
  };

  const handleConfirmRestore = async () => {
    const epoch = epochRef.current;
    if (!scope || !stillCurrent(epoch) || !restoreTargetKey || !restoreChecked ||
        restoringRef.current || capabilityRef.current === 'unknown') return;
    restoreFeedbackSequenceRef.current += 1;
    const attempt = {};
    restoringRef.current = attempt;
    setRestoring(true);
    setRestoreOutcome(null);
    setNotice(null);
    setErrorMsg(null);
    try {
      if (listPendingRestoreRequests(scope).length) {
        setErrorMsg('本设备还有待查恢复，请先查询原请求');
        return;
      }
      if (capabilityRef.current === 'legacy') {
        await api.restoreBackup({ objectKey: restoreTargetKey, confirmed: true }, accessToken);
        if (stillCurrent(epoch)) {
          setNotice('已校验解密并成功恢复备份');
          setRestoreTargetKey(null);
          setRestoreChecked(false);
          void refresh();
        }
        return;
      }
      let entry: PendingRestoreRequest;
      try {
        entry = savePendingRestoreRequest(scope, restoreTargetKey);
      } catch {
        setStorageError(true);
        setErrorMsg('无法保存本次恢复凭证，请检查设备存储后重试');
        return;
      }
      setPending((previous) => [...previous.filter((item) => item.requestId !== entry.requestId), entry]);
      setRestoreStates((previous) => ({ ...previous, [entry.requestId]: 'unknown' }));
      setRestoreTargetKey(null);
      setRestoreChecked(false);
      try {
        await api.restoreBackup({ objectKey: entry.objectKey, confirmed: true, requestId: entry.requestId }, accessToken);
      } catch (err) {
        if (!stillCurrent(epoch)) return;
        const rejected = err instanceof ApiClientError && (
          (err.status === 409 && err.code === 'CONFLICT' && !boundRequestsRef.current.has(entry.requestId)) ||
          (err.status === 400 && err.code === 'VALIDATION_ERROR') ||
          (err.status === 401 && (err.code === 'UNAUTHORIZED' || err.code === 'AUTH_REVOKED')) ||
          err.status === 403
        );
        if (rejected) {
          try {
            removePendingRestoreRequest(scope, entry);
            setPending((previous) => previous.filter((item) => item.requestId !== entry.requestId));
          } catch {
            setStorageError(true);
          }
          setErrorMsg(err.status === 409
            ? '另一设备已有恢复任务正在进行，本次未开始'
            : err.status === 401 ? '登录状态已失效，本次恢复未开始'
              : err.status === 403 ? '当前账号无权恢复，本次未开始' : '恢复请求校验未通过，本次未开始');
          return;
        }
      }
      if (stillCurrent(epoch)) await queryPending(entry);
    } catch {
      if (stillCurrent(epoch)) setErrorMsg(capabilityRef.current === 'legacy'
        ? '旧版服务端的恢复结果暂时未知，请查看近期记录；系统不会自动重试'
        : '无法读取本设备待查凭证，未发起新的恢复');
    } finally {
      if (restoringRef.current === attempt) {
        restoringRef.current = null;
        // 同一账号令牌续期会作废旧响应，但仍需释放该请求的界面忙碌态。
        if (mountedRef.current && scope === identityRef.current) setRestoring(false);
      }
    }
  };

  const latestSuccess = runs.find(
    (r) => r.status === 'success' && r.triggerType !== 'restore'
  );

  return (
    <section
      className="rounded-3xl border p-5 flex flex-col gap-4"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <h3 className="text-sm font-bold flex items-center gap-1.5">
            <ShieldCheck size={15} />
            <span>每日加密异地备份与换机恢复（仅主人可见）</span>
          </h3>
          <p className="text-xs mt-1" style={{ color: 'var(--muted)' }}>
            所有数据均先经 AES-256-GCM 端到端加密并计算 SHA-256 后上传，绝不向第三方云存储发送明文。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleRunBackupNow()}
          disabled={runningBackup || !config?.configured}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-50"
          style={{
            backgroundColor: 'var(--ink-btn)',
            color: 'var(--ink-btn-text)',
          }}
        >
          <CloudUpload size={13} />
          <span>{runningBackup ? '正在加密上传...' : '立即加密备份'}</span>
        </button>
      </div>

      {/* 最近备份失败告警（仅主人端可见） */}
      {lastFailedRun && (
        <div
          role="alert"
          className="rounded-2xl px-3.5 py-2.5 text-xs flex items-start gap-2"
          style={{
            backgroundColor: 'var(--red-soft)',
            color: 'var(--red)',
          }}
        >
          <AlertTriangle size={15} className="shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold">
              最近一次加密备份失败（{new Date(lastFailedRun.startedAt).toLocaleString('zh-CN')}）
            </div>
            <div className="mt-0.5 opacity-90">
              {lastFailedRun.errorDetail || '上传超时或存储拒绝访问，本地数据完好无损'}
            </div>
          </div>
        </div>
      )}

      {/* 最近一次成功备份摘要 */}
      <div
        className="rounded-2xl px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2"
        style={{ backgroundColor: 'var(--subtle-bg)' }}
      >
        <div>
          <span className="font-semibold">最近成功备份：</span>
          {latestSuccess ? (
            <span>
              {new Date(latestSuccess.startedAt).toLocaleString('zh-CN')} ·{' '}
              {formatBytes(latestSuccess.sizeBytes)} · SHA-256:{' '}
              <code>{latestSuccess.sha256Hex?.slice(0, 12) ?? '—'}</code>
            </span>
          ) : (
            <span style={{ color: 'var(--muted)' }}>
              {loading ? '正在读取记录...' : runsError ? '备份记录暂不可用，请刷新状态' : '暂无成功记录'}
            </span>
          )}
        </div>
        {config?.configured && (
          <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
            当前目标：{config.endpointMask}（
            {config.enabled ? `定时 ${config.cronExpr}` : '仅手动'}）
          </span>
        )}
      </div>

      {notice && (
        <div
          className="rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: 'var(--green-soft)',
            color: 'var(--green)',
          }}
        >
          {notice}
        </div>
      )}
      {restoreOutcome && (
        <div
          role={restoreOutcome.kind === 'success' ? 'status' : 'alert'}
          className="rounded-xl px-3 py-2 text-xs"
          style={{
            backgroundColor: restoreOutcome.kind === 'success' ? 'var(--green-soft)' : 'var(--red-soft)',
            color: restoreOutcome.kind === 'success' ? 'var(--green)' : 'var(--red)',
          }}
        >
          {restoreOutcome.text}
        </div>
      )}
      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {errorMsg}
        </div>
      )}

      {pending.map((entry) => {
        const state = capability === 'current' ? (restoreStates[entry.requestId] ?? 'unknown') : 'unknown';
        const text = state === 'accepted_running' ? '本次恢复正在进行'
          : state === 'pending_verification' ? '正在确认恢复结果'
            : state === 'confirmed_success' || state === 'confirmed_not_committed' ? '恢复结果已确认，待查凭证仍保留'
                : '恢复结果暂时未知，请稍后重查；系统不会自动重发恢复';
        return (
          <div key={entry.requestId} role="status"
            className="rounded-xl px-3 py-2.5 text-xs flex items-center justify-between gap-3 flex-wrap"
            style={{ backgroundColor: 'var(--orange-soft)', color: 'var(--text)' }}>
            <div>
              <div className="font-semibold">{text}</div>
              {cleanupWarnings[entry.requestId] && <div role="alert" className="mt-1">无法清理本设备的待查凭证，请检查设备存储后重查</div>}
              {capability === 'legacy' && <div className="mt-1">当前服务端暂不支持精确查询，升级后可继续重查。</div>}
            </div>
            <button type="button" onClick={() => {
              if (capabilityRef.current === 'current') void queryPending(entry);
              else void refresh();
            }} className="px-3 py-1.5 rounded-full border font-semibold cursor-pointer"
            style={{ borderColor: 'var(--border)' }}>重查结果</button>
          </div>
        );
      })}
      {capability === 'legacy' && pending.length === 0 && (
        <div className="text-xs" style={{ color: 'var(--muted)' }}>
          当前服务端使用旧版恢复方式，断线后无法按本次请求精确查询。
        </div>
      )}

      {/* 配置表单 */}
      <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <label className="flex flex-col gap-1">
            <span className="font-semibold">异地存储类型</span>
            <select
              aria-label="异地存储类型"
              value={targetType}
              onChange={(e) => setTargetType(e.target.value as BackupTargetType)}
              className="rounded-xl border px-3 py-2"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            >
              <option value="s3_r2">Cloudflare R2 / 兼容 S3</option>
              <option value="webdav">WebDAV（坚果云 / Nextcloud / NAS）</option>
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-semibold">
              存储服务地址（Endpoint）
              {config?.configured ? '（留空保持原地址）' : ''}
            </span>
            <input
              type="url"
              required={!config?.configured}
              aria-label="存储服务地址"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={
                config?.configured
                  ? `留空保持原地址（${config.endpointMask}）`
                  : targetType === 's3_r2'
                    ? 'https://<account>.r2.cloudflarestorage.com'
                    : 'https://dav.example.com/nbot'
              }
              className="rounded-xl border px-3 py-2"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            />
          </label>

          {targetType === 's3_r2' ? (
            <>
              <label className="flex flex-col gap-1">
                <span className="font-semibold">存储桶名称（Bucket）</span>
                <input
                  type="text"
                  required
                  aria-label="存储桶名称"
                  value={bucket}
                  onChange={(e) => setBucket(e.target.value)}
                  placeholder="nbot-private-backups"
                  className="rounded-xl border px-3 py-2"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                  }}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-semibold">区域（Region）</span>
                <input
                  type="text"
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                  placeholder="auto"
                  className="rounded-xl border px-3 py-2"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                  }}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-semibold">
                  Access Key{config?.hasCredentials ? '（留空保持原密文）' : ''}
                </span>
                <input
                  type="password"
                  value={accessKey}
                  onChange={(e) => setAccessKey(e.target.value)}
                  placeholder={config?.hasCredentials ? '已加密存储，留空不变' : '填写 Access Key'}
                  className="rounded-xl border px-3 py-2"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                  }}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-semibold">
                  Secret Key{config?.hasCredentials ? '（留空保持原密文）' : ''}
                </span>
                <input
                  type="password"
                  value={secretKey}
                  onChange={(e) => setSecretKey(e.target.value)}
                  placeholder={config?.hasCredentials ? '已加密存储，留空不变' : '填写 Secret Key'}
                  className="rounded-xl border px-3 py-2"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                  }}
                />
              </label>
            </>
          ) : (
            <>
              <label className="flex flex-col gap-1">
                <span className="font-semibold">
                  WebDAV 账号{config?.hasCredentials ? '（留空保持原密文）' : ''}
                </span>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={config?.hasCredentials ? '已加密存储，留空不变' : '填写账号'}
                  className="rounded-xl border px-3 py-2"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                  }}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-semibold">
                  WebDAV 应用密码{config?.hasCredentials ? '（留空保持原密文）' : ''}
                </span>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={config?.hasCredentials ? '已加密存储，留空不变' : '填写应用密码'}
                  className="rounded-xl border px-3 py-2"
                  style={{
                    backgroundColor: 'var(--canvas-bg)',
                    borderColor: 'var(--border)',
                  }}
                />
              </label>
            </>
          )}

          <label className="flex flex-col gap-1">
            <span className="font-semibold">定时计划（默认每日 03:00）</span>
            <input
              type="text"
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
              placeholder="0 3 * * *"
              className="rounded-xl border px-3 py-2"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-semibold">保留天数（1~365）</span>
            <input
              type="number"
              min={1}
              max={365}
              value={retentionDays}
              onChange={(e) =>
                setRetentionDays(
                  Math.max(1, Math.min(365, Number(e.target.value) || 14))
                )
              }
              className="rounded-xl border px-3 py-2"
              style={{
                backgroundColor: 'var(--canvas-bg)',
                borderColor: 'var(--border)',
              }}
            />
          </label>
        </div>

        <div className="flex items-center justify-between flex-wrap gap-2 pt-1">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>开启每日定时自动加密备份</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full border font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              <RefreshCw size={12} />
              <span>刷新状态</span>
            </button>
            <button
              type="submit"
              disabled={saving || !config}
              className="px-4 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              {saving ? '保存中...' : '保存备份配置'}
            </button>
          </div>
        </div>
      </form>

      {/* 近期备份列表与带二次确认的「从备份恢复」 */}
      {runs.length > 0 && (
        <div
          className="pt-3 border-t flex flex-col gap-2 text-xs"
          style={{ borderColor: 'var(--border-soft)' }}
        >
          <div className="font-semibold">近期备份与恢复记录</div>
          <div className="flex flex-col gap-1.5">
            {runs.slice(0, 6).map((run) => (
              <div
                key={run.id}
                className="flex items-center justify-between gap-2 flex-wrap rounded-2xl px-3 py-2"
                style={{ backgroundColor: 'var(--subtle-bg)' }}
              >
                <div className="min-w-0 flex flex-col gap-0.5">
                  <div className="font-semibold truncate">
                    {run.triggerType === 'restore'
                      ? '恢复演练'
                      : run.triggerType === 'scheduled'
                        ? '定时加密备份'
                        : '手动加密备份'}
                    {' · '}
                    <span
                      style={{
                        color:
                          run.status === 'success'
                            ? 'var(--green)'
                            : run.status === 'failed'
                              ? 'var(--red)'
                              : 'var(--orange)',
                      }}
                    >
                      {run.status === 'success'
                        ? '成功'
                        : run.status === 'failed'
                          ? '失败'
                          : '进行中'}
                    </span>
                  </div>
                  <div className="text-[11px] truncate" style={{ color: 'var(--muted)' }}>
                    {new Date(run.startedAt).toLocaleString('zh-CN')}
                    {run.sizeBytes !== null ? ` · ${formatBytes(run.sizeBytes)}` : ''}
                    {run.objectKey ? ` · ${run.objectKey}` : ''}
                    {run.errorDetail ? ` · ${run.errorDetail}` : ''}
                  </div>
                </div>

                {run.status === 'success' &&
                  run.triggerType !== 'restore' &&
                  run.objectKey && (
                    <button
                      type="button"
                      disabled={restoring || pending.length > 0 || storageError || capability === 'unknown'}
                      onClick={() => {
                        setRestoreTargetKey(run.objectKey);
                        setRestoreChecked(false);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border font-semibold cursor-pointer shrink-0 disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--card-bg)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <HardDriveDownload size={12} />
                      <span>从备份恢复</span>
                    </button>
                  )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 二次确认恢复面板 */}
      {restoreTargetKey && (
        <div
          role="dialog"
          aria-label="确认从加密备份恢复"
          className="rounded-2xl border p-3.5 flex flex-col gap-2.5 text-xs"
          style={{
            backgroundColor: 'var(--orange-soft)',
            borderColor: 'var(--orange)',
          }}
        >
          <div className="font-bold">确认从远端加密备份恢复</div>
          <p className="leading-relaxed">
            待恢复文件：<code className="break-all">{restoreTargetKey}</code>。系统会先在内存中验证 SHA-256 与 AES-256-GCM 密文完整性（若被篡改立即中止，原数据完好未动），校验通过后才会覆盖当前业务库。
          </p>
          <label className="inline-flex items-center gap-2 cursor-pointer font-semibold">
            <input
              type="checkbox"
              checked={restoreChecked}
              onChange={(e) => setRestoreChecked(e.target.checked)}
            />
            <span>我已知晓校验通过后将覆盖当前数据，确认执行恢复</span>
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setRestoreTargetKey(null);
                setRestoreChecked(false);
              }}
              className="px-3 py-1.5 rounded-full border font-semibold cursor-pointer"
              style={{
                backgroundColor: 'var(--card-bg)',
                borderColor: 'var(--border)',
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={!restoreChecked || restoring}
              onClick={() => void handleConfirmRestore()}
              className="px-3.5 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--ink-btn)',
                color: 'var(--ink-btn-text)',
              }}
            >
              {restoring ? '正在校验解密恢复...' : '确认校验并恢复'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
