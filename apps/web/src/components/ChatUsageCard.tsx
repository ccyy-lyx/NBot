/**
 * 设置 → 聊天用量卡片（M1 S20 + B1-2 费用估算）。
 * 主人可看费用并维护单价；家人只看本人 Token，不返回任何费用字段。
 */
import { useCallback, useEffect, useState } from 'react';
import type {
  ChatModelPriceDto,
  ChatUsageListDto,
  ChatUsageStatsDto,
} from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { ApiClientError } from '../lib/api';

const RANGE_DAYS = 7;

function formatNumber(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN') : '0';
}

function formatCost(amount: number, currency: string): string {
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : '';
  const text = Number.isFinite(amount)
    ? amount.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
    : '0';
  return `${symbol}${text}`;
}

export function ChatUsageCard() {
  const { api, user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [usage, setUsage] = useState<ChatUsageListDto | null>(null);
  const [stats, setStats] = useState<ChatUsageStatsDto | null>(null);
  const [prices, setPrices] = useState<ChatModelPriceDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [priceError, setPriceError] = useState<string | null>(null);
  const [savingPrice, setSavingPrice] = useState(false);
  const [priceModel, setPriceModel] = useState('');
  const [priceCurrency, setPriceCurrency] = useState<'CNY' | 'USD'>('CNY');
  const [priceInput, setPriceInput] = useState('');
  const [priceOutput, setPriceOutput] = useState('');

  const load = useCallback(async () => {
    const from = new Date(
      Date.now() - RANGE_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();
    setLoading(true);
    setError(null);
    try {
      const [list, summary, priceList] = await Promise.all([
        api.getChatUsage({ from, limit: 50 }),
        api.getChatUsageSummary({ from }),
        isOwner ? api.listChatModelPrices() : Promise.resolve({ items: [] }),
      ]);
      setUsage(list);
      setStats(summary);
      setPrices(priceList.items);
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.userMessage
          : '用量数据加载失败，请稍后重试'
      );
    } finally {
      setLoading(false);
    }
  }, [api, isOwner]);

  useEffect(() => {
    void load();
  }, [load]);

  const savePrice = async () => {
    setPriceError(null);
    const model = priceModel.trim();
    const input = Number(priceInput);
    const output = Number(priceOutput);
    if (!model) {
      setPriceError('请填写模型名');
      return;
    }
    if (
      !Number.isFinite(input) ||
      input < 0 ||
      !Number.isFinite(output) ||
      output < 0
    ) {
      setPriceError('输入/输出单价必须是非负数字');
      return;
    }
    setSavingPrice(true);
    try {
      await api.saveChatModelPrice({
        model,
        currency: priceCurrency,
        inputPerMillion: input,
        outputPerMillion: output,
      });
      setPriceModel('');
      setPriceInput('');
      setPriceOutput('');
      await load();
    } catch (err) {
      setPriceError(
        err instanceof ApiClientError ? err.userMessage : '保存单价失败'
      );
    } finally {
      setSavingPrice(false);
    }
  };

  const removePrice = async (id: string) => {
    setPriceError(null);
    try {
      await api.deleteChatModelPrice(id);
      await load();
    } catch (err) {
      setPriceError(
        err instanceof ApiClientError ? err.userMessage : '删除单价失败'
      );
    }
  };

  const summary = usage?.summary;
  const isEmpty = !loading && !error && (summary?.totalCalls ?? 0) === 0;
  const ownerCosts = isOwner ? summary?.costs ?? [] : [];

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
            最近 {RANGE_DAYS} 天 · Token 账本
            {isOwner
              ? ' · 可选参考单价估算费用'
              : ' · 只显示你本人的调用'}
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

          {isOwner && (
            <div className="flex flex-wrap gap-2">
              {ownerCosts.length > 0 ? (
                ownerCosts.map((cost) => (
                  <span
                    key={cost.currency}
                    className="text-[11px] px-2.5 py-1 rounded-full"
                    style={{
                      backgroundColor: 'var(--subtle-bg)',
                      color: 'var(--text)',
                    }}
                  >
                    估算 {formatCost(cost.amount, cost.currency)} ·{' '}
                    {formatNumber(cost.pricedCalls)} 次
                  </span>
                ))
              ) : (
                <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                  未配置单价，费用未知
                </span>
              )}
              {(summary.unpricedCalls ?? 0) > 0 && (
                <span
                  className="text-[11px]"
                  style={{ color: 'var(--warn-text)' }}
                >
                  {formatNumber(summary.unpricedCalls ?? 0)} 次调用无单价或用量未知
                </span>
              )}
            </div>
          )}

          {stats && stats.byModel.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead>
                  <tr style={{ color: 'var(--muted)' }}>
                    <th className="text-left font-medium py-1 pr-2">模型</th>
                    <th className="text-right font-medium py-1 px-2">调用</th>
                    <th className="text-right font-medium py-1 px-2">输入</th>
                    <th className="text-right font-medium py-1 pl-2">输出</th>
                    {isOwner && (
                      <th className="text-right font-medium py-1 pl-2">估算</th>
                    )}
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
                      {isOwner && (
                        <td className="text-right py-1.5 pl-2">
                          {row.costs && row.costs.length > 0
                            ? row.costs
                                .map((c) => formatCost(c.amount, c.currency))
                                .join(' / ')
                            : '未知'}
                        </td>
                      )}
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

          {isOwner && (
            <details
              className="rounded-xl border p-3"
              style={{ borderColor: 'var(--border-soft)' }}
            >
              <summary className="text-xs font-medium cursor-pointer">
                单价设置（可选，按 1M Token 计）
              </summary>
              <div className="flex flex-col gap-2 mt-3">
                <div className="flex flex-wrap gap-2">
                  <input
                    className="flex-1 min-w-[160px] rounded-lg border px-2.5 py-1.5 text-xs"
                    style={{
                      borderColor: 'var(--border)',
                      backgroundColor: 'var(--canvas-bg)',
                    }}
                    placeholder="模型名，如 gpt-6.2-sol"
                    value={priceModel}
                    onChange={(e) => setPriceModel(e.target.value)}
                  />
                  <select
                    className="rounded-lg border px-2.5 py-1.5 text-xs"
                    style={{
                      borderColor: 'var(--border)',
                      backgroundColor: 'var(--canvas-bg)',
                    }}
                    value={priceCurrency}
                    onChange={(e) =>
                      setPriceCurrency(e.target.value as 'CNY' | 'USD')
                    }
                  >
                    <option value="CNY">人民币 CNY</option>
                    <option value="USD">美元 USD</option>
                  </select>
                  <input
                    className="w-28 rounded-lg border px-2.5 py-1.5 text-xs"
                    style={{
                      borderColor: 'var(--border)',
                      backgroundColor: 'var(--canvas-bg)',
                    }}
                    inputMode="decimal"
                    placeholder="输入单价"
                    value={priceInput}
                    onChange={(e) => setPriceInput(e.target.value)}
                  />
                  <input
                    className="w-28 rounded-lg border px-2.5 py-1.5 text-xs"
                    style={{
                      borderColor: 'var(--border)',
                      backgroundColor: 'var(--canvas-bg)',
                    }}
                    inputMode="decimal"
                    placeholder="输出单价"
                    value={priceOutput}
                    onChange={(e) => setPriceOutput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="rounded-lg px-3 py-1.5 text-xs font-medium"
                    style={{
                      backgroundColor: 'var(--ink-btn)',
                      color: 'var(--ink-btn-text)',
                    }}
                    disabled={savingPrice}
                    onClick={() => void savePrice()}
                  >
                    {savingPrice ? '保存中…' : '保存单价'}
                  </button>
                </div>
                {priceError && (
                  <p className="text-[11px]" style={{ color: 'var(--red)' }}>
                    {priceError}
                  </p>
                )}
                {prices.length > 0 && (
                  <ul className="flex flex-col gap-1.5">
                    {prices.map((price) => (
                      <li
                        key={price.id}
                        className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
                        style={{ color: 'var(--text-2)' }}
                      >
                        <span className="break-all">
                          {price.model} · {price.currency} · 输入{' '}
                          {formatCost(price.inputPerMillion, price.currency)} / 输出{' '}
                          {formatCost(price.outputPerMillion, price.currency)} ·{' '}
                          {new Date(price.effectiveFrom).toLocaleDateString(
                            'zh-CN'
                          )}
                        </span>
                        <button
                          type="button"
                          className="underline"
                          style={{ color: 'var(--red)' }}
                          onClick={() => void removePrice(price.id)}
                        >
                          删除
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="text-[10.5px]" style={{ color: 'var(--muted)' }}>
                  只合计输入/输出 Token；缓存 Token 仅展示，v1 不参与费用。历史调用按当时生效单价估算。
                </p>
              </div>
            </details>
          )}
        </>
      )}
    </article>
  );
}
