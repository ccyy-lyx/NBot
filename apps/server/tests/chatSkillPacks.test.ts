import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  buildChatSkillPrompt,
  createChatSkillPack,
  deleteChatSkillPack,
  listChatSkillPacks,
  updateChatSkillPack,
} from '../src/services/chatSkillPacks.js';

async function createBase() {
  const bundle = await createApp({
    databaseUrl: 'pglite://memory',
    logger: false,
    masterKey: 'nbot-b14-skill-master-key-32bytes!',
    jwtSecret: 'nbot-b14-skill-jwt-secret-32bytes!',
    workerToken: 'nbot-b14-skill-worker-token-2026!',
  });
  const owner = await bundle.dbContext.query<{ id: string }>(
    `INSERT INTO users (username, display_name, role)
     VALUES ('owner_b14', '主人', 'owner') RETURNING id`
  );
  return { bundle, ownerId: owner[0]!.id };
}

describe('B1-4 Chat 技能包', () => {
  it('主人专属包不对家人注入，共享包对家人可见', async () => {
    const { bundle, ownerId } = await createBase();
    try {
      const ownerPack = await createChatSkillPack(bundle.dbContext, ownerId, {
        name: '主人专属',
        description: '',
        content: '只给主人看的规则',
        enabled: true,
        ownerOnly: true,
      });
      const sharedPack = await createChatSkillPack(bundle.dbContext, ownerId, {
        name: '家庭共享',
        description: '菜谱',
        content: '做菜先少放盐',
        enabled: true,
        ownerOnly: false,
      });

      const ownerList = await listChatSkillPacks(bundle.dbContext, 'owner');
      expect(ownerList.map((item) => item.name)).toEqual(
        expect.arrayContaining(['主人专属', '家庭共享'])
      );
      const familyList = await listChatSkillPacks(bundle.dbContext, 'family');
      expect(familyList.map((item) => item.name)).toEqual(['家庭共享']);

      const ownerPrompt = await buildChatSkillPrompt(bundle.dbContext, 'owner');
      expect(ownerPrompt).toContain('只给主人看的规则');
      expect(ownerPrompt).toContain('做菜先少放盐');
      const familyPrompt = await buildChatSkillPrompt(
        bundle.dbContext,
        'family'
      );
      expect(familyPrompt).not.toContain('只给主人看的规则');
      expect(familyPrompt).toContain('做菜先少放盐');

      await updateChatSkillPack(bundle.dbContext, sharedPack.id, {
        name: sharedPack.name,
        description: sharedPack.description,
        content: sharedPack.content,
        enabled: false,
        ownerOnly: sharedPack.ownerOnly,
      });
      const disabledPrompt = await buildChatSkillPrompt(
        bundle.dbContext,
        'family'
      );
      expect(disabledPrompt).toBe('');

      expect(await deleteChatSkillPack(bundle.dbContext, ownerPack.id)).toBe(
        true
      );
      expect(await deleteChatSkillPack(bundle.dbContext, ownerPack.id)).toBe(
        false
      );
    } finally {
      await bundle.app.close();
    }
  });
});
