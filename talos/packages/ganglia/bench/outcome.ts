import type { RouteResult } from '#@/src/solver/contract.ts';

export type Status = 'success' | 'no-route' | 'timeout' | 'error';

export function classify(result: RouteResult): Status {
  if (
    result.reason === 'timeout' ||
    ('timedOut' in result.diagnostics && result.diagnostics.timedOut === true)
  )
    return 'timeout';
  if (
    result.reason === 'aborted' ||
    /^(input-(unavailable|invalid|unresolved)|unsupported-setup|execution-error):/.test(
      result.reason ?? '',
    )
  )
    return 'error';
  return result.route.status === 'complete' && !result.partial ? 'success' : 'no-route';
}
