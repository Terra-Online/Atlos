export function table(headings: string[], rows: (string | number)[][]) {
  const widths = headings.map((heading, i) =>
    rows.reduce((max, row) => Math.max(max, String(row[i]).length), heading.length),
  );
  return [headings, ...rows]
    .map((row) =>
      row
        .map((v, i) => (i === 0 ? String(v).padEnd(widths[i]) : String(v).padStart(widths[i])))
        .join('   '),
    )
    .join('\n');
}

export const ms = (n: number | undefined) =>
  n === undefined ? 'n/a' : Math.round(n).toLocaleString('en-US') + ' ms';
export const seconds = (n: number | undefined) => (n === undefined ? 'n/a' : n.toFixed(3) + ' s');
export const percent = (n: number | null) => (n === null ? 'n/a' : (n * 100).toFixed(1) + '%');
export const counts = (items: Record<string, number>) =>
  Object.entries(items)
    .map(([label, n]) => label + ' (' + n + ')')
    .join(', ') || 'none';
