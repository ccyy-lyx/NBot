/**
 * MessageMarkdown（apps/web）
 * 职责：把助手正文按 GFM 渲染为可读文档；流式时按空行分块，只重渲染最后一块。
 * 安全边界：不渲染原始 HTML；链接只允许 http/https/mailto/相对地址；图片只允许 https/相对地址。
 */
import {
  memo,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import ReactMarkdown from 'react-markdown';
import type { PluggableList } from 'unified';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeHighlight from 'rehype-highlight';
import {
  hasUnclosedFence,
  splitMarkdownBlocks,
} from './markdownStreamBlocks';
import { copyTextToClipboard } from '../../lib/clipboard';

export interface MessageMarkdownProps {
  text: string;
  isStreaming?: boolean;
  /** 跨挂载识别同一段流式回复，避免重复淡入 */
  streamingId?: string;
  className?: string;
}

/** 允许语言类名与高亮 span；其余按 rehype-sanitize 默认白名单 */
const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ['className', /^language-[\w-]+$/],
    ],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      ['className', /^hljs(-|$)/],
    ],
    pre: [...(defaultSchema.attributes?.pre ?? []), 'className'],
  },
};

const REMARK_PLUGINS: PluggableList = [remarkGfm, remarkBreaks];
const REHYPE_PLUGINS: PluggableList = [
  [rehypeSanitize, sanitizeSchema],
  rehypeHighlight,
];

function isSafeHref(href: string | undefined): boolean {
  if (!href) return false;
  if (href.startsWith('//')) return false;
  return /^(https?:|#|\/|\.{1,2}\/)/i.test(href);
}

function isSafeImage(src: string | undefined): boolean {
  if (!src) return false;
  if (src.startsWith('//')) return false;
  return /^(https:\/\/|\/|\.{1,2}\/)/i.test(src);
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return extractText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const child = Array.isArray(children) ? children[0] : children;
  const className =
    child && typeof child === 'object' && 'props' in child
      ? String((child as { props?: { className?: string } }).props?.className ?? '')
      : '';
  const language = /language-([\w-]+)/.exec(className)?.[1] ?? 'text';

  const copy = async () => {
    const text = preRef.current?.innerText ?? extractText(children);
    try {
      await copyTextToClipboard(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // 剪贴板不可用时保持原样，不打断阅读
    }
  };

  return (
    <div className="message-codeblock">
      <div className="message-codeblock-head">
        <span className="lang">{language}</span>
        <button type="button" className="copy" onClick={() => void copy()}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre ref={preRef}>{children}</pre>
    </div>
  );
}

const COMPONENTS = {
  pre: ({ children }: { children?: ReactNode }) => (
    <CodeBlock>{children}</CodeBlock>
  ),
  code: ({
    className,
    children,
    node: _node,
    ...props
  }: {
    className?: string;
    children?: ReactNode;
    node?: unknown;
  }) => {
    const block =
      /language-/.test(className ?? '') || String(children).includes('\n');
    return (
      <code
        className={block ? className : 'message-inline-code'}
        {...props}
      >
        {children}
      </code>
    );
  },
  a: ({
    href,
    children,
    node: _node,
    ...props
  }: {
    href?: string;
    children?: ReactNode;
    node?: unknown;
  }) => {
    if (!isSafeHref(href)) return <span>{children}</span>;
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        {...props}
      >
        {children}
      </a>
    );
  },
  table: ({ children }: { children?: ReactNode }) => (
    <div className="message-table-wrap">
      <table>{children}</table>
    </div>
  ),
  img: ({ src, alt }: { src?: string; alt?: string }) =>
    isSafeImage(src) ? <img src={src} alt={alt ?? ''} loading="lazy" /> : null,
};

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  isStreaming,
  plain,
}: {
  text: string;
  isStreaming: boolean;
  plain: boolean;
}) {
  if (plain) {
    return <div className="message-streaming-plain">{text}</div>;
  }
  return (
    <div className="message-markdown-block" data-streaming={isStreaming ? '' : undefined}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={COMPONENTS}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  isStreaming = false,
  streamingId,
  className,
}: MessageMarkdownProps) {
  const blocks = useMemo(
    () => splitMarkdownBlocks(text) ?? [text],
    [text]
  );
  const lastIndex = blocks.length - 1;
  const lastBlock = blocks[lastIndex] ?? '';
  const lastPlain = isStreaming && hasUnclosedFence(lastBlock);

  return (
    <div
      className={['message-markdown', className].filter(Boolean).join(' ')}
      data-streaming={isStreaming ? '' : undefined}
      data-streaming-id={streamingId}
    >
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={index}
          text={block}
          isStreaming={isStreaming && index === lastIndex}
          plain={index === lastIndex && lastPlain}
        />
      ))}
    </div>
  );
});
