/**
 * Code 工作台容器（apps/web，仅主人挂载）
 * 职责：根据是否处于新会话草稿态，切换 CodeDraftSession 与 CodeThread；
 * 草稿态提供面包屑与主机状态，活跃态沿用 CodeThread 的会话头与输入条。
 */
import type { CodeAgentId, RuntimeKind } from '@nbot/shared';
import { CodeDraftSession, type CodeDraftCreateParams } from './CodeDraftSession';
import { CodeThread, type CodeThreadProps } from './CodeThread';

export interface CodeWorkbenchProps extends CodeThreadProps {
  draftOpen: boolean;
  draftProjectId: string | null;
  draftAgentId: CodeAgentId | null;
  draftRuntimeKind?: RuntimeKind | null;
  draftInitialContent?: string;
  onAddWorkspace: () => void;
  onCreateDraftSession: (params: CodeDraftCreateParams) => Promise<void>;
}

export function CodeWorkbench({
  draftOpen,
  draftProjectId,
  draftAgentId,
  draftRuntimeKind,
  draftInitialContent,
  onAddWorkspace,
  onCreateDraftSession,
  ...threadProps
}: CodeWorkbenchProps) {
  if (draftOpen || !threadProps.activeSession) {
    return (
      <CodeDraftSession
        status={threadProps.status}
        api={threadProps.api}
        workflowSkills={threadProps.workflowSkills}
        initialProjectId={draftProjectId}
        initialAgentId={draftAgentId}
        initialRuntimeKind={draftRuntimeKind}
        initialContent={draftInitialContent}
        onAddWorkspace={onAddWorkspace}
        onCreateAndSend={onCreateDraftSession}
        onLoadCapabilities={threadProps.onLoadCapabilities}
        onSaveModelPreferences={threadProps.onSaveModelPreferences}
        onManageModelVisibility={threadProps.onManageModelVisibility}
      />
    );
  }

  return <CodeThread {...threadProps} />;
}
