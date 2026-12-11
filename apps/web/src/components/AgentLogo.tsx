/**
 * Code Agent Logo（O5）
 * 桌面图标栏与手机横向图标条共用；优先使用官方/Simple Icons 图形，
 * 没有可靠图形的助手用字母徽标兜底，绝不手绘近似 Logo。
 *
 * 图形来源：Simple Icons（CC0 1.0，https://simpleicons.org）
 * - Anthropic / Cursor / OpenCode / CodeBuddy（WorkBuddy 同引擎）
 * - Codex、agy、dsh 暂无可靠官方图标，使用字母徽标。
 */
import type { CodeAgentId } from '@nbot/shared';

interface LogoPath {
  viewBox: string;
  path: string;
  /** 品牌色；未设置时跟随 currentColor，适配深浅色 */
  color?: string;
}

const LOGO_PATHS: Partial<Record<CodeAgentId, LogoPath>> = {
  claude: {
    viewBox: '0 0 24 24',
    path:
      'M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z',
    color: '#D97757',
  },
  cursor: {
    viewBox: '0 0 24 24',
    path:
      'M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23',
  },
  opencode: {
    viewBox: '0 0 24 24',
    path: 'M22 24H2V0h20zM17 4.8H7v14.4h10z',
  },
  workbuddy: {
    viewBox: '0 0 24 24',
    path:
      'M18.636.289a1 1 0 0 0-.11 0c-.18.01-.195.02-.442.24-.716.636-1.722 2.546-2.703 5.137l-.274.72-.499.16c-1.554.498-2.934 1.128-4.157 1.893-1.174.73-1.81 1.207-2.768 2.056l-.578.51-.262-.045c-2.528-.447-4.8-.612-5.843-.43-.414.077-.757.216-.862.35-.092.12-.138.263-.138.474 0 .182.034.414.098.727.265 1.236.952 2.854 2.035 4.78l.7 1.236-.023.466c-.027.499 0 1.27.06 1.793.036.319.031.327-.135.516-.565.647-.708 1.676-.408 2.84h5.364l-.33-.57c-.64-1.108-.96-1.663-1.134-2.177a5.46 5.46 0 0 1 1.564-5.84c.408-.358.962-.678 2.072-1.32l6.38-3.683c1.11-.64 1.665-.96 2.18-1.134A5.46 5.46 0 0 1 24 10.275V6.462l-.117-.06-.504-.25-.357-.662c-.924-1.702-2.41-3.696-3.477-4.666-.4-.364-.655-.517-.91-.535M11.57 17.634a1.26 1.26 0 0 1 1.722.462l1.358 2.35c.842 1.455-1.341 2.717-2.183 1.262l-1.358-2.352a1.26 1.26 0 0 1 .461-1.722m6.802-3.926a1.26 1.26 0 0 1 1.721.46l1.358 2.352c.84 1.455-1.343 2.715-2.183 1.26l-1.358-2.35a1.26 1.26 0 0 1 .462-1.722',
    color: '#6C4DFF',
  },
};

const LETTER_FALLBACK: Record<CodeAgentId, string> = {
  codex: 'Cx',
  claude: 'C',
  cursor: 'Cu',
  workbuddy: 'W',
  agy: 'A',
  dsh: 'D',
  opencode: 'O',
};

export function AgentLogo({
  agentId,
  size = 20,
  className,
}: {
  agentId: CodeAgentId;
  size?: number;
  className?: string;
}) {
  const logo = LOGO_PATHS[agentId];
  if (logo) {
    return (
      <svg
        viewBox={logo.viewBox}
        width={size}
        height={size}
        aria-hidden="true"
        focusable="false"
        className={className}
        style={{ color: logo.color ?? 'currentColor', display: 'block' }}
      >
        <path fill="currentColor" d={logo.path} />
      </svg>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`inline-flex items-center justify-center rounded-md font-bold leading-none ${className ?? ''}`}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.42)),
        backgroundColor: 'var(--subtle-bg)',
        color: 'var(--text-2)',
      }}
    >
      {LETTER_FALLBACK[agentId]}
    </span>
  );
}
