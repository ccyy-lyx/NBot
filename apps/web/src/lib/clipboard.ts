/**
 * 剪贴板工具（apps/web）
 * 优先 Clipboard API；桌面/安卓 WebView 不支持时回退到隐藏文本域，避免复制按钮静默失效。
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 继续走下面的回退方案
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok =
      typeof document.execCommand === 'function' &&
      document.execCommand('copy');
  } finally {
    document.body.removeChild(area);
  }
  if (!ok) throw new Error('copy failed');
}
