import { existsSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright';

export async function launchWebGLChromium(t: TestContext) {
    const args = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
    try {
        // The default headless launch selects Headless Shell.
        return await chromium.launch({ args });
    } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("browserType.launch: Executable doesn't exist at ")) throw error;
    }

    const executablePath = chromium.executablePath();
    if (existsSync(executablePath)) return chromium.launch({ args, executablePath });
    t.skip('Neither Playwright Chromium nor Chromium Headless Shell is installed');
}
