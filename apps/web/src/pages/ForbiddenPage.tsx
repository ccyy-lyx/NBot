/**
 * 越权拦截提示页（apps/web）
 * 职责：当普通家人通过地址栏直访 Code 工作台或系统技术设置路径时，清晰展示「无访问权限」并提供一键返回主页入口。
 */
import { ShieldAlert } from 'lucide-react';

export interface ForbiddenPageProps {
  onGoHome: () => void;
}

export function ForbiddenPage({ onGoHome }: ForbiddenPageProps) {
  return (
    <div
      className="flex-1 flex items-center justify-center p-6"
      style={{ backgroundColor: 'var(--canvas-bg)', color: 'var(--text)' }}
    >
      <div
        className="w-full max-w-sm rounded-3xl border p-7 flex flex-col items-center text-center gap-4"
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-pill)',
        }}
      >
        <div
          className="w-12 h-12 rounded-2xl flex items-center justify-center"
          style={{
            backgroundColor: 'var(--red-soft)',
            color: 'var(--red)',
          }}
        >
          <ShieldAlert size={24} />
        </div>
        <h2 className="text-lg font-bold">无访问权限</h2>
        <p className="text-sm leading-relaxed" style={{ color: 'var(--text-2)' }}>
          该页面仅对家庭管理员（主人）开放。你可以返回聊天主页继续使用开放助手与家庭群聊。
        </p>
        <button
          type="button"
          onClick={onGoHome}
          className="px-5 py-2.5 rounded-full text-sm font-semibold cursor-pointer"
          style={{
            backgroundColor: 'var(--ink-btn)',
            color: 'var(--ink-btn-text)',
          }}
        >
          返回聊天主页
        </button>
      </div>
    </div>
  );
}
