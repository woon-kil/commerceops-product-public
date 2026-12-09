import { defineConfig } from '@playwright/test';

// 실제 web·api·MySQL(compose)에 붙여 실행합니다. CI는 compose 네트워크 안에서 WEB_URL=http://web:3000으로 돌립니다.
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  timeout: 30_000,
  reporter: [['list']],
  use: { baseURL: process.env.WEB_URL ?? 'http://localhost:3000', viewport: { width: 1440, height: 900 } },
});
