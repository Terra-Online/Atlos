export interface Lookup {
    subregions: string[];
    points: Record<string, number>;
    firstTypes: Record<string, string>;
    archives: Record<string, string | null>;
    moved: Record<string, string>;
    representatives: Record<string, string[]>;
}

interface EncodedLookup {
    version: number;
    subregions: string[];
    pointDeltas: number[][];
    otherPoints?: Record<string, number>;
    pointOrder?: number[];
    firstTypes: Record<string, number>;
    archives: Record<string, number | null>;
    moved: Record<string, string>;
    representatives: Record<string, number[]>;
    representativeOrder?: Record<string, number[]>;
}

export function encodeLookup(lookup: Lookup): EncodedLookup;
export function decodeLookup(encoded: EncodedLookup): Lookup;
