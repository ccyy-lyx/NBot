/**
 * 原生结构化提问卡（apps/web）
 * 职责：按原生题目/选项渲染单选、多选与自定义答复；保留 questionId/optionId，
 * 已回答或已关闭时只读展示；断线失效由父级显示具体原因。
 */
import { useState } from 'react';
import { HelpCircle, Send } from 'lucide-react';
import type { CodeQuestionDto } from '@nbot/shared';

export interface CodeQuestionCardProps {
  question: CodeQuestionDto;
  disabled?: boolean;
  onAnswer: (answers: CodeQuestionDto['answers']) => Promise<void>;
}

export function CodeQuestionCard({
  question,
  disabled = false,
  onAnswer,
}: CodeQuestionCardProps) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const readOnly = question.status !== 'pending' || disabled;

  const toggleOption = (
    questionId: string,
    optionId: string,
    multiple: boolean
  ) => {
    if (readOnly) return;
    setSelected((prev) => {
      const current = prev[questionId] ?? [];
      if (multiple) {
        return {
          ...prev,
          [questionId]: current.includes(optionId)
            ? current.filter((id) => id !== optionId)
            : [...current, optionId],
        };
      }
      return { ...prev, [questionId]: [optionId] };
    });
  };

  const submit = async () => {
    if (readOnly || submitting) return;
    setError(null);
    const answers = question.questions.map((item) => ({
      questionId: item.id,
      optionIds: selected[item.id] ?? [],
      text: custom[item.id]?.trim() || undefined,
    }));
    for (const item of question.questions) {
      const answer = answers.find((a) => a.questionId === item.id);
      if (
        item.required &&
        !(answer?.optionIds?.length ?? 0) &&
        !answer?.text
      ) {
        setError(`请回答「${item.title}」`);
        return;
      }
    }
    setSubmitting(true);
    try {
      await onAnswer(answers);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交回答失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className="rounded-xl border p-3 text-sm"
      style={{ borderColor: 'var(--border-soft)', backgroundColor: 'var(--card-bg)' }}
      aria-label="助手提问"
    >
      <div className="flex items-center gap-2 font-medium mb-2">
        <HelpCircle size={15} />
        <span>{question.title}</span>
        {question.responseMode === 'followup' ? (
          <span className="text-[11px] opacity-70">（可在本轮结束后回答）</span>
        ) : null}
      </div>

      <div className="flex flex-col gap-3">
        {question.questions.map((item) => (
          <fieldset key={item.id} className="flex flex-col gap-1.5">
            <legend className="font-medium text-[13px]">
              {item.title}
              {item.required ? <span className="text-red-500"> *</span> : null}
            </legend>
            {item.message ? (
              <p className="text-[12px] opacity-70">{item.message}</p>
            ) : null}
            <div className="flex flex-col gap-1">
              {item.options.map((option) => {
                const checked = (selected[item.id] ?? []).includes(option.id);
                return (
                  <label
                    key={option.id}
                    className="flex items-start gap-2 rounded-lg px-2 py-1 cursor-pointer"
                    style={{ backgroundColor: checked ? 'var(--subtle-bg)' : undefined }}
                  >
                    <input
                      type={item.multiple ? 'checkbox' : 'radio'}
                      name={`q-${question.id}-${item.id}`}
                      checked={checked}
                      disabled={readOnly}
                      onChange={() =>
                        toggleOption(item.id, option.id, item.multiple)
                      }
                      className="mt-0.5"
                    />
                    <span>
                      {option.label}
                      {option.description ? (
                        <span className="block text-[11px] opacity-60">
                          {option.description}
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>
            {item.allowCustom ? (
              <input
                type="text"
                value={custom[item.id] ?? ''}
                disabled={readOnly}
                onChange={(e) =>
                  setCustom((prev) => ({ ...prev, [item.id]: e.target.value }))
                }
                placeholder="自定义回答（可选）"
                className="rounded-lg border px-2 py-1 text-[13px]"
                style={{ borderColor: 'var(--border-soft)' }}
              />
            ) : null}
          </fieldset>
        ))}
      </div>

      {error ? <div className="mt-2 text-[12px] text-red-600">{error}</div> : null}
      {question.status === 'answered' ? (
        <div className="mt-2 text-[12px] opacity-70">已回答</div>
      ) : question.status === 'closed' ? (
        <div className="mt-2 text-[12px] opacity-70">
          已关闭{question.closedReason ? `：${question.closedReason}` : ''}
        </div>
      ) : (
        <button
          type="button"
          className="mt-3 inline-flex items-center gap-1 rounded-full px-3 py-1 text-[12px] text-white disabled:opacity-50"
          style={{ backgroundColor: 'var(--primary, #111827)' }}
          disabled={readOnly || submitting}
          onClick={() => void submit()}
        >
          <Send size={12} />
          {submitting ? '提交中…' : '提交回答'}
        </button>
      )}
    </section>
  );
}
