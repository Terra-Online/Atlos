import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { projectFiles } from './scripts/project-files.mjs';

// Local ignored diagnostic tests can outlive the source they were written for.
// Run tracked and new non-ignored .spec files, matching a fresh CI checkout.
const tests = projectFiles().filter((file) => /^(?:src|oem-relink\/src|oem-search\/src)\/.*\.spec\.tsx?$/.test(file));

export default defineConfig({
    plugins: [react(), svgr()],
    resolve: {
        alias: {
            '@': fileURLToPath(new URL('./src', import.meta.url)),
            '@dial-runtime': fileURLToPath(new URL('./apps/layers/src/dial/dialRuntimeStub.ts', import.meta.url)),
        },
    },
    test: {
        environment: 'jsdom',
        include: tests,
        setupFiles: ['./vitest.setup.ts'],
        // These CSS Module exports are read as colors by Three.js during map startup.
        css: { include: /apps\/layers\/src\/styles\/tokens\.module\.scss$/ },
        // Opt-in via `vitest run --coverage`; the default test task stays fast.
        coverage: {
            provider: 'v8',
            include: ['src/**/*.{ts,tsx}'],
            exclude: ['src/**/*.spec.{ts,tsx}', 'src/**/*.d.ts'],
            reporter: ['text-summary', 'json-summary'],
            reportsDirectory: './coverage',
        },
    },
});
