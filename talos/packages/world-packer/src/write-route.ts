import { randomUUID } from 'node:crypto';
import { writeFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

export function routeWriter(output: string, inputs: readonly string[]) {
	if (inputs.some((path) => resolve(path) === resolve(output)))
		throw new Error('route output must not overwrite an input');

	const temporary = `${output}.${process.pid}.${randomUUID()}.tmp`;
	let pending = Promise.resolve();
	return async (value: unknown) => {
		// Snapshot the result when emitted. Serialize writes so an earlier
		// candidate cannot replace the terminal result after it is published.
		const data = JSON.stringify(value);
		const written = pending.then(async () => {
			try {
				await writeFile(temporary, data);
				await rename(temporary, output);
			} finally {
				await rm(temporary, { force: true });
			}
		});
		pending = written.catch(() => undefined);
		await written;
	};
}
