/** 本机隔离浏览器联测：真实 Web、Hub、HTTP、WebSocket 与临时数据库；Worker 为协议替身。 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { createServer as createViteServer, type ViteDevServer } from 'vite';

type Frame = { id?: number; sessionId?: string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type Trace = { page: string; kind: string; tag: string; browserAt: number; at: number };
type AuthData = { user: { id: string }; accessToken: string; refreshToken: string };
type AttentionData = { revision: string; counts: { pendingCount: number };
  pending: Array<{ id: string; kind: string; sourceId: string; readAt: string | null }> };
type AppBundle = {
  app: { listen: (options: { host: string; port: number }) => Promise<string> };
  workerHub: { isQueueDispatchReady: () => boolean };
  dbContext: { query: (sql: string, params?: unknown[]) => Promise<unknown> };
  close: () => Promise<void>;
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** 跨端计时主流程和延迟负例共用同一五秒判定。 */
function checkSyncWithinFiveSeconds(elapsed: number[], label: string) {
  check(elapsed.every((ms) => ms <= 5_000), `${label} 对端显示超过五秒`);
}

async function until<T>(read: () => Promise<T> | T, accept: (value: T) => boolean, label: string, timeout = 20_000): Promise<T> {
  const started = performance.now();
  do {
    const result = await read();
    if (accept(result)) return result;
    await delay(80);
  } while (performance.now() - started < timeout);
  throw new Error(`等待 ${label} 超时`);
}

class BrowserProtocol {
  private next = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  public readonly traces: Trace[] = [];
  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      if (frame.id) {
        const call = this.pending.get(frame.id);
        if (!call) return;
        this.pending.delete(frame.id);
        if (frame.error) call.reject(new Error(frame.error.message));
        else call.resolve(frame.result);
      } else if (frame.method === 'Runtime.bindingCalled' && frame.params?.name === '__nbotTrace') {
        const trace = JSON.parse(String(frame.params.payload)) as Omit<Trace, 'at'>;
        this.traces.push({ ...trace, at: performance.now() });
      }
    });
  }

  public static async connect(endpoint: string) {
    const socket = new WebSocket(endpoint);
    await once(socket, 'open');
    return new BrowserProtocol(socket);
  }

  public async send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.next;
    const response = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
    });
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return response;
  }

  public close() { this.socket.close(); }
}

async function main() {
  const tempParent = process.env.NBOT_M2_BROWSER_TEMP;
  const evidence = process.env.NBOT_M2_BROWSER_EVIDENCE;
  const evidenceLabel = process.env.NBOT_M2_BROWSER_LABEL ?? 'browser-final';
  check(tempParent && evidence, '必须提供本轮专用临时目录和证据目录');
  check(/^[a-z0-9-]+$/.test(evidenceLabel), '证据名称格式无效');
  const parent = await realpath(tempParent);
  const runDir = await mkdtemp(path.join(parent, 'browser-run-'));
  const chromeDir = path.join(runDir, 'chrome');
  const home = path.join(runDir, 'home');
  const projectPath = path.join(runDir, 'project');
  await Promise.all([mkdir(chromeDir), mkdir(home), mkdir(projectPath)]);
  process.env.NBOT_HOME = home;
  let bundle: AppBundle | undefined;
  let vite: ViteDevServer | undefined;
  let chrome: ChildProcess | undefined;
  let worker: WebSocket | undefined;
  let protocol: BrowserProtocol | undefined;
  const results: Record<string, unknown> = { chain: '真实 Web/Hub、HTTP、WebSocket、PGlite；Worker 协议替身；运行态由隔离数据库夹具建立' };
  try {
    // 动态载入 Hub 供联测，避免前端 TypeScript 项目把服务端按浏览器库重新编译。
    const serverModule = pathToFileURL(path.resolve('apps/server/src/app.ts')).href;
    const { createApp } = await import(serverModule) as { createApp: (options: object) => Promise<AppBundle> };
    const workerToken = randomUUID();
    bundle = await createApp({ databaseUrl: `pglite://${path.join(runDir, 'database')}`, jwtSecret: randomUUID(),
      workerToken, masterKey: randomUUID(), logger: false, enableBackupScheduler: false, workerGraceMs: 60 });
    const hubUrl = await bundle.app.listen({ host: '127.0.0.1', port: 0 });
    const call = async <T = unknown>(method: string, url: string, body?: object, token?: string): Promise<T> => {
      const response = await fetch(`${hubUrl}${url}`, { method, headers: { 'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const data = await response.json() as { ok: boolean; data?: T };
      check(response.ok && data.ok, `隔离 Hub ${method} ${url.split('?')[0]} 返回 ${response.status}`);
      return data.data as T;
    };
    const owner = await call<AuthData>('POST', '/api/v1/auth/setup-owner', { username: 'test_owner', displayName: '测试主人', password: `Test-${randomUUID()}` });
    const token = owner.accessToken;
    const invite = await call<{ code: string }>('POST', '/api/v1/family/invites', { maxUses: 1 }, token);
    const family = await call<AuthData>('POST', '/api/v1/auth/join-invite', { username: 'test_family', displayName: '测试家人',
      password: `Test-${randomUUID()}`, inviteCode: invite.code });

    worker = new WebSocket(`${hubUrl.replace(/^http/, 'ws')}/ws/worker`, { headers: { 'x-worker-token': workerToken } });
    await once(worker, 'open');
    worker.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as { reqId?: string; method?: string };
      if (frame.reqId && frame.method && worker?.readyState === WebSocket.OPEN) {
        worker.send(JSON.stringify({ type: 'rpc.response', reqId: frame.reqId, ok: true, data: {} }));
      }
    });
    worker.send(JSON.stringify({ type: 'worker.hello', payload: { installId: randomUUID(), nodeKey: 'test-worker',
      agents: { codex: { ready: true } }, dispatchProtocol: 1, receiptStoreId: randomUUID() } }));
    await until(() => bundle!.workerHub.isQueueDispatchReady(), Boolean, 'Worker 注册');
    const project = await call<{ id: string }>('POST', '/api/v1/code/projects', { name: '浏览器隔离测试', absPath: projectPath }, token);
    const session = await call<{ id: string }>('POST', '/api/v1/code/sessions', { projectId: project.id, agentId: 'codex',
      permissionMode: 'approval', runtimeKind: 'acp' }, token);
    const clientMsgId = randomUUID();
    const runId = randomUUID();
    await bundle.dbContext.query(`UPDATE code_sessions SET status='running', dispatch_seq='1', active_dispatch_seq='1',
      active_dispatch_client_msg_id=$2, active_run_id=$3 WHERE id=$1`, [session.id, clientMsgId, runId]);
    await bundle.dbContext.query(`INSERT INTO code_messages (code_session_id,sender_type,content,client_msg_id,dispatch_seq,
      dispatch_transport_state,dispatch_run_id) VALUES ($1,'owner','浏览器测试',$2,'1','invoked',$3)`, [session.id, clientMsgId, runId]);
    const base = { sessionId: session.id, clientMsgId, runId, dispatchSeq: '1' };
    worker.send(JSON.stringify({ type: 'code.approval.requested', payload: { ...base, workerReqId: randomUUID(),
      actionType: 'terminal_exec', commandText: '测试命令' } }));
    worker.send(JSON.stringify({ type: 'code.question.requested', payload: { ...base, reqId: randomUUID(),
      title: '测试提问', questions: [] } }));
    const snapshot = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => value.counts.pendingCount === 2, '真实待办写入');

    vite = await createViteServer({ root: path.resolve('apps/web'), configFile: path.resolve('apps/web/vite.config.ts'),
      logLevel: 'silent', server: { host: '127.0.0.1', port: 0, proxy: {
        '/api': { target: hubUrl, changeOrigin: true }, '/ws': { target: hubUrl.replace(/^http/, 'ws'), ws: true },
      } } });
    await vite.listen();
    const address = vite.httpServer?.address();
    check(address && typeof address !== 'string', '隔离 Web 未监听');
    const webUrl = `http://127.0.0.1:${address.port}`;
    chrome = spawn('C:/Users/Administrator/AppData/Local/Google/Chrome/Application/chrome.exe', [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${chromeDir}`, '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1', 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });
    const active = await until(async () => { try { return await readFile(path.join(chromeDir, 'DevToolsActivePort'), 'utf8'); } catch { return ''; } },
      (value) => value.includes('\n'), '隔离浏览器启动');
    const port = Number(active.split('\n')[0]);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
    protocol = await BrowserProtocol.connect(version.webSocketDebuggerUrl);

    const page = async (name: string, auth: typeof owner, route = '/chat') => {
      const context = await protocol!.send<{ browserContextId: string }>('Target.createBrowserContext');
      const target = await protocol!.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId: context.browserContextId });
      const attached = await protocol!.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const sid = attached.sessionId;
      await protocol!.send('Runtime.enable', {}, sid);
      await protocol!.send('Page.enable', {}, sid);
      await protocol!.send('Runtime.addBinding', { name: '__nbotTrace' }, sid);
      const stored = JSON.stringify({ user: auth.user, accessToken: auth.accessToken, refreshToken: auth.refreshToken });
      const injection = `(() => {
        localStorage.setItem('nbot.auth.session', ${JSON.stringify(stored)});
        window.__nbotSockets=[];
        const OriginalWebSocket=window.WebSocket;
        window.WebSocket=class extends OriginalWebSocket {
          constructor(url, protocols) { super(url, protocols); if (String(url).includes('/ws/client')) window.__nbotSockets.push(this); }
        };
        const original = window.fetch.bind(window);
        window.__delayAttention = 0; window.__failAttention = false; window.__captureWrite = ''; window.__attentionGets=0; window.__writes=0;
        window.__holdSessionGet=false; window.__sessionGetStarted=false; window.__readBodies=[];
        window.fetch = async (...args) => {
          const url = String(args[0]); const method = String(args[1]?.method || 'GET').toUpperCase();
          if (method === 'GET' && url.includes('/code/attention')) window.__attentionGets += 1;
          if (method === 'PATCH' && url.includes('/code/attention/')) window.__writes += 1;
          if (method === 'PATCH' && url.includes('/code/attention/events')) {
            const body=JSON.parse(String(args[1]?.body || '{}'));
            if (body.action==='read') window.__readBodies.push(body.ids);
          }
          if (window.__holdSessionGet && method === 'GET' && url.includes('/code/attention?') && url.includes('sessionId=')) {
            window.__sessionGetStarted=true;
            await new Promise(resolve => { window.__releaseSessionGet=resolve; });
            window.__holdSessionGet=false;
          }
          if (window.__failAttention && method === 'GET' && url.includes('/code/attention/counts')) {
            window.__failAttention = false;
            return new Response(JSON.stringify({ok:false,error:{code:'INTERNAL_ERROR',message:'test',userMessage:'测试故障'}}),
              {status:500,headers:{'content-type':'application/json'}});
          }
          const response = await original(...args);
          if (method === 'GET' && url.includes('/code/attention') && window.__delayAttention) {
            await new Promise(resolve => setTimeout(resolve, window.__delayAttention));
          }
          if (window.__captureWrite && response.ok && ((method === 'PATCH' && url.includes('/code/attention/')) ||
              (method === 'POST' && (url.includes('/decision') || url.includes('/answer'))))) {
            await response.clone().json();
            window.__nbotTrace(JSON.stringify({page:${JSON.stringify(name)},kind:'confirm',tag:window.__captureWrite,
              browserAt:performance.timeOrigin+performance.now()}));
            window.__captureWrite = '';
          }
          return response;
        };
        window.__watchText = (tag, text) => {
          const inspect = () => { const dialog = document.querySelector('dialog[aria-label="需要你"]');
            if (dialog?.textContent?.includes(text)) { observer.disconnect();
              window.__nbotTrace(JSON.stringify({page:${JSON.stringify(name)},kind:'dom',tag,
                browserAt:performance.timeOrigin+performance.now()})); } };
          const observer = new MutationObserver(inspect);
          observer.observe(document.documentElement,{childList:true,subtree:true,characterData:true}); inspect();
        };
      })();`;
      await protocol!.send('Page.addScriptToEvaluateOnNewDocument', { source: injection }, sid);
      await protocol!.send('Page.navigate', { url: `${webUrl}${route}` }, sid);
      return sid;
    };
    const evaluate = async <T>(sid: string, expression: string): Promise<T> => {
      const result = await protocol!.send<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true }, sid);
      check(!result.exceptionDetails, '浏览器脚本执行失败');
      return result.result.value as T;
    };
    const pages = await Promise.all([page('发起端', owner), page('对端一', owner), page('对端二', owner)]);
    const [sender, peerA, peerB] = pages;
    const visible = (sid: string, text: string) => evaluate<boolean>(sid,
      `Boolean(document.querySelector('dialog[aria-label="需要你"]')?.textContent?.includes(${JSON.stringify(text)}))`);
    for (const sid of pages) {
      await until(() => evaluate<boolean>(sid, `Boolean(document.querySelector('button[aria-label^="打开「需要你」"]'))`), Boolean, '铃铛入口');
      await evaluate(sid, `document.querySelector('button[aria-label^="打开「需要你」"]').click()`);
    }
    for (const sid of pages) await until(() => visible(sid, '2 条待处理'), Boolean, '三端正常清单');
    await delay(700);
    check((await Promise.all(pages.map((sid) => evaluate<number>(sid, 'window.__writes')))).every((count) => count === 0), '打开铃铛触发了标读');
    const screenshot = async (sid: string, name: string) => {
      const image = await protocol!.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, sid);
      await writeFile(path.join(evidence, name), Buffer.from(image.data, 'base64'));
    };
    await screenshot(peerA, `${evidenceLabel}-normal.png`);

    await Promise.all([peerA, peerB].map((sid) => evaluate(sid, `window.__watchText('read','已读 · 仍待处理')`)));
    await evaluate(sender, `window.__captureWrite='read'; (() => { const dialog=document.querySelector('dialog[aria-label="需要你"]');
      const row=[...dialog.querySelectorAll('li')].find(item=>item.textContent.includes('待审批'));
      [...row.querySelectorAll('button')].find(button=>button.textContent.includes('标为已读')).click(); })()`);
    const findTrace = (kind: string, tag: string, name: string) => protocol!.traces.find((item) => item.kind === kind && item.tag === tag && item.page === name);
    await until(() => findTrace('confirm', 'read', '发起端'), Boolean, '发起端标读确认');
    await until(() => [findTrace('dom', 'read', '对端一'), findTrace('dom', 'read', '对端二')],
      (items) => items.every(Boolean), '对端标读 DOM');
    const readConfirmation = findTrace('confirm', 'read', '发起端')!;
    const readMs = ['对端一', '对端二'].map((name) => {
      const observed = findTrace('dom', 'read', name)!;
      return Math.max(0, observed.at - readConfirmation.at, observed.browserAt - readConfirmation.browserAt);
    });
    checkSyncWithinFiveSeconds(readMs, '真实页面标读');
    await delay(300);
    check((await Promise.all([peerA, peerB].map((sid) => visible(sid, '已读 · 仍待处理')))).every(Boolean), '标读 DOM 倒退');
    results.readMs = readMs.map((ms) => Number(ms.toFixed(1)));
    await writeFile(path.join(evidence, `${evidenceLabel}-progress.json`), `${JSON.stringify(results, null, 2)}\n`);

    // 关闭真实连接并观察客户端重新建连；前台恢复使用显式事件注入。
    const sockets = await evaluate<number>(peerB, 'window.__nbotSockets.length');
    check(sockets > 0, '页面没有真实客户端连接');
    await evaluate(peerB, `window.__nbotSockets.at(-1).close(4000,'test reconnect')`);
    await until(() => evaluate<boolean>(peerB, `window.__nbotSockets.length>${sockets} && window.__nbotSockets.at(-1).readyState===1`),
      Boolean, '真实 WebSocket 重连');
    await until(() => visible(peerB, '已读 · 仍待处理'), Boolean, '重连后已读状态');
    const previousGets = await evaluate<number>(peerB, 'window.__attentionGets');
    await evaluate(peerB, `Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
      document.dispatchEvent(new Event('visibilitychange'))`);
    await until(() => evaluate<number>(peerB, 'window.__attentionGets'), (count) => count > previousGets, '前台事件重取');
    check(await visible(peerB, '已读 · 仍待处理'), '前台重取后读态倒退');
    results.reconnect = '关闭真实 WebSocket 后重新连接并重取；前台事件在浏览器中注入';

    // 隔离浏览器中延迟一个接收端的真实重取响应，确认五秒判定可以失败。
    await evaluate(peerB, 'window.__delayAttention=5300');
    await Promise.all([peerA, peerB].map((sid) => evaluate(sid, `window.__watchText('quiet','免打扰已开启')`)));
    await evaluate(sender, `window.__captureWrite='quiet'; document.querySelector('dialog[aria-label="需要你"] input[type="checkbox"]').click()`);
    await until(() => findTrace('confirm', 'quiet', '发起端'), Boolean, '免打扰确认');
    await until(() => findTrace('dom', 'quiet', '对端二'), Boolean, '延迟对端 DOM', 15_000);
    const delayed = findTrace('dom', 'quiet', '对端二')!;
    const quietConfirmation = findTrace('confirm', 'quiet', '发起端')!;
    const delayedMs = Math.max(delayed.at - quietConfirmation.at, delayed.browserAt - quietConfirmation.browserAt);
    let timeoutDetected = false;
    try { checkSyncWithinFiveSeconds([delayedMs], '延迟负例'); }
    catch { timeoutDetected = true; }
    check(timeoutDetected, '延迟负例没有触发同一五秒判定');
    await evaluate(peerB, 'window.__delayAttention=0');
    results.delayedNegativeMs = Number(delayedMs.toFixed(1));

    const approval = snapshot.pending.find((item: { kind: string }) => item.kind === 'approval');
    const question = snapshot.pending.find((item: { kind: string }) => item.kind === 'question');
    check(approval && question, '缺少原审批或提问');
    const settle = async (tag: string, endpoint: string, body: object, text: string) => {
      await Promise.all([peerA, peerB].map((sid) => evaluate(sid, `window.__watchText(${JSON.stringify(tag)},${JSON.stringify(text)})`)));
      const status = await evaluate<number>(sender, `(async()=>{window.__captureWrite=${JSON.stringify(tag)};
        const auth=JSON.parse(localStorage.getItem('nbot.auth.session'));
        return (await fetch(${JSON.stringify(endpoint)},{method:'POST',headers:{'content-type':'application/json',
          authorization:'Bearer '+auth.accessToken},body:JSON.stringify(${JSON.stringify(body)})})).status})()`);
      check(status === 200, `${tag} 原入口未成功`);
      await until(() => [findTrace('dom', tag, '对端一'), findTrace('dom', tag, '对端二')], (items) => items.every(Boolean), `${tag} 对端 DOM`);
      const confirmation = findTrace('confirm', tag, '发起端');
      check(confirmation, `${tag} 未观测到发起端确认`);
      const elapsed = ['对端一', '对端二'].map((name) => {
        const observed = findTrace('dom', tag, name)!;
        return Math.max(0, observed.at - confirmation.at, observed.browserAt - confirmation.browserAt);
      });
      checkSyncWithinFiveSeconds(elapsed, tag);
      await delay(300);
      check((await Promise.all([peerA, peerB].map((sid) => visible(sid, text)))).every(Boolean), `${tag} 对端显示倒退`);
      return elapsed.map((ms) => Number(ms.toFixed(1)));
    };
    results.approvalMs = await settle('approval', `/api/v1/code/approvals/${approval.sourceId}/decision`, { decision: 'approve' }, '1 条待处理');
    results.questionMs = await settle('question', `/api/v1/code/questions/${question.sourceId}/answer`,
      { answers: [{ questionId: 'q1', text: '测试回答' }] }, '没有待处理事项');
    for (const sid of [peerA, peerB]) await until(() => visible(sid, '没有待处理事项'), Boolean, '结清后空态');
    await screenshot(peerA, `${evidenceLabel}-empty.png`);
    await evaluate(peerA, `window.__failAttention=true; [...document.querySelectorAll('dialog button')].find(x=>x.textContent==='刷新').click()`);
    await until(() => visible(peerA, '暂时无法读取收件箱'), Boolean, '模拟读取失败');
    await screenshot(peerA, `${evidenceLabel}-error.png`);
    await evaluate(peerA, `[...document.querySelectorAll('dialog button')].find(x=>x.textContent==='重试').click()`);
    await until(() => visible(peerA, '没有待处理事项'), Boolean, '失败后重试');

    // 真 Hub 与 Worker 协议交错：挂起会话首屏的实际发送，让新事项先提交后再读取新首屏。
    worker.send(JSON.stringify({ type: 'code.approval.requested', payload: { ...base, workerReqId: randomUUID(),
      actionType: 'terminal_exec', commandText: '旧访问事项' } }));
    const beforeVisit = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => value.counts.pendingCount === 1, '旧访问事项落库');
    const oldItem = beforeVisit.pending[0];
    check(oldItem && !oldItem.readAt, '旧事项不是未读');
    await until(() => visible(sender, '1 条待处理'), Boolean, '发起端看到旧事项');
    await evaluate(sender, `(() => { window.__readBodies=[]; window.__holdSessionGet=true; window.__sessionGetStarted=false;
      const dialog=document.querySelector('dialog[aria-label="需要你"]');
      const row=[...dialog.querySelectorAll('li')].find(item=>item.textContent.includes('待审批'));
      row.querySelector('button').click(); })()`);
    await until(() => evaluate<boolean>(sender, 'window.__sessionGetStarted'), Boolean, '会话首屏请求进入屏障');
    worker.send(JSON.stringify({ type: 'code.approval.requested', payload: { ...base, workerReqId: randomUUID(),
      actionType: 'terminal_exec', commandText: '访问后的新事项' } }));
    const afterInsert = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => value.counts.pendingCount === 2, '新事项在屏障中提交');
    const newItem = afterInsert.pending.find((item) => item.id !== oldItem.id);
    check(newItem && !newItem.readAt && afterInsert.revision !== beforeVisit.revision, '新事项或版本未真实变化');
    await evaluate(sender, 'window.__releaseSessionGet()');
    await until(() => evaluate<number>(sender, 'window.__readBodies.length'), (count) => count > 0, '原访问标读请求');
    const patchIds = await evaluate<string[][]>(sender, 'window.__readBodies');
    check(patchIds.flat().length === 1 && patchIds[0][0] === oldItem.id, '原访问标读范围包含新事项或遗漏旧事项');
    const afterRead = await until(() => call<AttentionData>('GET', '/api/v1/code/attention', undefined, token),
      (value) => Boolean(value.pending.find((item) => item.id === oldItem.id)?.readAt), '旧事项真实已读');
    check(!afterRead.pending.find((item) => item.id === newItem.id)?.readAt, '访问后的新事项被误标已读');
    await until(() => evaluate<boolean>(sender, `Boolean(document.body.textContent.includes('部分事项未能标为已读'))`),
      Boolean, '工作台显示未覆盖提示');
    results.snapshotRace = { beforeRevision: beforeVisit.revision, afterInsertRevision: afterInsert.revision,
      oldId: oldItem.id, newId: newItem.id, patchIds, oldRead: true, newRead: false,
      boundary: '真实 Web/Hub/Worker 协议及临时 PGlite；在浏览器端延迟会话首屏请求发送' };
    await writeFile(path.join(evidence, `${evidenceLabel}-progress.json`), `${JSON.stringify(results, null, 2)}\n`);

    // 在临时数据库撤销主人角色，通过真实守卫 403 检查既有快照清空。
    await bundle.dbContext.query("UPDATE users SET role='family' WHERE id=$1", [owner.user.id]);
    await evaluate(peerA, `[...document.querySelectorAll('dialog button')].find(x=>x.textContent==='刷新').click()`);
    await until(() => visible(peerA, '无权查看收件箱'), Boolean, '真实撤权清空');
    check(!(await visible(peerA, '没有待处理事项')), '撤权后保留旧清单');
    await screenshot(peerA, `${evidenceLabel}-revoked.png`);
    const familyPage = await page('家人端', family, '/code/attention');
    await until(() => evaluate<boolean>(familyPage, `Boolean(document.body?.textContent?.includes('无访问权限'))`), Boolean, '家人无权态');
    check(!(await evaluate<boolean>(familyPage, `Boolean(document.querySelector('dialog[aria-label="需要你"]'))`)), '家人看到主人收件箱');
    const familyStatus = await evaluate<number>(familyPage, `(async()=>{const auth=JSON.parse(localStorage.getItem('nbot.auth.session'));
      return (await fetch('/api/v1/code/attention',{headers:{authorization:'Bearer '+auth.accessToken}})).status})()`);
    check(familyStatus === 403, '家人直接请求未被真实 Hub 拒绝');
    await screenshot(familyPage, `${evidenceLabel}-family-denied.png`);
    results.states = '真实页面正常和空态；一次浏览器注入 500 后重试；隔离数据库注入角色撤销后真实守卫拒绝与快照清空；家人真实 403';
    results.boundaries = '独立无头 Chrome；审批/回答由发起浏览器调用真实原 HTTP 入口；无 Tauri/安卓实机；延迟、前台事件与 500 是浏览器端测试注入';
    results.timing = '发起端收到并解析写入确认与对端 DOM 实际变化时记录浏览器高精度时间及同一 Node 单调时钟接收 DevTools 信号时间，取较大差值；含桥接传递延迟';
    await writeFile(path.join(evidence, `${evidenceLabel}-results.json`), `${JSON.stringify(results, null, 2)}\n`);
    console.log(JSON.stringify(results));
  } finally {
    protocol?.close();
    worker?.terminate();
    await vite?.close();
    await bundle?.close();
    if (chrome && chrome.exitCode === null) {
      chrome.kill();
      await Promise.race([once(chrome, 'exit'), delay(5_000)]);
    }
    const actual = await realpath(runDir);
    const relative = path.relative(parent, actual);
    check(relative && !relative.startsWith('..') && !path.isAbsolute(relative), '临时目录超出隔离范围');
    await rm(actual, { recursive: true, force: true });
  }
}

await main();
