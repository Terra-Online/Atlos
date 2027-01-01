import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildDelivery, repackDelivery } from '../packages/3d-data-builder/src/world/delivery/index.mjs';
export * from '../packages/3d-data-builder/src/world/delivery/index.mjs';

if (
    process.argv[1] &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            out: { type: 'string' },
            mode: { type: 'string' },
            scene: { type: 'string' },
            mount: { type: 'string' },
            'flatten-layers': { type: 'boolean' },
            repack: { type: 'boolean' },
            'block-cache': { type: 'string' },
            'compact-materials': { type: 'boolean' },
            materialize: { type: 'boolean' },
            'target-kib': { type: 'string' },
        },
    });
    if (!positionals.length || (!values.repack && positionals.length !== 1) || !values.out)
        throw new Error(
            'world-cdn.mjs <release> --out <fresh directory> [--scene NAME[,NAME...]] [--mount REGION/v1] [--materialize] [--flatten-layers] [--compact-materials] [--mode parts|range] [--target-kib N] or <edition> [<edition> ...] --repack --mount REGION/v2 --out DIR [--block-cache DIR]',
        );
    if (values.repack && (values.scene || values.mode || values['flatten-layers'] ||
        values['compact-materials'] || values['target-kib'] || !values.mount))
        throw new Error('Repack a complete edition into a new --mount');
    if (values['block-cache'] && !values.repack) throw new Error('--block-cache needs --repack');
    const receipt = values.repack
        ? await repackDelivery(positionals, values.out, values.mount, values['block-cache'])
        : await buildDelivery(positionals[0], values.out, {
              mode: values.mode,
              scene: values.scene,
              mount: values.mount,
              flattenLayers: values['flatten-layers'],
              compactMaterials: values['compact-materials'],
              write: values.materialize,
              target:
                  values['target-kib'] === undefined
                      ? undefined
                      : Number(values['target-kib']) * 1024,
          });
    console.log(JSON.stringify(receipt, null, 2));
}
