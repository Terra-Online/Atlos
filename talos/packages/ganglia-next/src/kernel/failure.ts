import type { Execution } from '#@/src/kernel/types.ts';

export class Failure extends Error {
  readonly status: Exclude<Execution['status'], 'valid'>;
  constructor(reason: string, status: Failure['status'] = 'rejected') {
    super(reason);
    this.status = status;
  }
  verdict(index: number) {
    return { status: this.status, index, reason: this.message };
  }
}
export function reject(reason: string): never {
  throw new Failure(reason);
}
