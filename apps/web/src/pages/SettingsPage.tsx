/**
 * 记忆与中枢设置分组白卡片页（apps/web）
 * 职责：严格区分主人与家人视角——家人端绝不挂载模型源、助手管理、成员管理或系统备份组件。
 * 页内目录只负责跳到已有配置块，不新增配置项。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { WorkflowBundleDto } from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { BackupSettingsCard } from '../components/BackupSettingsCard';
import { BotManageCard } from '../components/BotManageCard';
import { ChatUsageCard } from '../components/ChatUsageCard';
import { ChatSkillPackCard } from '../components/ChatSkillPackCard';
import { ChatMcpServerCard } from '../components/ChatMcpServerCard';
import { CodeModelSettingsCard } from '../components/CodeModelSettingsCard';
import { McpSettingsCard } from '../components/McpSettingsCard';
import { FamilyMemberCard } from '../components/FamilyMemberCard';
import { MemberProfileCard } from '../components/MemberProfileCard';
import { MemoryManagerCard } from '../components/MemoryManagerCard';
import { NotifyChannelCard } from '../components/NotifyChannelCard';
import { ProviderSettingsCard } from '../components/ProviderSettingsCard';
import { SearchSettingsCard } from '../components/SearchSettingsCard';

export interface SettingsPageProps {
  onBotsChanged?: () => void;
  /** S11 刷新内置 coding_flow 后实时同步 Code 工作台下拉文案 */
  onWorkflowsChanged?: (bundle: WorkflowBundleDto) => void;
  /** S12 手动加密备份成功后通知顶层消除主人告警条 */
  onBackupSucceeded?: () => void;
  /** S6 三层记忆管理卡片槽位 */
  memorySlot?: ReactNode;
  /** S11/S12 仅主人可见的额外运维卡片槽位（备用通知、内置工作流刷新、加密备份） */
  ownerExtraSlot?: ReactNode;
}

interface SettingsSectionLink {
  id: string;
  label: string;
}

function SettingsAnchor({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div id={id} className="scroll-mt-14 md:scroll-mt-2">
      {children}
    </div>
  );
}

export function SettingsPage({
  onBotsChanged,
  onWorkflowsChanged,
  onBackupSucceeded,
  memorySlot,
  ownerExtraSlot,
}: SettingsPageProps) {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const scrollerRef = useRef<HTMLDivElement>(null);
  const sections = useMemo<SettingsSectionLink[]>(() => {
    const memoryLinks: SettingsSectionLink[] = memorySlot
      ? [
          { id: 'settings-memory', label: '记忆与档案' },
          { id: 'settings-usage', label: '用量' },
        ]
      : isOwner
        ? [
            { id: 'settings-memory', label: '长期记忆' },
            { id: 'settings-profile', label: '成员档案' },
            { id: 'settings-usage', label: '用量' },
          ]
        : [
            { id: 'settings-memory', label: '我的记忆' },
            { id: 'settings-profile', label: '基础档案' },
            { id: 'settings-usage', label: '用量' },
          ];
    if (!isOwner) return memoryLinks;
    const ownerLinks: SettingsSectionLink[] = [
      ...memoryLinks,
      { id: 'settings-family', label: '家庭成员' },
      { id: 'settings-providers', label: '模型服务商' },
      { id: 'settings-chat-skills', label: 'Chat 技能包' },
      { id: 'settings-chat-mcp', label: 'Chat MCP' },
      { id: 'settings-code-models', label: '模型可见性' },
      { id: 'settings-mcp', label: 'MCP 安全' },
      { id: 'settings-search', label: '联网搜索' },
      { id: 'settings-bots', label: 'AI 助手' },
      { id: 'settings-workflow', label: '编程工作流' },
      { id: 'settings-notify', label: '提醒通道' },
      { id: 'settings-backup', label: '加密备份' },
    ];
    if (ownerExtraSlot) ownerLinks.push({ id: 'settings-extra', label: '其他' });
    return ownerLinks;
  }, [isOwner, memorySlot, ownerExtraSlot]);
  const [activeId, setActiveId] = useState(sections[0]?.id ?? '');

  useEffect(() => {
    setActiveId((current) =>
      sections.some((item) => item.id === current) ? current : sections[0]?.id ?? ''
    );
  }, [sections]);

  useEffect(() => {
    const root = scrollerRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const nodes = sections
      .map((item) => root.querySelector<HTMLElement>(`#${item.id}`))
      .filter((node): node is HTMLElement => Boolean(node));
    if (nodes.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const nextId = visible[0]?.target.id;
        if (nextId) setActiveId(nextId);
      },
      { root, rootMargin: '0px 0px -65% 0px', threshold: [0.1, 0.35] }
    );
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, [sections]);

  if (!user) return null;

  const jumpTo = (id: string) => {
    setActiveId(id);
    scrollerRef.current
      ?.querySelector<HTMLElement>(`#${id}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div ref={scrollerRef} className="flex-1 overflow-y-auto">
      <div className="w-full max-w-5xl mx-auto md:flex md:items-start">
        <nav
          aria-label="设置目录"
          className="sticky top-0 z-10 flex gap-1.5 overflow-x-auto px-4 py-3 md:w-44 md:shrink-0 md:flex-col md:overflow-visible md:px-6 md:py-6"
          style={{ backgroundColor: 'var(--canvas-bg)' }}
        >
          <div
            className="hidden md:block text-[11px] font-semibold mb-1 px-1"
            style={{ color: 'var(--muted)' }}
          >
            目录
          </div>
          {sections.map((item) => {
            const selected = item.id === activeId;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={selected ? 'true' : undefined}
                onClick={() => jumpTo(item.id)}
                className="shrink-0 text-left text-xs px-3 py-1.5 rounded-full md:w-full md:rounded-xl cursor-pointer"
                style={{
                  backgroundColor: selected ? 'var(--ink-btn)' : 'var(--subtle-bg)',
                  color: selected ? 'var(--ink-btn-text)' : 'var(--text)',
                }}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="flex-1 min-w-0 px-6 pb-6 md:py-6 flex flex-col gap-5">
          <div>
            <h2 className="text-lg font-bold">
              {isOwner ? '记忆与中枢设置' : '我的记忆与个人设置'}
            </h2>
            <p className="text-xs mt-1" style={{ color: 'var(--muted)' }}>
              {isOwner
                ? '管理三层长期记忆、家庭成员、脱敏模型服务商、助手权限与运维备份'
                : '管理你的个人私密记忆、家庭共享记忆与基础资料'}
            </p>
          </div>

          {memorySlot ? (
            <SettingsAnchor id="settings-memory">{memorySlot}</SettingsAnchor>
          ) : (
            <>
              <SettingsAnchor id="settings-memory">
                <MemoryManagerCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-profile">
                <MemberProfileCard />
              </SettingsAnchor>
            </>
          )}

          <SettingsAnchor id="settings-usage">
            <ChatUsageCard />
          </SettingsAnchor>

          {/* 严禁向家人角色挂载任何技术配置、模型源、助手管理或成员管理组件 */}
          {isOwner && (
            <>
              <SettingsAnchor id="settings-family">
                <FamilyMemberCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-providers">
                <ProviderSettingsCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-chat-skills">
                <ChatSkillPackCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-chat-mcp">
                <ChatMcpServerCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-code-models">
                <CodeModelSettingsCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-mcp">
                <McpSettingsCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-search">
                <SearchSettingsCard />
              </SettingsAnchor>
              <SettingsAnchor id="settings-bots">
                <BotManageCard onBotsChanged={onBotsChanged} />
              </SettingsAnchor>
              <NotifyChannelCard onWorkflowsChanged={onWorkflowsChanged} />
              <SettingsAnchor id="settings-backup">
                <BackupSettingsCard onBackupSucceeded={onBackupSucceeded} />
              </SettingsAnchor>
              {ownerExtraSlot && (
                <SettingsAnchor id="settings-extra">{ownerExtraSlot}</SettingsAnchor>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
