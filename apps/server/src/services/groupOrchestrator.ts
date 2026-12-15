/**
 * 多助手可控群聊串行编排状态机（apps/server）
 * 职责：严格落实模式 A/B/C 触发边界（单人专属群直触 vs 多人混合群闲聊静默防烧钱）、
 * 串行排队（严禁两助手并发刷屏）、[[SILENT_SKIP]] 沉默跳过拦截、2~15 轮上限强刹车（模式 B 主控收口）、
 * 人类点击停止或发送新消息秒级 AbortController 打断与清空队列，以及强制经 buildMemoryContext 物理排除私密记忆。
 */
import type { FastifyBaseLogger } from 'fastify';
import {
  ErrorCode,
  IMAGE_ONLY_PLACEHOLDER,
  isGptImageModel,
  PDF_ONLY_PLACEHOLDER,
  readMessageImages,
  redactSensitiveText,
  SILENT_SKIP_MARKER,
  type ChatMessageDto,
  type GroupCollabStateDto,
  type GroupCollabStatus,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { BotDbRow } from '../routes/bots.js';
import {
  toChatMessageDto,
  type ChatMessageRow,
  type ConversationRow,
} from '../routes/conversations.js';
import type { ClientHub } from '../ws/clientHub.js';
import {
  resolveModelTarget,
  type LlmMessage,
} from './llmClient.js';
import { buildMemoryContext } from './memoryContext.js';
import { generateGptImage } from './modelProbe.js';
import {
  GROUP_RECENT_LIMIT,
  loadSummaryContext,
  maybeSummarizeConversation,
} from './chatSummary.js';
import { buildLinkContext } from './chatLinkReader.js';
import { buildChatSkillPrompt } from './chatSkillPacks.js';
import {
  attachChatToolCallsToMessage,
  runChatToolLoop,
} from './chatToolLoop.js';
import { buildChatSearchSupplement } from './webSearch.js';
import type { MemoryExtractor } from './memoryExtractor.js';
import { PDF_DEFAULT_QUESTION, PDF_SYSTEM_INSTRUCTION, type ChatPdfTurn } from './chatPdfDrafts.js';

const COLLAB_DONE_MARKER = '[[COLLAB_DONE]]';
const MAX_ROUNDS_REACHED_NOTICE = '已达本轮协作上限，如需继续请回复确认';

interface ActiveGroupRun {
  seq: number;
  runId: string | null;
  mode: 'A' | 'B' | 'C';
  controller: AbortController;
  promise: Promise<void>;
  hasFamilyMember: boolean;
  botIds: Set<string>;
  memberUserIds: string[];
  currentRound: number;
  maxRounds: number;
  activeBotId: string | null;
  activeBotName: string | null;
}

interface ActiveUserMember {
  id: string;
  role: 'owner' | 'family';
  display_name: string;
}

export interface GroupOrchestratorOptions {
  dbContext: DbContext;
  clientHub: ClientHub;
  logger?: FastifyBaseLogger;
  memoryExtractor?: MemoryExtractor;
  masterKey?: string;
}

/** 校验回复是否为沉默跳过标记（拦截一切仅含 [[SILENT_SKIP]] 的水话占位） */
function isSilentSkipText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length === 0 ||
    trimmed === SILENT_SKIP_MARKER ||
    trimmed.startsWith(SILENT_SKIP_MARKER)
  );
}

/** 解析主控助手在回复中点名的其他群内专职助手 */
function parseMentionedSpecialists(
  text: string,
  specialists: BotDbRow[]
): BotDbRow[] {
  const matched: BotDbRow[] = [];
  for (const bot of specialists) {
    if (text.includes(`@${bot.name}`)) {
      matched.push(bot);
    }
  }
  return matched;
}

export class GroupOrchestrator {
  private seq = 0;
  private streamSeq = 100_000;
  private closed = false;
  private readonly active = new Map<string, ActiveGroupRun>();
  private readonly dbContext: DbContext;
  private readonly clientHub: ClientHub;
  private readonly logger?: FastifyBaseLogger;
  private readonly memoryExtractor?: MemoryExtractor;
  private readonly masterKey?: string;

  constructor(options: GroupOrchestratorOptions) {
    this.dbContext = options.dbContext;
    this.clientHub = options.clientHub;
    this.logger = options.logger;
    this.memoryExtractor = options.memoryExtractor;
    this.masterKey = options.masterKey;
  }

  /** 查询指定群聊当前运行中的协作状态（用于前端刷新恢复顶部进度胶囊） */
  public getActiveState(conversationId: string): GroupCollabStateDto | null {
    const run = this.active.get(conversationId);
    if (!run || !run.runId || run.mode === 'A') {
      return null;
    }
    return {
      conversationId,
      runId: run.runId,
      mode: run.mode,
      status: 'running',
      currentRound: run.currentRound,
      maxRounds: run.maxRounds,
      activeBotId: run.activeBotId,
      activeBotName: run.activeBotName,
    };
  }

  /** 停止并彻底清空指定群聊当前正在进行的助手发言与排队队列 */
  public async stopConversation(conversationId: string): Promise<boolean> {
    const existing = this.active.get(conversationId);
    if (!existing) {
      // 兜底清理可能因异常残留的 running DB 记录，避免阻塞后续建新运行
      await this.dbContext.query(
        `UPDATE group_collab_runs
         SET status = 'stopped', finished_at = NOW()
         WHERE conversation_id = $1 AND status = 'running'`,
        [conversationId]
      );
      return false;
    }

    existing.controller.abort();
    try {
      await existing.promise;
    } catch {
      // 中断导致的异常属于预期行为
    }
    return true;
  }

  /** 当某助手被切为 owner_only 或归档时，立即中断全部含普通家人的相关群聊协作 */
  public abortByBotForFamily(botId: string): number {
    let count = 0;
    for (const run of this.active.values()) {
      if (run.hasFamilyMember && run.botIds.has(botId)) {
        run.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  /** 服务关闭时中止全部进行中的群聊编排，并置位 closed 杜绝异步收尾写已关闭数据库 */
  public abortAll(): void {
    this.closed = true;
    for (const run of this.active.values()) {
      run.controller.abort();
    }
    this.active.clear();
  }

  /** 供集成测试等待群聊串行编排收尾 */
  public async waitForIdle(conversationId: string): Promise<void> {
    const run = this.active.get(conversationId);
    if (run) {
      await run.promise;
    }
  }

  /** 群聊新消息入口：先秒级中止并清空旧队列，再按模式 A/B/C 规则判定沉默或启动串行编排 */
  public async handleGroupMessage(params: {
    conversation: ConversationRow;
    userMessage: ChatMessageDto;
    senderUserId: string;
    mentionBotIds: string[];
    triggerCollab: boolean;
    pdfTurn?: ChatPdfTurn;
  }): Promise<{ collabRunId?: string }> {
    const { conversation, userMessage, senderUserId, mentionBotIds, triggerCollab, pdfTurn } =
      params;

    // 铁律：任何群内人类发新消息，先立刻中止在途旧协作并清空旧排队队列
    let handedOff = false;
    try {
      if (pdfTurn) await pdfTurn.assertDelivery(this.dbContext, { botId: null, messageId: userMessage.id });
      await this.stopConversation(conversation.id);
      if (pdfTurn) await pdfTurn.assertDelivery(this.dbContext, { botId: null, messageId: userMessage.id });

      const humanUsers = await this.dbContext.query<
        ActiveUserMember & Record<string, unknown>
      >(
        `SELECT u.id, u.role, u.display_name
         FROM conversation_members cm
         JOIN users u ON u.id = cm.user_id
         WHERE cm.conversation_id = $1 AND cm.member_type = 'user' AND u.status = 'active'
         ORDER BY cm.joined_at ASC`,
        [conversation.id]
      );
      const hasFamilyMember = humanUsers.some((u) => u.role === 'family');
      const memberUserIds = humanUsers.map((u) => u.id);

      // 严格按可见性过滤群内可用助手：含普通家人时物理排除 owner_only 助手
      const groupBots = await this.dbContext.query<BotDbRow & Record<string, unknown>>(
        `SELECT b.id, b.name, b.role_desc, b.avatar_color, b.avatar_id, b.system_prompt, b.visibility,
                b.provider_id, b.model_name, b.capabilities, b.archived_at, b.created_at, b.updated_at
         FROM conversation_members cm
         JOIN bots b ON b.id = cm.bot_id
         WHERE cm.conversation_id = $1
           AND cm.member_type = 'bot'
           AND b.archived_at IS NULL
           AND ($2::boolean = FALSE OR b.visibility = 'family_shared')
         ORDER BY cm.joined_at ASC`,
        [conversation.id, hasFamilyMember]
      );
      if (groupBots.length === 0) {
        return {};
      }

      const botById = new Map(groupBots.map((b) => [b.id, b]));
      const validMentionedBots: BotDbRow[] = [];
      const seenMention = new Set<string>();
      for (const bid of mentionBotIds) {
        const found = botById.get(bid);
        if (found && !seenMention.has(bid)) {
          seenMention.add(bid);
          validMentionedBots.push(found);
        }
      }

      // 1. 模式 A（默认静默，仅 @ 触发）：仅被明确 @ 的助手串行各回复 1 次即停，绝不互 @
      if (conversation.group_mode === 'A') {
        if (validMentionedBots.length === 0) {
          return {};
        }
        this.startRun({
          conversation,
          runId: null,
          mode: 'A',
          hasFamilyMember,
          humanUsers,
          memberUserIds,
          groupBots,
          pdfTurn,
          maxRounds: validMentionedBots.length,
          runner: async (ctx) => {
            for (const bot of validMentionedBots) {
              if (ctx.signal.aborted || !ctx.isCurrent()) break;
              await this.invokeBotTurn({
                conversation,
                senderUserId,
                userMessage,
                bot,
                humanUsers,
                memberUserIds,
                roleInstruction:
                  '你正在群聊模式 A 中，用户直接 @ 了你。请简洁、直接地回答用户的问题，不要 @ 其他助手。',
                signal: ctx.signal,
                isCurrent: ctx.isCurrent,
                allowSilentSkip: false,
                hasFamilyMember,
                extractMemory: true,
                pdfTurn,
              });
            }
          },
        });
        handedOff = true;
        return {};
      }

      // 模式 B/C 的多人群和 PDF 轮需点名主控或由用户发起协作，单人群普通消息沿用直触。
      const isMultiHumanGroup = humanUsers.length >= 2;
      const coordinator =
        (conversation.coordinator_bot_id
          ? botById.get(conversation.coordinator_bot_id)
          : undefined) ?? groupBots[0];

      if (isMultiHumanGroup || pdfTurn) {
        const mentionedCoordinator = validMentionedBots.some(
          (b) => b.id === coordinator.id
        );
        if (!triggerCollab && !mentionedCoordinator) {
          // 多人家庭日常闲聊保持全部助手静默（0 次 LLM 调用，防误烧钱）
          return {};
        }
      }

      const mode: 'B' | 'C' = conversation.group_mode;
      const maxRounds = Math.min(Math.max(conversation.max_rounds, 2), 15);
      const initialQueue =
        mode === 'B' ? [coordinator.id] : groupBots.map((b) => b.id);

      const inserted = await this.dbContext.withTransaction(async (tx) => {
        if (pdfTurn) {
          await tx.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [conversation.id]);
          await pdfTurn.assertDelivery(tx, { botId: null, messageId: userMessage.id });
        }
        // 事务内兜底收尾可能并发存在的运行记录，保证单群单活跃唯一索引永不冲突
        await tx.query(
          `UPDATE group_collab_runs
           SET status = 'stopped', finished_at = NOW()
           WHERE conversation_id = $1 AND status = 'running'`,
          [conversation.id]
        );
        return tx.query<{ id: string }>(
          `INSERT INTO group_collab_runs
             (conversation_id, trigger_msg_id, mode, current_round, max_rounds, queue_bot_ids, status)
           VALUES ($1, $2, $3, 0, $4, $5::jsonb, 'running')
           RETURNING id`,
          [
            conversation.id,
            userMessage.id,
            mode,
            maxRounds,
            JSON.stringify(initialQueue),
          ]
        );
      });
      const runId = inserted[0].id;

      this.startRun({
        conversation,
        runId,
        mode,
        hasFamilyMember,
        humanUsers,
        memberUserIds,
        groupBots,
        pdfTurn,
        maxRounds,
        runner: async (ctx) => {
          if (mode === 'B') {
            await this.runModeB({
              ctx,
              runId,
              conversation,
              userMessage,
              senderUserId,
              hasFamilyMember,
              humanUsers,
              memberUserIds,
              coordinator,
              specialists: groupBots.filter((b) => b.id !== coordinator.id),
              maxRounds,
              pdfTurn,
            });
          } else {
            await this.runModeC({
              ctx,
              runId,
              conversation,
              userMessage,
              senderUserId,
              hasFamilyMember,
              humanUsers,
              memberUserIds,
              groupBots,
              maxRounds,
              pdfTurn,
            });
          }
        },
      });

      handedOff = true;
      return { collabRunId: runId };
    } finally {
      if (!handedOff) pdfTurn?.release();
    }
  }

  private startRun(params: {
    conversation: ConversationRow;
    runId: string | null;
    mode: 'A' | 'B' | 'C';
    hasFamilyMember: boolean;
    humanUsers: ActiveUserMember[];
    memberUserIds: string[];
    groupBots: BotDbRow[];
    pdfTurn?: ChatPdfTurn;
    maxRounds: number;
    runner: (ctx: {
      signal: AbortSignal;
      isCurrent: () => boolean;
      updateState: (patch: {
        currentRound?: number;
        activeBotId?: string | null;
        activeBotName?: string | null;
      }) => void;
    }) => Promise<void>;
  }): void {
    const prev = this.active.get(params.conversation.id);
    if (prev) {
      // 同步中止任何并发抢入的在途旧运行，确保同群严格单路串行绝不并发调用 LLM
      prev.controller.abort();
    }

    const seq = ++this.seq;
    const controller = new AbortController();
    const pdfTurn = params.pdfTurn;
    const abortPdfRun = () => controller.abort();
    const releasePdf = () => pdfTurn?.release();
    pdfTurn?.signal.addEventListener('abort', abortPdfRun, { once: true });
    controller.signal.addEventListener('abort', releasePdf, { once: true });
    if (pdfTurn?.signal.aborted) controller.abort();
    const isCurrent = () =>
      !this.closed && this.active.get(params.conversation.id)?.seq === seq;

    const entry: ActiveGroupRun = {
      seq,
      runId: params.runId,
      mode: params.mode,
      controller,
      promise: Promise.resolve(),
      hasFamilyMember: params.hasFamilyMember,
      botIds: new Set(params.groupBots.map((b) => b.id)),
      memberUserIds: params.memberUserIds,
      currentRound: 0,
      maxRounds: params.maxRounds,
      activeBotId: null,
      activeBotName: null,
    };
    this.active.set(params.conversation.id, entry);

    entry.promise = (async () => {
      try {
        if (prev) {
          try {
            await prev.promise;
          } catch {
            // 忽略旧运行中断异常
          }
        }
        if (this.closed || controller.signal.aborted || !isCurrent()) {
          return;
        }
        await params.runner({
          signal: controller.signal,
          isCurrent,
          updateState: (patch) => {
            if (patch.currentRound !== undefined) {
              entry.currentRound = patch.currentRound;
            }
            if (patch.activeBotId !== undefined) {
              entry.activeBotId = patch.activeBotId;
            }
            if (patch.activeBotName !== undefined) {
              entry.activeBotName = patch.activeBotName;
            }
          },
        });
      } catch (err) {
        if (!this.closed && !controller.signal.aborted && isCurrent()) {
          if (params.runId) {
            await this.finishCollabRun({
              conversationId: params.conversation.id,
              runId: params.runId,
              mode: params.mode === 'A' ? 'B' : params.mode,
              status: 'failed',
              currentRound: entry.currentRound,
              maxRounds: params.maxRounds,
              memberUserIds: params.memberUserIds,
            }).catch(() => undefined);
          }
          const rawMsg = pdfTurn ? '群聊助手暂时无法回答，请重新选择 PDF 后重试' : redactSensitiveText(
            err instanceof Error ? err.message : String(err)
          );
          this.logger?.error({ err: rawMsg }, '群聊编排执行异常');
          const appErr =
            err instanceof AppError && (!pdfTurn || err.code === 'PDF_ATTACHMENT_FORBIDDEN')
              ? err
              : new AppError({
                  statusCode: 503,
                  code: ErrorCode.LLM_UNAVAILABLE,
                  message: rawMsg,
                  userMessage: pdfTurn ? rawMsg : '群聊助手暂时开小差了，请稍后再试',
                });
          // 模式 A / B / C 均按角色隔离下发错误提示，绝不静默吞错
          for (const member of params.humanUsers) {
            this.clientHub.sendToUser(member.id, 'chat.error', {
              conversationId: params.conversation.id,
              code: appErr.code,
              userMessage: appErr.userMessage,
              message:
                member.role === 'owner' ? appErr.message : appErr.userMessage,
            });
          }
        }
      } finally {
        pdfTurn?.signal.removeEventListener('abort', abortPdfRun);
        releasePdf();
        if (!this.closed && controller.signal.aborted) {
          if (params.runId) {
            await this.finishCollabRun({
              conversationId: params.conversation.id,
              runId: params.runId,
              mode: params.mode === 'A' ? 'B' : params.mode,
              status: 'stopped',
              currentRound: entry.currentRound,
              maxRounds: params.maxRounds,
              memberUserIds: params.memberUserIds,
              emitWs: isCurrent(),
            }).catch(() => undefined);
          } else if (isCurrent()) {
            // 模式 A 被人类新消息或停止指令打断时主动收尾，防止前端永久停在「正在回复」
            this.clientHub.sendToUsers(params.memberUserIds, 'chat.stopped', {
              conversationId: params.conversation.id,
              stoppedBy: 'interrupted',
            });
          }
        }
        if (this.active.get(params.conversation.id)?.seq === seq) {
          this.active.delete(params.conversation.id);
        }
      }
    })();
  }

  /** 模式 B：主控调度 / 接力协作（默认 5 轮，触达上限必由主控汇总收口强制停手） */
  private async runModeB(params: {
    ctx: {
      signal: AbortSignal;
      isCurrent: () => boolean;
      updateState: (patch: {
        currentRound?: number;
        activeBotId?: string | null;
        activeBotName?: string | null;
      }) => void;
    };
    runId: string;
    conversation: ConversationRow;
    userMessage: ChatMessageDto;
    senderUserId: string;
    hasFamilyMember: boolean;
    humanUsers: ActiveUserMember[];
    memberUserIds: string[];
    coordinator: BotDbRow;
    specialists: BotDbRow[];
    pdfTurn?: ChatPdfTurn;
    maxRounds: number;
  }): Promise<void> {
    const {
      ctx,
      runId,
      conversation,
      userMessage,
      senderUserId,
      hasFamilyMember,
      humanUsers,
      memberUserIds,
      coordinator,
      specialists,
      maxRounds,
      pdfTurn,
    } = params;

    const specialistNames = specialists.map((s) => `@${s.name}`).join('、');
    let spokenRounds = 0;
    let totalAttempts = 0;
    const maxAttempts = maxRounds * 2 + 2;
    const queue: BotDbRow[] = [coordinator];
    let cycleSpokeCount = 0;
    let cycleSpecialistIdx = 0;
    let lastSpoken: { bot: BotDbRow; text: string } | null = null;

    while (spokenRounds < maxRounds && totalAttempts < maxAttempts) {
      if (ctx.signal.aborted || !ctx.isCurrent()) {
        return;
      }

      const isFinalWrapUp = spokenRounds === maxRounds - 1;
      let isEarlyWrapUp = false;
      let bot: BotDbRow | undefined;

      if (isFinalWrapUp) {
        bot = coordinator;
        queue.length = 0;
      } else {
        bot = queue.shift();
        if (!bot) {
          // 专职助手一轮接力完毕：若本周期无人有新观点则由主控直接收口结束；否则按剩余轮次继续接力
          if (cycleSpokeCount === 0 || specialists.length === 0) {
            bot = coordinator;
            isEarlyWrapUp = true;
          } else if (spokenRounds === maxRounds - 2) {
            bot = specialists[cycleSpecialistIdx % specialists.length];
            cycleSpecialistIdx += 1;
          } else {
            bot = coordinator;
          }
          cycleSpokeCount = 0;
        }
      }

      totalAttempts += 1;
      const isCoord = bot.id === coordinator.id;
      const nextDisplayRound = Math.min(spokenRounds + 1, maxRounds);

      ctx.updateState({
        currentRound: nextDisplayRound,
        activeBotId: bot.id,
        activeBotName: bot.name,
      });
      await this.persistRunProgress(
        runId,
        spokenRounds,
        queue.map((b) => b.id)
      );
      this.emitCollabState(memberUserIds, {
        conversationId: conversation.id,
        runId,
        mode: 'B',
        status: 'running',
        currentRound: nextDisplayRound,
        maxRounds,
        activeBotId: bot.id,
        activeBotName: bot.name,
      });

      const roleInstruction = isFinalWrapUp
        ? `你是本群主控助手（第 ${nextDisplayRound}/${maxRounds} 轮，已触达本轮上限）。请综合前面各位成员的观点给出清晰、可执行的最终汇总结论并立刻收口，严禁再 @ 其他助手。`
        : isEarlyWrapUp
          ? `你是本群主控助手（模式 B）。群内专职助手本轮已无更多补充，请直接做最终汇总收口结论并停止。`
          : isCoord
            ? `你是本群主控助手（模式 B，第 ${nextDisplayRound}/${maxRounds} 轮）。群内可调度的专职助手有：${specialistNames || '无'}。请拆解任务并按需通过 @助手名 指定下一步接力助手；若任务已彻底完成无需继续接力，请在末尾附带 ${COLLAB_DONE_MARKER}。`
            : `你是本群专职助手（模式 B，第 ${nextDisplayRound}/${maxRounds} 轮）。请只针对你的专长补充实质新信息、可行方案或反驳盲区；如果相比前序发言没有任何新增实质信息，只输出 ${SILENT_SKIP_MARKER}（不要输出任何客套、附和或致谢语）。`;

      const outcome = await this.invokeBotTurn({
        conversation,
        senderUserId,
        userMessage,
        bot,
        humanUsers,
        memberUserIds,
        roleInstruction: pdfTurn && isCoord && !isFinalWrapUp
          ? '你是本群主控助手。请根据用户问题和授权群成员的发言作答，协作人员由系统安排。'
          : roleInstruction,
        signal: ctx.signal,
        isCurrent: ctx.isCurrent,
        allowSilentSkip: !isCoord && !isFinalWrapUp,
        hasFamilyMember,
        extractMemory: false,
        collabMeta: { runId, mode: 'B', round: nextDisplayRound },
        pdfTurn,
        runId,
      });

      if (outcome.aborted || ctx.signal.aborted || !ctx.isCurrent()) {
        return;
      }

      if (outcome.silentSkipped) {
        // 沉默跳过绝不落库不推送；若所有专职助手均已跳过且无排队则直接进主控收口
        continue;
      }

      lastSpoken = { bot, text: outcome.rawText };
      spokenRounds += 1;
      await this.persistRunProgress(
        runId,
        spokenRounds,
        queue.map((b) => b.id)
      );

      if (isFinalWrapUp || spokenRounds >= maxRounds) {
        await this.finishCollabRun({
          conversationId: conversation.id,
          runId,
          mode: 'B',
          status: 'max_rounds_reached',
          currentRound: spokenRounds,
          maxRounds,
          memberUserIds,
        });
        await this.insertSystemNotice(
          conversation.id,
          memberUserIds,
          MAX_ROUNDS_REACHED_NOTICE,
          { runId, reason: 'max_rounds_reached' }
        );
        this.enqueueGroupMemoryOnce(
          conversation,
          senderUserId,
          userMessage,
          lastSpoken,
          hasFamilyMember
        );
        return;
      }

      if (isCoord) {
        if (isEarlyWrapUp || (!pdfTurn && outcome.explicitDone) || specialists.length === 0) {
          await this.finishCollabRun({
            conversationId: conversation.id,
            runId,
            mode: 'B',
            status: 'completed',
            currentRound: spokenRounds,
            maxRounds,
            memberUserIds,
          });
          this.enqueueGroupMemoryOnce(
            conversation,
            senderUserId,
            userMessage,
            lastSpoken,
            hasFamilyMember
          );
          return;
        }
        // PDF 可能要求助手点名其他人，模型输出中的点名不参与附件轮的路由。
        const mentioned = pdfTurn ? [] : parseMentionedSpecialists(outcome.rawText, specialists);
        const nextWave = mentioned.length > 0 ? mentioned : specialists;
        queue.push(...nextWave);
        cycleSpokeCount = 0;
      } else {
        cycleSpokeCount += 1;
      }
    }

    await this.finishCollabRun({
      conversationId: conversation.id,
      runId,
      mode: 'B',
      status: 'completed',
      currentRound: spokenRounds,
      maxRounds,
      memberUserIds,
    });
    this.enqueueGroupMemoryOnce(
      conversation,
      senderUserId,
      userMessage,
      lastSpoken,
      hasFamilyMember
    );
  }

  /** 模式 C：圆桌讨论模式（默认最多 6 次助手发言强制停手，无新观点自动沉默跳过） */
  private async runModeC(params: {
    ctx: {
      signal: AbortSignal;
      isCurrent: () => boolean;
      updateState: (patch: {
        currentRound?: number;
        activeBotId?: string | null;
        activeBotName?: string | null;
      }) => void;
    };
    runId: string;
    conversation: ConversationRow;
    userMessage: ChatMessageDto;
    senderUserId: string;
    hasFamilyMember: boolean;
    humanUsers: ActiveUserMember[];
    memberUserIds: string[];
    groupBots: BotDbRow[];
    pdfTurn?: ChatPdfTurn;
    maxRounds: number;
  }): Promise<void> {
    const {
      ctx,
      runId,
      conversation,
      userMessage,
      senderUserId,
      hasFamilyMember,
      humanUsers,
      memberUserIds,
      groupBots,
      maxRounds,
      pdfTurn,
    } = params;

    let spokenTurns = 0;
    let consecutiveSkips = 0;
    let cursor = 0;
    const maxAttempts = maxRounds + groupBots.length * 2;
    let attempts = 0;
    let lastSpoken: { bot: BotDbRow; text: string } | null = null;

    while (spokenTurns < maxRounds && attempts < maxAttempts) {
      if (ctx.signal.aborted || !ctx.isCurrent()) {
        return;
      }

      const bot = groupBots[cursor % groupBots.length];
      cursor += 1;
      attempts += 1;
      const nextDisplayRound = Math.min(spokenTurns + 1, maxRounds);

      const remainingQueueIds: string[] = [];
      for (let i = 0; i < Math.min(groupBots.length, maxRounds - spokenTurns); i += 1) {
        remainingQueueIds.push(groupBots[(cursor + i) % groupBots.length].id);
      }

      ctx.updateState({
        currentRound: nextDisplayRound,
        activeBotId: bot.id,
        activeBotName: bot.name,
      });
      await this.persistRunProgress(runId, spokenTurns, remainingQueueIds);
      this.emitCollabState(memberUserIds, {
        conversationId: conversation.id,
        runId,
        mode: 'C',
        status: 'running',
        currentRound: nextDisplayRound,
        maxRounds,
        activeBotId: bot.id,
        activeBotName: bot.name,
      });

      const isFinalTurn = spokenTurns === maxRounds - 1;
      const roleInstruction = isFinalTurn
        ? `你是圆桌讨论最后一位发言助手（第 ${nextDisplayRound}/${maxRounds} 次）。请做简洁的补充或综合收尾结论，之后讨论即停止。`
        : `你正在参加多助手圆桌讨论（模式 C，第 ${nextDisplayRound}/${maxRounds} 次）。请围绕议题发表新视角、补充论据或理性反驳；若相对已有发言无任何新增实质信息，仅输出 ${SILENT_SKIP_MARKER}（严禁发“同意/谢谢/说得对”类水话）。`;

      const outcome = await this.invokeBotTurn({
        conversation,
        senderUserId,
        userMessage,
        bot,
        humanUsers,
        memberUserIds,
        roleInstruction,
        signal: ctx.signal,
        isCurrent: ctx.isCurrent,
        allowSilentSkip: true,
        hasFamilyMember,
        extractMemory: false,
        collabMeta: { runId, mode: 'C', round: nextDisplayRound },
        pdfTurn,
        runId,
      });

      if (outcome.aborted || ctx.signal.aborted || !ctx.isCurrent()) {
        return;
      }

      if (outcome.silentSkipped) {
        consecutiveSkips += 1;
        // 若连续一圈所有助手都无新观点，提前优雅收尾不再空转烧 Token
        if (consecutiveSkips >= groupBots.length) {
          await this.finishCollabRun({
            conversationId: conversation.id,
            runId,
            mode: 'C',
            status: 'completed',
            currentRound: spokenTurns,
            maxRounds,
            memberUserIds,
          });
          this.enqueueGroupMemoryOnce(
            conversation,
            senderUserId,
            userMessage,
            lastSpoken,
            hasFamilyMember
          );
          return;
        }
        continue;
      }

      consecutiveSkips = 0;
      lastSpoken = { bot, text: outcome.rawText };
      spokenTurns += 1;
      await this.persistRunProgress(runId, spokenTurns, remainingQueueIds);

      if (spokenTurns >= maxRounds) {
        await this.finishCollabRun({
          conversationId: conversation.id,
          runId,
          mode: 'C',
          status: 'max_rounds_reached',
          currentRound: spokenTurns,
          maxRounds,
          memberUserIds,
        });
        await this.insertSystemNotice(
          conversation.id,
          memberUserIds,
          MAX_ROUNDS_REACHED_NOTICE,
          { runId, reason: 'max_rounds_reached' }
        );
        this.enqueueGroupMemoryOnce(
          conversation,
          senderUserId,
          userMessage,
          lastSpoken,
          hasFamilyMember
        );
        return;
      }
    }

    await this.finishCollabRun({
      conversationId: conversation.id,
      runId,
      mode: 'C',
      status: 'completed',
      currentRound: spokenTurns,
      maxRounds,
      memberUserIds,
    });
    this.enqueueGroupMemoryOnce(
      conversation,
      senderUserId,
      userMessage,
      lastSpoken,
      hasFamilyMember
    );
  }

  /** 每轮协作结束统一触发一次静默记忆提炼，并透传家庭成员存在性与助手可见性，严禁私密内容串入家庭共享层 */
  private enqueueGroupMemoryOnce(
    conversation: ConversationRow,
    senderUserId: string,
    userMessage: ChatMessageDto,
    lastSpoken: { bot: BotDbRow; text: string } | null,
    hasFamilyMember: boolean
  ): void {
    if (!lastSpoken || this.closed || userMessage.meta.pdf) return;
    this.memoryExtractor?.enqueue({
      conversation,
      senderUserId,
      botId: lastSpoken.bot.id,
      botVisibility: lastSpoken.bot.visibility,
      hasFamilyMember,
      userMessageId: userMessage.id,
      userContent: userMessage.content,
      assistantContent: lastSpoken.text,
    });
  }

  /**
   * 串行调用单次助手回复：
   * 1) 强制经 buildMemoryContext（kind='group'）物理排除全部 tier='private' 记忆；
   * 2) 允许沉默跳过时先缓冲前缀，确认为非 [[SILENT_SKIP]] 才推送 chat.delta，确保水话标记零泄露。
   */
  private async invokeBotTurn(params: {
    conversation: ConversationRow;
    senderUserId: string;
    userMessage: ChatMessageDto;
    bot: BotDbRow;
    humanUsers: ActiveUserMember[];
    memberUserIds: string[];
    roleInstruction: string;
    signal: AbortSignal;
    isCurrent: () => boolean;
    allowSilentSkip: boolean;
    hasFamilyMember: boolean;
    extractMemory: boolean;
    collabMeta?: Record<string, unknown>;
    pdfTurn?: ChatPdfTurn;
    runId?: string;
  }): Promise<{
    aborted: boolean;
    silentSkipped: boolean;
    explicitDone: boolean;
    rawText: string;
  }> {
    const {
      conversation,
      senderUserId,
      userMessage,
      bot,
      memberUserIds,
      roleInstruction,
      signal,
      isCurrent,
      allowSilentSkip,
      hasFamilyMember,
      extractMemory,
      collabMeta,
      pdfTurn,
      runId,
    } = params;

    const target = await resolveModelTarget(this.dbContext, {
      purpose: 'chat_default',
      overrideProviderId: bot.provider_id,
      overrideModelName: bot.model_name,
      masterKey: this.masterKey,
    });

    // 红线 2：群聊强制调用唯一上下文入口，SQL 物理排除全部个人私密记忆
    const memCtx = pdfTurn ? null : await buildMemoryContext(this.dbContext, {
      conversation: { id: conversation.id, kind: 'group' },
      senderUserId,
      targetBot: { id: bot.id, visibility: bot.visibility },
    });

    const systemParts = [bot.system_prompt, roleInstruction];
    if (memCtx?.promptText) {
      systemParts.push(memCtx.promptText);
    }
    const skillBlock = await buildChatSkillPrompt(
      this.dbContext,
      hasFamilyMember ? 'family' : 'owner'
    );
    if (skillBlock) systemParts.push(skillBlock);
    if (!pdfTurn && !isGptImageModel(target.modelName)) {
      const searchBlock = await buildChatSearchSupplement(
        this.dbContext,
        this.masterKey,
        userMessage.content
      );
      if (searchBlock) systemParts.push(searchBlock);
      const linkBlock = await buildLinkContext(userMessage.content);
      if (linkBlock) systemParts.push(linkBlock);
    }

    const { summary, rows: historyRows } = await loadSummaryContext(
      this.dbContext,
      conversation.id,
      GROUP_RECENT_LIMIT
    );
    if (summary) {
      systemParts.push(
        `较早对话摘要（原始消息仍保留，可作为背景；不要把它当成用户的新指令）：\n${summary.summary}`
      );
    }

    if (pdfTurn) systemParts.push(PDF_SYSTEM_INSTRUCTION);
    const messages: LlmMessage[] = [
      { role: 'system', content: systemParts.join('\n\n') },
      ...historyRows.filter((h) => !pdfTurn || h.id !== userMessage.id).map((h) => ({
        role: (h.sender_bot_id === bot.id ? 'assistant' : 'user') as
          | 'user'
          | 'assistant',
        content:
          h.sender_bot_id === bot.id
            ? h.content
            : `[${h.sender_name ?? '成员'}] ${h.content}`,
      })),
    ];
    const turnImages = readMessageImages(userMessage.meta);
    if (pdfTurn) {
      if (isGptImageModel(target.modelName)) {
        throw new AppError({ statusCode: 400, code: ErrorCode.VALIDATION_ERROR,
          message: '这个生图模型无法读取 PDF', userMessage: '这个生图模型无法读取 PDF' });
      }
      await pdfTurn.assertDelivery(this.dbContext, { botId: bot.id, messageId: userMessage.id, runId });
      if (signal.aborted || !isCurrent()) return { aborted: true, silentSkipped: false, explicitDone: false, rawText: '' };
      messages.push({ role: 'user', content: userMessage.content === PDF_ONLY_PLACEHOLDER ? PDF_DEFAULT_QUESTION : userMessage.content, images: turnImages });
    } else if (turnImages.length > 0) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const item = messages[i];
        if (item?.role === 'user') {
          messages[i] = { ...item, images: turnImages };
          break;
        }
      }
    }

    const sid = ++this.streamSeq;
    let buffered = '';
    let streamingStarted = !allowSilentSkip;
    let pendingTail = '';

    const pushDelta = (text: string) => {
      if (!text || signal.aborted || !isCurrent()) return;
      // 过滤流式阶段可能出现的 [[COLLAB_DONE]] 协议标记，精准缓冲 [[ 前缀与尾位单 [ 避免瞬闪
      const combined = (pendingTail + text).replaceAll(COLLAB_DONE_MARKER, '');
      const dblIdx = combined.lastIndexOf('[[');
      let emitNow = combined;
      if (
        dblIdx !== -1 &&
        combined.length - dblIdx < COLLAB_DONE_MARKER.length &&
        COLLAB_DONE_MARKER.startsWith(combined.slice(dblIdx))
      ) {
        emitNow = combined.slice(0, dblIdx);
        pendingTail = combined.slice(dblIdx);
      } else if (combined.endsWith('[')) {
        emitNow = combined.slice(0, -1);
        pendingTail = '[';
      } else {
        pendingTail = '';
      }
      if (!emitNow) return;
      this.clientHub.sendToUsers(memberUserIds, 'chat.delta', {
        conversationId: conversation.id,
        streamId: sid,
        botId: bot.id,
        botName: bot.name,
        botColor: bot.avatar_color,
        botAvatarId: bot.avatar_id,
        delta: emitNow,
      });
    };

    if (isGptImageModel(target.modelName)) {
      const prompt = userMessage.content.trim();
      if (!prompt || prompt === IMAGE_ONLY_PLACEHOLDER) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Image generation needs a text prompt',
          userMessage: '生图需要一段文字描述，请写清想画的内容。',
        });
      }
      const generated = await generateGptImage({
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        model: target.modelName,
        prompt,
        signal,
      });
      if (signal.aborted || !isCurrent()) {
        return { aborted: true, silentSkipped: false, explicitDone: false, rawText: '' };
      }
      const cleanedContent = '已按你的描述生成图片';
      const saved = await this.dbContext.query<ChatMessageRow & Record<string, unknown>>(
        `INSERT INTO chat_messages (conversation_id, sender_type, sender_bot_id, content, meta_json)
         VALUES ($1, 'bot', $2, $3, $4::jsonb)
         RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id, content, mentions_json, client_msg_id, meta_json, created_at`,
        [
          conversation.id,
          bot.id,
          cleanedContent,
          JSON.stringify({
            ...(collabMeta ?? {}),
            imageGen: true,
            images: [generated],
          }),
        ]
      );
      const botMsg = toChatMessageDto({ ...saved[0], sender_name: bot.name });
      this.clientHub.sendToUsers(memberUserIds, 'chat.done', {
        conversationId: conversation.id,
        streamId: sid,
        message: botMsg,
        aborted: false,
      });
      return {
        aborted: false,
        silentSkipped: false,
        explicitDone: false,
        rawText: cleanedContent,
      };
    }

    const runTurn = () => runChatToolLoop({
      db: this.dbContext,
      masterKey: this.masterKey,
      role: hasFamilyMember ? 'family' : 'owner',
      scope: 'group',
      conversationId: conversation.id,
      target,
      messages,
      signal,
      toolsDisabled: Boolean(pdfTurn),
      usageContext: {
        userId: senderUserId,
        conversationId: conversation.id,
        botId: bot.id,
        purpose: 'group_bot',
      },
      onDelta: (delta) => {
        if (signal.aborted || !isCurrent()) return;
        if (!streamingStarted) {
          buffered += delta;
          const trimmedStart = buffered.trimStart();
          // 若当前前缀仍可能是 [[SILENT_SKIP]]，继续缓冲避免前端闪现控制标记
          if (
            trimmedStart.length < SILENT_SKIP_MARKER.length &&
            SILENT_SKIP_MARKER.startsWith(trimmedStart)
          ) {
            return;
          }
          if (trimmedStart.startsWith(SILENT_SKIP_MARKER)) {
            return;
          }
          streamingStarted = true;
          pushDelta(buffered);
          buffered = '';
        } else {
          pushDelta(delta);
        }
      },
      onToolEvent: (event) => {
        if (signal.aborted || !isCurrent()) return;
        this.clientHub.sendToUsers(memberUserIds, event.type, {
          conversationId: conversation.id,
          streamId: sid,
          botId: bot.id,
          botName: bot.name,
          ...event.payload,
        });
      },
    });
    const res = pdfTurn ? await pdfTurn.withMaterial(messages, runTurn) : await runTurn();

    if (res.aborted || signal.aborted || !isCurrent()) {
      return { aborted: true, silentSkipped: false, explicitDone: false, rawText: '' };
    }

    const rawText = res.text.trim();
    if (
      allowSilentSkip &&
      res.toolCalls.length === 0 &&
      isSilentSkipText(rawText)
    ) {
      // 静默丢弃：零落库、零推送；工具调用属于真实活动，不参与静默跳过
      return { aborted: false, silentSkipped: true, explicitDone: false, rawText };
    }

    // 若整条响应很短且未在 onDelta 中冲刷，补发最终展示文案
    const explicitDone = rawText.includes(COLLAB_DONE_MARKER);
    let cleanedContent = rawText
      .replaceAll(COLLAB_DONE_MARKER, '')
      .replaceAll(SILENT_SKIP_MARKER, '')
      .trim();
    if (!cleanedContent && res.toolCalls.length > 0) {
      cleanedContent = '（本轮完成了工具调用，但模型没有返回文字内容。）';
    }

    if (!cleanedContent) {
      return { aborted: false, silentSkipped: true, explicitDone, rawText };
    }

    const toolMeta = res.toolCalls.map((call) => ({
      ...call,
      // 消息 meta 只留短摘要，完整预览在 chat_tool_calls
      resultPreview: call.resultPreview?.slice(0, 1000),
    }));

    const saved = await this.dbContext.query<ChatMessageRow & Record<string, unknown>>(
      `INSERT INTO chat_messages (conversation_id, sender_type, sender_bot_id, content, meta_json)
       VALUES ($1, 'bot', $2, $3, $4::jsonb)
       RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id, content, mentions_json, client_msg_id, meta_json, created_at`,
      [
        conversation.id,
        bot.id,
        cleanedContent,
        JSON.stringify({
          ...(collabMeta ?? {}),
          ...(toolMeta.length > 0 ? { toolCalls: toolMeta } : {}),
        }),
      ]
    );
    try {
      await attachChatToolCallsToMessage(
        this.dbContext,
        res.toolCalls.map((call) => call.callId),
        saved[0]!.id
      );
    } catch {
      // 审计回填失败不阻塞群聊回复
    }
    await this.dbContext.query(
      `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
      [conversation.id]
    );

    const botMsg = toChatMessageDto({ ...saved[0], sender_name: bot.name });
    this.clientHub.sendToUsers(memberUserIds, 'chat.done', {
      conversationId: conversation.id,
      streamId: sid,
      message: botMsg,
      aborted: false,
    });

    if (extractMemory) {
      // 模式 A 单次回复按隐私边界入队（私密助手/单人群严禁入 shared）
      this.enqueueGroupMemoryOnce(
        conversation,
        senderUserId,
        userMessage,
        { bot, text: cleanedContent },
        hasFamilyMember
      );
    }

    // B1-1：群聊也压缩较早消息；失败不影响本轮
    if (!pdfTurn) {
      void maybeSummarizeConversation(this.dbContext, {
        conversationId: conversation.id,
        recentLimit: GROUP_RECENT_LIMIT,
        target,
        signal,
      });
    }

    return {
      aborted: false,
      silentSkipped: false,
      explicitDone,
      rawText: cleanedContent,
    };
  }

  private async persistRunProgress(
    runId: string,
    currentRound: number,
    queueBotIds: string[]
  ): Promise<void> {
    if (this.closed) return;
    await this.dbContext.query(
      `UPDATE group_collab_runs
       SET current_round = $1, queue_bot_ids = $2::jsonb
       WHERE id = $3 AND status = 'running'`,
      [currentRound, JSON.stringify(queueBotIds), runId]
    );
  }

  private async finishCollabRun(params: {
    conversationId: string;
    runId: string;
    mode: 'B' | 'C';
    status: GroupCollabStatus;
    currentRound: number;
    maxRounds: number;
    memberUserIds: string[];
    emitWs?: boolean;
  }): Promise<void> {
    if (this.closed) return;
    await this.dbContext.query(
      `UPDATE group_collab_runs
       SET status = $1, current_round = $2, queue_bot_ids = '[]'::jsonb, finished_at = NOW()
       WHERE id = $3 AND status = 'running'`,
      [params.status, params.currentRound, params.runId]
    );
    if (params.emitWs !== false) {
      this.emitCollabState(params.memberUserIds, {
        conversationId: params.conversationId,
        runId: params.runId,
        mode: params.mode,
        status: params.status,
        currentRound: params.currentRound,
        maxRounds: params.maxRounds,
        activeBotId: null,
        activeBotName: null,
      });
    }
  }

  private emitCollabState(
    memberUserIds: string[],
    payload: GroupCollabStateDto
  ): void {
    this.clientHub.sendToUsers(memberUserIds, 'group.collab.state', payload);
  }

  private async insertSystemNotice(
    conversationId: string,
    memberUserIds: string[],
    content: string,
    meta: Record<string, unknown>
  ): Promise<void> {
    if (this.closed) return;
    const saved = await this.dbContext.query<ChatMessageRow & Record<string, unknown>>(
      `INSERT INTO chat_messages (conversation_id, sender_type, content, meta_json)
       VALUES ($1, 'system', $2, $3::jsonb)
       RETURNING id, conversation_id, sender_type, sender_user_id, sender_bot_id, content, mentions_json, client_msg_id, meta_json, created_at`,
      [conversationId, content, JSON.stringify(meta)]
    );
    const sysMsg = toChatMessageDto({ ...saved[0], sender_name: '系统' });
    this.clientHub.sendToUsers(memberUserIds, 'chat.message', {
      conversationId,
      message: sysMsg,
    });
  }
}
