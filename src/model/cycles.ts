import type { WorkoutDefinition } from '../data/sample-workouts.js';
import type {
	CycleDefinition, CycleProgress, CycleSessionSnapshot, ExerciseCycleProgress,
	ExerciseTemplate, FrozenExerciseStep, LiftConfig, ProgressionProposal,
	SetResult, Workout,
} from './types.js';
import { computeExercise } from './compute.js';
import { computeProgression } from './progression.js';
import { getTrainingMax, getTrainingMaxIncrement } from './training-max.js';

export interface TrainingMaxProposal {
	liftId: string;
	liftName: string;
	current: number;
	proposed: number;
	increment: number;
	frozen?: number;
}

export interface CycleTransition {
	exerciseId: string;
	name: string;
	current: string;
	next: string;
	completed: boolean;
	boundary: boolean;
}

export interface CycleFinish {
	progress: CycleProgress;
	proposals: ProgressionProposal[];
	trainingMaxProposals: TrainingMaxProposal[];
	transitions: CycleTransition[];
}

export type BaselineUpdate = { topSetWeight?: number; backoffWeight?: number; trainingMax?: number };

export function hasTrainingMaxWork(template: ExerciseTemplate): boolean {
	return template.sets.some((set) => set.setType !== 'warmup' && set.weightBasis.kind === 'trainingMax');
}

/** Normalize definitions only; frozen iterations and session snapshots keep their original stages. */
export function normalizeCycle(definition: WorkoutDefinition): CycleDefinition {
	const cycle: CycleDefinition = structuredClone(definition.cycle ?? {
		baseline: 'topSet',
		weeks: [{ id: 'week-1', name: 'Week 1', exposures: [
			{ id: 'session-1', name: 'Workout', templates: definition.templates },
		] }],
	});
	const reservedIds = new Set(cycle.weeks.map((week) => week.id));
	const reservedNames = new Set(cycle.weeks.map((week) => week.name));
	const usedIds = new Set<string>();
	const usedNames = new Set<string>();
	const unique = (base: string, used: Set<string>, reserved: Set<string>, original = false) => {
		let value = base;
		let suffix = 2;
		while (used.has(value) || (reserved.has(value) && (!original || value !== base))) value = `${base} (${suffix++})`;
		used.add(value);
		return value;
	};
	cycle.weeks = cycle.weeks.flatMap((week) => {
		const exposures = week.exposures.length ? week.exposures : [
			{ id: `${week.id}-workout`, name: 'Workout', templates: [] },
		];
		return exposures.map((exposure, index) => ({
			...week,
			id: unique(index === 0 ? week.id : `${week.id}-${exposure.id || index + 1}`, usedIds, reservedIds, index === 0),
			name: !week.name.trim() ? week.name : unique(
				exposures.length > 1 ? `${week.name} — ${exposure.name || `Workout ${index + 1}`}` : week.name,
				usedNames, reservedNames, exposures.length === 1,
			),
			exposures: [exposure],
		}));
	});
	for (const week of cycle.weeks) {
		for (const exposure of week.exposures) {
			const counts = new Map<string, number>();
			for (const template of exposure.templates) {
				const ordinal = counts.get(template.liftId) ?? 0;
				counts.set(template.liftId, ordinal + 1);
				template.id ??= `${template.liftId}:${ordinal}`;
			}
		}
	}
	return cycle;
}

export function validateCycle(definition: WorkoutDefinition, configs: LiftConfig[]): void {
	if (!definition.name.trim()) throw new Error('Give this cycle a name.');
	const cycle = normalizeCycle(definition);
	if (!['topSet', 'trainingMax'].includes(cycle.baseline)) throw new Error('Choose a cycle progression baseline.');
	if (cycle.weeks.length === 0) throw new Error('Add at least one week.');
	const liftIds = new Map<string, string>();
	for (const week of cycle.weeks) {
		if (!week.name.trim()) throw new Error('Each week needs a name.');
		if (week.exposures.length !== 1) throw new Error(`${week.name}: each week must contain exactly one workout.`);
		for (const exposure of week.exposures) {
			if (exposure.templates.length === 0) throw new Error(`${week.name}: add at least one exercise to the workout.`);
			const ids = new Set<string>();
			for (const template of exposure.templates) {
				const id = template.id!;
				if (ids.has(id)) throw new Error(`${week.name}: exercise identities must be unique.`);
				ids.add(id);
				if (liftIds.has(id) && liftIds.get(id) !== template.liftId) {
					throw new Error(`${template.name}: the same cycle exercise must reference the same lift in every week.`);
				}
				liftIds.set(id, template.liftId);
				validateTemplate(template, configs, cycle.baseline);
			}
		}
	}
}

function validateTemplate(template: ExerciseTemplate, configs: LiftConfig[], baseline: CycleDefinition['baseline']) {
	const map = new Map(configs.map((config) => [config.id, config]));
	const config = map.get(template.liftId);
	if (!config) throw new Error(`${template.name || template.liftId}: select an existing exercise in the cycle editor.`);
	if (!template.name.trim() || !template.sets.length) throw new Error(`${config.name}: add a named exercise with at least one set.`);
	if (baseline === 'trainingMax' && hasTrainingMaxWork(template)) {
		if (!Number.isFinite(getTrainingMax(config)) || getTrainingMax(config) <= 0) {
			throw new Error(`${config.name}: enter a positive training max in the exercise editor.`);
		}
		if (!Number.isFinite(getTrainingMaxIncrement(config)) || getTrainingMaxIncrement(config) < 0) {
			throw new Error(`${config.name}: set a separate training-max increment (zero keeps TM unchanged).`);
		}
	}
	for (const set of template.sets) {
		if (!['warmup', 'work', 'backoff', 'joker'].includes(set.setType)
			|| !Number.isInteger(set.minReps) || set.minReps <= 0
			|| !Number.isInteger(set.maxReps) || set.maxReps < set.minReps
			|| typeof set.amrap !== 'boolean') {
			throw new Error(`${config.name}: each set needs a valid type and positive whole-number rep range.`);
		}
		const basis = set.weightBasis;
		if (!basis || !['topSet', 'backoff', 'trainingMax', 'crossReference', 'fixed', 'barWeight', 'relative'].includes(basis.kind)) {
			throw new Error(`${config.name}: choose a valid weight basis.`);
		}
		if (basis.kind === 'fixed') {
			if (!Number.isFinite(basis.weight) || basis.weight < 0) throw new Error(`${config.name}: fixed weight must be nonnegative.`);
		} else if (basis.kind === 'relative') {
			if (!Number.isFinite(basis.offset) || !['topSet', 'backoff'].includes(basis.reference)) throw new Error(`${config.name}: enter a valid relative offset.`);
		} else if (basis.kind !== 'barWeight' && (!Number.isFinite(set.percentage) || set.percentage <= 0)) {
			throw new Error(`${config.name}: percentage must be positive.`);
		}
		if (basis.kind === 'crossReference' && !map.has(basis.liftId)) {
			throw new Error(`${config.name}: cross-referenced exercise ${basis.liftId} is missing.`);
		}
	}
	const computed = computeExercise(template, map);
	if (!computed || computed.sets.length !== template.sets.length || computed.sets.some((set) => !Number.isFinite(set.weight) || set.weight < 0)) {
		throw new Error(`${config.name}: check weights, rounding, minimums, and referenced exercises.`);
	}
}

function stepsByExercise(cycle: CycleDefinition): Map<string, FrozenExerciseStep[]> {
	const sequences = new Map<string, FrozenExerciseStep[]>();
	cycle.weeks.forEach((week, wi) => week.exposures.forEach((exposure, ei) => {
		for (const template of exposure.templates) {
			const id = template.id!;
			if (!sequences.has(id)) sequences.set(id, []);
			sequences.get(id)!.push({
				week: wi + 1, weekCount: cycle.weeks.length,
				exposure: ei + 1, exposureCount: week.exposures.length,
				weekName: week.name, exposureName: exposure.name, template,
			});
		}
	}));
	return sequences;
}

function refreshExerciseInputs(
	exercise: ExerciseCycleProgress,
	configs: LiftConfig[],
	options: { roundWarmupPlateMath?: boolean },
): ExerciseCycleProgress {
	for (const step of exercise.steps) validateTemplate(step.template, configs, exercise.baseline);
	return {
		...structuredClone(exercise),
		configs: structuredClone(configs),
		roundWarmupPlateMath: options.roundWarmupPlateMath ?? false,
	};
}

/** Pending iterations retain their prescriptions and stage, but use current library inputs. */
export function prepareCycleProgress(
	definition: WorkoutDefinition,
	configs: LiftConfig[],
	previous?: CycleProgress,
	options: { roundWarmupPlateMath?: boolean } = {},
	createId: () => string = () => crypto.randomUUID(),
): CycleProgress {
	if (previous && previous.workoutId !== definition.id) throw new Error('Cycle progress belongs to a different workout.');
	const cycle = normalizeCycle(definition);
	const sequences = stepsByExercise(cycle);
	const old = new Map(previous?.exercises.map((item) => [item.exerciseId, item]));
	const pending = previous?.exercises.filter((item) => !item.complete) ?? [];
	if (pending.length === 0) validateCycle(definition, configs);
	const ids = [...new Set([...sequences.keys(), ...pending.map((item) => item.exerciseId)])];
	const exercises: ExerciseCycleProgress[] = [];
	for (const exerciseId of ids) {
		const existing = old.get(exerciseId);
		if (existing && !existing.complete) {
			if (!existing.steps[existing.cursor]) throw new Error('Saved cycle stage is invalid. Restore the saved cycle progress before continuing.');
			exercises.push(refreshExerciseInputs(existing, configs, options));
			continue;
		}
		const steps = sequences.get(exerciseId);
		if (!steps?.length) continue;
		for (const step of steps) validateTemplate(step.template, configs, cycle.baseline);
		exercises.push({
			exerciseId, iterationId: createId(), iteration: (existing?.iteration ?? 0) + 1,
			cursor: 0, baseline: cycle.baseline, steps: structuredClone(steps),
			configs: structuredClone(configs),
			roundWarmupPlateMath: options.roundWarmupPlateMath ?? false,
			complete: false,
		});
	}
	if (!exercises.length) throw new Error('Add at least one exercise to the cycle.');
	return { workoutId: definition.id, revision: (previous?.revision ?? 0) + 1, exercises,
		...(previous?.lastSessionId ? { lastSessionId: previous.lastSessionId } : {}) };
}

function sessionExercises(progress: CycleProgress, week?: number) {
	return progress.exercises.flatMap((item) => {
		const cursor = week === undefined || item.steps[item.cursor]?.week === week
			? item.cursor
			: item.steps.findIndex((step) => step.week === week);
		return cursor < 0 ? [] : [{ item, cursor }];
	});
}

export function cycleWeekOptions(progress: CycleProgress): Array<{ week: number; name: string }> {
	const weeks = new Map<number, string>();
	for (const item of progress.exercises) {
		for (const step of item.steps) {
			if (!weeks.has(step.week)) weeks.set(step.week, step.weekName);
		}
	}
	return [...weeks].sort(([a], [b]) => a - b).map(([week, name]) => ({ week, name }));
}

export function workoutFromProgress(definition: Pick<WorkoutDefinition, 'id' | 'name' | 'favorite'>, progress: CycleProgress, week?: number): Workout {
	return {
		id: definition.id, name: definition.name, favorite: definition.favorite ?? false,
		exercises: sessionExercises(progress, week).map(({ item, cursor }) => {
			const step = item.steps[cursor];
			if (!step) throw new Error('Saved exercise stage is invalid.');
			const exercise = computeExercise(step.template, new Map(item.configs.map((config) => [config.id, config])), {
				roundWarmupPlateMath: item.roundWarmupPlateMath,
			});
			if (!exercise || exercise.sets.length !== step.template.sets.length) throw new Error(`${step.template.name}: saved prescription has an unresolved exercise.`);
			return {
				...exercise,
				sets: exercise.sets.map((set, index) => ({ ...set, prescription: structuredClone(step.template.sets[index]) })),
				cycleStage: {
					exerciseId: item.exerciseId, iterationId: item.iterationId, iteration: item.iteration,
					week: step.week, weekCount: step.weekCount, exposure: step.exposure,
					exposureCount: step.exposureCount, weekName: step.weekName, exposureName: step.exposureName,
				},
			};
		}),
	};
}

export function selectCycleWeek(
	snapshot: CycleSessionSnapshot,
	week: number | undefined,
	configs: LiftConfig[],
	options: { roundWarmupPlateMath?: boolean } = {},
	createId: () => string = () => crypto.randomUUID(),
): CycleSessionSnapshot {
	const current = refreshCycleSession(snapshot, configs, options);
	const progress = { ...current.progress, revision: current.progress.revision + 1 };
	const workout = workoutFromProgress(current.workout, progress, week);
	if (!workout.exercises.length) throw new Error('This week has no saved workout prescription.');
	return {
		id: createId(), progress, workout,
		templates: sessionExercises(progress, week).map(({ item, cursor }) => structuredClone(item.steps[cursor].template)),
		...(current.occurrenceId ? { occurrenceId: current.occurrenceId } : {}),
		...(week !== undefined ? { selectedWeek: week } : {}),
	};
}

export function createCycleSession(
	definition: WorkoutDefinition, configs: LiftConfig[], previous?: CycleProgress,
	options: { roundWarmupPlateMath?: boolean; occurrenceId?: string } = {},
	createId: () => string = () => crypto.randomUUID(),
): CycleSessionSnapshot {
	const progress = prepareCycleProgress(definition, configs, previous, options, createId);
	const id = createId();
	return {
		id, workout: workoutFromProgress(definition, progress), progress,
		templates: progress.exercises.map((item) => structuredClone(item.steps[item.cursor].template)),
		...(options.occurrenceId ? { occurrenceId: options.occurrenceId } : {}),
	};
}

/** Replace conflicting drafts at current progress, with a revision newer than every abandoned copy. */
export function replaceCycleSession(
	definition: WorkoutDefinition,
	configs: LiftConfig[],
	previous: CycleProgress | undefined,
	drafts: CycleSessionSnapshot[],
	options: { roundWarmupPlateMath?: boolean; occurrenceId?: string } = {},
	createId: () => string = () => crypto.randomUUID(),
): CycleSessionSnapshot {
	if (drafts.some((draft) => draft.workout.id !== definition.id)) throw new Error('Saved drafts belong to a different workout.');
	const progress: CycleProgress = {
		...(previous ?? { workoutId: definition.id, exercises: [] }),
		revision: Math.max(previous?.revision ?? 0, ...drafts.map((draft) => draft.progress.revision)),
	};
	return createCycleSession(definition, configs, progress, options, createId);
}

/** Recalculate a saved session without changing its identity, stage, or prescriptions. */
export function refreshCycleSession(
	snapshot: CycleSessionSnapshot,
	configs: LiftConfig[],
	options: { roundWarmupPlateMath?: boolean } = {},
): CycleSessionSnapshot {
	const progress = {
		...structuredClone(snapshot.progress),
		exercises: snapshot.progress.exercises.map((item) => refreshExerciseInputs(item, configs, options)),
	};
	return { ...snapshot, progress, workout: workoutFromProgress(snapshot.workout, progress, snapshot.selectedWeek) };
}

/** Keep session-added exercises/sets while replacing programmed targets. */
export function refreshExecutionWorkout(previous: Workout, next: Workout, execution: Workout = previous): Workout {
	return {
		...execution,
		exercises: execution.exercises.map((exercise, index) => {
			const planned = next.exercises[index];
			const original = previous.exercises[index];
			if (!planned || !original) return exercise;
			return { ...planned, sets: [...planned.sets, ...exercise.sets.slice(original.sets.length)] };
		}),
	};
}

/** Only untouched, uncompleted default weights follow recalculated targets. */
export function refreshDefaultResults(previous: Workout, next: Workout, results: SetResult[][]): SetResult[][] {
	return results.map((sets, ei) => sets.map((result, si) => {
		const before = previous.exercises[ei]?.sets[si];
		const after = next.exercises[ei]?.sets[si];
		return before && after && !result.completed && result.actualWeight === before.weight
			? { ...result, actualWeight: after.weight }
			: result;
	}));
}

/**
 * Abandon an unfinished session. Iterations still on their first stage have no
 * completed progression, so they are released and the next start captures the
 * current definition. Mid-iteration exercises keep their prescriptions.
 * The revision advances so stale copies of the discarded draft cannot finish.
 */
export function discardCycleSession(snapshot: CycleSessionSnapshot): CycleProgress {
	const progress = structuredClone(snapshot.progress);
	progress.revision += 1;
	progress.exercises = progress.exercises.flatMap((item) => {
		if (item.complete || item.cursor > 0) return [item];
		return item.iteration > 1 ? [{ ...item, iteration: item.iteration - 1, complete: true }] : [];
	});
	return progress;
}

/** Replace an unfinished session with a fresh first-stage draft without completing an iteration. */
export function resetCycleSession(
	snapshot: CycleSessionSnapshot,
	definition: WorkoutDefinition,
	configs: LiftConfig[],
	options: { roundWarmupPlateMath?: boolean } = {},
	createId: () => string = () => crypto.randomUUID(),
): CycleSessionSnapshot {
	if (snapshot.progress.workoutId !== definition.id) throw new Error('Cycle progress belongs to a different workout.');
	const previous = structuredClone(snapshot.progress);
	previous.exercises = previous.exercises.map((item) => ({
		...item, complete: true, iteration: item.complete ? item.iteration : item.iteration - 1,
	}));
	return createCycleSession(definition, configs, previous, {
		...options, ...(snapshot.occurrenceId ? { occurrenceId: snapshot.occurrenceId } : {}),
	}, createId);
}

export function exerciseCompleted(template: ExerciseTemplate, results: SetResult[] = []): boolean {
	const nonWarmup = template.sets.map((set, index) => ({ set, index })).filter(({ set }) => set.setType !== 'warmup');
	const required = nonWarmup.length ? nonWarmup : template.sets.map((set, index) => ({ set, index }));
	return required.length > 0 && required.every(({ index }) => results[index]?.completed === true);
}

function stageLabel(step: FrozenExerciseStep): string {
	return step.weekCount > 1 ? `Week ${step.week}/${step.weekCount}` : 'Week 1';
}

/** A confirmation advances each completed exercise once, never once per set/date. */
export function finishCycle(
	snapshot: CycleSessionSnapshot,
	results: SetResult[][],
	current?: CycleProgress,
	sharedConfigs: LiftConfig[] = [],
): CycleFinish {
	if (current?.lastSessionId === snapshot.id) {
		return { progress: structuredClone(current), proposals: [], trainingMaxProposals: [], transitions: [] };
	}
	if (current && (current.workoutId !== snapshot.progress.workoutId || current.revision !== snapshot.progress.revision)) {
		throw new Error('This saved workout no longer matches the current cycle progress. Your draft is preserved; resume current progress rather than replaying an older finish.');
	}
	const progress = structuredClone(snapshot.progress);
	progress.revision += 1;
	progress.lastSessionId = snapshot.id;
	const evaluationExercises: Workout['exercises'] = [];
	const evaluationResults: SetResult[][] = [];
	const evaluationTemplates: ExerciseTemplate[] = [];
	const evaluationConfigs = new Map<string, LiftConfig>();
	const trainingMaxProposals = new Map<string, TrainingMaxProposal>();
	const transitions: CycleTransition[] = [];
	sessionExercises(progress, snapshot.selectedWeek).forEach(({ item, cursor: completedStep }, index) => {
		item.cursor = completedStep;
		const step = item.steps[completedStep];
		const completed = exerciseCompleted(step.template, results[index]);
		const boundary = completed && item.cursor === item.steps.length - 1;
		if (completed) {
			if (boundary) item.complete = true;
			else item.cursor += 1;
		}
		transitions.push({
			exerciseId: item.exerciseId, name: step.template.name, current: stageLabel(step),
			next: boundary ? `Iteration ${item.iteration + 1} · ${stageLabel(item.steps[0])}` : stageLabel(item.steps[item.cursor]),
			completed, boundary,
		});
		const config = item.configs.find((config) => config.id === step.template.liftId)!;
		if (item.baseline === 'trainingMax') {
			if (boundary && item.steps.some((entry) => hasTrainingMaxWork(entry.template))) {
				const trainingMax = getTrainingMax(config);
				const increment = getTrainingMaxIncrement(config);
				trainingMaxProposals.set(config.id, {
					liftId: config.id, liftName: config.name, current: trainingMax,
					proposed: trainingMax + increment, increment,
				});
			}
		} else if (item.steps.length === 1) {
			evaluationExercises.push(snapshot.workout.exercises[index]);
			evaluationResults.push(results[index] ?? []);
			evaluationTemplates.push(step.template);
			evaluationConfigs.set(config.id, config);
		} else if (completed) {
			item.completedResults = [
				...(item.completedResults ?? []).filter((entry) => entry.step !== completedStep),
				{ step: completedStep, results: structuredClone(results[index] ?? []) },
			];
			if (boundary) {
				const frozenConfigs = new Map(item.configs.map((config) => [config.id, config]));
				for (const performance of item.completedResults) {
					const template = item.steps[performance.step].template;
					const exercise = computeExercise(template, frozenConfigs, { roundWarmupPlateMath: item.roundWarmupPlateMath });
					if (!exercise) throw new Error(`${template.name}: saved progression prescription cannot be resolved.`);
					evaluationExercises.push(exercise);
					evaluationResults.push(performance.results);
					evaluationTemplates.push(template);
				}
				evaluationConfigs.set(config.id, config);
			}
		}
	});
	const trainingMaxLifts = new Set(progress.exercises
		.filter((item) => item.baseline === 'trainingMax').map((item) => item.steps[0].template.liftId));
	const proposals = computeProgression(evaluationExercises, evaluationResults, [...evaluationConfigs.values()], evaluationTemplates)
		.filter((proposal) => !trainingMaxLifts.has(proposal.liftId))
		.map((proposal) => {
			const frozen = evaluationConfigs.get(proposal.liftId)!;
			const shared = sharedConfigs.find((config) => config.id === proposal.liftId) ?? frozen;
			// A skipped/unchanged field must not revert another cycle's accepted increase.
			const keepTop = proposal.currentTopSetWeight === frozen.topSetWeight
				&& proposal.proposedTopSetWeight === frozen.topSetWeight;
			const keepBackoff = proposal.currentBackoffWeight === frozen.backoffWeight
				&& proposal.proposedBackoffWeight === frozen.backoffWeight;
			return {
				...proposal,
				...(keepTop ? { currentTopSetWeight: shared.topSetWeight, proposedTopSetWeight: shared.topSetWeight } : {}),
				...(keepBackoff ? { currentBackoffWeight: shared.backoffWeight, proposedBackoffWeight: shared.backoffWeight } : {}),
			};
		});
	return {
		progress, proposals, transitions,
		trainingMaxProposals: [...trainingMaxProposals.values()].map((proposal) => {
			const shared = sharedConfigs.find((config) => config.id === proposal.liftId);
			return shared ? { ...proposal, frozen: proposal.current, current: getTrainingMax(shared) } : proposal;
		}),
	};
}

export function previewCycles(
	configs: LiftConfig[], definitions: WorkoutDefinition[], progress: CycleProgress[],
	options: { roundWarmupPlateMath?: boolean } = {},
): Workout[] {
	return definitions.map((definition) => {
		try {
			const prepared = prepareCycleProgress(definition, configs, progress.find((item) => item.workoutId === definition.id), options, () => 'preview');
			return workoutFromProgress(definition, prepared);
		} catch (error) {
			return { id: definition.id, name: definition.name, favorite: definition.favorite ?? false, exercises: [],
				error: error instanceof Error ? error.message : String(error) };
		}
	});
}
