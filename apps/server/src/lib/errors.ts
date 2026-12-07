/**
 * 统一应用异常定义（apps/server）
 * 职责：把业务状态码、主人排错详情与家人通俗中文兜底提示绑定在一起，由全局错误处理器统一输出。
 */
import { ErrorCode, redactSensitiveText } from '@nbot/shared';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly userMessage: string;

  constructor(options: {
    statusCode: number;
    code: string;
    message: string;
    userMessage: string;
  }) {
    super(redactSensitiveText(options.message));
    this.name = 'AppError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.userMessage = options.userMessage;
  }
}

/** 常用无权限异常快捷构造（服务端鉴权拦截统一口径） */
export function forbiddenError(detail = '当前角色无权访问该资源'): AppError {
  return new AppError({
    statusCode: 403,
    code: ErrorCode.FORBIDDEN,
    message: detail,
    userMessage: '无访问权限',
  });
}

/** 常用令牌失效/成员被移除异常快捷构造 */
export function authRevokedError(detail = '登录态已吊销或成员已被停用'): AppError {
  return new AppError({
    statusCode: 401,
    code: ErrorCode.AUTH_REVOKED,
    message: detail,
    userMessage: '账号已被停用或移除，已下线',
  });
}
