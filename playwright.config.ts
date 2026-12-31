import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  timeout: 25000,
  workers: 2,
  fullyParallel: true,
  use: {
    baseURL: 'http://127.0.0.1:3199',
    // Browser test qualification uses deterministic software WebGL, never claims hardware GPU.
    launchOptions: { executablePath: process.env.CHROMIUM_PATH, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
  },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port 3199',
    url: 'http://127.0.0.1:3199',
    reuseExistingServer: false,
  },
});
