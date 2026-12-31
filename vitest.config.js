import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';
import path from 'path';
import { configDefaults } from 'vitest/config';

export default defineWorkersConfig(async () => {
  const migrationsPath = path.join(process.cwd(), 'migrations');
  const migrations = await readD1Migrations(migrationsPath);

  return {
    test: {
      // e2e/ holds Playwright specs (npx playwright test), not Workers tests.
      exclude: [...configDefaults.exclude, 'e2e/**'],
      restoreMocks: true,
      unstubGlobals: true,
      setupFiles: ['./test/apply-migrations.js'],
      poolOptions: {
        workers: {
          wrangler: { configPath: './wrangler.toml' },
          miniflare: {
            bindings: {
              TEST_MIGRATIONS: migrations,
            },
          },
        },
      },
    },
  };
});
