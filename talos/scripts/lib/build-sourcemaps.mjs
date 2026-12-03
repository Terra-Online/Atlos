/** @returns {import('vite').Plugin} */
export function buildSourcemaps() {
    return {
        name: 'atlos-build-sourcemaps',
        apply: 'build',
        enforce: 'post',
        config({ build, esbuild }) {
            // Vite also asks esbuild for intermediate maps when output maps are
            // disabled. Skip generating and parsing them for those builds.
            if (build?.sourcemap || esbuild === false || esbuild?.sourcemap !== undefined) return;
            const outputs = [build?.rollupOptions?.output].flat();
            if (outputs.some((output) => output?.sourcemap)) return;
            return { esbuild: { sourcemap: false } };
        },
    };
}
