import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier/flat';

const tsFiles = ['**/*.{ts,tsx,mts,cts}'];
const browserFiles = [
  'src/**/*.{js,jsx,mjs,ts,tsx}', 'apps/*/src/**/*.{js,jsx,mjs,ts,tsx}',
  'test-support/browser/**/*.{js,jsx,mjs,ts,tsx}',
];

export default [
  {
    ignores: [
      '**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**',
      '.pages-dist/**', '.cache/**', '.vite/**', '**/.wrangler/**',
      'performance/**', 'public/**', 'originData/**',
      // Node 26 workspaces use TypeScript 7 and Oxlint, enforced by scripts/lint.mjs.
      'packages/ganglia/**', 'packages/ganglia-next/**', 'packages/ganglia-data/**',
      'packages/3d-data-builder/**', 'packages/world-data/**', 'packages/game-client/**', 'apps/ganglia-server/**', 'integrations/noclip/**',
      '**/*.generated.*', 'apps/*/src/data/generated/**',
      'apps/layers/.dial-runtime/**', '.local/**',
    ],
  },
  {
    files: ['**/*.{js,jsx,mjs,cjs}', ...tsFiles],
    languageOptions: {
      ecmaVersion: 'latest',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    rules: js.configs.recommended.rules,
  },
  // Keep typed rules off JS, including the Node maintenance scripts.
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({ ...config, files: tsFiles })),
  {
    files: browserFiles,
    languageOptions: { globals: globals.browser },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]' }],
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
    },
  },
  {
    files: ['scripts/**/*.{js,mjs,cjs}', 'apps/layers/scripts/**/*.mjs', '**/*.config.{js,mjs,cjs,ts,mts,cts}'],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: tsFiles,
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          varsIgnorePattern: '^[A-Z_]',
          argsIgnorePattern: '^[A-Z_]',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/utils', '@/utils/*', '@/utils/**'],
              message: 'Import from src/lib, src/platform, or src/services instead of src/utils.',
            },
          ],
        },
      ],
      'no-unused-vars': 'off',
    },
  },
  {
    files: ['src/{component,services,lib,platform,store}/**/*.{ts,tsx}', 'apps/*/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['@/utils', '@/utils/**'], message: 'Import from src/lib, src/platform, or src/services instead of src/utils.' },
          { group: ['@/pages', '@/pages/**', '@main/pages', '@main/pages/**', '**/pages/**'], message: 'Shared modules and standalone apps must not depend on main-site pages.' },
        ],
      }],
    },
  },
  // Espree in ESLint 9.22 lacks explicit resource management syntax.
  { files: ['apps/layers/scripts/{extract,region}/*.mjs'], languageOptions: { parser: tseslint.parser } },
  ...['ganglia-server', 'intel', 'user-hub', 'world'].map((app) => ({
    files: [`apps/${app}/**/*.{ts,tsx,mts,cts}`],
    languageOptions: { parserOptions: { project: [`./apps/${app}/tsconfig.json`, ...(app === 'world' ? ['./apps/world/tsconfig.worker.json'] : [])] } },
  })),
  { files: ['apps/layers/src/**/*.{ts,tsx}', 'apps/layers/vite.config.ts'], languageOptions: { parserOptions: { project: ['./apps/layers/tsconfig.json'] } } },
  // The Node harness loads browser modules through runtime stubs outside the app's TS project.
  { ...tseslint.configs.disableTypeChecked, files: ['apps/layers/test/**/*.ts'], languageOptions: {
    ...tseslint.configs.disableTypeChecked.languageOptions, globals: globals.node,
  } },
  { ...tseslint.configs.disableTypeChecked, files: ['functions/**/*.ts'] },
  { files: ['functions/**/*.ts'], languageOptions: { globals: { ...globals.worker, HTMLRewriter: 'readonly' } } },
  ...['oem-relink', 'oem-search'].map((worker) => ({
    files: [`${worker}/src/**/*.{ts,tsx}`],
    languageOptions: {
      globals: globals.worker,
      parserOptions: { project: [`./${worker}/tsconfig.json`] },
    },
  })),
  {
    files: ['**/*.{test,spec}.{js,mjs,cjs,ts,tsx}', '**/*{setup,Setup}.ts', 'test-support/**/*.ts', 'test-support/browser/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
  eslintConfigPrettier,
];
