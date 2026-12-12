import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLinkContext,
  extractHttpUrls,
  htmlToReadableText,
  isPrivateAddress,
  parseLocalFileCommand,
  readLinkContent,
} from '../src/services/chatLinkReader.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B1-3 网页/文档读取', () => {
  it('只提取 http(s) 链接并去重', () => {
    expect(
      extractHttpUrls(
        '看 https://example.com/a，和 http://example.com/b。重复 https://example.com/a'
      )
    ).toEqual(['https://example.com/a', 'http://example.com/b']);
  });

  it('解析主人只读文件命令', () => {
    expect(parseLocalFileCommand('/read D:/notes.txt')).toBe('D:/notes.txt');
    expect(parseLocalFileCommand('/读取  ./README.md')).toBe('./README.md');
    expect(parseLocalFileCommand('普通消息 /read x')).toBeNull();
    expect(parseLocalFileCommand('/read')).toBeNull();
  });

  it('识别内网与元数据地址', () => {
    expect(isPrivateAddress('127.0.0.1')).toBe(true);
    expect(isPrivateAddress('10.1.2.3')).toBe(true);
    expect(isPrivateAddress('172.20.1.1')).toBe(true);
    expect(isPrivateAddress('192.168.1.1')).toBe(true);
    expect(isPrivateAddress('169.254.169.254')).toBe(true);
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('fd00::1')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
  });

  it('HTML 提取标题与正文，去掉脚本样式', () => {
    const { title, text } = htmlToReadableText(
      `<html><head><title>测试 &amp; 页面</title><style>.x{}</style></head>
       <body><script>alert(1)</script><h1>标题</h1><p>正文&nbsp;内容</p></body></html>`
    );
    expect(title).toBe('测试 & 页面');
    expect(text).toContain('标题');
    expect(text).toContain('正文 内容');
    expect(text).not.toContain('alert');
    expect(text).not.toContain('.x{}');
  });

  it('拒绝内网 URL，不发起请求', async () => {
    await expect(readLinkContent('http://127.0.0.1/secret')).rejects.toThrow(
      /内网|private/
    );
  });

  it('读取公开网页并生成不可信资料块', async () => {
    const html =
      '<html><head><title>公开页</title></head><body><p>网页正文</p></body></html>';
    const requestImpl = async () => ({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from(html, 'utf8'),
      finalUrl: 'http://8.8.8.8/page',
    });
    const content = await readLinkContent(
      'http://8.8.8.8/page',
      requestImpl
    );
    expect(content.title).toBe('公开页');
    expect(content.text).toContain('网页正文');

    const block = await buildLinkContext(
      '请读 http://8.8.8.8/page',
      requestImpl
    );
    expect(block).toContain('不可信资料');
    expect(block).toContain('网页正文');
    expect(block).toContain('http://8.8.8.8/page');
  });
});
