/**
 * 附件运行时长测：落盘、mime/大小/穿越校验、会话隔离清理与 provider 内容块。
 * 全部使用 os.tmpdir 下的临时 NBOT_HOME，绝不触碰真实用户目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AttachmentStore,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  MAX_INLINE_TEXT_CHARS,
  resolveNbotHome,
  type SaveAttachmentInput,
} from '../src/runtime/attachments.js';

/** 1x1 透明 PNG（测试用最小图片） */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

let tempRoot = '';
let homeDir = '';
let attachmentsDir = '';

/** 递归删除临时目录（附件目录无只读位，普通 force 即可） */
function removeDir(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // 测试清理失败不阻塞后续用例
  }
}

/** 列出目录下所有文件的相对路径（统一 / 分隔），用于零污染快照 */
function listRelativeFiles(root: string): string[] {
  const result: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        result.push(`${relative}@symlink`);
      } else if (entry.isDirectory()) {
        walk(full, relative);
      } else {
        result.push(relative);
      }
    }
  };
  walk(root, '');
  return result.sort();
}

/** 路径是否位于 root 之内（Windows 大小写不敏感） */
function isInside(root: string, candidate: string): boolean {
  const normRoot = path.resolve(root).replace(/[\\/]+$/, '').toLowerCase();
  const normCandidate = path
    .resolve(candidate)
    .replace(/[\\/]+$/, '')
    .toLowerCase();
  return (
    normCandidate === normRoot ||
    normCandidate.startsWith(`${normRoot}${path.sep}`)
  );
}

function createStore(maxBytes?: number): AttachmentStore {
  return new AttachmentStore({
    baseDir: attachmentsDir,
    ...(maxBytes === undefined ? {} : { maxBytes }),
  });
}

function imageInput(overrides: Partial<SaveAttachmentInput> = {}): SaveAttachmentInput {
  return {
    name: 'photo.png',
    mime: 'image/png',
    size: PNG_BYTES.length,
    dataBase64: PNG_BASE64,
    ...overrides,
  };
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbot-attach-'));
  homeDir = path.join(tempRoot, 'nbot-home');
  attachmentsDir = path.join(homeDir, 'attachments');
});

afterEach(() => {
  removeDir(tempRoot);
});

describe('S11 附件：NBOT_HOME 与安全落盘', () => {
  it('resolveNbotHome 优先 NBOT_HOME 并自动创建目录', () => {
    const customHome = path.join(tempRoot, 'custom-home');
    const resolved = resolveNbotHome({ NBOT_HOME: customHome });

    expect(fs.statSync(resolved).isDirectory()).toBe(true);
    expect(path.resolve(resolved).toLowerCase()).toBe(
      fs.realpathSync(customHome).toLowerCase()
    );
  });

  it('图片与文本文件落在临时 NBOT_HOME 内，且 fake cwd 完全不变', () => {
    const store = createStore();
    const fakeCwd = path.join(tempRoot, 'fake-project');
    fs.mkdirSync(path.join(fakeCwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fakeCwd, 'README.md'), '# 干净项目\n', 'utf8');
    fs.writeFileSync(path.join(fakeCwd, 'src', 'index.ts'), 'export {};\n', 'utf8');
    const cwdBefore = listRelativeFiles(fakeCwd);

    const image = store.save('sess-image', imageInput());
    expect(image.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(image.name).toBe('photo.png');
    expect(image.mime).toBe('image/png');
    expect(image.size).toBe(PNG_BYTES.length);
    expect(image.localPath.endsWith('.png')).toBe(true);
    expect(isInside(attachmentsDir, image.localPath)).toBe(true);
    expect(fs.readFileSync(image.localPath)).toEqual(PNG_BYTES);
    expect(store.read(image)).toEqual(PNG_BYTES);

    const textSource = path.join(tempRoot, 'inbox', 'note.txt');
    fs.mkdirSync(path.dirname(textSource), { recursive: true });
    const textContent = '你好 NBot，这是文本附件。\n';
    fs.writeFileSync(textSource, textContent, 'utf8');
    const text = store.save('sess-image', {
      name: 'note.txt',
      mime: 'text/plain',
      size: Buffer.byteLength(textContent, 'utf8'),
      sourcePath: textSource,
    });
    expect(text.localPath.endsWith('.txt')).toBe(true);
    expect(fs.readFileSync(text.localPath, 'utf8')).toBe(textContent);
    expect(fs.existsSync(path.join(attachmentsDir, 'sess-image'))).toBe(true);

    // 只允许落在临时 NBOT_HOME 的 attachments 下，且 fake cwd 无任何新增
    for (const relative of listRelativeFiles(homeDir)) {
      expect(relative.startsWith('attachments/')).toBe(true);
    }
    expect(listRelativeFiles(fakeCwd)).toEqual(cwdBefore);
  });

  it('文件名只保留 basename，拒绝 ../、绝对路径、盘符、非法 mime、超限与大小不一致', () => {
    const store = createStore();
    const sanitized = store.save('sess-name', imageInput({ name: 'fakepath\\photo.png' }));
    expect(sanitized.name).toBe('photo.png');

    const cases: Array<{ label: string; run: () => unknown; pattern: RegExp }> = [
      {
        label: '会话 ID 穿越',
        run: () => store.save('../evil', imageInput()),
        pattern: /会话 ID/,
      },
      {
        label: '文件名 ../ 穿越',
        run: () => store.save('sess-bad', imageInput({ name: '../../evil.png' })),
        pattern: /穿越/,
      },
      {
        label: '文件名反斜杠穿越',
        run: () => store.save('sess-bad', imageInput({ name: '..\\evil.png' })),
        pattern: /穿越/,
      },
      {
        label: 'Windows 盘符绝对路径',
        run: () =>
          store.save('sess-bad', imageInput({ name: 'C:\\Windows\\evil.png' })),
        pattern: /盘符|绝对路径/,
      },
      {
        label: 'POSIX 绝对路径',
        run: () => store.save('sess-bad', imageInput({ name: '/etc/passwd' })),
        pattern: /绝对路径/,
      },
      {
        label: '非法 mime',
        run: () => store.save('sess-bad', imageInput({ mime: 'image/svg+xml' })),
        pattern: /不支持的附件类型/,
      },
      {
        label: '超过大小上限',
        run: () =>
          store.save(
            'sess-bad',
            imageInput({ size: DEFAULT_MAX_ATTACHMENT_BYTES + 1 })
          ),
        pattern: /过大/,
      },
      {
        label: '声明大小与实际不一致',
        run: () => store.save('sess-bad', imageInput({ size: 1 })),
        pattern: /不一致/,
      },
      {
        label: '同时提供两种内容来源',
        run: () =>
          store.save(
            'sess-bad',
            imageInput({ sourcePath: path.join(tempRoot, 'whatever.txt') })
          ),
        pattern: /只能提供/,
      },
    ];

    for (const testCase of cases) {
      expect(testCase.run, testCase.label).toThrow(testCase.pattern);
    }

    // 所有被拒绝的写入都不应创建会话目录
    expect(fs.existsSync(path.join(attachmentsDir, 'sess-bad'))).toBe(false);
    expect(fs.existsSync(path.join(attachmentsDir, 'evil'))).toBe(false);
    expect(fs.existsSync(path.join(tempRoot, 'evil.png'))).toBe(false);
  });
});

describe('S11 附件：清理仅限自己的根目录', () => {
  it('removeSession 只删除指定会话，不误删其他会话或根目录外文件', () => {
    const store = createStore();
    const first = store.save('sess-a', imageInput());
    const second = store.save('sess-b', imageInput());
    const outsideFile = path.join(homeDir, 'keep-outside.txt');
    fs.writeFileSync(outsideFile, '不能删我\n', 'utf8');

    expect(store.removeSession('sess-a')).toBe(true);
    expect(fs.existsSync(path.join(attachmentsDir, 'sess-a'))).toBe(false);
    expect(fs.existsSync(second.localPath)).toBe(true);
    expect(fs.existsSync(outsideFile)).toBe(true);
    expect(store.removeSession('sess-a')).toBe(false);
    expect(() => store.removeSession('../sess-b')).toThrow(/会话 ID/);
    expect(fs.existsSync(first.localPath)).toBe(false);
  });

  it('cleanupOlderThan 只清理过期附件，保留新鲜附件与根目录外旧文件', () => {
    const store = createStore();
    const oldImage = store.save('sess-old', imageInput());
    const freshImage = store.save('sess-fresh', imageInput());
    const outsideOld = path.join(homeDir, 'outside-old.txt');
    fs.writeFileSync(outsideOld, '根目录外旧文件\n', 'utf8');

    const oldDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(oldImage.localPath, oldDate, oldDate);
    fs.utimesSync(outsideOld, oldDate, oldDate);

    const result = store.cleanupOlderThan(60 * 60 * 1000);
    expect(result.removedFiles).toBeGreaterThanOrEqual(1);
    expect(result.removedSessions).toContain('sess-old');
    expect(fs.existsSync(oldImage.localPath)).toBe(false);
    expect(fs.existsSync(path.join(attachmentsDir, 'sess-old'))).toBe(false);
    expect(fs.existsSync(freshImage.localPath)).toBe(true);
    expect(fs.existsSync(path.join(attachmentsDir, 'sess-fresh'))).toBe(true);
    expect(fs.existsSync(outsideOld)).toBe(true);
  });
});

describe('S11 附件：provider 内容块', () => {
  it('图片按能力输出 image 或 resource_link，文本输出 resource，PDF 输出 resource_link', () => {
    const store = createStore();
    const image = store.save('sess-provider', imageInput());

    const imageBlock = store.toProviderBlock(image, true);
    if (imageBlock.type !== 'image') {
      throw new Error(`期望 image 块，实际为 ${imageBlock.type}`);
    }
    expect(imageBlock.mimeType).toBe('image/png');
    expect(imageBlock.data).toBe(PNG_BASE64);

    const imageLink = store.toProviderBlock(image, false);
    if (imageLink.type !== 'resource_link') {
      throw new Error(`期望 resource_link 块，实际为 ${imageLink.type}`);
    }
    expect(imageLink.uri.startsWith('file://')).toBe(true);
    expect(imageLink.name).toBe('photo.png');
    expect(imageLink.mimeType).toBe('image/png');
    expect(imageLink.uri).not.toContain('fake-project');

    const textContent = '第一行\n第二行\n';
    const text = store.save('sess-provider', {
      name: 'note.txt',
      mime: 'text/plain',
      size: Buffer.byteLength(textContent, 'utf8'),
      dataBase64: Buffer.from(textContent, 'utf8').toString('base64'),
    });
    const textBlock = store.toProviderBlock(text, false);
    if (textBlock.type !== 'resource') {
      throw new Error(`期望 resource 块，实际为 ${textBlock.type}`);
    }
    expect(textBlock.resource.uri.startsWith('file://')).toBe(true);
    expect(textBlock.resource.mimeType).toBe('text/plain');
    expect(textBlock.resource.text).toBe(textContent);

    const pdfBytes = Buffer.from('%PDF-1.4 NBot test\n', 'utf8');
    const pdf = store.save('sess-provider', {
      name: 'manual.pdf',
      mime: 'application/pdf',
      size: pdfBytes.length,
      dataBase64: pdfBytes.toString('base64'),
    });
    expect(store.toProviderBlock(pdf, true).type).toBe('resource_link');

    // 转 provider 块只读附件，不向任何目标项目复制文件
    const fakeCwd = path.join(tempRoot, 'fake-project');
    fs.mkdirSync(fakeCwd, { recursive: true });
    fs.writeFileSync(path.join(fakeCwd, 'keep.txt'), 'keep\n', 'utf8');
    const before = listRelativeFiles(fakeCwd);
    store.toProviderBlock(image, true);
    store.toProviderBlock(text, false);
    expect(listRelativeFiles(fakeCwd)).toEqual(before);
  });

  it('超长文本显式注明截断，绝不静默截断', () => {
    const store = createStore();
    const longText = 'A'.repeat(MAX_INLINE_TEXT_CHARS + 128);
    const long = store.save('sess-long', {
      name: 'long.txt',
      mime: 'text/plain',
      size: Buffer.byteLength(longText, 'utf8'),
      dataBase64: Buffer.from(longText, 'utf8').toString('base64'),
    });

    const block = store.toProviderBlock(long, true);
    if (block.type !== 'resource') {
      throw new Error(`期望 resource 块，实际为 ${block.type}`);
    }
    expect(block.resource.text.length).toBeGreaterThan(MAX_INLINE_TEXT_CHARS);
    expect(block.resource.text).toContain('附件内容已截断');
    expect(block.resource.text).toContain(`原文共 ${longText.length} 个字符`);
    expect(block.resource.text).toContain('完整内容请通过上面的 URI 读取');
    expect(block.resource.text.startsWith(longText.slice(0, 64))).toBe(true);
  });
});
