import { describe, expect, it } from 'vitest';
import {
  capStreamContent,
  stripInjectedPreamble,
} from '../src/ws/workerHub.js';

describe('S2 Code 流事件注入清洗与长内容上限', () => {
  it('移除注入前言并保留用户原始任务', () => {
    const prompt = [
      '【NBot 内置编程工作流运行时指令（免斜杠命令 · 跨助手统一生效）】',
      '- 当前选用技能：auto',
      '- 【零污染铁律】严禁写入项目文件。',
      '',
      '【入口门禁与双通道分流规范（摘自内置 AGENTS.md）】',
      '这里是 AGENTS.md 片段。',
      '',
      '【主人原始任务指令】',
      '看一下当前目录，然后改 README。',
    ].join('\n');
    expect(stripInjectedPreamble(prompt)).toBe(
      '看一下当前目录，然后改 README。'
    );
  });

  it('没有注入标记时原样返回，不误删正常回答', () => {
    const text = '已检查目录，共 3 个文件。';
    expect(stripInjectedPreamble(text)).toBe(text);
  });

  it('注入标记没有结束标记时丢弃标记后的整段', () => {
    const text =
      '正常前言\n【NBot 内置编程工作流运行时指令】这里是被回传的注入内容';
    expect(stripInjectedPreamble(text)).toBe('正常前言');
  });

  it('命令输出超过 64KB 时截断并保留原始大小', () => {
    const content = 'a'.repeat(70 * 1024);
    const capped = capStreamContent(content, 'tool_call', 'command');
    expect(capped.truncated).toBe(true);
    expect(capped.text.endsWith('…[已截断]')).toBe(true);
    expect(capped.text.length).toBeLessThanOrEqual(64 * 1024 + 16);
    expect(capped.originalBytes).toBeGreaterThan(64 * 1024);
  });

  it('文件 Diff 使用 256KB 上限，小内容不标记截断', () => {
    const small = capStreamContent('+added', 'diff', 'file');
    expect(small.truncated).toBe(false);
    expect(small.text).toBe('+added');

    const large = capStreamContent('b'.repeat(300 * 1024), 'diff', 'file');
    expect(large.truncated).toBe(true);
    expect(large.text.length).toBeLessThanOrEqual(256 * 1024 + 16);
  });
});
