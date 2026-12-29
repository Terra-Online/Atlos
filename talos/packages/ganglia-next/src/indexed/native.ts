import { nativeInput } from '#@/src/kernel/binary.ts';
type NativeInput = ReturnType<typeof nativeInput>;
declare module '#@/src/kernel/binary.ts' {
  interface Library {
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
