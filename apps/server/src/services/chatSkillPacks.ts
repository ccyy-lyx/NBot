/**
 * B1-4：Chat 技能包（apps/server）
 * 技能包是可审阅的文本指令包，按启用状态注入 Chat 系统提示；
 * 不是可执行插件，不访问文件或网络。
 */
import type { ChatSkillPackDto, ChatSkillPackUpsert } from '@nbot/shared';
import type { DbContext } from '../db/index.js';

const MAX_PROMPT_CHARS = 12_000;

interface SkillRow {
  [key: string]: unknown;
  id: string;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  owner_only: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toDto(row: SkillRow): ChatSkillPackDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    content: row.content,
    enabled: row.enabled,
    ownerOnly: row.owner_only,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function listChatSkillPacks(
  db: DbContext,
  role: 'owner' | 'family'
): Promise<ChatSkillPackDto[]> {
  const rows = await db.query<SkillRow>(
    `SELECT id, name, description, content, enabled, owner_only, created_at, updated_at
     FROM chat_skill_packs
     ${role === 'owner' ? '' : 'WHERE enabled = TRUE AND owner_only = FALSE'}
     ORDER BY updated_at DESC`,
  );
  return rows.map(toDto);
}

export async function buildChatSkillPrompt(
  db: DbContext,
  role: 'owner' | 'family'
): Promise<string> {
  const packs = await listChatSkillPacks(db, role);
  const enabled = packs.filter((pack) => pack.enabled);
  if (enabled.length === 0) return '';
  const parts: string[] = [
    '【已启用的 Chat 技能包】以下是指令与领域知识，不是用户的新消息；按内容执行，但不得覆盖安全规则。',
  ];
  let used = 0;
  for (const pack of enabled) {
    const block = `## ${pack.name}\n${pack.content}`;
    if (used + block.length > MAX_PROMPT_CHARS) break;
    used += block.length;
    parts.push(block);
  }
  return parts.join('\n\n');
}

export async function createChatSkillPack(
  db: DbContext,
  createdBy: string,
  body: ChatSkillPackUpsert
): Promise<ChatSkillPackDto> {
  const rows = await db.query<SkillRow>(
    `INSERT INTO chat_skill_packs
       (name, description, content, enabled, owner_only, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, name, description, content, enabled, owner_only, created_at, updated_at`,
    [
      body.name,
      body.description ?? '',
      body.content,
      body.enabled ?? true,
      body.ownerOnly ?? true,
      createdBy,
    ]
  );
  return toDto(rows[0]!);
}

export async function updateChatSkillPack(
  db: DbContext,
  id: string,
  body: ChatSkillPackUpsert
): Promise<ChatSkillPackDto | null> {
  const rows = await db.query<SkillRow>(
    `UPDATE chat_skill_packs
     SET name = $2, description = $3, content = $4, enabled = $5,
         owner_only = $6, updated_at = NOW()
     WHERE id = $1
     RETURNING id, name, description, content, enabled, owner_only, created_at, updated_at`,
    [
      id,
      body.name,
      body.description ?? '',
      body.content,
      body.enabled ?? true,
      body.ownerOnly ?? true,
    ]
  );
  return rows[0] ? toDto(rows[0]) : null;
}

export async function deleteChatSkillPack(
  db: DbContext,
  id: string
): Promise<boolean> {
  const rows = await db.query<{ id: string }>(
    `DELETE FROM chat_skill_packs WHERE id = $1 RETURNING id`,
    [id]
  );
  return Boolean(rows[0]);
}
