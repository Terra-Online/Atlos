// Ruan Yi's original hand-entered ID belongs to a bamboo raft in the client.
// Resolve historical map references only. Game entity IDs must stay untouched.
export const canonicalPointId = (value: string | number): string => {
    const id = String(value);
    return id === '23300000261' ? '68000000001' : id;
};
