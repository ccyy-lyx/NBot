/**
 * B2-1：把 Hub 下发的相对 MCP URL 补成本机可访问的 Hub HTTP 地址。
 * Worker 只认识 hubWsUrl；不把 Hub 公网地址硬编码进配置。
 */
export function resolveMcpServerUrls(
  servers: unknown,
  hubWsUrl: string
): unknown[] {
  if (!Array.isArray(servers)) return [];
  const hubHttpBase = hubWsUrl
    .replace(/^ws(s?):\/\//i, 'http$1://')
    .replace(/\/ws\/worker\/?$/i, '')
    .replace(/\/+$/, '');
  return servers.map((server) => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) {
      return server;
    }
    const record = server as Record<string, unknown>;
    const url = record.url;
    if (typeof url === 'string' && url.startsWith('/')) {
      return { ...record, url: `${hubHttpBase}${url}` };
    }
    return server;
  });
}
