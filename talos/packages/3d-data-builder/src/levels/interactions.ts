import { readInteractiveTable } from '@endfield/formats/endfield/interactive-model';
import type { MemoryPackValue } from '@endfield/formats/endfield/memory-pack';
import { coinMotion } from '@endfield/game-data/game/coin-motion';
import { interactionPoint, interactionRules } from '@endfield/game-data/game/interaction-rules';

import type { Source } from './source.ts';

async function templateTable({ read, reader, strings, identity: source }: Source) {
  const pool = await strings();
  const table = readInteractiveTable(
    await read('Data/Json/Interactive/InteractiveTable.json'),
    (id) => pool.get(id),
  );

  type Template = {
    value: MemoryPackValue;
    rules: ReturnType<typeof interactionRules>;
    error: string | null;
  };

  const templates = new Map<string, Template>();
  return {
    count: () => templates.size,
    async lookup(key: string) {
      const templateId = table.templates.get(key);
      const templatePath =
        templateId === undefined ? undefined : table.templatePaths.get(templateId);
      let template: Template = { value: null, rules: null, error: 'missing template reference' };
      if (templatePath) {
        const cached = templates.get(templatePath);
        if (cached) {
          template = cached;
        } else {
          try {
            const value = reader.decode(
              await read(templatePath),
              'Beyond_Gameplay_InteractiveTemplateDataForMemoryPack',
            );
            template = {
              value,
              rules: interactionRules(value, { ...source, path: templatePath }),
              error: null,
            };
          } catch (error) {
            template = { value: null, rules: null, error: String(error) };
          }
          templates.set(templatePath, template);
        }
      }

      return { templatePath, template };
    },
  };
}

export async function interactions(input: Source, scene: string) {
  const source = input.identity;
  const templates = await templateTable(input);
  const levels = [...input.levels.values()].filter((level) => level.mapId === scene);
  if (!levels.length) throw Error('unknown scene ' + scene);
  const files = await input.references(
    levels,
    'missing level data path',
    async (level, path, file) => {
      const points = [],
        errors = [];
      for (const { row, key } of file.interactives()) {
        const { templatePath, template } = await templates.lookup(key);
        if (template.error) {
          errors.push({
            id: row.levelLogicId,
            level: level.id,
            template: key,
            path: templatePath ?? null,
            error: template.error,
          });
        }
        const point = interactionPoint(row, level.id, template.value, template.rules);
        let navigationMotion = null;
        let navigationMotionUnresolved: string | undefined;
        try {
          navigationMotion = coinMotion(template.value, row, point.id, file.splines, {
            ...source,
            path,
          });
        } catch (error) {
          navigationMotionUnresolved = error instanceof Error ? error.message : String(error);
        }
        points.push({
          ...point,
          source: path,
          templatePath: templatePath ?? null,
          ...(navigationMotion ? { navigationMotion } : {}),
          ...(navigationMotionUnresolved ? { navigationMotionUnresolved } : {}),
        });
      }
      return { points, errors };
    },
  );
  return () => {
    const points = files.flatMap((file) => file.points);
    const errors = files.flatMap((file) => file.errors);
    const counts = {
      levels: levels.length,
      files: files.length,
      templates: templates.count(),
      points: points.length,
      withRules: points.filter((point) => point.rules).length,
      baseRuleCompatible: points.filter(
        (point) => point.effective.status === 'base-rule-compatible',
      ).length,
      pointsWithTriggerOverrides: points.filter((point) =>
        Object.values(point.overrides.triggerCandidates).some((items) => items.length > 0),
      ).length,
      overridesApplied: points.filter((point) => point.effective.status === 'overrides-applied')
        .length,
      unresolvedRules: points.filter((point) => point.effective.status === 'unresolved').length,
      navigationGoals: points.filter((point) => point.navigationGoal).length,
      errors: errors.length,
    };

    return {
      version: 1,
      scene,
      source,
      coverage: { scope: 'authored-interactives', runtimeState: 'unresolved', ...counts },
      points,
      errors,
    };
  };
}
