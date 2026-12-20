import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessageDto, ChatPdfCardDto, ChatPdfDraftDto, ConversationDto, SendMessageReq, UserSummary, WsEvent } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

const familyId = '11111111-1111-4111-8111-111111111111';
const botId = '22222222-2222-4222-8222-222222222222';
const ownerId = '33333333-3333-4333-8333-333333333333';
const date = '2026-12-14T00:00:00Z';
const family: UserSummary = {
  id: familyId, username: 'family', displayName: '家人', role: 'family', status: 'active', avatarColor: 'purple',
};
const owner: UserSummary = {
  id: ownerId, username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const dm: ConversationDto = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  kind: 'dm',
  title: '出行助手',
  createdBy: familyId,
  groupMode: 'A',
  coordinatorBotId: null,
  maxRounds: 5,
  members: [
    { memberType: 'user', id: familyId, name: '家人', role: 'family', avatarColor: 'purple' },
    { memberType: 'bot', id: botId, name: '出行助手', visibility: 'family_shared', avatarColor: 'teal' },
  ],
  createdAt: date,
  updatedAt: date,
};
const group: ConversationDto = {
  ...dm,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  kind: 'group',
  title: '家庭群',
  members: [
    dm.members[0]!,
    { memberType: 'user', id: owner.id, name: owner.displayName, role: owner.role, avatarColor: owner.avatarColor },
    { ...dm.members[1]!, name: '家庭助手' },
  ],
};
const otherGroup = { ...group, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', title: '另一个群' };
const disclosure = '文件会上传到 NBot，提取的文字可能会发给当前使用的模型服务。';
const forbidden = '你无权在此会话中使用这个附件';
const tripCard: ChatPdfCardDto = {
  kind: 'pdf', source: 'local_upload', displayName: '春游通知.pdf', sizeBytes: 240_000, pageCount: 3, status: 'readable', truncated: true,
};
const dinnerCard: ChatPdfCardDto = { ...tripCard, displayName: '周六安排.pdf', pageCount: 2, truncated: false };

function success(data: unknown, status = 200) {
  return Response.json({ ok: true, data }, { status });
}

function denial() {
  // 模拟不可信错误详情，确认前端只显示固定权限文案。
  return { ok: false, error: { code: 'PDF_ATTACHMENT_FORBIDDEN', message: 'C:\\private\\hidden.pdf', userMessage: 'C:\\private\\hidden.pdf' } };
}

class UploadRequest {
  static requests: UploadRequest[] = [];

  upload: {
    onprogress?: (event: ProgressEvent) => void;
    onload?: () => void;
  } = {};
  onload?: () => void;
  onabort?: () => void;
  onerror?: () => void;
  status = 0;
  response: unknown;
  method = '';
  url = '';
  body?: FormData;
  headers = new Headers();

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers.set(name, value);
  }

  send(form: FormData) {
    this.body = form;
    UploadRequest.requests.push(this);
  }

  abort = vi.fn(() => this.onabort?.());

  progress(loaded: number, total: number) {
    act(() => this.upload.onprogress?.(new ProgressEvent('progress', { lengthComputable: true, loaded, total })));
  }

  complete(status: number, response: unknown) {
    this.status = status;
    this.response = response;
    act(() => this.onload?.());
  }

  get id() {
    return this.url.split('/').at(-1)!;
  }
}

function draftDto(upload: UploadRequest, card: ChatPdfCardDto, status: ChatPdfDraftDto['status'] = 'readable'): ChatPdfDraftDto {
  return {
    draftId: upload.id, displayName: card.displayName, sizeBytes: card.sizeBytes, pageCount: card.pageCount,
    status, truncated: card.truncated, expiresAt: '2099-01-01T00:00:00Z', failure: null,
  };
}

function message(conversation: ConversationDto, sender: UserSummary | 'bot', content: string, id: string, pdf?: ChatPdfCardDto): ChatMessageDto {
  return {
    id, conversationId: conversation.id, senderType: sender === 'bot' ? 'bot' : 'user',
    senderUserId: sender === 'bot' ? null : sender.id,
    senderBotId: sender === 'bot' ? botId : null,
    senderName: sender === 'bot' ? conversation.members.at(-1)?.name : sender.displayName,
    content, mentions: [], clientMsgId: null, meta: pdf ? { pdf } : {}, createdAt: date,
  };
}

function mockHub({
  send = (cid, body) => success({ userMessage: message(cid === dm.id ? dm : group, family, body.content, body.clientMsgId) }, 201),
  getDraft = () => Response.json(denial(), { status: 403 }),
  history = () => success({ items: [] }),
}: {
  send?: (cid: string, body: SendMessageReq) => Response | Promise<Response>;
  getDraft?: (path: string) => Response;
  history?: (cid: string) => Response | Promise<Response>;
} = {}) {
  const requests = { sends: [] as Array<{ cid: string; body: SendMessageReq }>, gets: [] as string[], deletes: [] as string[] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(String(input), window.location.origin).pathname;
    const parts = path.split('/');
    if (path === '/api/v1/conversations') return success({ items: [dm, group, otherGroup] });
    if (path.endsWith('/messages') && parts[3] === 'conversations') {
      const cid = parts[4]!;
      if (init?.method !== 'POST') return history(cid);
      const body = JSON.parse(String(init.body)) as SendMessageReq;
      requests.sends.push({ cid, body });
      return send(cid, body);
    }
    if (path.includes('/pdf-drafts/')) {
      if (init?.method === 'DELETE') {
        requests.deletes.push(path);
        return success({ cancelled: true });
      }
      requests.gets.push(path);
      return getDraft(path);
    }
    return success({ items: [] });
  });
  return requests;
}

function WsBridge({ register }: { register: (emit: (event: WsEvent) => void) => void }) {
  const { emitWsEventForTest } = useAuth();
  useEffect(() => register(emitWsEventForTest), [emitWsEventForTest, register]);
  return null;
}

function openChat(conversation: ConversationDto, user = family) {
  let emit: ((event: WsEvent) => void) | undefined;
  const app = render(
    <AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: `test-${user.role}`, refreshToken: 'test-refresh', user, loginInstanceId: 'login-chatpdf-1', credentialRevision: 1, sid: null, dataEpoch: null }}>
      <AppContent initialPath={`/chat/${conversation.id}`} />
      <WsBridge register={(fn) => { emit = fn; }} />
    </AuthProvider>
  );
  return {
    ...app,
    event: (type: string, payload: object) => act(() => emit?.({ type, payload, timestamp: date })),
  };
}

function selectFile(name: string) {
  const file = new File(['test PDF'], name, { type: 'application/pdf' });
  return userEvent.upload(screen.getByLabelText('选择 PDF 文件'), file);
}

function latestUpload() {
  const request = UploadRequest.requests.at(-1);
  if (!request) throw new Error('预期浏览器发起 PDF 上传');
  return request;
}

function finishUpload(card = tripCard, status: ChatPdfDraftDto['status'] = 'readable') {
  const upload = latestUpload();
  upload.complete(201, { ok: true, data: draftDto(upload, card, status) });
  return upload;
}

const composer = () => screen.getByRole('textbox', { name: '消息输入框' });
const sendButton = () => screen.getByRole('button', { name: '发送消息' });
const remove = () => userEvent.click(screen.getByRole('button', { name: '移除 PDF' }));

beforeEach(() => {
  UploadRequest.requests = [];
  vi.stubGlobal('XMLHttpRequest', UploadRequest);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

describe('聊天 PDF', () => {
  // M1-A 单聊早到的数字实时首包能接上字符串 HTTP 回执，并保留来源卡。
  it('M1-A 展示真实上传进度、读取、春游回答及来源', async () => {
    let acknowledge!: (response: Response) => void;
    const requests = mockHub({ send: () => new Promise((resolve) => { acknowledge = resolve; }) });
    const chat = openChat(dm);
    expect(await screen.findByRole('button', { name: '添加 PDF' })).toBeEnabled();
    expect(screen.getByText(disclosure)).toBeVisible();
    const picker = vi.spyOn(screen.getByLabelText('选择 PDF 文件'), 'click');
    await userEvent.click(screen.getByRole('button', { name: '添加 PDF' }));
    expect(picker).toHaveBeenCalledOnce();
    await selectFile(tripCard.displayName);
    const upload = latestUpload();
    expect(upload.method).toBe('POST');
    expect(upload.url).toBe(`/api/v1/conversations/${dm.id}/pdf-drafts/${upload.id}`);
    expect(upload.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(upload.headers.get('Authorization')).toBe('Bearer test-family');
    expect((upload.body?.get('file') as File).name).toBe(tripCard.displayName);
    expect(Array.from(upload.body!.keys())).toEqual(['file']);
    upload.progress(24, 100);
    expect(screen.getByRole('progressbar', { name: 'PDF 上传进度' })).toHaveAttribute('value', '24');
    expect(screen.getByText('PDF 上传中 24%')).toBeVisible();
    expect(sendButton()).toBeDisabled();
    act(() => upload.upload.onload?.());
    expect(screen.getByText('PDF 读取中…')).toBeVisible();
    finishUpload();
    expect(await screen.findByText('3 页 · 240 KB · 可读')).toBeVisible();
    expect(screen.getByText('只读取了前一部分')).toBeVisible();
    expect(requests.sends).toHaveLength(0);

    await userEvent.type(composer(), '在哪集合，几点');
    await userEvent.click(sendButton());
    expect(requests.sends[0]).toMatchObject({ cid: dm.id, body: { content: '在哪集合，几点', pdfDraftId: upload.id } });
    chat.event('chat.delta', { conversationId: dm.id, streamId: 24, delta: '集合地点是东门' });
    expect(await screen.findByText('集合地点是东门')).toBeVisible();
    const sent = message(dm, family, '在哪集合，几点', 'trip-user', tripCard);
    chat.event('chat.message', { conversationId: dm.id, message: sent });
    await act(async () => acknowledge(success({ userMessage: sent, streamId: '24' }, 201)));
    expect(screen.getByText('集合地点是东门')).toBeVisible();
    expect(screen.getByText('本地上传 · 3 页 · 可读')).toBeVisible();
    expect(screen.getAllByText(tripCard.displayName)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '移除 PDF' })).not.toBeInTheDocument();
    chat.event('chat.delta', { conversationId: dm.id, streamId: 23, delta: '旧流的内容' });
    chat.event('chat.done', { conversationId: dm.id, streamId: 23 });
    chat.event('chat.delta', { conversationId: dm.id, streamId: 24, delta: '，时间是 08:40。' });
    const answer = '集合地点是东门，时间是 08:40。';
    expect(screen.getByText(answer)).toBeVisible();
    expect(screen.queryByText(/旧流的内容/)).not.toBeInTheDocument();
    chat.event('chat.done', { conversationId: dm.id, streamId: 24, message: message(dm, 'bot', answer, 'trip-bot') });
    expect(screen.getByText(answer)).toBeVisible();
    expect(screen.queryByRole('button', { name: '停止生成' })).not.toBeInTheDocument();

    await userEvent.type(composer(), '谢谢');
    await userEvent.click(sendButton());
    expect(requests.sends[1]?.body).not.toHaveProperty('pdfDraftId');
    await act(async () => acknowledge(success({ userMessage: message(dm, family, '谢谢', 'trip-next') }, 201)));
  });

  // 快速完成的实时流先到时，随后到达的 HTTP 回执只确认用户消息。
  it('实时终态先于字符串回执时不复活已完成的流', async () => {
    let acknowledge!: (response: Response) => void;
    mockHub({ send: () => new Promise((resolve) => { acknowledge = resolve; }) });
    const chat = openChat(dm);
    await screen.findByRole('button', { name: '添加 PDF' });
    await selectFile(tripCard.displayName);
    finishUpload();
    await screen.findByText(tripCard.displayName);
    await userEvent.click(sendButton());
    const answer = message(dm, 'bot', '集合地点是东门。', 'fast-answer');
    chat.event('chat.delta', { conversationId: dm.id, streamId: 24, delta: answer.content });
    chat.event('chat.done', { conversationId: dm.id, streamId: 24, message: answer });
    const sent = message(dm, family, '发送了一份 PDF', 'fast-pdf', tripCard);
    await act(async () => acknowledge(success({ userMessage: sent, streamId: '24' }, 201)));
    expect(screen.getByText(answer.content)).toBeVisible();
    expect(screen.getByText(tripCard.displayName)).toBeVisible();
    expect(screen.queryByRole('button', { name: '停止生成' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '移除 PDF' })).not.toBeInTheDocument();
  });

  // M1-B 主人通过 HTTP 回执看到卡片，家人通过实时事件和历史看到同一张卡片。
  it('M1-B 在发送前告知家庭群范围，点名发送并在两位成员端展示一致卡片', async () => {
    const sent = message(group, owner, '@家庭助手 晚饭几点？', 'dinner-user', dinnerCard);
    const answer = message(group, 'bot', '晚饭 18:30。', 'dinner-bot');
    let historyRelease!: (response: Response) => void;
    const requests = mockHub({
      send: () => success({ userMessage: sent, collabRunId: 'dinner-run' }, 201),
      history: () => new Promise((resolve) => { historyRelease = resolve; }),
    });
    const ownerView = openChat(group, owner);
    expect(await screen.findByText(disclosure)).toBeVisible();
    expect(screen.getByText('群成员可见已发送附件的文件名和读取状态。')).toBeVisible();
    await selectFile(dinnerCard.displayName);
    const upload = finishUpload(dinnerCard);
    await screen.findByText(dinnerCard.displayName);
    await userEvent.type(composer(), sent.content);
    await userEvent.click(sendButton());
    expect(requests.sends).toHaveLength(1);
    expect(requests.sends[0]).toMatchObject({ cid: group.id, body: { pdfDraftId: upload.id, mentionBotIds: [botId], triggerCollab: false } });
    ownerView.event('chat.message', { conversationId: group.id, message: sent });
    ownerView.event('chat.delta', { conversationId: group.id, streamId: 100_001, delta: '晚饭 18:30。' });
    ownerView.event('chat.done', { conversationId: group.id, streamId: 100_001, message: answer });
    const ownerCard = screen.getByText(dinnerCard.displayName).parentElement?.textContent;
    expect(ownerCard).toBe('周六安排.pdf本地上传 · 2 页 · 可读');
    expect(screen.getByText(answer.content)).toBeVisible();
    ownerView.unmount();

    const familyView = openChat(group);
    await screen.findByRole('button', { name: '添加 PDF' });
    familyView.event('chat.message', { conversationId: group.id, message: sent });
    familyView.event('chat.delta', { conversationId: group.id, streamId: 100_001, delta: '晚饭 ' });
    familyView.event('chat.delta', { conversationId: group.id, streamId: 100_001, delta: '18:30。' });
    expect(screen.getByText(answer.content)).toBeVisible();
    familyView.event('chat.done', { conversationId: group.id, streamId: 100_001, message: answer });
    await act(async () => historyRelease(success({ items: [] })));
    expect(screen.getByText(dinnerCard.displayName).parentElement?.textContent).toBe(ownerCard);
    expect(screen.getByText(answer.content)).toBeVisible();
    familyView.unmount();

    openChat(group);
    await screen.findByRole('button', { name: '添加 PDF' });
    await act(async () => historyRelease(success({ items: [sent, answer] })));
    expect(screen.getByText(dinnerCard.displayName).parentElement?.textContent).toBe(ownerCard);
  });

  // M1-C 读取和提交被拒时没有元数据，原群问题文字仍可编辑和发送。
  it('M1-C 处理附件 403，保留原群草稿文字并隔离切换后的附件', async () => {
    const requests = mockHub({ send: (cid, body) => body.pdfDraftId
      ? Response.json(denial(), { status: 403 })
      : success({ userMessage: message(cid === group.id ? group : otherGroup, family, body.content, body.clientMsgId) }) });
    openChat(group);
    await screen.findByRole('button', { name: '添加 PDF' });
    await userEvent.type(composer(), '原群的问题');
    await selectFile('hidden.pdf');
    const rejectedRead = latestUpload();
    act(() => rejectedRead.onerror?.());
    expect(await screen.findByText(new RegExp(forbidden))).toBeVisible();
    expect(requests.gets).toEqual([rejectedRead.url]);
    expect(screen.queryByText(/hidden\.pdf/)).not.toBeInTheDocument();
    expect(requests.sends).toHaveLength(0);

    await selectFile(dinnerCard.displayName);
    finishUpload(dinnerCard);
    await screen.findByText(dinnerCard.displayName);
    await userEvent.click(sendButton());
    expect(await screen.findByText(new RegExp(forbidden))).toBeVisible();
    expect(composer()).toHaveValue('原群的问题');
    expect(screen.queryByText(dinnerCard.displayName)).not.toBeInTheDocument();
    expect(screen.queryByText(/hidden\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByText('查看主人排查详情')).not.toBeInTheDocument();

    await userEvent.click(screen.getByText(otherGroup.title));
    expect(composer()).toHaveValue('');
    expect(screen.queryByText(new RegExp(forbidden))).not.toBeInTheDocument();
    await userEvent.type(composer(), '另一群的问题');
    await userEvent.click(sendButton());
    expect(requests.sends[1]).toMatchObject({ cid: otherGroup.id, body: { content: '另一群的问题' } });
    expect(requests.sends[1]?.body).not.toHaveProperty('pdfDraftId');
    await userEvent.click(screen.getByText(group.title));
    expect(composer()).toHaveValue('原群的问题');
    expect(screen.queryByRole('button', { name: '移除 PDF' })).not.toBeInTheDocument();
    await userEvent.click(sendButton());
    expect(requests.sends[2]).toMatchObject({ cid: group.id, body: { content: '原群的问题' } });
    expect(requests.sends[2]?.body).not.toHaveProperty('pdfDraftId');
  });

  // 空态正常发文字，也允许后续发一条只有可读 PDF 的消息。
  it('支持无附件文字和无文字 PDF，两次发送各自独立', async () => {
    const requests = mockHub();
    openChat(dm);
    await screen.findByRole('button', { name: '添加 PDF' });
    expect(sendButton()).toBeDisabled();
    await userEvent.type(composer(), '普通文字');
    await userEvent.click(sendButton());
    expect(await screen.findByText('普通文字')).toBeVisible();
    expect(requests.sends[0]?.body).not.toHaveProperty('pdfDraftId');
    await selectFile(tripCard.displayName);
    const upload = finishUpload();
    await screen.findByText(tripCard.displayName);
    expect(composer()).toHaveValue('');
    await userEvent.click(sendButton());
    expect(requests.sends[1]?.body).toMatchObject({ content: '', pdfDraftId: upload.id });
  });

  // 扫描件给出现有图片入口，成功添加图片后移除扫描件并保留问题。
  it('为 no_text 提供图片入口并正常发送转成图片的页面', async () => {
    const requests = mockHub();
    openChat(dm);
    await screen.findByRole('button', { name: '添加 PDF' });
    await userEvent.type(composer(), '请看这一页');
    await selectFile('扫描件.pdf');
    const upload = finishUpload({ ...tripCard, displayName: '扫描件.pdf', truncated: false }, 'no_text');
    expect(await screen.findByText(/未提取到文字/)).toBeVisible();
    expect(screen.getByText('可能是扫描件，可以把需要的页面转成图片再发送')).toBeVisible();
    expect(sendButton()).toBeDisabled();
    const imageFileInput = screen.getByLabelText('选择图片文件');
    const imagePicker = vi.spyOn(imageFileInput, 'click');
    await userEvent.click(screen.getByRole('button', { name: '选择图片' }));
    expect(imagePicker).toHaveBeenCalledOnce();
    await userEvent.upload(imageFileInput, new File(['GIF89a'], '扫描页.gif', { type: 'image/gif' }));
    expect(await screen.findByAltText('待发送图片')).toBeVisible();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(requests.deletes).toContain(upload.url);
    await userEvent.click(sendButton());
    expect(requests.sends[0]?.body).toMatchObject({ content: '请看这一页', images: [{ mime: 'image/gif' }] });
    expect(requests.sends[0]?.body).not.toHaveProperty('pdfDraftId');
  });

  // 网络查询复用原编号，显式重试或重新选择生成新编号，PDF 与图文可以同发。
  it('同一上传恢复查询复用草稿编号，显式重试分配新编号并支持图文共存', async () => {
    const requests = mockHub({ getDraft: () => success(draftDto(latestUpload(), tripCard, 'reading')) });
    openChat(dm);
    await screen.findByRole('button', { name: '添加 PDF' });
    await selectFile(tripCard.displayName);
    const first = latestUpload();
    act(() => first.onerror?.());
    await waitFor(() => expect(requests.gets).toEqual([first.url]));
    await remove();
    expect(first.abort).not.toHaveBeenCalled(); // HTTP 已报告网络中断。
    expect(requests.deletes).toContain(first.url);

    await selectFile(tripCard.displayName);
    const failed = latestUpload();
    expect(failed.id).not.toBe(first.id);
    failed.complete(422, { ok: false, error: { code: 'PDF_ENCRYPTED', message: 'private stack', userMessage: 'private stack' } });
    expect(await screen.findByText(/这个 PDF 受密码保护/)).toBeVisible();
    expect(screen.queryByText(/private stack/)).not.toBeInTheDocument();
    expect(requests.sends).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: '重试读取 PDF' }));
    const retry = finishUpload();
    expect(retry.id).not.toBe(failed.id);
    await screen.findByText(tripCard.displayName);
    await userEvent.type(composer(), '对照这页图片');
    await userEvent.upload(screen.getByLabelText('选择图片文件'), new File(['GIF89a'], '对照.gif', { type: 'image/gif' }));
    await screen.findByAltText('待发送图片');
    await userEvent.click(sendButton());
    expect(requests.sends[0]?.body).toMatchObject({ content: '对照这页图片', pdfDraftId: retry.id, images: [{ mime: 'image/gif' }] });
  });

  // 上传中切会话立即中止，迟到的读取回执不能污染另一个会话或原会话的新草稿。
  it('切换会话中止在途上传，忽略迟到回执并保留原文字', async () => {
    const requests = mockHub();
    openChat(dm);
    await screen.findByRole('button', { name: '添加 PDF' });
    await userEvent.type(composer(), '回来的问题');
    await selectFile(tripCard.displayName);
    const upload = latestUpload();
    await userEvent.click(screen.getByText(group.title));
    expect(upload.abort).toHaveBeenCalledOnce();
    expect(requests.deletes).toContain(upload.url);
    upload.complete(201, { ok: true, data: draftDto(upload, tripCard) });
    expect(screen.queryByText(tripCard.displayName)).not.toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    const sidebar = within(screen.getByRole('complementary'));
    await userEvent.click(sidebar.getByText(dm.title, { selector: 'button span' }));
    expect(composer()).toHaveValue('回来的问题');
    expect(screen.queryByRole('button', { name: '移除 PDF' })).not.toBeInTheDocument();
  });
});
