import type { Config } from 'jest';

// `npm test` runs every suite (the integration ones need a throwaway MongoDB: set TEST_MONGO_URI, see src/tests/env.ts).
const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src/tests'],
  setupFiles: ['<rootDir>/src/tests/env.ts'],
  testTimeout: 30000,
};

export default config;
