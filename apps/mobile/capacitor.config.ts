/**
 * NBot Capacitor 7 安卓壳核心配置（apps/mobile，M6 S13）
 * 职责：复用 apps/web/dist 静态构建产物、声明包名与官方应用名、配置本地通知通道与可选动态服务地址。
 * 说明：本配置严禁写入任何签名密钥或明文凭据；签名均由 GitHub Actions Secrets 在云端注入。
 */

export interface NBotCapacitorConfig {
  appId: string;
  appName: string;
  webDir: string;
  server?: {
    url?: string;
    androidScheme?: 'https' | 'http';
    cleartext?: boolean;
  };
  android?: {
    allowMixedContent?: boolean;
    backgroundColor?: string;
  };
  plugins?: {
    LocalNotifications?: {
      smallIcon?: string;
      iconColor?: string;
    };
  };
}

const serverUrl = process.env.NBOT_MOBILE_SERVER_URL?.trim();

const config: NBotCapacitorConfig = {
  appId: 'com.nbot.app',
  appName: 'NBot',
  webDir: '../web/dist',
  server: {
    androidScheme: 'https',
    ...(serverUrl ? { url: serverUrl, cleartext: serverUrl.startsWith('http://') } : {}),
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#FFFFFF',
  },
  plugins: {
    LocalNotifications: {
      smallIcon: 'ic_stat_nbot',
      iconColor: '#111827',
    },
  },
};

export default config;
