import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Run tests in Node.js environment (not jsdom)
    environment: 'node',
    // Test file locations
    include: ['tests/**/*.test.js'],
    // Coverage settings
    coverage: {
      provider: 'v8',
      include: [
        'server.js',
        'cache.js',
        'validation.js',
        'logger.js',
        'editors/index.js',
      ],
      exclude: [
        'node_modules/**',
        'ui/**',
        'public/**',
        'tests/**',
      ],
      reporter: ['text', 'lcov', 'html'],
      reportsDirectory: './coverage',
      thresholds: {
        statements: 60,
        branches: 50,
        functions: 60,
        lines: 60,
      },
    },
    // Global test timeout
    testTimeout: 15000,
    // Globals (describe, it, expect) — not needed if imported directly, but keep false for explicit imports
    globals: false,
  },
});
