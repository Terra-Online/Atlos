import { nativeInput } from '#@/src/kernel/binary.ts';
import type { Plan } from '#@/src/kernel/types.ts';
type NativeInput = ReturnType<typeof nativeInput>;
interface Tally {
  attempts: number;
  accepted: number;
  limited: boolean;
}
export interface Refinement {
  plans: Plan[];
  verification:
    | { status: 'verified'; initialCost: number; bestCost: number }
    | { status: 'unverified' };
  error?: { reason: string; index: number };
  shortcuts: Tally;
  joins: Tally;
  gaits: Tally;
  replays: number;
  cancelled: boolean;
}

declare module '#@/src/kernel/binary.ts' {
  interface Library {
    NativeNetwork: new (settings: string) => {
      install(blocks: { key: string; data: Buffer }[]): void;
      forget(key: string): void;
      cancel(): void;
      /** The report contains only verified improvements, including any found
       * before cancellation. Costs are absent if the incumbent was never verified. */
      refine(access: InstanceType<Library['NativeMotion']>, request: string): Promise<string>;
      search(
        keys: string[],
        request: string,
        access?: InstanceType<Library['NativeMotion']>,
      ): Promise<string>;
    };

    CorridorBuilder: new (marks: string) => {
      add(region: number, data: Buffer): void;
      finish(): string[];
    };
    DistrictBuilder: new () => {
      cancel(): void;
      compile(...args: NativeInput): Promise<{
        data: Buffer;
        nodes: number;
        links: number;
        seams: number;
        arrivals: number;
        terminals: number;
        walkChecks: number;
        flightChecks: number;
        bridges: number;
      }>;
    };
  }
}
