import type { Task } from '#@/bench/tasks/types.ts';
import type { Execution } from '#@/src/kernel/types.ts';

export type Evidence = {
  modes: string[];
  connections: string[];
  boosts: string[];
  supports: { device: string; family: string; role: string }[];
};
export function evidence(e: Extract<Execution, { status: 'valid' }>): Evidence {
  return {
    modes: [...new Set(e.segments.filter((s) => !s.traversal).map((s) => s.mode))],
    connections: [...new Set(e.segments.flatMap((s) => (s.connection ? [s.connection] : [])))],
    boosts: e.boosts.map((b) => b.id),
    supports: e.supportBoxes.map(({ device, family, role }) => ({ device, family, role })),
  };
}
export function exercises(task: Task, proof?: Evidence): Record<string, boolean | null> {
  const meta = task.mechanism;
  if (!meta) return {};
  const { device, support } = meta;
  function used(name: string): boolean | null {
    if (!proof) return null;
    const { connections, boosts, modes, supports } = proof;
    const contact = supports.filter((s) => !support || s.device === support);
    const boxes = new Set(
      supports.filter((s) => s.family === 'following-box').map((s) => s.device),
    );
    switch (name) {
      case 'launch':
      case 'rope':
      case 'drop':
        return (
          modes.includes(name) &&
          (!device ||
            connections.some(
              (c) => c === name + '/' + device || c.startsWith(name + '/' + device + '/'),
            ))
        );
      case 'boost-pickup':
        return boosts.some((b) => !device || device === b);
      case 'box-placement':
        return !!support && boxes.has(support);
      case 'joint-box-placement':
        return boxes.size >= 2 && (task.conditions?.movable ?? []).every((id) => boxes.has(id));
      case 'single-conveyor-pose':
        return (
          contact.length === 1 && contact[0].family === 'conveyor' && contact[0].role === 'use'
        );
      case 'waterwheel-circular-surface':
        return contact.some((s) => s.family === 'waterwheel' && s.role === 'board');
      case 'moving-support-transfer':
        return contact.some((s) => s.role === 'board');
      case 'contact-support':
      case 'vertical-reachability':
      case 'sampled-tilt-support':
      case 'swept-roof-support':
        return contact.length > 0;
      default:
        return name.startsWith('at-least-') ? boxes.size >= Number(name.split('-')[2]) : null;
    }
  }
  return Object.fromEntries(
    meta.assertions
      .filter((a) => a.startsWith('exercise:'))
      .map((a) => [a.slice(9), used(a.slice(9))]),
  );
}
