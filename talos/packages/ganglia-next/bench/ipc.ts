import type { Plan } from '#@/src/kernel/types.ts';
import type { Outcome, Preparation, Online } from '#@/src/solver.ts';

export interface Usage {
  rss: number;
  peak: number;
  cpuMs: number;
}
export interface Participant {
  module: string;
  config: Preparation;
  native?: string;
}
export type Command =
  | ({ type: 'build' | 'load' } & Participant)
  | {
      type: 'query';
      id: number;
      until: bigint;
      request: Pick<Online, 'query' | 'conditions' | 'budgetMs'>;
    }
  | { type: 'cancel'; id: number }
  | { type: 'close' };
export type Event =
  | { type: 'ready'; usage: Usage }
  | { type: 'plan'; id: number; plan: Plan }
  | { type: 'partial'; id: number; reason: string }
  | { type: 'done'; id: number; outcome?: Outcome; usage: Usage }
  | { type: 'error'; reason: string; usage: Usage };
export function usage(): Usage {
  const { userCPUTime, systemCPUTime, maxRSS } = process.resourceUsage();
  return {
    rss: process.memoryUsage.rss(),
    peak: maxRSS * 1024,
    cpuMs: (userCPUTime + systemCPUTime) / 1000,
  };
}
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
