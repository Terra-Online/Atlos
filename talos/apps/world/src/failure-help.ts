import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
import { isIOS, isMac } from '@/platform/platform';
import type { useWorld } from './locale';
import type { startupProblem } from './runtime';

type Help = ReturnType<typeof useWorld>['failure']['help'];

// Browser names select instructions only. API and adapter probes own support.
function settingsPath(agent: string) {
    if (isIOS() || /Android|Mobile/.test(agent)) return;
    if (/\bFirefox\//.test(agent)) return ['about:preferences#general', 'about:support'];
    if (/\bEdg\//.test(agent)) return ['edge://settings/system', 'edge://gpu'];
    if (/\bChrome\//.test(agent) && !/\bOPR\//.test(agent))
        return ['chrome://settings/system', 'chrome://gpu'];
}

// These are the first stable releases offering WebGPU on eligible devices.
// The actual adapter still decides whether a particular device can run World.
function browserAdvice(help: Help, agent: string) {
    const advice = (browser: string, version: number) =>
        help.browser.replace('{browser}', browser).replace('{version}', String(version));
    if (isIOS() || (isMac() && /\bVersion\/.*Safari\//.test(agent))) return advice('Safari', 26);
    if (/Android/.test(agent)) return advice('Chrome', 121);
    if (isMac() || /Windows NT|CrOS/.test(agent)) return advice('Chrome', 113);
}

export function failureHelp(
    help: Help,
    problem?: ReturnType<typeof startupProblem>,
    graphics?: GraphicsInfo,
) {
    const webgl = graphics?.backend === 'webgl2';
    const stage = problem ?? (webgl && graphics.failure === 'unsupported' ? 'api' :
        graphics?.compatibilityOnly ? 'compatibility' : graphics?.stage);
    if (!stage) return '';
    if (stage === 'decoder') return help.runtime;
    if (stage === 'renderer') return help.renderer.replace('{backend}', webgl ? 'WebGL2' : 'WebGPU');
    if (webgl && graphics?.failure === 'no-context' && graphics.reduced) return help.api;
    if (webgl && stage === 'adapter') return help.webgl;
    if (stage === 'device' && graphics?.failure === 'device-removed') return help.removed;
    if (stage !== 'api' && stage !== 'adapter' && stage !== 'compatibility') return help[stage];
    const browser = browserAdvice(help, navigator.userAgent);
    const explanation = stage === 'api' && browser ? help.api + ' ' + browser : browser ?? help[stage];
    if (stage === 'compatibility') return explanation;
    const settings = settingsPath(navigator.userAgent);
    if (!settings) return explanation;
    const instructions = help.acceleration
        .replace('{backend}', stage === 'api' ? 'WebGPU / WebGL2' : 'WebGPU')
        .replace('{settings}', settings[0])
        .replace('{diagnostics}', settings[1]);
    return explanation + ' ' + instructions;
}
