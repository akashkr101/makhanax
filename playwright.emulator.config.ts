import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'emulator.spec.ts',
  workers: 1,
  retries: 0,
  use: {
    ...devices['Desktop Chrome'],
    baseURL: 'http://127.0.0.1:4211',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run start -- --configuration emulator --host 127.0.0.1 --port 4211',
    url: 'http://127.0.0.1:4211',
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
