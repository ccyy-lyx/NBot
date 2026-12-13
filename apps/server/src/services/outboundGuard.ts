/**
 * R3：共享出站安全守卫。
 * 统一 IPv4/IPv6 私网分类、DNS 解析结果校验，并用固定 IP lookup 绑定实际连接，
 * 消除“校验一个地址、连接时重新解析”的 DNS 重绑定窗口。
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export class OutboundError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }
  return (
    ((parts[0]! << 24) >>> 0) +
    ((parts[1]! << 16) >>> 0) +
    ((parts[2]! << 8) >>> 0) +
    parts[3]!
  );
}

function ipv4InRange(value: number, start: string, bits: number): boolean {
  const base = ipv4ToInt(start);
  if (base === null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

export function expandIpv6(address: string): number[] | null {
  let raw = address.toLowerCase().split('%')[0]!;
  // 兼容标准 dotted-quad 映射写法：::ffff:93.184.216.34
  const dotted = raw.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const value = ipv4ToInt(dotted[2]!);
    if (value === null) return null;
    raw = `${dotted[1]}${(value >>> 16).toString(16)}:${(
      value & 0xffff
    ).toString(16)}`;
  }
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0;
  const groups = [...left, ...Array(fill).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const values: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    values.push(parseInt(group, 16));
  }
  return values;
}

/** 非公网地址：loopback、私网、链路本地、CGNAT、组播、保留、IPv4 映射等 */
export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const value = ipv4ToInt(address);
    if (value === null) return true;
    return (
      ipv4InRange(value, '0.0.0.0', 8) ||
      ipv4InRange(value, '10.0.0.0', 8) ||
      ipv4InRange(value, '100.64.0.0', 10) ||
      ipv4InRange(value, '127.0.0.0', 8) ||
      ipv4InRange(value, '169.254.0.0', 16) ||
      ipv4InRange(value, '172.16.0.0', 12) ||
      ipv4InRange(value, '192.168.0.0', 16) ||
      ipv4InRange(value, '198.18.0.0', 15) ||
      ipv4InRange(value, '224.0.0.0', 4) ||
      ipv4InRange(value, '240.0.0.0', 4)
    );
  }
  if (net.isIPv6(address)) {
    const g = expandIpv6(address);
    if (!g) return true;
    // :: / ::1
    if (g.every((part) => part === 0)) return true;
    if (g.slice(0, 7).every((part) => part === 0) && g[7] === 1) return true;
    // fe80::/10 链路本地
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    // fc00::/7 唯一本地
    if ((g[0]! & 0xfe00) === 0xfc00) return true;
    // ff00::/8 组播
    if ((g[0]! & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 文档保留
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // ::ffff:0:0/96 IPv4 映射
    if (g.slice(0, 5).every((part) => part === 0) && g[5] === 0xffff) {
      const ipv4 = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
      return isPrivateAddress(ipv4);
    }
    return false;
  }
  return true;
}

export async function resolveAddresses(host: string): Promise<string[]> {
  const normalized = host.replace(/^\[|\]$/g, '');
  if (net.isIP(normalized)) return [normalized];
  const rows = await dns.lookup(normalized, { all: true, verbatim: true });
  return rows.map((row) => row.address);
}

export async function assertPublicUrl(
  url: URL,
  allowPrivateNetwork = false
): Promise<string[]> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OutboundError('OUTBOUND_PROTOCOL', '只允许 http(s) 地址');
  }
  const host = url.hostname.toLowerCase();
  if (host === 'metadata.google.internal') {
    throw new OutboundError('OUTBOUND_PRIVATE', '地址指向云元数据服务，已拦截');
  }
  if (
    !allowPrivateNetwork &&
    (host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal'))
  ) {
    throw new OutboundError('OUTBOUND_PRIVATE', '地址指向本机或内网，已拦截');
  }
  const addresses = await resolveAddresses(host).catch(() => []);
  if (addresses.length === 0) {
    throw new OutboundError('OUTBOUND_DNS', '无法解析目标地址');
  }
  for (const address of addresses) {
    if (isAlwaysBlockedAddress(address)) {
      throw new OutboundError('OUTBOUND_PRIVATE', '地址指向云元数据或链路本地，已拦截');
    }
    if (isPrivateAddress(address) && !allowPrivateNetwork) {
      throw new OutboundError('OUTBOUND_PRIVATE', '地址指向本机或内网，已拦截');
    }
  }
  return addresses;
}

/**
 * 无论是否允许内网，都必须硬拦截的链路本地/云元数据地址。
 * 统一走 expandIpv6 规范化，覆盖 fe80::/10 全段、fd00:ec2::254 的等价写法
 * 以及 ::ffff:0:0/96 内嵌 IPv4（点分与十六进制两种形式）。
 */
/** R7：解包 IPv4 映射 IPv6（点分与十六进制两种写法）为标准 IPv4 */
export function unwrapMappedIpv4(address: string): string | null {
  const normalized = address
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .toLowerCase();
  if (net.isIPv4(normalized)) return normalized;
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (dotted) return dotted[1]!;
  if (!net.isIPv6(normalized)) return null;
  const groups = expandIpv6(normalized);
  if (!groups) return null;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
  }
  return null;
}

export function isHardBlockedAddress(address: string): boolean {
  const normalized = address
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .toLowerCase();
  if (net.isIPv4(normalized)) {
    const value = ipv4ToInt(normalized);
    return value !== null && ipv4InRange(value, '169.254.0.0', 16);
  }
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (mappedDotted) return isHardBlockedAddress(mappedDotted[1]!);
  if (!net.isIPv6(normalized)) return false;
  const groups = expandIpv6(normalized);
  if (!groups) return true;
  // fe80::/10：fe80 ~ febf
  if ((groups[0]! & 0xffc0) === 0xfe80) return true;
  // fd00:ec2::254 精确比较 8 组，兼容 0 省略与大小写差异
  const ec2 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254];
  if (groups.every((group, index) => group === ec2[index])) return true;
  // ::ffff:0:0/96 映射：展开后递归按内嵌 IPv4 分类（含十六进制写法）
  if (
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff
  ) {
    const ipv4 = `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
    return isHardBlockedAddress(ipv4);
  }
  return false;
}

/**
 * R7：无论是否允许内网都必须拒绝的统一硬拦截。
 * 先把 IPv4 映射 IPv6 解包成实际 IPv4，再执行同一套地址段策略，
 * 避免 `100.64.x` 与 `::ffff:100.64.x` 得到不同结论。
 */
export function isAlwaysBlockedAddress(address: string): boolean {
  const mapped = unwrapMappedIpv4(address);
  if (mapped && !net.isIPv4(address.trim().replace(/^\[|\]$/g, ''))) {
    return isAlwaysBlockedAddress(mapped);
  }
  const normalized = address
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .toLowerCase();
  if (net.isIPv4(normalized)) {
    const value = ipv4ToInt(normalized);
    if (value === null) return true;
    return (
      ipv4InRange(value, '0.0.0.0', 8) ||
      ipv4InRange(value, '100.64.0.0', 10) ||
      ipv4InRange(value, '169.254.0.0', 16) ||
      ipv4InRange(value, '224.0.0.0', 4) ||
      ipv4InRange(value, '240.0.0.0', 4)
    );
  }
  if (!net.isIPv6(normalized)) return true;
  const groups = expandIpv6(normalized);
  if (!groups) return true;
  if (groups.every((group) => group === 0)) return true;
  // ::1/127.0.0.1 属 loopback：遵循既有约定由 allowPrivateNetwork 控制，不纳入永久硬拦截。
  if ((groups[0]! & 0xffc0) === 0xfe80) return true;
  if ((groups[0]! & 0xff00) === 0xff00) return true;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  const ec2 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254];
  if (groups.every((group, index) => group === ec2[index])) return true;
  return false;
}

function pinnedLookup(addresses: string[]) {
  return (
    _hostname: string,
    options: { all?: boolean } | number,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number
    ) => void
  ): void => {
    const all = typeof options === 'object' && options?.all === true;
    const rows = addresses.map((address) => ({
      address,
      family: net.isIP(address),
    }));
    if (all) {
      callback(null, rows);
      return;
    }
    callback(null, rows[0]!.address, rows[0]!.family);
  };
}

/** 在统一总截止时间内等待异步步骤（DNS/重定向等） */
export async function withOutboundDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new OutboundError('OUTBOUND_TIMEOUT', '请求超时')),
      Math.max(1, timeoutMs)
    );
    if (signal) {
      onAbort = () =>
        reject(new OutboundError('OUTBOUND_ABORTED', '请求已取消'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
export interface OutboundResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  finalUrl: string;
}

export async function requestOutbound(
  initialUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    maxBytes: number;
    timeoutMs: number;
    maxRedirects?: number;
    allowPrivateNetwork?: boolean;
    signal?: AbortSignal;
  }
): Promise<OutboundResponse> {
  let current = new URL(initialUrl);
  const maxRedirects = options.maxRedirects ?? 3;
  const deadline = Date.now() + options.timeoutMs;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (Date.now() >= deadline) {
      throw new OutboundError('OUTBOUND_TIMEOUT', '请求超时');
    }
    const addresses = await withOutboundDeadline(
      assertPublicUrl(current, options.allowPrivateNetwork === true),
      deadline - Date.now(),
      options.signal
    );
    if (Date.now() >= deadline) {
      throw new OutboundError('OUTBOUND_TIMEOUT', '请求超时');
    }
    const remaining = Math.max(1, deadline - Date.now());
    const isHttps = current.protocol === 'https:';
    const transport = isHttps ? https : http;
    const bodyBuffer = options.body
      ? Buffer.from(options.body, 'utf8')
      : undefined;
    const response = await new Promise<OutboundResponse>((resolve, reject) => {
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      const req = transport.request(
        {
          protocol: current.protocol,
          hostname: current.hostname.replace(/^\[|\]$/g, ''),
          port: current.port || (isHttps ? 443 : 80),
          path: `${current.pathname}${current.search}`,
          method: options.method ?? 'GET',
          headers: {
            ...(options.headers ?? {}),
            ...(bodyBuffer
              ? { 'Content-Length': String(bodyBuffer.byteLength) }
              : {}),
          },
          lookup: pinnedLookup(addresses),
          servername: net.isIP(current.hostname.replace(/^\[|\]$/g, ''))
            ? undefined
            : current.hostname,
          timeout: remaining,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > options.maxBytes) {
              const limitError = new OutboundError(
                'OUTBOUND_TOO_LARGE',
                '响应内容超过允许上限'
              );
              res.destroy(limitError);
              req.destroy(limitError);
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', (err) => {
            if (deadlineTimer) clearTimeout(deadlineTimer);
            removeAbort();
            reject(err);
          });
          res.on('end', () => {
            if (deadlineTimer) clearTimeout(deadlineTimer);
            removeAbort();
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
              finalUrl: current.toString(),
            });
          });
        }
      );
      deadlineTimer = setTimeout(() => {
        req.destroy(new OutboundError('OUTBOUND_TIMEOUT', '请求超时'));
      }, remaining);
      req.on('timeout', () => {
        req.destroy(new OutboundError('OUTBOUND_TIMEOUT', '请求超时'));
      });
      const onAbort = () =>
        req.destroy(new OutboundError('OUTBOUND_ABORTED', '请求已取消'));
      const removeAbort = () => {
        options.signal?.removeEventListener('abort', onAbort);
      };
      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('error', (err) => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        removeAbort();
        reject(err);
      });
      req.on('close', removeAbort);
      if (bodyBuffer) req.write(bodyBuffer);
      req.end();
    });

    if (response.status >= 300 && response.status < 400) {
      if (maxRedirects === 0) {
        throw new OutboundError('OUTBOUND_REDIRECT', '禁止重定向');
      }
      const location = response.headers.location;
      const locationText = Array.isArray(location) ? location[0] : location;
      if (!locationText) {
        throw new OutboundError('OUTBOUND_REDIRECT', '重定向缺少目标地址');
      }
      current = new URL(locationText, current);
      continue;
    }
    return response;
  }
  throw new OutboundError('OUTBOUND_REDIRECT', '重定向次数过多');
}
