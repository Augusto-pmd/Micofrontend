import type { Config } from 'jest';

// Pruebas contra el EMULADOR de Firestore (nunca contra datos reales). Uso: npm run test:emu con el
// emulador corriendo. Sin FIRESTORE_EMULATOR_HOST, las pruebas se niegan a correr.
const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests-emu/**/*.test.ts'],
  setupFiles: ['<rootDir>/tests-emu/setup.ts'],
};

export default config;
