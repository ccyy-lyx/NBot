import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { NBotApiClient } from '../src/lib/api';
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
  const onError = vi.fn();
  const hook = renderHook(() =>
    useCodeSendQueue({
      api: { sendCodeMessage } as unknown as NBotApiClient,
      onSent,
      onError,
    })
  );
  return { ...hook, onSent, onError };
}

const okResult = {
  message: { id: 'msg-1' },
  concurrentWarningCount: 1,
} as never;

describe('S3 运行中发送队列', () => {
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
