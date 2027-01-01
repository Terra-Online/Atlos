import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { artifact, type Target } from '3d-data-builder';
import { GiB } from '3d-data-builder/client/storage';
import { z } from 'zod';

import { releasePath, snapshot, verifyInputs } from './files.ts';
import type { Install } from './native.ts';

export const colour = z.enum(['balanced', 'compact', 'lean']);
export const material = z.enum(['surfaces', 'planes']);
export interface Layers {
  colours?: string;
  surfaces?: string;
  probes?: string;
  colourProfile?: z.infer<typeof colour>;
  surfaceProfile?: z.infer<typeof material>;
  convertProbes?: boolean;
}

export async function layers(
  { root, client }: Install,
  req: Layers,
  scenes: string[],
  packs: Record<string, Target>,
  base: Target,
) {
  const profiles = {
    colours: colour.optional().parse(req.colourProfile),
    surfaces: material.optional().parse(req.surfaceProfile),
    probes: req.convertProbes ? 'probes' : undefined,
  };
  const targets: Record<string, Target> = {};
  for (const kind of ['colours', 'surfaces', 'probes'] as const) {
    const profile = profiles[kind],
      dir = req[kind];
    if (!profile && !dir) continue;
    if (profile && dir) throw Error('Choose prepared ' + kind + ' or a conversion profile');
    if (dir) {
      // Boot assembly hardlinks its input archives. Import selected scenes into
      // the Store so even a later edit of the external files cannot reach them.
      const selected = await Promise.all(scenes.map((scene) => snapshot(root, join(dir, scene))));
      targets[kind] = artifact({
        name: kind,
        version: 1,
        budget: selected.reduce((sum, x) => sum + x.bytes, 0),
        inputs: { client: client.identity, scenes, imported: selected.map((x) => x.digest) },
        async run(_, out) {
          for (const [i, files] of selected.entries()) await files.copy(join(out, scenes[i]));
        },
      });
      continue;
    }
    const deps: Record<string, Target> = Object.keys(packs).length ? packs : { base };
    targets[kind] = artifact({
      name: kind,
      version: 1,
      budget: 4 * GiB * scenes.length,
      inputs: { client: client.identity, scenes, profile },
      deps,
      async run(inputs, out) {
        await verifyInputs(...Object.values(inputs));
        const script = kind === 'probes' ? 'prepare-probes' : 'prepare-colours';
        const entry = fileURLToPath(import.meta.resolve('3d-data-builder/packer/' + script));
        for (const scene of scenes) {
          const home = inputs.base ? releasePath(inputs.base) : inputs[scene].directory;
          // The existing encoders own subprocesses and buffers. Releasing them at
          // a scene boundary keeps a long multi-scene build's memory bounded.
          const args = [entry, join(home, 'packages', scene), join(out, scene)];
          if (profile && kind !== 'probes') args.push(profile);
          console.error('Converting', scene, kind, profile);
          const child = spawn(process.execPath, args, {
            stdio: ['ignore', 'ignore', process.stderr],
          });
          const [code, signal] = await once(child, 'close');
          if (code !== 0)
            throw Error('Failed ' + kind + ' for ' + scene + ' (' + (signal ?? code) + ')');
        }
      },
    });
  }
  return targets;
}
