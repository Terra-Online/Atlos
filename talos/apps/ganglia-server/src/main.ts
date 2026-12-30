import { readFile } from 'node:fs/promises';
import { isCatalog } from '@endfield/noclip-format/oem';
import { createPlanner } from './planner.ts';
import { routeServer } from './server.ts';

function required(key: string) {
    const value = process.env[key];
    if (!value) throw new Error(`Set ${key} to an absolute path`);
    return value;
}

const catalog: unknown = JSON.parse(
    await readFile(required('GANGLIA_CATALOG'), 'utf8'),
);
if (!isCatalog(catalog)) throw new Error('Invalid World catalog');
const planner = createPlanner({
    dataRoot: required('GANGLIA_PACK'),
    extractor: required('GANGLIA_EXTRACTOR'),
    travel: required('GANGLIA_TRAVEL'),
    index: required('GANGLIA_INDEX'),
    source: catalog.source,
});
const server = routeServer(catalog, planner.solve);
server.listen(5177, '127.0.0.1', () => {
    console.info(
        `Ganglia Next · http://127.0.0.1:5177 · World ${catalog.release}`,
    );
});
function stop() {
    server.close(() => void planner.close());
    server.closeAllConnections();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
