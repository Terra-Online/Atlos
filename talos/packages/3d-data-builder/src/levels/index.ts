import type { Context } from '@endfield/install/context';

import { interactions } from './interactions.ts';
import { ownership, type Owners } from './ownership.ts';
import { source } from './source.ts';
import { travel } from './travel.ts';

interface Request {
  owners?: Owners;
  interactions?: string;
  travel?: true;
}

type Output<T> = T extends Promise<() => infer R> ? Awaited<R> : never;
type Results = {
  owners: Output<ReturnType<typeof ownership>>;
  interactions: Output<ReturnType<typeof interactions>>;
  travel: Output<ReturnType<typeof travel>>;
};

/** Declare all misses for a single install before opening any LevelData file. */
export function readLevels<K extends keyof Request>(
  ctx: Context,
  request: Required<Pick<Request, K>>,
): Promise<Pick<Results, K>>;
export async function readLevels(ctx: Context, request: Request) {
  const input = await source(ctx);
  const owners = request.owners && (await ownership(input, request.owners));
  const anchors = request.travel && (await travel(input));
  const points =
    request.interactions === undefined
      ? undefined
      : await interactions(input, request.interactions);
  await input.scan();
  return {
    ...(owners && { owners: await owners() }),
    ...(anchors && { travel: anchors() }),
    ...(points && { interactions: points() }),
  };
}
