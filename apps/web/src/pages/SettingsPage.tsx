/**
 * 记忆与中枢设置分组白卡片页（apps/web）
 * 职责：严格区分主人与家人视角——家人端绝不挂载模型源、助手管理、成员管理或系统备份组件。
 */
import type { ReactNode } from 'react';
import type { WorkflowBundleDto } from '@nbot/shared';
import { useAuth } from '../context/AuthContext';
import { BackupSettingsCard } from '../components/BackupSettingsCard';
import { BotManageCard } from '../components/BotManageCard';
import { FamilyMemberCard } from '../components/FamilyMemberCard';
import { MemberProfileCard } from '../components/MemberProfileCard';
import { MemoryManagerCard } from '../components/MemoryManagerCard';
import { NotifyChannelCard } from '../components/NotifyChannelCard';
import { ProviderSettingsCard } from '../components/ProviderSettingsCard';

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

export function SettingsPage({
  onBotsChanged,
  onWorkflowsChanged,
  onBackupSucceeded,
  memorySlot,
  ownerExtraSlot,
}: SettingsPageProps) {
  const { user } = useAuth();
  if (!user) return null;

  const isOwner = user.role === 'owner';

  return (
    <div className="flex-1 overflow-y-auto p-6 max-w-3xl w-full mx-auto flex flex-col gap-5">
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

      {memorySlot ?? (
        <>
          <MemoryManagerCard />
          <MemberProfileCard />
        </>
      )}

      {/* 严禁向家人角色挂载任何技术配置、模型源、助手管理或成员管理组件 */}
      {isOwner && (
        <>
          <FamilyMemberCard />
          <ProviderSettingsCard />
          <BotManageCard onBotsChanged={onBotsChanged} />
          <NotifyChannelCard onWorkflowsChanged={onWorkflowsChanged} />
          <BackupSettingsCard onBackupSucceeded={onBackupSucceeded} />
          {ownerExtraSlot}
        </>
      )}
    </div>
  );
}
