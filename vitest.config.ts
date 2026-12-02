import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const webVersion = JSON.parse(
  readFileSync(new URL('./apps/web/package.json', import.meta.url), 'utf8'),
).version;

export default defineConfig({
  define: { __WEB_VERSION__: JSON.stringify(webVersion) },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./apps/web/src', import.meta.url)),
      react: fileURLToPath(new URL('./apps/web/node_modules/react', import.meta.url)),
      'react-dom': fileURLToPath(new URL('./apps/web/node_modules/react-dom', import.meta.url)),
      '@anthropic-ai/claude-agent-sdk': fileURLToPath(
        new URL('./packages/adapters/node_modules/@anthropic-ai/claude-agent-sdk', import.meta.url),
      ),
    },
  },
  test: {
    setupFiles: ['tests/web/i18n-setup.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
    include: ['tests/**/*.test.ts'],
  },
});
