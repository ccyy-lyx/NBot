/**
 * 内置 coding_flow 10 项工作流技能目录与通俗描述（packages/shared）
 * 职责：向 Web / Desktop / Android / Server / Worker 提供统一的 10 项下拉元数据（收起显短名、展开显简短描述）与必备文件清单。
 */
import { z } from 'zod';

/** 10 项内置工作流技能枚举：默认 auto + 8 个具体 wf-* 技能 + none（自由对话） */
export const WORKFLOW_SKILL_IDS = [
  'auto',
  'wf-init',
  'wf-fix',
  'wf-clarify',
  'wf-design',
  'wf-plan',
  'wf-execute',
  'wf-review',
  'wf-ship',
  'none',
] as const;

export const WorkflowSkillIdSchema = z.enum(WORKFLOW_SKILL_IDS);
export type WorkflowSkillId = z.infer<typeof WorkflowSkillIdSchema>;

export interface WorkflowSkillMeta {
  id: WorkflowSkillId;
  shortName: string;
  description: string;
  /** 可选：从源目录提取的最新核心摘要（刷新时同步更新） */
  summary?: string;
}

/** 所有版本共用的入口。模板、规范、检查单和脚本由 Worker 从该版本的入口递归解析。 */
export const CODING_FLOW_REQUIRED_FILES = [
  'AGENTS.md',
  '.agents/rules/通用工程与表达底线.md',
  '.agents/skills/wf-init/SKILL.md',
  '.agents/skills/wf-fix/SKILL.md',
  '.agents/skills/wf-clarify/SKILL.md',
  '.agents/skills/wf-design/SKILL.md',
  '.agents/skills/wf-plan/SKILL.md',
  '.agents/skills/wf-execute/SKILL.md',
  '.agents/skills/wf-review/SKILL.md',
  '.agents/skills/wf-ship/SKILL.md',
] as const;

/** 由目标项目自行提供，即使工作流文档提到它，也不属于通用包依赖。 */
export const CODING_FLOW_PROJECT_BASELINE = '.agents/rules/项目基线.md';

/** 固定 10 项内置工作流默认元数据（严格对齐 01 §3.5 第 4 条通俗描述要求） */
export const BUILTIN_WORKFLOW_SKILLS: readonly WorkflowSkillMeta[] = [
  {
    id: 'auto',
    shortName: '自动按工作流分流（默认）',
    description: '自动携带总入口门禁与双通道规则，由助手判断走修护轻量流还是新功能六阶段',
  },
  {
    id: 'wf-init',
    shortName: 'wf-init · 老项目体检建档',
    description: '冷启动摸清老项目技术栈、验证命令与红线禁区，生成或刷新项目基线',
  },
  {
    id: 'wf-fix',
    shortName: 'wf-fix · 修 Bug / 局部微调',
    description: '理清现象与预期，先定位根因出轻量方案确认后再做最小修改与验证',
  },
  {
    id: 'wf-clarify',
    shortName: 'wf-clarify · 需求澄清成稿',
    description: '梳理想法或既有需求材料，找出矛盾与缺口并沉淀大白话需求说明',
  },
  {
    id: 'wf-design',
    shortName: 'wf-design · 方案设计与原型',
    description: '把需求转为大白话与技术方案、选型推荐卡片及三态交互原型',
  },
  {
    id: 'wf-plan',
    shortName: 'wf-plan · 垂直切片规划',
    description: '将方案拆解为可独立验收的垂直切片任务清单与 6 态进度账本',
  },
  {
    id: 'wf-execute',
    shortName: 'wf-execute · 开发执行与验证',
    description: '按切片小步实现、跑新鲜验证测试并维护进度账本与提测证据',
  },
  {
    id: 'wf-review',
    shortName: 'wf-review · 双轴独立审查',
    description: '严格只读检查业务契约与工程安全底线，绝不修改项目源码',
  },
  {
    id: 'wf-ship',
    shortName: 'wf-ship · 交付沉淀与交接',
    description: '产出使用指南或发布回滚清单，校验脱敏并沉淀跨设备交接卡',
  },
  {
    id: 'none',
    shortName: '不使用工作流（自由对话）',
    description: '关闭工作流附加规范，直接按普通自由指令发给外部代码助手',
  },
] as const;

export function getWorkflowSkillMeta(id: string): WorkflowSkillMeta {
  return (
    BUILTIN_WORKFLOW_SKILLS.find((s) => s.id === id) ??
    BUILTIN_WORKFLOW_SKILLS[0]
  );
}
