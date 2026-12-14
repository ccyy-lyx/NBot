import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CodeSendQueueDeleteDto, CodeSendQueueListDto } from '@nbot/shared';
import { NBotApiClient } from '../src/lib/api';
import { useCodeSendQueue } from '../src/hooks/useCodeSendQueue';

/**
 * S3：运行中排队止血的可测试核心。
 * 队列必须严格 FIFO；删除中间项不能改变后续项身份；失败不自动重投。
 */
function makeInput(content: string) {
  return {
    content,
    clientMsgId: `client-${content}`,
    workflowSkill: 'auto' as const,
  };
}

function setup(sendCodeMessage: ReturnType<typeof vi.fn>) {
  const onSent = vi.fn();
  const onQueued = vi.fn();
  const onError = vi.fn();
  const hook = renderHook(() =>
    useCodeSendQueue({
      api: { sendCodeMessage } as unknown as NBotApiClient,
      onSent,
      onQueued,
      onError,
    })
  );
  return { ...hook, onSent, onQueued, onError };
}

const okResult = {
  message: { id: 'msg-1' },
  concurrentWarningCount: 1,
} as never;

function serverQueueItem(
  content: string,
  status: 'queued' | 'sending' = 'queued'
) {
  return {
    id: `server-${content}`,
    sessionId: 's1',
    clientMsgId: `client-${content}`,
    content,
    workflowSkill: 'auto' as const,
    attachments: [],
    status,
    position: 1,
    createdAt: '2026-12-13T00:00:00.000Z',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

describe('S3 运行中发送队列', () => {
  it('恢复 Hub 快照时保留 sending 状态和服务端身份', async () => {
    const api = {
      sendCodeMessage: vi.fn(),
      listCodeSendQueue: vi.fn().mockResolvedValue({
        items: [serverQueueItem('第一条', 'sending')],
      }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));

    await act(async () => { await result.current.hydrate('s1'); });

    expect(result.current.bySession.s1).toMatchObject([{
      clientMsgId: 'client-第一条',
      serverId: 'server-第一条',
      serverManaged: true,
      status: 'sending',
    }]);
  });

  it('收到的 Hub 队首排在尚未同步的本地队列项之前', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const api = {
      sendCodeMessage,
      listCodeSendQueue: vi.fn().mockResolvedValue({
        items: [serverQueueItem('服务端队首', 'sending')],
      }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));

    act(() => { result.current.enqueue('s1', makeInput('本地任务')); });
    await act(async () => { await result.current.hydrate('s1'); });

    expect(result.current.bySession.s1.map((item) => item.clientMsgId))
      .toEqual(['client-服务端队首', 'client-本地任务']);
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).not.toHaveBeenCalled();
  });

  it('本地保留排队项与实时 sending 同批发生时采用较新状态', () => {
    const { result } = setup(vi.fn());
    act(() => {
      result.current.retainServerQueued('s1', makeInput('第一条'), 'queued');
      result.current.applyServerStatus('s1', 'client-第一条', 'sending');
    });
    expect(result.current.bySession.s1[0].status).toBe('sending');
  });

  it('重连查询确认 sent 后移除托管项，保留本地项并推进下一队首', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const listCodeSendQueue = vi.fn()
      .mockResolvedValueOnce({ items: [serverQueueItem('第一条', 'sending')] })
      .mockResolvedValueOnce({ items: [], statuses: { 'client-第一条': { status: 'sent' } } });
    const api = { sendCodeMessage, listCodeSendQueue } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));

    act(() => { result.current.retainServerQueued('s1', makeInput('第一条'), 'sending'); });
    await waitFor(() => expect(result.current.bySession.s1?.[0]?.serverId).toBe('server-第一条'));
    act(() => { result.current.enqueue('s1', makeInput('第二条')); });
    await act(async () => { await result.current.hydrate('s1'); });

    expect(result.current.bySession.s1.map((item) => item.clientMsgId)).toEqual(['client-第二条']);
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
    expect(sendCodeMessage.mock.calls[0][1].clientMsgId).toBe('client-第二条');
  });

  it('恢复快照读取期间收到 sending 事件时，不让旧 queued 快照覆盖', async () => {
    const pending = deferred<{ items: ReturnType<typeof serverQueueItem>[] }>();
    const api = {
      sendCodeMessage: vi.fn(),
      listCodeSendQueue: vi.fn().mockResolvedValueOnce({
        items: [serverQueueItem('第一条')],
      }).mockReturnValueOnce(pending.promise).mockResolvedValue({
        items: [serverQueueItem('第一条', 'sending')],
      }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));

    await act(async () => { await result.current.hydrate('s1'); });
    let recovery!: Promise<void>;
    act(() => { recovery = result.current.hydrate('s1'); });
    act(() => { result.current.applyServerStatus('s1', 'client-第一条', 'sending'); });
    await act(async () => {
      pending.resolve({ items: [serverQueueItem('第一条', 'queued')] });
      await recovery;
    });

    expect(result.current.bySession.s1[0].status).toBe('sending');
  });

  it('快照响应后、React 提交前收到新项 sending 事件时不丢失该项', async () => {
    const pending = deferred<{ items: ReturnType<typeof serverQueueItem>[] }>();
    const api = {
      sendCodeMessage: vi.fn(),
      listCodeSendQueue: vi.fn().mockReturnValueOnce(pending.promise),
    } as unknown as NBotApiClient;
    const onSyncSuccess = vi.fn();
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(), onSyncSuccess,
    }));

    let recovery!: Promise<void>;
    await act(async () => {
      result.current.enqueue('s2', makeInput('其他会话'));
      recovery = result.current.hydrate('s1');
      pending.resolve({ items: [serverQueueItem('第一条', 'queued')] });
      await recovery;
      result.current.applyServerStatus('s1', 'client-第一条', 'sending');
    });

    expect(result.current.bySession.s1).toMatchObject([{
      clientMsgId: 'client-第一条', status: 'sending',
    }]);
    expect(onSyncSuccess).toHaveBeenCalledWith('s1');
  });

  it('删除本地项发生在恢复查询期间时，旧快照不得重新加入该项', async () => {
    const pending = deferred<{ items: ReturnType<typeof serverQueueItem>[] }>();
    const listCodeSendQueue = vi.fn()
      .mockResolvedValueOnce({ items: [serverQueueItem('第一条')] })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ items: [] });
    const api = {
      sendCodeMessage: vi.fn(),
      listCodeSendQueue,
      deleteCodeSendQueueItem: vi.fn().mockResolvedValue({ deletedId: 'server-第一条', deleted: true, status: 'deleted' }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));

    await act(async () => { await result.current.hydrate('s1'); });
    let recovery!: Promise<void>;
    act(() => { recovery = result.current.hydrate('s1'); });
    act(() => { result.current.remove('s1', result.current.bySession.s1[0].id); });
    await act(async () => {
      pending.resolve({ items: [serverQueueItem('第一条')] });
      await recovery;
    });

    expect(listCodeSendQueue).toHaveBeenCalledTimes(3);
    expect(result.current.bySession.s1).toEqual([]);
  });

  it('Hub 入队请求未确认前点击删除，不丢弃可能已持久化的任务', async () => {
    const pending = deferred<ReturnType<typeof serverQueueItem>>();
    const onError = vi.fn();
    const api = {
      sendCodeMessage: vi.fn(),
      enqueueCodeSendQueue: vi.fn().mockReturnValue(pending.promise),
      listCodeSendQueue: vi.fn().mockResolvedValue({ items: [serverQueueItem('第一条')] }),
      deleteCodeSendQueueItem: vi.fn(),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({ api, onSent: vi.fn(), onError }));

    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    const itemId = result.current.bySession.s1[0].id;
    act(() => { result.current.remove('s1', itemId); });

    expect(result.current.bySession.s1).toHaveLength(1);
    expect(onError).toHaveBeenCalledWith('s1', '任务正在提交，请稍后再删除');
    await act(async () => { pending.resolve(serverQueueItem('第一条')); await pending.promise; });
    expect(result.current.bySession.s1[0]).toMatchObject({
      serverId: 'server-第一条', serverManaged: true,
    });
  });

  it('入队已确认后删除时先等 Hub 确认并对账，不让旧快照复活队列项', async () => {
    const deletion = deferred<CodeSendQueueDeleteDto>();
    const api = {
      sendCodeMessage: vi.fn(),
      enqueueCodeSendQueue: vi.fn().mockResolvedValue(serverQueueItem('第一条')),
      listCodeSendQueue: vi.fn().mockResolvedValueOnce({ items: [serverQueueItem('第一条')] })
        .mockResolvedValueOnce({ items: [] }),
      deleteCodeSendQueueItem: vi.fn().mockReturnValue(deletion.promise),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({ api, onSent: vi.fn(), onError: vi.fn() }));

    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    await waitFor(() => expect(result.current.bySession.s1[0].serverManaged).toBe(true));
    const itemId = result.current.bySession.s1[0].id;
    act(() => { result.current.remove('s1', itemId); });
    await act(async () => { await result.current.hydrate('s1'); });
    expect(result.current.bySession.s1).toHaveLength(1);
    await act(async () => {
      deletion.resolve({ deletedId: 'server-第一条', deleted: true, status: 'deleted' });
      await deletion.promise;
    });
    await waitFor(() => expect(result.current.bySession.s1).toEqual([]));
  });

  it('新恢复请求已返回时，旧请求不得覆盖结果', async () => {
    const pending = deferred<{ items: ReturnType<typeof serverQueueItem>[] }>();
    const api = {
      sendCodeMessage: vi.fn(),
      listCodeSendQueue: vi.fn().mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce({ items: [serverQueueItem('第一条', 'sending')] }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));

    let oldRequest!: Promise<void>;
    act(() => { oldRequest = result.current.hydrate('s1'); });
    await act(async () => { await result.current.hydrate('s1'); });
    await act(async () => {
      pending.resolve({ items: [] });
      await oldRequest;
    });

    expect(result.current.bySession.s1).toMatchObject([{
      clientMsgId: 'client-第一条', status: 'sending',
    }]);
  });

  it('恢复读取失败时保留队列并明确提示；恢复后状态清除', async () => {
    const api = {
      sendCodeMessage: vi.fn(),
      listCodeSendQueue: vi.fn()
        .mockRejectedValueOnce(new Error('断网'))
        .mockResolvedValueOnce({ items: [] }),
    } as unknown as NBotApiClient;
    const onError = vi.fn();
    const onSyncError = vi.fn();
    const onSyncSuccess = vi.fn();
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError, onSyncError, onSyncSuccess,
    }));
    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    await act(async () => { await result.current.hydrate('s1'); });

    expect(result.current.bySession.s1[0].content).toBe('第一条');
    expect(onSyncError).toHaveBeenCalledWith('s1', '同步排队任务失败，请检查网络后重新打开会话');
    expect(onError).not.toHaveBeenCalled();
    await act(async () => { await result.current.hydrate('s1'); });
    expect(onSyncSuccess).toHaveBeenCalledWith('s1');
  });

  it('对账进行中和失败时均不自动发送本地队首，成功后才可发送', async () => {
    const firstSnapshot = deferred<{ items: ReturnType<typeof serverQueueItem>[] }>();
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const api = {
      sendCodeMessage,
      listCodeSendQueue: vi.fn().mockReturnValueOnce(firstSnapshot.promise)
        .mockRejectedValueOnce(new Error('断网'))
        .mockResolvedValueOnce({ items: [] }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(), onSyncError: vi.fn(),
    }));
    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    let sync!: Promise<void>;
    act(() => { sync = result.current.hydrate('s1'); });
    let flush!: Promise<unknown>;
    act(() => { flush = result.current.flush('s1'); });
    expect(sendCodeMessage).not.toHaveBeenCalled();
    await act(async () => { firstSnapshot.resolve({ items: [] }); await Promise.all([sync, flush]); });
    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
    act(() => { result.current.enqueue('s1', makeInput('第二条')); });
    await act(async () => { await result.current.hydrate('s1'); });
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.hydrate('s1'); });
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).toHaveBeenCalledTimes(2);
  });

  it('重连开始时使上次对账结果失效，即使队列查询尚未发起也不发送', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const api = {
      sendCodeMessage,
      listCodeSendQueue: vi.fn().mockResolvedValue({ items: [] }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));
    await act(async () => { await result.current.hydrate('s1'); });
    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
      result.current.pauseSync('s1');
    });
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).not.toHaveBeenCalled();
    act(() => { result.current.resumeSync(); });
    await act(async () => { await result.current.hydrate('s1'); });
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
  });

  it('连接断开后非活动会话也暂停，直到它自己的快照恢复', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const api = {
      sendCodeMessage,
      listCodeSendQueue: vi.fn().mockResolvedValue({ items: [] }),
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));
    await act(async () => { await result.current.hydrate('s1'); });
    act(() => {
      result.current.enqueue('s1', makeInput('后台任务'));
      result.current.pauseAllSync();
    });
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).not.toHaveBeenCalled();
    act(() => { result.current.resumeSync(); });
    await act(async () => { await result.current.hydrate('s1'); });
    await act(async () => { await result.current.flush('s1'); });
    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
  });

  it('断线期间对账成功的非活动会话，连接恢复后仍须重新对账才可发送', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const onlineSnapshot = deferred<CodeSendQueueListDto>();
    const listCodeSendQueue = vi.fn().mockResolvedValue({ items: [] });
    const api = {
      sendCodeMessage,
      listCodeSendQueue,
    } as unknown as NBotApiClient;
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError: vi.fn(),
    }));
    await act(async () => { await result.current.hydrate('s1'); });
    act(() => { result.current.pauseAllSync(); });
    await act(async () => { await result.current.hydrate('s1'); });
    act(() => { result.current.enqueue('s1', makeInput('后台任务')); });
    act(() => { result.current.resumeSync(); });
    await act(async () => { await result.current.hydrate('s2'); });
    listCodeSendQueue.mockReturnValueOnce(onlineSnapshot.promise);
    let flushes!: Promise<unknown[]>;
    act(() => {
      flushes = Promise.all([result.current.flush('s1'), result.current.flush('s1')]);
    });
    expect(sendCodeMessage).not.toHaveBeenCalled();
    expect(listCodeSendQueue.mock.calls.map(([sessionId]) => sessionId)).toEqual(['s1', 's1', 's2', 's1']);
    await act(async () => { onlineSnapshot.resolve({ items: [] }); await flushes; });
    expect(sendCodeMessage).toHaveBeenCalledExactlyOnceWith('s1', expect.objectContaining({ clientMsgId: 'client-后台任务' }));
  });

  it('后台对账失败后，后续终态可以再次查询并推进队首', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const listCodeSendQueue = vi.fn().mockRejectedValueOnce(new Error('断线')).mockResolvedValueOnce({ items: [] });
    const { result } = renderHook(() => useCodeSendQueue({
      api: { sendCodeMessage, listCodeSendQueue }, onSent: vi.fn(), onError: vi.fn(),
    }));

    act(() => { result.current.enqueue('s1', makeInput('后台任务')); });
    await act(async () => { await result.current.flush('s1', { retrySync: true }); });
    expect(sendCodeMessage).not.toHaveBeenCalled();
    await act(async () => { await result.current.flush('s1', { retrySync: true }); });
    expect(listCodeSendQueue).toHaveBeenCalledTimes(2);
    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
  });

  it('入队响应丢失时保留任务，对账确定 Hub 已保存后才能删除', async () => {
    const api = {
      sendCodeMessage: vi.fn(),
      enqueueCodeSendQueue: vi.fn().mockRejectedValue(new Error('响应丢失')),
      listCodeSendQueue: vi.fn().mockRejectedValueOnce(new Error('断线'))
        .mockResolvedValueOnce({ items: [serverQueueItem('第一条')] })
        .mockResolvedValueOnce({ items: [] }),
      deleteCodeSendQueueItem: vi.fn().mockResolvedValue({ deletedId: 'server-第一条', deleted: true, status: 'deleted' }),
    } as unknown as NBotApiClient;
    const onError = vi.fn();
    const { result } = renderHook(() => useCodeSendQueue({
      api, onSent: vi.fn(), onError, onSyncError: vi.fn(),
    }));
    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const itemId = result.current.bySession.s1[0].id;
    act(() => { result.current.remove('s1', itemId); });
    expect(result.current.bySession.s1).toHaveLength(1);
    expect(api.deleteCodeSendQueueItem).not.toHaveBeenCalled();
    await act(async () => { await result.current.hydrate('s1'); });
    expect(result.current.bySession.s1[0]).toMatchObject({ serverId: 'server-第一条', serverManaged: true });
    act(() => { result.current.remove('s1', itemId); });
    await waitFor(() => expect(result.current.bySession.s1).toEqual([]));
    expect(api.deleteCodeSendQueueItem).toHaveBeenCalledWith('s1', 'server-第一条');
  });

  it('入队响应未知且活动队列为空时仍阻止误删与误发', async () => {
    const sendCodeMessage = vi.fn();
    const api = {
      sendCodeMessage,
      enqueueCodeSendQueue: vi.fn().mockRejectedValue(new Error('响应丢失')),
      listCodeSendQueue: vi.fn().mockResolvedValue({ items: [] }),
      deleteCodeSendQueueItem: vi.fn(),
    } as unknown as NBotApiClient;
    const onError = vi.fn();
    const { result } = renderHook(() => useCodeSendQueue({ api, onSent: vi.fn(), onError }));
    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    await waitFor(() => expect(onError).toHaveBeenCalled());
    await act(async () => { await result.current.hydrate('s1'); });
    const itemId = result.current.bySession.s1[0].id;
    act(() => { result.current.remove('s1', itemId); });
    await act(async () => { await result.current.flush('s1'); });

    expect(result.current.bySession.s1).toHaveLength(1);
    expect(sendCodeMessage).not.toHaveBeenCalled();
    expect(api.deleteCodeSendQueueItem).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('s1', '任务提交结果未确认，请先重新同步');
  });

  it.each(['删除', '重试'])('入队响应丢失后，GET not_found 解锁本地%s', async (action) => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const deleteCodeSendQueueItem = vi.fn();
    const listCodeSendQueue = vi.fn().mockResolvedValue({
      items: [], statuses: { 'client-第一条': { status: 'not_found' } },
    });
    const onSyncSuccess = vi.fn();
    const { result } = renderHook(() => useCodeSendQueue({
      api: { sendCodeMessage, listCodeSendQueue, deleteCodeSendQueueItem,
        enqueueCodeSendQueue: vi.fn().mockRejectedValue(new Error('响应丢失')) },
      onSent: vi.fn(), onError: vi.fn(), onSyncSuccess,
    }));

    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    await waitFor(() => expect(onSyncSuccess).toHaveBeenCalledWith('s1'));
    expect(listCodeSendQueue).toHaveBeenCalledExactlyOnceWith('s1', ['client-第一条']);
    const item = result.current.bySession.s1[0];
    expect(item).toMatchObject({ status: 'queued', serverManaged: false });
    if (action === '删除') {
      act(() => { result.current.remove('s1', item.id); });
      expect(sendCodeMessage).not.toHaveBeenCalled();
    } else {
      await act(async () => { await result.current.retry('s1'); });
      expect(sendCodeMessage).toHaveBeenCalledExactlyOnceWith('s1', expect.objectContaining({ clientMsgId: 'client-第一条' }));
    }
    expect(result.current.bySession.s1).toEqual([]);
    expect(deleteCodeSendQueueItem).not.toHaveBeenCalled();
  });

  it.each(['POST 成功', 'HTTP 202', '队列快照', '实时推送'] as const)(
    '%s 确认的托管项被另一端删除后，重连不会重新发送', async (source) => {
      const item = serverQueueItem('跨端删除任务');
      const input = makeInput(item.content);
      const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
      const listCodeSendQueue = vi.fn().mockResolvedValue({ items: [item] });
      const { result } = renderHook(() => useCodeSendQueue({
        api: {
          sendCodeMessage, listCodeSendQueue,
          ...(source === 'POST 成功' ? { enqueueCodeSendQueue: vi.fn().mockResolvedValue(item) } : {}),
        },
        onSent: vi.fn(), onError: vi.fn(),
      }));

      if (source === '队列快照') {
        await act(async () => { await result.current.hydrate('s1'); });
      } else if (source === 'HTTP 202') {
        // 202 本身即确认托管，即使补读尚未查到活动行。
        listCodeSendQueue.mockResolvedValueOnce({ items: [] });
        await act(async () => { result.current.retainServerQueued('s1', input, 'queued'); });
      } else {
        await act(async () => {
          result.current.enqueue('s1', input);
          if (source === '实时推送') result.current.applyServerStatus('s1', item.clientMsgId, 'sending');
        });
      }
      expect(result.current.bySession.s1).toMatchObject([{ clientMsgId: item.clientMsgId, serverManaged: true }]);
      act(() => { result.current.pauseAllSync(); });
      listCodeSendQueue.mockResolvedValue({ items: [], statuses: { [item.clientMsgId]: { status: 'not_found' } } });
      act(() => { result.current.resumeSync(); });
      await act(async () => { await result.current.hydrate('s1'); });
      expect(listCodeSendQueue).toHaveBeenLastCalledWith('s1', [item.clientMsgId]);
      await act(async () => { await result.current.flush('s1'); });
      expect(sendCodeMessage).not.toHaveBeenCalled();
      expect(result.current.bySession.s1).toEqual([]);

      act(() => { result.current.applyServerStatus('s1', item.clientMsgId, 'sending'); });
      await act(async () => { await result.current.flush('s1'); });
      expect(result.current.bySession.s1).toEqual([]);
      expect(sendCodeMessage).not.toHaveBeenCalled();
    }
  );

  it('按每批至多 50 个不重复的完整 ID 查询并合并状态', async () => {
    const ids = ['review,fixture', ...Array.from({ length: 50 }, (_, index) => `id-${index}`)];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const batch = new URL(String(input), 'http://localhost').searchParams.getAll('clientMsgId');
      return new Response(JSON.stringify({ ok: true, data: {
        items: [], statuses: Object.fromEntries(batch.map((id) => [id, { status: 'not_found' }])),
      } }));
    });
    try {
      const api = new NBotApiClient({ getAccessToken: () => null });
      const result = await api.listCodeSendQueue('s1', [...ids, ids[0]]);
      const urls = fetchMock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost'));
      expect(urls.map((url) => url.searchParams.getAll('clientMsgId'))).toEqual([ids.slice(0, 50), ids.slice(50)]);
      expect(urls[0].search).toContain('?clientMsgId=review%2Cfixture&');
      expect(Object.keys(result.statuses ?? {})).toEqual(ids);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it.each(['sent', 'canceled'] as const)('入队响应丢失后，GET %s 权威收口', async (status) => {
    const onError = vi.fn();
    const sendCodeMessage = vi.fn();
    const error = 'Worker 未确认，任务已取消';
    const listCodeSendQueue = vi.fn().mockResolvedValue({
      items: [], statuses: { 'client-第一条': { status, error: status === 'canceled' ? error : null } },
    });
    const { result } = renderHook(() => useCodeSendQueue({
      api: { sendCodeMessage, listCodeSendQueue,
        enqueueCodeSendQueue: vi.fn().mockRejectedValue(new Error('响应丢失')) },
      onSent: vi.fn(), onError,
    }));

    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    await waitFor(() => expect(result.current.bySession.s1).toEqual([]));
    expect(listCodeSendQueue).toHaveBeenCalledExactlyOnceWith('s1', ['client-第一条']);
    expect(sendCodeMessage).not.toHaveBeenCalled();
    if (status === 'canceled') {
      act(() => { result.current.applyServerStatus('s1', 'client-第一条', status, error); });
      expect(onError.mock.calls.filter(([, message]) => message === error)).toEqual([['s1', error]]);
    } else {
      expect(onError).toHaveBeenCalledTimes(1);
    }
  });

  it('入队请求失败晚于 canceled 事件时不覆盖取消原因', async () => {
    let reject!: (reason: Error) => void;
    const pending = new Promise<never>((_, rejectRequest) => { reject = rejectRequest; });
    const api = {
      sendCodeMessage: vi.fn(),
      enqueueCodeSendQueue: vi.fn().mockReturnValue(pending),
      listCodeSendQueue: vi.fn().mockResolvedValue({ items: [] }),
    } as unknown as NBotApiClient;
    const onError = vi.fn();
    const { result } = renderHook(() => useCodeSendQueue({ api, onSent: vi.fn(), onError }));
    act(() => { result.current.enqueue('s1', makeInput('第一条')); });
    act(() => { result.current.applyServerStatus('s1', 'client-第一条', 'canceled', '任务取消'); });
    await act(async () => { reject(new Error('连接中断')); await pending.catch(() => undefined); });

    expect(result.current.bySession.s1).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('s1', '任务取消');
  });

  it('旧恢复请求失败保留真实取消原因，同时提示对账未完成', async () => {
    let reject!: (reason: Error) => void;
    const pending = new Promise<never>((_, rejectRequest) => { reject = rejectRequest; });
    const api = {
      sendCodeMessage: vi.fn(),
      listCodeSendQueue: vi.fn().mockReturnValue(pending),
    } as unknown as NBotApiClient;
    const onError = vi.fn();
    const onSyncError = vi.fn();
    const { result } = renderHook(() => useCodeSendQueue({ api, onSent: vi.fn(), onError, onSyncError }));
    let recovery!: Promise<void>;
    act(() => { recovery = result.current.hydrate('s1'); });
    act(() => { result.current.applyServerStatus('s1', 'client-第一条', 'canceled', '任务取消'); });
    await act(async () => { reject(new Error('连接中断')); await recovery; });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('s1', '任务取消');
    expect(onSyncError).toHaveBeenCalledWith('s1', '同步排队任务失败，请检查网络后重新打开会话');
  });

  it('DELETE 迟到的 queued 回执不覆盖实时 sending 推送', async () => {
    const pending = deferred<CodeSendQueueDeleteDto>();
    const listCodeSendQueue = vi.fn().mockResolvedValue({ items: [serverQueueItem('第一条')] });
    const { result } = renderHook(() => useCodeSendQueue({
      api: { sendCodeMessage: vi.fn(), listCodeSendQueue,
        deleteCodeSendQueueItem: vi.fn().mockReturnValue(pending.promise) },
      onSent: vi.fn(), onError: vi.fn(),
    }));

    await act(async () => { await result.current.hydrate('s1'); });
    act(() => { result.current.remove('s1', result.current.bySession.s1[0].id); });
    act(() => { result.current.applyServerStatus('s1', 'client-第一条', 'sending'); });
    await act(async () => {
      pending.resolve({ deletedId: 'server-第一条', deleted: false, status: 'queued', error: null });
      await pending.promise;
    });

    expect(result.current.bySession.s1[0].status).toBe('sending');
    expect(listCodeSendQueue).toHaveBeenCalledTimes(1);
  });

  it.each(['queued', 'sending', 'sent', 'canceled', 'not_found'] as const)(
    'DELETE deleted:false 按权威 %s 回执处理', async (status) => {
      const onError = vi.fn();
      const listCodeMessages = vi.fn();
      const listCodeSendQueue = vi.fn().mockResolvedValue({ items: [serverQueueItem('第一条')] });
      const deleteCodeSendQueueItem = vi.fn().mockResolvedValue({
        deletedId: 'server-第一条', deleted: false, status,
        error: status === 'canceled' ? '任务取消' : null,
      } satisfies CodeSendQueueDeleteDto);
      const api = { sendCodeMessage: vi.fn(), listCodeSendQueue, deleteCodeSendQueueItem, listCodeMessages };
      const { result } = renderHook(() => useCodeSendQueue({ api, onSent: vi.fn(), onError }));

      await act(async () => { await result.current.hydrate('s1'); });
      await act(async () => { result.current.remove('s1', result.current.bySession.s1[0].id); });
      if (status === 'queued' || status === 'sending') {
        expect(result.current.bySession.s1).toMatchObject([{ status, serverManaged: true }]);
      } else {
        expect(result.current.bySession.s1).toEqual([]);
        act(() => { result.current.applyServerStatus('s1', 'client-第一条', 'queued'); });
        expect(result.current.bySession.s1).toEqual([]);
      }
      if (status === 'canceled') {
        act(() => { result.current.applyServerStatus('s1', 'client-第一条', status, '任务取消'); });
        expect(onError).toHaveBeenCalledExactlyOnceWith('s1', '任务取消');
      } else {
        expect(onError).not.toHaveBeenCalled();
      }
      expect(deleteCodeSendQueueItem).toHaveBeenCalledExactlyOnceWith('s1', 'server-第一条');
      expect(listCodeSendQueue).toHaveBeenCalledTimes(1);
      expect(listCodeMessages).not.toHaveBeenCalled();
    }
  );

  it('入队保序，删除第 2 条后第 3 条仍保持自己的身份与内容', () => {
    const { result } = setup(vi.fn());

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });
    act(() => {
      result.current.enqueue('s1', makeInput('第二条'));
    });
    act(() => {
      result.current.enqueue('s1', makeInput('第三条'));
    });

    const initial = result.current.bySession['s1'];
    expect(initial.map((item) => item.content)).toEqual([
      '第一条',
      '第二条',
      '第三条',
    ]);

    act(() => {
      result.current.remove('s1', initial[1].id);
    });

    const afterRemove = result.current.bySession['s1'];
    expect(afterRemove.map((item) => item.content)).toEqual([
      '第一条',
      '第三条',
    ]);
    expect(afterRemove[1].id).toBe(initial[2].id);
  });

  it('flush 一次只发送队首；下一轮结束后才发送下一条', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue(okResult);
    const { result, onSent } = setup(sendCodeMessage);

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });
    act(() => {
      result.current.enqueue('s1', makeInput('第二条'));
    });

    await act(async () => {
      await result.current.flush('s1');
    });

    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
    expect(sendCodeMessage.mock.calls[0][0]).toBe('s1');
    expect(sendCodeMessage.mock.calls[0][1].content).toBe('第一条');
    expect(result.current.bySession['s1'].map((item) => item.content)).toEqual([
      '第二条',
    ]);
    expect(onSent).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.flush('s1');
    });
    expect(sendCodeMessage).toHaveBeenCalledTimes(2);
    expect(sendCodeMessage.mock.calls[1][1].content).toBe('第二条');
  });

  it.each([
    {
      queueStatus: 'queued' as const,
      message: undefined,
      description: '前一条仍在途且输入尚未落库',
    },
    {
      queueStatus: 'sending' as const,
      message: { id: 'msg-queued', clientMsgId: 'client-第一条' },
      description: '输入已落库并等待送达回执',
    },
  ])('202 $description 时保留队列直到服务端 sent 回执', async ({ queueStatus, message }) => {
    const queuedResult = {
      queued: true,
      clientMsgId: 'client-第一条',
      queueStatus,
      concurrentWarningCount: 1,
      ...(message ? { message } : {}),
    } as never;
    const sendCodeMessage = vi.fn().mockResolvedValue(queuedResult);
    const { result, onSent, onQueued, onError } = setup(sendCodeMessage);

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });
    const queueItemId = result.current.bySession['s1'][0].id;

    await act(async () => {
      await result.current.flush('s1');
    });

    expect(result.current.bySession['s1']).toHaveLength(1);
    expect(result.current.bySession['s1'][0]).toMatchObject({
      id: queueItemId,
      clientMsgId: 'client-第一条',
      status: queueStatus,
      error: undefined,
      serverManaged: true,
    });
    expect(onSent).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(onQueued).toHaveBeenCalledWith('s1', queuedResult);

    act(() => {
      result.current.applyServerStatus('s1', 'client-第一条', 'sent');
    });

    expect(result.current.bySession['s1']).toEqual([]);
    expect(onSent).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('sent 回执先于 202 到达时不复活本地队列项', async () => {
    const sendCodeMessage = vi.fn().mockResolvedValue({
      queued: true,
      clientMsgId: 'client-第一条',
      queueStatus: 'sending',
      concurrentWarningCount: 1,
    } as never);
    const { result, onSent, onError } = setup(sendCodeMessage);

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
      result.current.applyServerStatus('s1', 'client-第一条', 'sent');
    });

    await act(async () => {
      await result.current.flush('s1');
    });

    expect(result.current.bySession['s1']).toEqual([]);
    expect(onSent).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    { terminal: 'sent' as const, stale: 'sending' as const },
    { terminal: 'canceled' as const, stale: 'queued' as const },
  ])('$terminal 后到达旧 $stale 事件时，迟到的 202 不复活队列项', async ({ terminal, stale }) => {
    const sendCodeMessage = vi.fn().mockResolvedValue({
      queued: true,
      clientMsgId: 'client-第一条',
      queueStatus: 'sending',
      concurrentWarningCount: 1,
    } as never);
    const { result, onSent, onError } = setup(sendCodeMessage);
    const input = makeInput('第一条');

    act(() => {
      result.current.enqueue('s1', input);
    });
    act(() => {
      result.current.applyServerStatus('s1', 'client-第一条', terminal);
      result.current.applyServerStatus('s1', 'client-第一条', stale);
    });

    await act(async () => {
      await result.current.flush('s1');
    });

    expect(result.current.bySession['s1']).toEqual([]);
    expect(onSent).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(terminal === 'canceled' ? 1 : 0);

    if (terminal === 'canceled') {
      act(() => {
        result.current.retainServerQueued('s1', input, 'queued');
      });
      expect(result.current.bySession['s1']).toEqual([]);
    }
  });

  it('Hub 拒绝删除 sending 项时保留本地任务，刷新后确认可删除项已移除', async () => {
    let serverStatus: 'sending' | 'queued' | 'sent' = 'sending';
    const sendCodeMessage = vi.fn();
    const api = {
      sendCodeMessage,
      listCodeSendQueue: vi.fn(async () => ({
        items: serverStatus === 'sent'
          ? []
          : [{
              id: 'server-item-1',
              clientMsgId: 'client-第一条',
              content: '第一条',
              workflowSkill: 'auto',
              attachments: [],
              status: serverStatus,
              createdAt: '2026-12-13T00:00:00.000Z',
            }],
      })),
      deleteCodeSendQueueItem: vi.fn(async () => ({
        deletedId: 'server-item-1', deleted: false, status: serverStatus, error: null,
      })),
    } as unknown as NBotApiClient;
    const onSent = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() =>
      useCodeSendQueue({ api, onSent, onError })
    );

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.retainServerQueued('s1', makeInput('第一条'), 'sending');
    });
    await act(async () => {
      await Promise.resolve();
    });
    const retainedItem = result.current.bySession['s1'][0];
    expect(retainedItem.serverId).toBe('server-item-1');

    act(() => {
      result.current.remove('s1', retainedItem.id);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.bySession['s1']).toHaveLength(1);
    expect(result.current.bySession['s1'][0].status).toBe('sending');

    serverStatus = 'queued';
    act(() => {
      result.current.applyServerStatus('s1', 'client-第一条', 'queued');
    });
    expect(result.current.bySession['s1'][0].status).toBe('queued');

    serverStatus = 'sent';
    act(() => {
      result.current.remove('s1', retainedItem.id);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.bySession['s1']).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('队首发送失败保留原位并暂停；重试只重发队首，不跳过', async () => {
    const sendCodeMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error('主力电脑离线'))
      .mockResolvedValueOnce(okResult);
    const { result, onError } = setup(sendCodeMessage);

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });
    act(() => {
      result.current.enqueue('s1', makeInput('第二条'));
    });

    await act(async () => {
      await result.current.flush('s1');
    });

    const failed = result.current.bySession['s1'];
    expect(failed[0].status).toBe('failed');
    expect(failed[0].error).toBe('主力电脑离线');
    expect(failed.map((item) => item.content)).toEqual(['第一条', '第二条']);
    expect(onError).toHaveBeenCalledWith('s1', '主力电脑离线');

    // 未重试前再次 flush 不得跳过失败队首
    await act(async () => {
      await result.current.flush('s1');
    });
    expect(sendCodeMessage).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.retry('s1');
    });
    expect(sendCodeMessage).toHaveBeenCalledTimes(2);
    expect(sendCodeMessage.mock.calls[1][1].content).toBe('第一条');
    expect(result.current.bySession['s1'].map((item) => item.content)).toEqual([
      '第二条',
    ]);
  });

  it('同一会话并发 flush 只发送一次，防止双端重复提交', async () => {
    let resolveSend: ((value: unknown) => void) | undefined;
    const sendCodeMessage = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        })
    );
    const { result } = setup(sendCodeMessage);

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });

    let first: Promise<unknown> | undefined;
    let second: Promise<unknown> | undefined;
    await act(async () => {
      first = result.current.flush('s1');
      second = result.current.flush('s1');
      expect(sendCodeMessage).toHaveBeenCalledTimes(1);
      resolveSend?.(okResult);
      await first;
      await second;
    });

    expect(sendCodeMessage).toHaveBeenCalledTimes(1);
  });

  it('服务端 sent 事件按 clientMsgId 移除本地队首，不误删后续项', () => {
    const { result, onError } = setup(vi.fn());

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });
    act(() => {
      result.current.enqueue('s1', makeInput('第二条'));
    });

    act(() => {
      result.current.applyServerStatus('s1', 'client-第一条', 'sent');
    });

    expect(result.current.bySession['s1'].map((item) => item.content)).toEqual([
      '第二条',
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('服务端 canceled 事件移除本地项并提示原因', () => {
    const { result, onError } = setup(vi.fn());

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });

    act(() => {
      result.current.applyServerStatus(
        's1',
        'client-第一条',
        'canceled',
        '排队任务派发超时，已取消，请重发'
      );
    });

    expect(result.current.bySession['s1']).toEqual([]);
    expect(onError).toHaveBeenCalledWith(
      's1',
      '排队任务派发超时，已取消，请重发'
    );
  });

  it('服务端 sending / queued 事件更新状态但不重复 flush', () => {
    const sendCodeMessage = vi.fn();
    const { result } = setup(sendCodeMessage);

    act(() => {
      result.current.enqueue('s1', makeInput('第一条'));
    });

    act(() => {
      result.current.applyServerStatus('s1', 'client-第一条', 'sending');
    });
    expect(result.current.bySession['s1'][0].status).toBe('sending');

    act(() => {
      result.current.applyServerStatus(
        's1',
        'client-第一条',
        'queued',
        'Worker 未确认，自动重试'
      );
    });
    expect(result.current.bySession['s1'][0].status).toBe('queued');
    expect(result.current.bySession['s1'][0].error).toBe('Worker 未确认，自动重试');
    expect(sendCodeMessage).not.toHaveBeenCalled();
  });
});
