import { registered, unchanged, describe as info, type Client } from '3d-data-builder/client';
import { pc164 } from '3d-data-builder/install/layout';

export { pc164 };

export function describe(c: ReturnType<typeof info>) {
  return {
    ...info(c),
    supported: c.source.buildGuid === pc164.buildGuid && c.source.contentHash === pc164.contentHash,
  };
}

export async function select(root: string, game: string): Promise<Client> {
  const c = await registered(root, game);
  if (!describe(c).supported)
    throw Error('Unverified PC build ' + c.source.buildGuid + '. No compatible extraction recipe.');
  await unchanged(c);
  return c;
}
