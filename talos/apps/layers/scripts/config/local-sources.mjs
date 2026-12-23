import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const envKeys = {
    sourceData: 'LAYERS_SOURCE_DATA',
    exports: 'LAYERS_EXPORTS',
    pointRelease: 'LAYERS_POINT_RELEASE',
    dialSource: 'LAYERS_DIAL_SOURCE',
    valleySource: 'LAYERS_VALLEY_SOURCE',
    wulingSource: 'LAYERS_WULING_SOURCE',
    gameConfig: 'LAYERS_GAME_CONFIG',
    extractor: 'LAYERS_EXTRACTOR',
};

function expandPath(raw, baseDir, label) {
    if (raw == null) return null;
    if (typeof raw !== 'string') throw new Error(`Expected string path for ${label}`);
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed === '~') return homedir();
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        return resolve(homedir(), trimmed.slice(2));
    }
    return baseDir ? resolve(baseDir, trimmed) : resolve(trimmed);
}

/**
 * Resolve the unified local Layers data directory, honoring `LAYERS_DATA_DIR`.
 */
export function layersDataDir(env = process.env) {
    return expandPath(env?.LAYERS_DATA_DIR, undefined, 'LAYERS_DATA_DIR') ?? resolve(import.meta.dirname, '../../data');
}

/**
 * Resolve a file path inside the unified local Layers data directory.
 */
export function layersDataFile(name, env = process.env) {
    return join(layersDataDir(env), name);
}

/**
 * Read optional `<dataDir>/sources.json` if present, validating that it is a plain JSON object.
 */
export function readLayersSources(env = process.env) {
    const dir = layersDataDir(env);
    const file = join(dir, 'sources.json');
    if (!existsSync(file)) return { dir, file, config: {} };
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid Layers sources config at ${file}: expected a JSON object`);
    }
    return { dir, file, config: parsed };
}

/**
 * Resolve an optional Layers input path with precedence: CLI arg > env var > data/sources.json > fallback.
 * Relative paths in `data/sources.json` resolve relative to the data directory itself.
 */
export function optionalLayersPath(key, { cli, env = process.env, fallback } = {}) {
    const fromCli = expandPath(cli, undefined, `CLI argument for ${key}`);
    if (fromCli) return fromCli;
    const envName = envKeys[key];
    const fromEnv = envName ? expandPath(env?.[envName], undefined, envName) : null;
    if (fromEnv) return fromEnv;
    const { dir, config } = readLayersSources(env);
    const fromConfig = expandPath(config[key], dir, `${key} in sources.json`);
    if (fromConfig) return fromConfig;
    return fallback ? resolve(fallback) : null;
}

/**
 * Resolve a required Layers input path or throw an actionable configuration error.
 */
export function requireLayersPath(key, options = {}) {
    const resolved = optionalLayersPath(key, options);
    if (resolved) return resolved;
    const envName = envKeys[key];
    const hint = envName ? `set ${envName} or ` : '';
    throw new Error(`Missing Layers path "${key}": ${hint}copy data/sources.template.json to data/sources.json and set "${key}"`);
}
