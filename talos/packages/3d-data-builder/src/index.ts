import { cleanup, inventory, selected, selections, select, type CleanOptions } from './lifetime.ts';
export { cleanup, type Entry } from './lifetime.ts';
import { checkSpace, lease, scratch, withBudget, withKey } from './coordination.ts';
export { checkSpace, lease, exclusive, InUse } from './coordination.ts';
import { hash, keyOf, lookup, writeArtifact, type Recipe, type Artifact } from './storage.ts';
export {
  directory,
  checksum,
  hash,
  readReceipt,
  verifyFiles,
  type Artifact,
  type Output,
  type Receipt,
} from './storage.ts';

type Maybe<T> = T | Promise<T>;
type Dependencies = Record<string, Task<unknown>>;
type Values<D extends Dependencies> = { [K in keyof D]: D[K] extends Task<infer T> ? T : never };

export interface Task<T> {
  readonly name: string;
  readonly deps: Dependencies;
  readonly run: (session: Run) => Promise<T>;
  readonly lazy?: { key: unknown };
  readonly recipe?: Omit<Recipe, 'owner' | 'edges'>;
  readonly budget?: number;
}
export type Target = Task<Artifact> & {
  recipe: NonNullable<Task<Artifact>['recipe']>;
  budget: number;
};

export function task<T, D extends Dependencies = Record<string, never>>(spec: {
  name: string;
  deps?: D;
  run: (inputs: Values<D>) => Maybe<T>;
  dispose?: (result: T) => Maybe<void>;
}): Task<T> {
  const { name, dispose } = spec;
  const deps = spec.deps ?? {};
  return {
    name,
    deps,
    async run(session) {
      const inputs = await session.resolve(deps);
      const value = await session.execute(() => spec.run(inputs as Values<D>));
      if (dispose) session.defer(() => dispose(value));
      return value;
    },
  };
}

export function project<T, V>(node: Task<T>, select: (value: T) => V): Task<V> {
  return task({ name: node.name + ' projection', deps: { node }, run: ({ node }) => select(node) });
}

// The caller promises that equal keys imply interchangeable inputs for this consumer.
// A cache hit can then skip opening the client, even after the install is removed.
export function defer<T>(source: Task<T>, key: unknown): Task<T> {
  return {
    name: source.name,
    deps: { source },
    lazy: { key },
    run: async (s) => (await s.resolve({ source })).source,
  };
}

export function artifact<D extends Dependencies = Record<string, never>>(spec: {
  name: string;
  version: number;
  inputs?: Record<string, unknown>;
  budget: number;
  deps?: D;
  /** Write only under output. Nested caches may record the final location before publication. */
  run: (values: Values<D>, output: string, published: string) => Promise<void>;
  provenance?: (values: Values<D>) => Record<string, unknown>;
}): Target {
  const { name, version, budget } = spec;
  const deps: Dependencies = spec.deps ?? {};
  return {
    name,
    recipe: { name, version, inputs: spec.inputs ?? {} },
    deps,
    budget,
    async run(session) {
      const edges: Record<string, unknown> = {};
      const eager = Object.fromEntries(Object.entries(deps).filter(([, node]) => !node.lazy));
      const values = await session.resolve(eager);
      for (const [label, node] of Object.entries(deps)) {
        edges[label] = node.lazy
          ? node.lazy.key
          : node.recipe
            ? (values[label] as Artifact).content
            : values[label];
      }
      const recipe = { ...this.recipe, owner: session.store.owner, edges };
      const hit = await lookup(session.store.root, keyOf(recipe));
      if (hit) return hit;
      const inputs = await session.resolve(deps);
      const root = session.store.root;
      return withKey(root, keyOf(recipe), async () => {
        const published = await lookup(root, keyOf(recipe));
        return (
          published ??
          session.execute(() =>
            withBudget(root, keyOf(recipe), budget, session.store.reserveBytes, () =>
              writeArtifact(
                root,
                recipe,
                async (out, published) => {
                  await spec.run(inputs as Values<D>, out, published);
                  checkSpace(root, 0, session.store.reserveBytes);
                },
                () => spec.provenance?.(inputs as Values<D>) ?? {},
              ),
            ),
          )
        );
      });
    },
  };
}

function checkGraph(nodes: Dependencies) {
  const done = new Set<Task<unknown>>();
  const visiting = new Set<Task<unknown>>();
  function visit(node: Task<unknown>) {
    if (done.has(node)) return;
    if (visiting.has(node))
      throw Error('Cyclic dependency: ' + [...visiting, node].map((n) => n.name).join(' -> '));
    visiting.add(node);
    Object.values(node.deps).forEach(visit);
    visiting.delete(node);
    done.add(node);
  }
  Object.values(nodes).forEach(visit);
}

export type Plan =
  | { status: 'pending-upstream'; budget: number }
  | { status: 'build'; key: string; budget: number }
  | { status: 'hit'; budget: 0; key: string; artifact: Artifact };
export type Session = Pick<
  Run,
  'build' | 'plan' | 'reserve' | 'open' | 'select' | 'selected' | 'selections'
>;

class Run {
  readonly store: Store;
  readonly execute: <T>(work: () => Maybe<T>) => Promise<T>;
  constructor(store: Store, execute: Run['execute']) {
    this.store = store;
    this.execute = execute;
  }
  #results = new Map<Task<unknown>, Promise<unknown>>();
  #disposers: (() => Maybe<void>)[] = [];

  defer(fn: () => Maybe<void>) {
    this.#disposers.push(fn);
  }

  async close() {
    let count = 0;
    do {
      count = this.#results.size;
      await Promise.allSettled(this.#results.values());
    } while (count !== this.#results.size);
    const errors: unknown[] = [];
    for (const dispose of this.#disposers.reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to release task resources');
  }

  // Mutable caches and resumable downloads need the same admission rule as
  // published artifacts. The named writer lock also bounds the lock inventory.
  reserve<T>(name: string, bytes: number, work: (leases: string[]) => Promise<T>) {
    const { root, owner, reserveBytes } = this.store;
    const key = hash(['scratch', owner, name]);
    return scratch(root, key, bytes, reserveBytes, work);
  }

  async open(key: string, deep = false) {
    const result = await lookup(this.store.root, key, deep);
    if (!result) throw Error('Missing artifact ' + key);
    return result;
  }
  selections() {
    return selections(this.store.root, this.store.owner);
  }

  selected(name: string) {
    return selected(this.store.root, this.store.owner, name);
  }
  async select(name: string, value: Record<string, string>, replace = false) {
    for (const key of Object.values(value)) await this.open(key);
    await select(this.store.root, this.store.owner, name, value, replace);
  }

  async plan(target: Target): Promise<Plan> {
    checkGraph({ target });
    const edges: Record<string, unknown> = {};
    for (const [label, node] of Object.entries(target.deps)) {
      if (node.lazy) edges[label] = node.lazy.key;
      else if (node.recipe) {
        const step = await this.plan(node as Target);
        if (step.status !== 'hit') return { status: 'pending-upstream', budget: target.budget };
        edges[label] = step.artifact.content;
      } else return { status: 'pending-upstream', budget: target.budget };
    }
    const key = keyOf({ ...target.recipe, owner: this.store.owner, edges });
    const found = await lookup(this.store.root, key);
    return found
      ? { status: 'hit', key, artifact: found, budget: 0 }
      : { status: 'build', key, budget: target.budget };
  }

  async build<D extends Dependencies>(targets: D): Promise<Values<D>> {
    checkGraph(targets);
    return this.resolve(targets);
  }

  async resolve<D extends Dependencies>(targets: D): Promise<Values<D>> {
    const entries = await Promise.all(
      Object.entries(targets).map(async ([name, item]) => {
        let pending = this.#results.get(item);
        if (!pending) {
          pending = item.run(this);
          this.#results.set(item, pending);
        }
        return [name, await pending];
      }),
    );
    return Object.fromEntries(entries);
  }
}

export class Store {
  readonly root: string;
  readonly owner: string;
  readonly reserveBytes: number;
  #slots: number;
  #waiting: (() => void)[] = [];
  constructor(
    root: string,
    options: { concurrency?: number; owner?: string; reserveBytes?: number } = {},
  ) {
    this.reserveBytes = options.reserveBytes ?? 0;
    if (!Number.isSafeInteger(this.reserveBytes) || this.reserveBytes < 0)
      throw Error('Invalid space reserve');
    this.owner = options.owner ?? 'default';
    this.#slots = options.concurrency ?? 2;
    if (!Number.isSafeInteger(this.#slots) || this.#slots < 1) throw Error('Invalid concurrency');
    this.root = root;
  }

  async #execute<T>(fn: () => Maybe<T>): Promise<T> {
    if (this.#slots > 0) this.#slots--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#slots++;
    }
  }

  inventory() {
    return inventory(this.root, this.owner);
  }
  clean(options: CleanOptions = {}) {
    return cleanup(this.root, options, () => this.inventory());
  }

  async use<T>(work: (session: Session) => Promise<T>) {
    const release = await lease(this.root);
    const session = new Run(this, this.#execute.bind(this));
    try {
      return await work(session);
    } finally {
      try {
        await session.close();
      } finally {
        release();
      }
    }
  }
}
