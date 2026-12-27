import type { Vec3 } from '#@/src/geometry.ts';
import { encode, nativeInput, nativeLibrary, type NativeEngine } from '#@/src/native.ts';
export { gangliaV2LibraryPath } from '#@/src/native.ts';
import type {
  PreparedRouteSolver,
  RouteQuery,
  RouteResult,
  SolveOptions,
} from '#@/src/solver/contract.ts';
import type {
  GangliaV2Config,
  NavigationLink,
  NavigationMark,
  V2Diagnostics,
} from '#@/src/solver/ganglia-v2.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';

export { gangliaV2Defaults } from '#@/src/solver/ganglia-v2.ts';
export type { GangliaV2Config, NavigationLink, NavigationMark } from '#@/src/solver/ganglia-v2.ts';

export interface V2Result extends RouteResult {
  diagnostics: RouteResult['diagnostics'] & { v2: V2Diagnostics };
}

export interface V2PreparedSolver extends PreparedRouteSolver<GangliaV2Config> {
  solve(query: RouteQuery, options?: SolveOptions): Promise<V2Result>;
  preparationStats(): Record<string, unknown>;
}

/** Builds immutable backbones for a bounded set of complete source-box layouts. Native query work runs off the JS thread so
 * benchmark cancellation remains observable while optimization is in progress. */
export async function prepareGangliaV2(
  config: GangliaV2Config,
  physical: PhysicalInput,
  marks: readonly NavigationMark[],
  anchors: readonly Vec3[] = [],
  layouts: readonly (readonly { device: string; position: Vec3 }[])[] = [],
  links: readonly NavigationLink[] = [],
): Promise<V2PreparedSolver> {
  const { NativeEngine } = nativeLibrary().library;
  const settings = Object.freeze({ ...config });
  let engine: NativeEngine | undefined = new NativeEngine(
    ...nativeInput(physical, { marks, anchors, layouts, links, config: settings }),
  );
  const stats = JSON.parse(engine.stats()) as Record<string, unknown>;
  let closing = false;
  let tail = Promise.resolve();
  let closePromise: Promise<void> | undefined;
  const solve = (query: RouteQuery, options?: SolveOptions): Promise<V2Result> => {
    if (closing) return Promise.reject(new Error('Prepared solver is closed'));
    const work = tail.then(async () => {
      const active = engine!;
      const abort = () => active.cancel();
      const observer = options?.onEvent;
      let drain: () => void;
      const stream =
        observer &&
        new Promise<void>((resolve) => {
          drain = resolve;
        });
      let failure: { error: unknown } | undefined;
      let finished = false;
      const deliver = (value: string | null) => {
        if (value === null) {
          drain();
          return;
        }
        if (finished || failure || options?.signal?.aborted) return;
        try {
          observer!({
            type: 'candidate',
            result: JSON.parse(value) as RouteResult,
            optimizing: true,
          });
        } catch (error) {
          // Never throw across the native callback boundary. Settle the caller
          // after native work has left the shared engine.
          failure = { error };
          abort();
        }
      };
      options?.signal?.addEventListener('abort', abort, { once: true });
      try {
        options?.signal?.throwIfAborted();
        options?.onEvent?.({ type: 'progress', phase: 'search' });
        options?.signal?.throwIfAborted();
        const result = await active.solve(encode(query), stream ? deliver : undefined);
        if (stream) await stream;
        if (failure) throw failure.error;
        options?.signal?.throwIfAborted();
        return JSON.parse(result) as V2Result;
      } catch (error) {
        options?.signal?.throwIfAborted();
        throw error;
      } finally {
        finished = true;
        options?.signal?.removeEventListener('abort', abort);
      }
    });
    tail = work.then(
      () => {},
      () => {},
    );
    return work;
  };
  return {
    config: settings,
    solve,
    solveBatch: (queries, options) =>
      closing
        ? Promise.reject(new Error('Prepared solver is closed'))
        : Promise.all(queries.map((query) => solve(query, options))),
    preparationStats: () => structuredClone(stats),
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = tail.then(() => {
          engine = undefined;
        });
      }
      return closePromise;
    },
  };
}
