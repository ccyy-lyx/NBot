// 本地并行启动云端 Hub 与前端开发服务器的轻量入口脚本
import { spawn } from 'node:child_process';

const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const procs = [
  spawn(npmCmd, ['run', 'dev:server'], { stdio: 'inherit', shell: isWin }),
  spawn(npmCmd, ['run', 'dev:web'], { stdio: 'inherit', shell: isWin }),
];

function shutdown() {
  for (const child of procs) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
