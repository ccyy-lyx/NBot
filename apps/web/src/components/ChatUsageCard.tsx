/**
 * 设置 → 聊天用量卡片（M1 S20）。
 * 只展示 Token 与调用次数，不做费用估算；主人看全部，家人只看本人。
 */
import { useEffect, useState } from 'react';
import type {
  ChatUsageListDto,
  ChatUsageStatsDto,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

const RANGE_DAYS = 7;

function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN') : '0';
}

export function ChatUsageCard() {
  const { api, user } = useAuth();
  const [usage, setUsage] = useState<ChatUsageListDto | null>(null);
  const [stats, setStats] = useState<ChatUsageStatsDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const from = new Date(
      Date.now() - RANGE_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();
    setLoading(true);
    setError(null);
    void Promise.all([
      api.getChatUsage({ from, limit: 50 }),
      api.getChatUsageSummary({ from }),
    ])
      .then(([list, summary]) => {
        if (!active) return;
        setUsage(list);
        setStats(summary);
      })
      .catch((err) => {
        if (!active) return;
        setError(
          err instanceof ApiClientError
            ? err.userMessage
            : '用量数据加载失败，请稍后重试'
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api]);

  const summary = usage?.summary;
  const isEmpty = !loading && !error && (summary?.totalCalls ?? 0) === 0;

  return (
    <article
      className="rounded-2xl border p-4 flex flex-col gap-3"
      style={{
        backgroundColor: 'var(--card-bg)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <h3 className="text-sm font-bold">聊天用量</h3>
          <p className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
            最近 {RANGE_DAYS} 天 · 只统计 Token，不做费用估算
            {user?.role !== 'owner' ? ' · 只显示你本人的调用' : ''}
          </p>
        </div>
        <span
          className="text-[11px] px-2.5 py-1 rounded-full"
          style={{
            backgroundColor: 'var(--subtle-bg)',
            color: 'var(--text-2)',
          }}
        >
          {summary ? `${formatNumber(summary.totalCalls)} 次调用` : '统计中'}
        </span>
      </div>

      {loading && (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          正在加载用量…
        </p>
      )}

      {error && (
        <p
          role="alert"
          className="text-xs rounded-xl px-3 py-2"
          style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
        >
          {error}
        </p>
      )}

      {isEmpty && (
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          最近 {RANGE_DAYS} 天暂无用量；发起一次聊天后，这里会按模型/用途汇总。
        </p>
      )}

      {!loading && !error && summary && summary.totalCalls > 0 && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              ['输入 Token', summary.inputTokens],
              ['输出 Token', summary.outputTokens],
              ['缓存读取', summary.cachedInputTokens],
              ['未知调用', summary.unknownCalls],
            ].map(([label, value]) => (
              <div
                key={String(label)}
                className="rounded-xl border px-3 py-2"
                style={{
                  borderColor: 'var(--border-soft)',
                  backgroundColor: 'var(--subtle-bg)',
                }}
              >
                <div className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  {label}
                </div>
                <div className="text-sm font-bold mt-0.5">
                  {formatNumber(Number(value))}
                </div>
              </div>
            ))}
          </div>

          {stats && stats.byModel.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead>
                  <tr style={{ color: 'var(--muted)' }}>
                    <th className="text-left font-medium py-1 pr-2">模型</th>
                    <th className="text-right font-medium py-1 px-2">调用</th>
                    <th className="text-right font-medium py-1 px-2">输入</th>
                    <th className="text-right font-medium py-1 pl-2">输出</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.byModel.map((row) => (
                    <tr
                      key={row.key}
                      style={{ borderTop: '1px solid var(--border-soft)' }}
                    >
                      <td className="py-1.5 pr-2 break-all">{row.key}</td>
                      <td className="text-right py-1.5 px-2">
                        {formatNumber(row.totalCalls)}
                      </td>
                      <td className="text-right py-1.5 px-2">
                        {formatNumber(row.inputTokens)}
                      </td>
                      <td className="text-right py-1.5 pl-2">
                        {formatNumber(row.outputTokens)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {summary.unknownCalls > 0 && (
            <p className="text-[11px]" style={{ color: 'var(--warn-text)' }}>
              其中 {formatNumber(summary.unknownCalls)} 次上游未返回用量，显示为未知而不是 0。
            </p>
          )}
        </>
      )}
    </article>
  );
}
