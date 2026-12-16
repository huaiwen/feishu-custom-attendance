import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAttendanceServer } from './src/server.mjs';

export { createAttendanceServer };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { server, config } = createAttendanceServer();
    server.on('error', err => {
      console.error(`服务启动失败：${err.code}，请检查端口占用与监听权限`);
      process.exitCode = 1;
    });
    server.listen(config.port, config.host, () => {
      console.log(`灵活考勤 v2.0 · ${config.mode === 'demo' ? '本地演示' : '飞书模式'} · ${config.baseUrl || `http://${config.host}:${server.address().port}`}`);
    });
    let shuttingDown = false;
    const shutdown = signal => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`收到 ${signal}，正在优雅关闭服务…`);
      const timer = setTimeout(() => process.exit(0), 5000);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        process.exit(0);
      });
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
