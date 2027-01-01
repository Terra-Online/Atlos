import { conditionVisible, resolveSceneValues } from '@endfield/noclip-format/conditions';
import type { PointCondition, Preset } from '@endfield/noclip-format/oem';
import type { StatesInfo } from '@endfield/noclip-format/states';
import { storyPointPicks, storyPoints } from '@endfield/noclip-format/story';

// A missing control stays at -1, so its requirement fails closed.
export const indexedCondition = (states: StatesInfo, condition: PointCondition | null) =>
	condition && {
		alternatives: condition.alternatives.map((alt) =>
			alt.map(({ control, mask }) => ({ control: states.controls.findIndex((c) => c.id === control), mask })),
		),
	};

/**
 * finds story-consistent candidates using the viewer's existing story-point semantics. unknown, unplaceable
 * quests are never assigned independently to manufacture a passing preset.
 *
 * @param states scene controls including point-only quests
 * @param condition known point prerequisites, or null without recorded prerequisites
 * @returns defaults and satisfying story points ordered by number of changed control values
 */
export const pointPresets = (states: StatesInfo, condition: PointCondition | null): Preset[] => {
	const indexed = indexedCondition(states, condition);
	const defaults = resolveSceneValues(states, new Map());
	const satisfies = indexed === null || conditionVisible(indexed, defaults);
	const result: Preset[] = [{ id: 'default', label: 'Viewer defaults', picks: {}, satisfies }];
	if (indexed === null) {
		return result;
	}
	const required = new Set(indexed.alternatives.flatMap((alt) => alt.map((r) => r.control)));
	const missions = [
		...new Set(
			states.controls
				.filter((_, index) => required.has(index))
				.flatMap((c) => {
					const story = c.story;
					return story === null ? [] : [story.mission];
				}),
		),
	];
	const main = states.mainStory;
	const groups = missions
		.map((id) => (main.includes(id) ? main : [id]))
		.filter((ids, i, all) => all.findIndex((other) => other.join() === ids.join()) === i);
	let candidates: { picks: Map<number, number>; labels: string[] }[] = [{ picks: new Map(), labels: [] }];
	for (const ids of groups) {
		const choices = storyPoints(states.controls, ids).map(({ point, mission, quests }) => ({
			picks: [...storyPointPicks(states.controls, ids, point)].map(
				([index, v]) => [index, v ?? defaults[index]] as const,
			),
			label:
				point === null
					? 'Story finished'
					: `${mission === null ? '' : (states.missions[mission]?.name ?? mission)}: ${quests.map((q) => q.name).join(', ') || 'mission start'} (${mission}:${point.step})`,
		}));
		const next = candidates.flatMap((base) =>
			choices.map((choice) => ({
				picks: new Map([...base.picks, ...choice.picks]),
				labels: [...base.labels, choice.label],
			})),
		);
		// A huge cross-product is evidence that no safe automatic preset was established.
		if (next.length > 4096) {
			return result;
		}
		candidates = next;
	}
	const seen = new Set<string>();
	const valid = candidates
		.filter(({ picks }) => conditionVisible(indexed, resolveSceneValues(states, picks)))
		.map(({ picks, labels }) => ({
			picks: Object.fromEntries(
				[...picks]
					.filter(([index, v]) => v !== defaults[index])
					.map(([index, v]) => [states.controls[index].id, v]),
			),
			labels,
		}))
		.filter(({ picks }) => {
			const key = JSON.stringify(picks);
			if (seen.has(key) || Object.keys(picks).length === 0) {
				return false;
			}
			seen.add(key);
			return true;
		})
		.toSorted((a, b) => Object.keys(a.picks).length - Object.keys(b.picks).length);
	for (const [index, { picks, labels }] of valid.slice(0, 8).entries()) {
		result.push({
			id: `story-${index + 1}`,
			label: labels.join('; '),
			picks,
			satisfies: true,
		});
	}
	return result;
};
