/**
 * B2-1：Hub 内置 nbot-code MCP server（Streamable HTTP JSON-RPC）。
 * 只暴露 delegate_task；使用每会话短时签名 token，不接受 owner cookie。
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type {
  CodePermissionMode,
  CodeSubagentRole,
} from '@nbot/shared';
import { AppError } from '../lib/errors.js';
import type { SubagentOrchestrator } from '../services/subagentOrchestrator.js';
import { verifySubagentToken } from '../services/subagentToken.js';

const DELEGATE_TOOL = {
  name: 'delegate_task',
  description:
    'Delegate a subtask to a child Code session. The child inherits this session project and permissions (cannot exceed). Use role=reviewer for a read-only review that must output VERDICT: GO or NO-GO; reviewOfSessionId targets a session in the same root task. Returns immediately with childSessionId; finish the current turn and wait for the child result.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'Task for the child agent. Be concrete and self-contained.',
      },
      title: {
        type: 'string',
        description: 'Short title for the child task; defaults to the prompt prefix.',
      },
      role: {
        type: 'string',
        enum: ['worker', 'reviewer'],
        description:
          'worker (default) or reviewer. reviewer is forced read-only and must output VERDICT: GO/NO-GO.',
      },
      reviewOfSessionId: {
        type: 'string',
        description:
          'Optional reviewer target session id in the same root task; defaults to this session cwd.',
      },
      permissionMode: {
        type: 'string',
        enum: ['readonly', 'approval', 'full'],
        description:
          'Requested child permission. Cannot exceed the parent session permission.',
      },
      modelId: { type: 'string', description: 'Optional model override.' },
      reasoningEffort: {
        type: 'string',
        description: 'Optional reasoning effort override.',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
} as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function result(id: JsonRpcRequest['id'], value: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result: value };
}

function error(
  id: JsonRpcRequest['id'],
  code: number,
  message: string,
  data?: unknown
) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function textContent(value: unknown) {
  return {
    content: [
      {
        type: 'text',
        text: typeof value === 'string' ? value : JSON.stringify(value),
      },
    ],
    isError: false,
  };
}

function toolError(message: string) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

export function registerCodeMcpRoute(
  app: FastifyInstance,
  orchestrator: SubagentOrchestrator | undefined,
  secret: string | undefined
): void {
  app.post('/api/v1/code/mcp', async (request, reply) => {
    const auth = request.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const tokenPayload = secret ? verifySubagentToken(secret, token) : null;
    if (!tokenPayload) {
      return reply
        .status(401)
        .send(error(null, -32001, '未授权的 nbot-code 调用'));
    }

    const body = (request.body ?? {}) as JsonRpcRequest;
    const id = body.id ?? null;
    const method = typeof body.method === 'string' ? body.method : '';
    const params = body.params ?? {};

    if (method === 'initialize') {
      const requested =
        typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : '2025-03-26';
      return reply.send(
        result(id, {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'nbot-code', version: '1.0.0' },
        })
      );
    }

    if (method === 'notifications/initialized') {
      return reply.status(204).send();
    }

    if (method === 'tools/list') {
      return reply.send(result(id, { tools: [DELEGATE_TOOL] }));
    }

    if (method === 'tools/call') {
      if (!orchestrator) {
        return reply.send(
          result(id, toolError('当前 Hub 未启用子智能体编排'))
        );
      }
      const name = typeof params.name === 'string' ? params.name : '';
      if (name !== 'delegate_task') {
        return reply.send(result(id, toolError(`未知工具：${name || '空'}`)));
      }
      const args =
        params.arguments &&
        typeof params.arguments === 'object' &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const prompt =
        typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) {
        return reply.send(result(id, toolError('子任务内容不能为空')));
      }
      const title =
        typeof args.title === 'string' ? args.title.trim() : undefined;
      const role: CodeSubagentRole | undefined =
        args.role === 'reviewer'
          ? 'reviewer'
          : args.role === 'worker'
            ? 'worker'
            : undefined;
      const reviewOfSessionId =
        typeof args.reviewOfSessionId === 'string' &&
        args.reviewOfSessionId.trim()
          ? args.reviewOfSessionId.trim()
          : undefined;
      const permissionMode =
        args.permissionMode === 'readonly' ||
        args.permissionMode === 'approval' ||
        args.permissionMode === 'full'
          ? (args.permissionMode as CodePermissionMode)
          : undefined;
      const modelId =
        typeof args.modelId === 'string' ? args.modelId.trim() : undefined;
      const reasoningEffort =
        typeof args.reasoningEffort === 'string'
          ? args.reasoningEffort.trim()
          : undefined;
      const idempotencyKey = createHash('sha256')
        .update(
          [
            tokenPayload.sid,
            tokenPayload.cid ?? '',
            prompt,
            title ?? '',
            permissionMode ?? '',
            modelId ?? '',
            reasoningEffort ?? '',
            role ?? '',
            reviewOfSessionId ?? '',
          ].join('\u0000')
        )
        .digest('hex')
        .slice(0, 48);
      try {
        const created = await orchestrator.createDelegatedTask({
          parentSessionId: tokenPayload.sid,
          parentClientMsgId: tokenPayload.cid,
          prompt,
          title,
          permissionMode,
          modelId,
          reasoningEffort,
          role,
          reviewOfSessionId,
          idempotencyKey,
          delegatedFrom: {
            tool: 'delegate_task',
            protocol: 'mcp',
          },
        });
        return reply.send(
          result(
            id,
            textContent({
              childSessionId: created.childSessionId,
              runId: created.run.id,
              status: created.run.status,
            })
          )
        );
      } catch (err) {
        const message =
          err instanceof AppError
            ? err.userMessage
            : err instanceof Error
              ? err.message
              : '派生子任务失败';
        return reply.send(result(id, toolError(message)));
      }
    }

    return reply.send(error(id, -32601, `Method not found: ${method}`));
  });
}
