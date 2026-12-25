import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
import { isIOS } from '@/platform/platform';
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

export function failureHelp(
    help: Help,
    problem?: ReturnType<typeof startupProblem>,
    graphics?: GraphicsInfo,
) {
    const stage = problem ?? (graphics?.compatibilityOnly ? 'compatibility' : graphics?.stage);
    if (!stage) return '';
    if (stage === 'decoder') return help.runtime;
    if (stage !== 'api' && stage !== 'adapter') return help[stage];
    const settings = settingsPath(navigator.userAgent);
    if (!settings) return help[stage];
    const instructions = help.acceleration
        .replace('{settings}', settings[0])
        .replace('{diagnostics}', settings[1]);
    return help[stage] + ' ' + instructions;
}
