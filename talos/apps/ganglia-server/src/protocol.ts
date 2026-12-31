import type {
    Execution,
    Plan,
    RouteQuery,
    Rules,
} from '@opendfieldmap/ganglia-next';

export const endpoint = '/__ganglia/route';

export interface Target {
    release: string;
    scene: string;
    level: string;
    point: string;
    generation: string;
    state: 'fully-enabled';
    buildGuid: string;
    contentHash: string;
}

export type Result =
    | {
          status: 'solved';
          solver: 'indexed';
          target: Target;
          rules: Rules;
          query: RouteQuery;
          plan: Plan;
          replay: Extract<Execution, { status: 'valid' }>;
      }
    | {
          status: 'unavailable';
          reason: 'unsupported-target' | 'missing-data' | 'no-route';
          message: string;
      };

export type ResponseBody = Result | { status: 'error'; message: string };
