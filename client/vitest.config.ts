import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const fromRoot = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

/**
 * Frontend unit tests run in a plain Node environment.
 *
 * appStore.ts pulls in UI modules that touch `window`/`localStorage` at import
 * time (e.g. `@/i18n`), so those modules are redirected to the small stubs in
 * tests/stubs. `@/services/configService` and `@/services/credentialService`
 * are mocked per-test with `vi.mock` instead, because the sanitize test needs
 * the real configService implementation.
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\/i18n$/, replacement: fromRoot('./tests/stubs/i18n.ts') },
      { find: /^@\/themes$/, replacement: fromRoot('./tests/stubs/themes.ts') },
      { find: /^@\/services\/maaService$/, replacement: fromRoot('./tests/stubs/maaService.ts') },
      {
        find: /^@\/services\/telemetryService$/,
        replacement: fromRoot('./tests/stubs/telemetryService.ts'),
      },
      {
        find: /^@\/services\/appearanceStorage$/,
        replacement: fromRoot('./tests/stubs/appearanceStorage.ts'),
      },
      { find: /^@\/types\/pretasks$/, replacement: fromRoot('./tests/stubs/pretasks.ts') },
      {
        find: /^@\/utils\/developerTasks$/,
        replacement: fromRoot('./tests/stubs/developerTasks.ts'),
      },
      { find: /^@\/utils\/logStdout$/, replacement: fromRoot('./tests/stubs/logStdout.ts') },
      { find: /^@resource-data\//, replacement: fromRoot('../resource/data/') },
      { find: /^@\//, replacement: fromRoot('./src/') },
    ],
  },
  define: {
    __MXU_VERSION__: JSON.stringify('test'),
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    restoreMocks: true,
  },
});
