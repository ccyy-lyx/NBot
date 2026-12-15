/**
 * 统一应用异常定义（apps/server）
 * 职责：把业务状态码、主人排错详情与家人通俗中文兜底提示绑定在一起，由全局错误处理器统一输出。
 */
import { ErrorCode, redactSensitiveText, type PdfFailure } from '@nbot/shared';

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

const pdfErrors = {
  PDF_TOO_LARGE: [413, 'PDF 最大支持 5 MB，请拆分文件后重试'],
  PDF_TOO_MANY_PAGES: [422, 'PDF 最多支持 50 页，请拆分文件后重试'],
  PDF_ENCRYPTED: [422, '这个 PDF 受密码保护，请换成未加密的文件'],
  PDF_INVALID: [422, '无法读取这个 PDF，请检查文件是否损坏'],
  PDF_TIMEOUT: [504, '读取 PDF 超时，请拆分文件后重试'],
  PDF_INTERRUPTED: [408, 'PDF 上传或读取中断，请重新选择文件'],
  PDF_BUSY: [429, '当前正在处理其他 PDF，请稍后重试'],
  PDF_ATTACHMENT_FORBIDDEN: [403, '你无权在此会话中使用这个附件'],
  PDF_DRAFT_EXPIRED: [410, '这个 PDF 草稿已过期，请重新选择文件'],
  PDF_DRAFT_USED: [409, '这个 PDF 草稿已经发送，请重新选择文件'],
  PDF_DRAFT_NOT_READY: [409, '这个 PDF 草稿还无法发送，请检查读取结果'],
} as const satisfies Record<PdfFailure | `PDF_DRAFT_${string}` | 'PDF_ATTACHMENT_FORBIDDEN', readonly [number, string]>;

/** 附件错误统一使用固定中文文案，解析器和数据库原始异常不会随响应返回。 */
export function pdfError(code: keyof typeof pdfErrors): AppError {
  const [statusCode, message] = pdfErrors[code];
  return new AppError({ statusCode, code, message, userMessage: message });
}

const contextExclusionErrors = {
  CONTEXT_PREFS_STALE: [409, '会话排除选择已有更新，请刷新后重新提交'],
  CONTEXT_EXCLUSION_UNSUPPORTED: [409, '当前运行方式还无法应用排除，请保留任务或明确移除排除后重新提交'],
  CONTEXT_EXCLUSION_INVALID: [422, '排除项目无效、超过上限或不适用于当前工作目录'],
  WORKER_INSTALL_MISMATCH: [409, '该会话属于另一台安装，请切回所属电脑后重试'],
} as const;

export function contextExclusionError(code: keyof typeof contextExclusionErrors): AppError {
  const [statusCode, userMessage] = contextExclusionErrors[code];
  return new AppError({ statusCode, code, message: code, userMessage });
}
