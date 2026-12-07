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
import { useCallback, useEffect, useState } from 'react';
import type {
  BackupConfigDto,
  BackupRunDto,
  BackupTargetType,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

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
  const { api } = useAuth();
  const [config, setConfig] = useState<BackupConfigDto | null>(null);
  const [runs, setRuns] = useState<BackupRunDto[]>([]);
  const [lastFailedRun, setLastFailedRun] = useState<BackupRunDto | null>(null);
  const [loading, setLoading] = useState(true);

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

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [cfgRes, runsRes] = await Promise.all([
        api.getBackupConfig(),
        api.listBackupRuns(),
      ]);
      if (cfgRes && typeof cfgRes.targetType === 'string') {
        setConfig(cfgRes);
        setTargetType(cfgRes.targetType);
        setBucket(cfgRes.bucket || '');
        setRegion(cfgRes.region || 'auto');
        setPrefix(cfgRes.prefix || 'nbot-backups');
        setCronExpr(cfgRes.cronExpr || '0 3 * * *');
        setRetentionDays(cfgRes.retentionDays || 14);
        setEnabled(Boolean(cfgRes.enabled));
      }
      if (runsRes && Array.isArray(runsRes.items)) {
        setRuns(runsRes.items);
        setLastFailedRun(runsRes.lastFailedRun ?? null);
      }
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '读取异地备份配置失败，请点击「刷新状态」重试'
      );
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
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
    setRunningBackup(true);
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
    if (!restoreTargetKey || !restoreChecked) return;
    setRestoring(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      await api.restoreBackup({
        objectKey: restoreTargetKey,
        confirmed: true,
      });
      setNotice(`已校验解密并成功恢复备份：${restoreTargetKey}`);
      setRestoreTargetKey(null);
      setRestoreChecked(false);
      await refresh();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError
          ? err.userMessage
          : '恢复备份失败，当前数据完好未动'
      );
      await refresh();
    } finally {
      setRestoring(false);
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
              {loading ? '正在读取记录...' : '暂无成功记录'}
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
      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {errorMsg}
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
              disabled={saving}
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
                      onClick={() => {
                        setRestoreTargetKey(run.objectKey);
                        setRestoreChecked(false);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border font-semibold cursor-pointer shrink-0"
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
