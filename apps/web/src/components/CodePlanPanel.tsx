/**
 * 计划面板（apps/web）
 * 职责：展示原生 plan 事件中的步骤与状态；缺失时不渲染，不伪造计划。
 */
import { CheckCircle2, Circle, Loader2, XCircle } from 'lucide-react';

export interface CodePlanStep {
  id?: string;
  title: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
}

export interface CodePlanPanelProps {
  title?: string;
  steps: CodePlanStep[];
}

function StepIcon({ status }: { status?: CodePlanStep['status'] }) {
  if (status === 'completed') return <CheckCircle2 size={14} className="shrink-0" />;
  if (status === 'failed') return <XCircle size={14} className="shrink-0" />;
  if (status === 'in_progress')
    return <Loader2 size={14} className="shrink-0 animate-spin" />;
  return <Circle size={14} className="shrink-0 opacity-60" />;
}

export function CodePlanPanel({ title = '执行计划', steps }: CodePlanPanelProps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  return (
    <section
      className="rounded-xl border p-3 text-sm"
      style={{ borderColor: 'var(--border-soft)', backgroundColor: 'var(--card-bg)' }}
      aria-label="执行计划"
    >
      <div className="font-medium mb-2">{title}</div>
      <ol className="flex flex-col gap-1.5">
        {steps.map((step, index) => (
          <li
            key={step.id ?? `${index}-${step.title}`}
            className="flex items-start gap-2"
          >
            <StepIcon status={step.status} />
            <span
              className={
                step.status === 'completed'
                  ? 'line-through opacity-70'
                  : step.status === 'failed'
                    ? 'text-red-600'
                    : ''
              }
            >
              {step.title}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
