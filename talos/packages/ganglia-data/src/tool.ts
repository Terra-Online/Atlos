import { resolve } from 'node:path';

export const pkg = resolve(import.meta.dirname, '..');

const commands = {
  'travel-points': () => import('@endfield/game-data/commands/travel-points'),
  'interaction-points': () => import('@endfield/game-data/commands/interaction-points'),
  'movement-settings': () => import('@endfield/game-data/commands/movement-settings'),
  'traversal-devices': () => import('./extractor/commands/traversal-devices.ts'),
  'air-walls': () => import('./extractor/commands/air-walls.ts'),
  navmesh: () => import('@endfield/game-data/commands/navmesh'),
};
export type Command = keyof typeof commands;

export async function run(config: string, name: Command, args: string[]) {
  const cli = await commands[name]();
  // The calling CLI owns stdout, including its machine-readable mode.
  await cli.run([...args, '--config', config], console.error);
}
