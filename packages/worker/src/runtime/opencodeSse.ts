/**
 * OpenCode SSE 事件流解析（packages/worker）
 * 职责：按 Server-Sent Events 规范增量解析 `data:` / `event:` 行，
 * 忽略注释与 keepalive，容忍任意分块（包括一行被拆到多个 chunk），
 * 供 OpenCode server 运行时消费 prompt/事件流。
 */

/** 解析出的单条 SSE 事件；payload 优先 JSON 解析，失败时保留原始文本 */
export interface OpenCodeSseMessage {
  event?: string;
  payload: unknown;
}

/** 结构化 reader：与 Web ReadableStreamDefaultReader 兼容，避免依赖 DOM 类型 */
export interface OpenCodeSseReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | string }>;
  releaseLock?(): void;
  cancel?(): Promise<void>;
}

/** SSE 输入源：fetch 响应体或任意异步字节/文本流 */
export type OpenCodeSseSource =
  | { getReader(): OpenCodeSseReader }
  | AsyncIterable<Uint8Array | string>;

/** 去掉字段值前的一个空格（SSE 规范只允许一个） */
function stripLeadingSpace(value: string): string {
  return value.startsWith(' ') ? value.slice(1) : value;
}

/**
 * 增量 SSE 解析器：
 * - `push` 可接收任意切分的字符串，返回本次已完整的事件；
 * - `finish` 在流结束时补发残存事件；
 * - 空 `data:` 视为 keepalive，不产出事件；
 * - 注释行（以 `:` 开头）完全忽略。
 */
export class OpenCodeSseParser {
  private pending = '';
  private eventName: string | undefined;
  private readonly dataLines: string[] = [];
  private hasData = false;

  public push(chunk: string): OpenCodeSseMessage[] {
    this.pending += chunk;
    const messages: OpenCodeSseMessage[] = [];
    let newlineIndex = this.pending.indexOf('\n');
    while (newlineIndex >= 0) {
      let line = this.pending.slice(0, newlineIndex);
      this.pending = this.pending.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.consumeLine(line, messages);
      newlineIndex = this.pending.indexOf('\n');
    }
    return messages;
  }

  public finish(): OpenCodeSseMessage[] {
    const messages: OpenCodeSseMessage[] = [];
    if (this.pending.length > 0) {
      let line = this.pending;
      this.pending = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.consumeLine(line, messages);
    }
    // 流在事件块中间结束时，仍按已收集到的 data 补发一次
    this.dispatch(messages);
    return messages;
  }

  private consumeLine(line: string, messages: OpenCodeSseMessage[]): void {
    if (line === '') {
      this.dispatch(messages);
      return;
    }
    // 注释/心跳行
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      this.eventName = stripLeadingSpace(line.slice('event:'.length));
      return;
    }
    if (line.startsWith('data:')) {
      this.dataLines.push(stripLeadingSpace(line.slice('data:'.length)));
      this.hasData = true;
      return;
    }
    // id:/retry:/未知字段按规范忽略
  }

  private dispatch(messages: OpenCodeSseMessage[]): void {
    const eventName = this.eventName;
    this.eventName = undefined;
    if (!this.hasData) return;
    const raw = this.dataLines.join('\n');
    this.dataLines.length = 0;
    this.hasData = false;
    // 空 data 是 keepalive，不产出
    if (raw.trim() === '') return;
    let payload: unknown = raw;
    try {
      payload = JSON.parse(raw) as unknown;
    } catch {
      // 非 JSON 事件保留原文，由运行时决定是否忽略
      payload = raw;
    }
    messages.push(eventName ? { event: eventName, payload } : { payload });
  }
}

/** 判断输入是否为结构化 reader（ReadableStream 等） */
function isReaderSource(
  source: OpenCodeSseSource
): source is { getReader(): OpenCodeSseReader } {
  return typeof (source as { getReader?: unknown }).getReader === 'function';
}

/**
 * 消费 SSE 流并逐条产出事件。
 * 调用方中断请求时底层 read 会抛 AbortError，异常原样上抛；
 * 正常结束时自动 flush 文本解码器与残存事件。
 */
export async function* parseOpenCodeSse(
  source: OpenCodeSseSource
): AsyncGenerator<OpenCodeSseMessage, void, unknown> {
  const parser = new OpenCodeSseParser();
  const decoder = new TextDecoder();

  if (isReaderSource(source)) {
    const reader = source.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        const text =
          typeof value === 'string'
            ? value
            : decoder.decode(value, { stream: true });
        if (!text) continue;
        for (const message of parser.push(text)) yield message;
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // reader 已被底层取消时释放失败可忽略
      }
    }
  } else {
    for await (const chunk of source) {
      const text =
        typeof chunk === 'string'
          ? chunk
          : decoder.decode(chunk, { stream: true });
      if (!text) continue;
      for (const message of parser.push(text)) yield message;
    }
  }

  const tail = decoder.decode();
  if (tail) {
    for (const message of parser.push(tail)) yield message;
  }
  for (const message of parser.finish()) yield message;
}
