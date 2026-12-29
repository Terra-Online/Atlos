import type { RouteQuery } from '#@/src/kernel/index.ts';
import type { Conditions } from '#@/src/solver.ts';

export type Workload =
  | 'collection'
  | 'navigation'
  | 'local-50'
  | 'mechanisms'
  | 'negative'
  | 'generated'
  | 'unseen-region'
  | 'unseen-state';
export type Metadata = Record<string, string | number | boolean>;
export interface Mechanism {
  group: string;
  scenario: string;
  trained: boolean;
  expected: 'complete' | 'constraint' | 'reject';
  assertions: string[];
  device?: string;
  support?: string;
  negative?: 'unavailable' | 'coverage' | 'occupied';
  controlEvidence?: string;
  resolution?: string;
  originalStart?: RouteQuery['starts'];
  scope?: string;
}
export interface Task {
  id: string;
  query: RouteQuery;
  conditions?: Conditions;
  group: Metadata;
  mechanism?: Mechanism;
  unavailable?: { status: 'missing' | 'unsupported' | 'conflict'; reason: string };
}
