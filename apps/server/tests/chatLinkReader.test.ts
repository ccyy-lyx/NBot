import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLinkContext,
  extractHttpUrls,
  htmlToReadableText,
  isPrivateAddress,
  parseLocalFileCommand,
  readLinkContent,
} from '../src/services/chatLinkReader.js';
import { makeChatPdf } from './chatPdfFixture.js';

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

  // 远程 PDF 走真实共享提取器，仍沿用出站守卫的请求限额与逐跳校验。
  it('读取远程 PDF 保留网络与展示上限', async () => {
    const publicUrl = 'https://example.com/sample.pdf';
    const request = vi.fn(async () => ({ status: 200, headers: { 'content-type': 'application/pdf' },
      body: makeChatPdf(['A'.repeat(8001)]), finalUrl: publicUrl }));
    await expect(readLinkContent(publicUrl, request)).resolves.toEqual({
      url: publicUrl, title: 'sample.pdf', text: 'A'.repeat(8000), kind: 'pdf',
    });
    expect(request).toHaveBeenCalledWith(publicUrl, expect.objectContaining({
      maxBytes: 1_000_000, timeoutMs: 10_000, maxRedirects: 3,
    }));
  });

  it('公开 PDF 保留 51 页可读范围与完整 8,000 汉字', async () => {
    const publicUrl = 'https://example.com/many-pages.pdf';
    const pages = Array.from({ length: 51 }, (_, index) =>
      index === 0 ? '第一页开头' : index === 50 ? '第五十一页结尾' : '');
    const multiPage = await readLinkContent(publicUrl, async () => ({
      status: 200, headers: { 'content-type': 'application/pdf' },
      body: makeChatPdf(pages), finalUrl: publicUrl,
    }));
    expect(multiPage.kind).toBe('pdf');
    expect(multiPage.text).toContain('第一页开头');
    expect(multiPage.text).toContain('第五十一页结尾');

    const chinese = '中'.repeat(8_000);
    const longText = await readLinkContent('https://example.com/chinese.pdf', async () => ({
      status: 200, headers: { 'content-type': 'application/pdf' },
      body: makeChatPdf([chinese]), finalUrl: 'https://example.com/chinese.pdf',
    }));
    expect(longText.text).toBe(chinese);
    expect(longText.text.length).toBe(8_000);
  });

  it('公开 PDF 超网络上限拒绝，重定向与非 2xx 仍按出站规则处理', async () => {
    const publicUrl = 'https://example.com/too-large.pdf';
    const oversized = Buffer.concat([makeChatPdf(['一']), Buffer.alloc(1_000_000, 32)]);
    await expect(readLinkContent(publicUrl, async () => ({
      status: 200, headers: { 'content-type': 'application/pdf' }, body: oversized, finalUrl: publicUrl,
    }))).rejects.toMatchObject({ code: 'PDF_TOO_LARGE' });

    const request = vi.fn(async () => ({
      status: 302, headers: { location: 'http://127.0.0.1/private.pdf' },
      body: Buffer.alloc(0), finalUrl: publicUrl,
    }));
    await expect(readLinkContent(publicUrl, request)).rejects.toThrow(/http 302/);
    expect(request).toHaveBeenCalledWith(publicUrl, expect.objectContaining({
      maxBytes: 1_000_000, timeoutMs: 10_000, maxRedirects: 3,
    }));
    await expect(readLinkContent('http://127.0.0.1/private.pdf')).rejects.toThrow(/内网|private/);
  });
});
