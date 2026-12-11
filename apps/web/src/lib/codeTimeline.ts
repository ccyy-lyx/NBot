/**
 * Code 会话时间轴（O8）
 * 只把 owner（用户）消息作为一轮的锚点；预览取该轮最后一条 agent 正文。
 * 纯函数，便于单测；不做 Markdown 渲染，避免长代码/表格拖慢导轨。
 */
import type { CodeMessageDto } from '@nbot/shared';

export interface CodeTimelineItem {
  /** owner 消息 id，用于 DOM 锚点与跳转 */
  messageId: string;
  /** 用户提问纯文本（最多 120 字） */
  title: string;
  /** 该轮最后一条助手正文摘要（最多 180 字） */
  summary: string;
}

const MAX_TITLE = 120;
const MAX_SUMMARY = 180;

/** 去掉常见 Markdown 标记，保留可读文本；不追求完整解析。 */
export function plainPreview(text: string, limit: number): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= limit) return plain;
  return `${plain.slice(0, limit - 1)}…`;
}

export function deriveCodeTimelineItems(
  messages: readonly CodeMessageDto[]
): CodeTimelineItem[] {
  const ownerIndexes: number[] = [];
  messages.forEach((message, index) => {
    if (message.senderType === 'owner') ownerIndexes.push(index);
  });
  if (ownerIndexes.length < 2) return [];

  return ownerIndexes.map((ownerIndex, index) => {
    const nextOwnerIndex = ownerIndexes[index + 1] ?? messages.length;
    const owner = messages[ownerIndex];
    let summary = '';
    for (let i = nextOwnerIndex - 1; i > ownerIndex; i -= 1) {
      const candidate = messages[i];
      if (candidate.senderType !== 'agent') continue;
      const text = plainPreview(candidate.content, MAX_SUMMARY);
      if (text) {
        summary = text;
        break;
      }
    }
    return {
      messageId: owner.id,
      title: plainPreview(owner.content, MAX_TITLE) || '（附件或空消息）',
      summary,
    };
  });
}

/** 长会话刻度过多时按比例抽样，保留首尾，避免导轨挤成一条线。 */
export function sampleTimelineItems(
  items: readonly CodeTimelineItem[],
  maxTicks = 40
): Array<{ item: CodeTimelineItem; index: number }> {
  if (items.length <= maxTicks) {
    return items.map((item, index) => ({ item, index }));
  }
  const step = (items.length - 1) / (maxTicks - 1);
  const indexes = new Set<number>();
  for (let i = 0; i < maxTicks; i += 1) {
    indexes.add(Math.round(i * step));
  }
  return [...indexes].sort((a, b) => a - b).map((index) => ({
    item: items[index],
    index,
  }));
}
