import { describe, expect, it } from 'vitest';
import type { WorkoutDefinition } from '../../data/sample-workouts.js';
import { createCycleSession, cycleWeekOptions, discardCycleSession, exerciseCompleted, finishCycle, normalizeCycle, previewCycles, refreshCycleSession, refreshDefaultResults, refreshExecutionWorkout, replaceCycleSession, resetCycleSession, selectCycleWeek, validateCycle, workoutFromProgress } from '../cycles.js';
import { selectCycleDraft } from '../cycle-drafts.js';
import { computeSetWeight } from '../compute.js';
import { computeProgression } from '../progression.js';
import { findPreviousWorkoutSets, buildLogRow } from '../logs.js';
import type { CycleProgress, CycleSessionSnapshot, ExerciseTemplate, LiftConfig, SetResult, SetTemplate } from '../types.js';

const bench: LiftConfig = {
	id: 'bench', name: 'Bench', topSetWeight: 150, backoffWeight: 100, increment: 2.5,
	trainingMax: 200, trainingMaxIncrement: 5, minimumWeight: 45, roundingFactor: 5,
	warmupRoundingFactor: 10, barWeight: 45, gear: 'barbell',
};
const squat: LiftConfig = { ...bench, id: 'squat', name: 'Squat', trainingMax: 300, trainingMaxIncrement: 10 };
const set = (percentage: number, reps: number, amrap = false): SetTemplate => ({
	setType: 'work', percentage, minReps: reps, maxReps: reps, amrap, weightBasis: { kind: 'trainingMax' },
});
const tables = [
	[set(.65, 5), set(.75, 5), set(.85, 5, true)],
	[set(.70, 3), set(.80, 3), set(.90, 3, true)],
	[set(.75, 5), set(.85, 3), set(.95, 1, true)],
	[set(.40, 5), set(.50, 5), set(.60, 5)],
];
const definition = (): WorkoutDefinition => ({
	id: '531', name: '5/3/1', templates: [],
	cycle: {
		baseline: 'trainingMax',
		weeks: tables.map((sets, index) => ({
			id: `w${index}`, name: ['5s', '3s', '5/3/1', 'Deload'][index],
			exposures: [{ id: `s${index}`, name: 'Main lifts', templates: [bench, squat].map((config) => ({
				id: config.id, liftId: config.id, name: config.name, role: 'primary', sets: structuredClone(sets),
			})) }],
		})),
	},
});
let id = 0;
const ids = () => `identity-${++id}`;
const start = (def = definition(), configs = [bench, squat], progress?: CycleProgress) =>
	createCycleSession(def, configs, progress, {}, ids);
const completed = (snapshot: CycleSessionSnapshot): SetResult[][] => snapshot.workout.exercises.map((exercise) =>
	exercise.sets.map((s) => ({ actualWeight: s.weight, actualReps: s.minReps, actualSetType: s.setType, completed: true })));

describe('classic four-week training max cycle', () => {
	it('repeats an earlier week and then advances from the performed prescription', () => {
		const def = definition();
		const first = start(def);
		const weekTwo = start(def, [bench, squat], finishCycle(first, completed(first)).progress);
		const weekThree = createCycleSession(def, [bench, squat], finishCycle(weekTwo, completed(weekTwo)).progress, {
			occurrenceId: 'appointment',
		}, ids);
		def.cycle!.weeks[0].exposures[0].templates[0].sets = [set(.01, 1)];
		const repeated = selectCycleWeek(weekThree, 1, [{ ...bench, trainingMax: 300 }, squat], {}, ids);
		expect(repeated).toMatchObject({ occurrenceId: 'appointment', selectedWeek: 1 });
		expect(repeated.id).not.toBe(weekThree.id);
		expect(repeated.progress.revision).toBe(weekThree.progress.revision + 1);
		expect(repeated.workout.exercises[0].cycleStage).toEqual(first.workout.exercises[0].cycleStage);
		expect(repeated.templates[0].sets).toEqual(tables[0]);
		expect(repeated.workout.exercises[0].sets.map((s) => s.weight)).toEqual([195, 225, 255]);
		expect(() => finishCycle(weekThree, completed(weekThree), repeated.progress)).toThrow('current cycle progress');
		expect(discardCycleSession(repeated).exercises.map((item) => item.cursor)).toEqual([2, 2]);
		const finished = finishCycle(repeated, completed(repeated), repeated.progress);
		expect(start(def, [bench, squat], finished.progress).workout.exercises.map((ex) => ex.cycleStage?.week)).toEqual([2, 2]);
	});

	it('resumes a skipped-to week and advances only its completed exercises', () => {
		const def = definition();
		def.cycle!.weeks[2].exposures[0].templates.shift();
		const first = start(def);
		expect(cycleWeekOptions(first.progress)).toEqual([
			{ week: 1, name: '5s' }, { week: 2, name: '3s' }, { week: 3, name: '5/3/1' }, { week: 4, name: 'Deload' },
		]);
		const skipped = selectCycleWeek(first, 3, [bench, squat], {}, ids);
		const restored = refreshCycleSession(JSON.parse(JSON.stringify(skipped)), [bench, squat]);
		expect(restored).toEqual(skipped);
		expect(restored.templates.map((template) => template.liftId)).toEqual(['squat']);
		expect(restored.workout.exercises.map((ex) => [ex.liftId, ex.cycleStage?.week])).toEqual([['squat', 3]]);
		const results = completed(restored);
		results[0][0].completed = false;
		expect(finishCycle(restored, results).transitions).toEqual([
			expect.objectContaining({ exerciseId: 'squat', completed: false, next: 'Week 3/4' }),
		]);
		const finished = finishCycle(restored, completed(restored));
		expect(start(def, [bench, squat], finished.progress).workout.exercises.map((ex) => ex.cycleStage?.week)).toEqual([1, 4]);
		expect(selectCycleWeek(restored, undefined, [bench, squat], {}, ids)).not.toHaveProperty('selectedWeek');
	});

	it('computes all twelve percentages/reps and keeps independent lift TMs through deload', () => {
		const expected = [[130, 150, 170], [140, 160, 180], [150, 170, 190], [80, 100, 120]];
		const expectedSquat = [[195, 225, 255], [210, 240, 270], [225, 255, 285], [120, 150, 180]];
		let progress: CycleProgress | undefined;
		for (let week = 0; week < 4; week++) {
			const snapshot = start(definition(), [bench, squat], progress);
			expect(snapshot.workout.exercises[0].sets.map((s) => s.weight)).toEqual(expected[week]);
			expect(snapshot.workout.exercises[1].sets.map((s) => s.weight)).toEqual(expectedSquat[week]);
			expect(snapshot.workout.exercises[0].sets.map((s) => [s.minReps, s.maxReps, s.amrap]))
				.toEqual(tables[week].map((s) => [s.minReps, s.maxReps, s.amrap]));
			expect(snapshot.workout.exercises[0].cycleStage).toMatchObject({ week: week + 1, weekCount: 4, iteration: 1 });
			const results = completed(snapshot);
			// Completing a failed set is still completing an exposure, not a TM gate.
			results[0][2].actualReps = 0;
			results[0][2].actualWeight = 999;
			const finish = finishCycle(snapshot, results);
			expect(finish.proposals).toEqual([]);
			expect(finish.trainingMaxProposals).toHaveLength(week === 3 ? 2 : 0);
			if (week === 3) {
				expect(finish.trainingMaxProposals.map((p) => p.proposed)).toEqual([205, 310]);
				expect(finish.progress.exercises.every((item) => item.complete)).toBe(true);
			}
			progress = finish.progress;
		}
		const next = start(definition(), [{ ...bench, trainingMax: 205 }, { ...squat, trainingMax: 310 }], progress);
		expect(next.workout.exercises[0].cycleStage).toMatchObject({ week: 1, iteration: 2 });
		expect(next.progress.exercises[0].configs[0].trainingMax).toBe(205);
	});

	it('keeps skipped/partial exercises at their whole pending stage independently', () => {
		const first = start();
		const results = completed(first);
		results[1][1].completed = false;
		const finish = finishCycle(first, results);
		expect(finish.progress.exercises.map((item) => item.cursor)).toEqual([1, 0]);
		const next = start(definition(), [bench, squat], finish.progress);
		expect(next.workout.exercises.map((exercise) => exercise.cycleStage?.week)).toEqual([2, 1]);
		expect(next.workout.exercises[1].sets.map((s) => s.weight)).toEqual([195, 225, 255]);
		expect(finish.transitions[1]).toMatchObject({ completed: false, boundary: false, current: 'Week 1/4', next: 'Week 1/4' });
		const skipped = completed(next).map((sets) => sets.map((s) => ({ ...s, completed: false })));
		expect(finishCycle(next, skipped).progress.exercises.map((item) => item.cursor)).toEqual([1, 0]);
	});

	it('advances flattened legacy workouts as successive weeks, not by date or individual set', () => {
		const def = definition();
		const extra = structuredClone(def.cycle!.weeks[0].exposures[0]);
		extra.id = 'second'; extra.name = 'Volume';
		extra.templates[0].sets = Array.from({ length: 4 }, () => set(.75, 6));
		def.cycle!.weeks[0].exposures.push(extra);
		const first = start(def);
		const next = start(def, [bench, squat], finishCycle(first, completed(first)).progress);
		expect(next.workout.exercises[0].cycleStage).toMatchObject({ week: 2, weekCount: 5, exposure: 1, exposureCount: 1 });
		expect(next.workout.exercises[0].sets).toHaveLength(4);
		const partial = completed(next);
		partial[0][3].completed = false;
		const review = finishCycle(next, partial);
		expect(review.progress.exercises.map((item) => item.cursor)).toEqual([1, 2]);
	});

	it('keeps pending prescriptions but recalculates from current TM, cross-references, and rounding', () => {
		const def = definition();
		def.cycle!.weeks[1].exposures[0].templates[0].sets[0].weightBasis = { kind: 'crossReference', liftId: 'squat' };
		const first = start(def);
		const progress = finishCycle(first, completed(first)).progress;
		def.cycle!.weeks[1].exposures[0].templates[0].sets[0].percentage = .01;
		const next = start(def, [{ ...bench, trainingMax: 999, roundingFactor: 100 }, { ...squat, topSetWeight: 1000 }], progress);
		expect(next.workout.exercises[0].sets[0].weight).toBe(700);
		expect(next.workout.exercises[0].sets[1].weight).toBe(800);
		expect(next.workout.exercises[0].cycleStage).toMatchObject({ week: 2, iteration: 1 });
		expect(previewCycles(
			[{ ...bench, trainingMax: 999, roundingFactor: 100 }, { ...squat, topSetWeight: 1000 }], [def], [progress],
		)[0]).toEqual(next.workout);
		expect(first.workout.exercises[0].sets[0].weight).toBe(130);
		expect(first.progress.exercises[0].cursor).toBe(0);
	});

	it('keeps unfinished exercises after removal and only updates finished iterations', () => {
		const first = start();
		const def = definition();
		def.cycle!.weeks.forEach((week) => week.exposures.forEach((exposure) => { exposure.templates = []; }));
		const next = start(def, [bench, squat], first.progress);
		expect(next.workout.exercises).toHaveLength(2);
		expect(next.workout.exercises[0].sets[0].weight).toBe(130);
	});

	it('rolls each exercise independently while both new and pending iterations use current library inputs', () => {
		let snapshot = start();
		for (let week = 0; week < 4; week++) {
			const results = completed(snapshot);
			results[1].forEach((result) => { result.completed = false; });
			const review = finishCycle(snapshot, results);
			if (week === 3) {
				expect(review.trainingMaxProposals.map((proposal) => proposal.liftId)).toEqual(['bench']);
				const next = start(definition(), [{ ...bench, trainingMax: 205 }, { ...squat, trainingMax: 500 }], review.progress);
				expect(next.workout.exercises.map((exercise) => exercise.cycleStage?.iteration)).toEqual([2, 1]);
				expect(next.progress.exercises[0].configs[0].trainingMax).toBe(205);
				expect(next.progress.exercises[1].configs[1].trainingMax).toBe(500);
				expect(next.workout.exercises[1].sets[0].weight).toBe(325);
			} else snapshot = start(definition(), [bench, squat], review.progress);
		}
	});

	it('never proposes ordinary bumps under TM policy even for eligible top-set basis and load overrides', () => {
		const def = definition();
		def.cycle!.weeks = [def.cycle!.weeks[0]];
		def.cycle!.weeks[0].exposures[0].templates[0].sets = [
			{ ...set(1, 5), weightBasis: { kind: 'topSet' } }, set(.65, 5),
		];
		const snapshot = start(def);
		const results = completed(snapshot);
		results[0][0].actualWeight = 300;
		results[0][0].actualReps = 20;
		const review = finishCycle(snapshot, results);
		expect(review.proposals).toEqual([]);
		expect(review.trainingMaxProposals[0].proposed).toBe(205);
	});

	it('omits absent slots from each exercise sequence instead of inventing skipped work', () => {
		const def = definition();
		const week = def.cycle!.weeks[0];
		const squatTemplate = week.exposures[0].templates.pop()!;
		week.exposures.push({ id: 'squat-only', name: 'B', templates: [squatTemplate] });
		const first = start(def);
		expect(first.workout.exercises.map((exercise) => exercise.cycleStage?.week)).toEqual([1, 2]);
		const results = completed(first);
		results[0].forEach((result) => { result.completed = false; });
		const next = start(def, [bench, squat], finishCycle(first, results).progress);
		expect(next.workout.exercises.map((exercise) => [exercise.cycleStage?.week, exercise.cycleStage?.exposure]))
			.toEqual([[1, 1], [3, 1]]);
	});

	it('supports parallel named cycles and immutable idempotent completion', () => {
		const a = start();
		const other = definition(); other.id = 'other';
		const b = start(other);
		expect(a.progress.workoutId).not.toBe(b.progress.workoutId);
		const finish = finishCycle(a, completed(a));
		expect(finishCycle(a, completed(a), finish.progress)).toEqual({
			progress: finish.progress, proposals: [], trainingMaxProposals: [], transitions: [],
		});
		expect(() => finishCycle(a, completed(a), { ...a.progress, revision: 99 })).toThrow('current cycle progress');
		expect(b.progress.exercises[0].cursor).toBe(0);
	});
});

describe('normalization and policy compatibility', () => {
	const ordinary = (): WorkoutDefinition => ({
		id: 'ordinary', name: 'Ordinary', templates: [{
			liftId: 'bench', name: 'Bench', role: 'primary',
			sets: [{ ...set(1, 5), weightBasis: { kind: 'topSet' } }, { ...set(1, 8), setType: 'backoff', weightBasis: { kind: 'backoff' } }],
		}],
	});
	it('normalizes legacy workouts without modifying definitions or requiring a TM', () => {
		const def = ordinary();
		expect(normalizeCycle(def).weeks).toHaveLength(1);
		expect(normalizeCycle(def).baseline).toBe('topSet');
		expect(def.cycle).toBeUndefined();
		expect(def.templates[0].id).toBeUndefined();
		const snapshot = start(def, [{ ...bench, trainingMax: undefined, trainingMaxIncrement: undefined }]);
		expect(snapshot.workout.exercises[0].sets.map((s) => s.weight)).toEqual([150, 100]);
	});
	it('flattens every legacy prescription losslessly with deterministic, unique week identities and names', () => {
		const def = definition();
		const extra = structuredClone(def.cycle!.weeks[0].exposures[0]);
		extra.templates[0].sets = [set(.5, 10)];
		def.cycle!.weeks[0].exposures.push(extra, structuredClone(extra));
		def.cycle!.weeks[1].id = `${def.cycle!.weeks[0].id}-${extra.id}`;
		def.cycle!.weeks[1].name = `${def.cycle!.weeks[0].name} — ${extra.name}`;
		const before = structuredClone(def);
		const normalized = normalizeCycle(def);
		expect(normalized.weeks).toHaveLength(6);
		expect(normalized.weeks.every((week) => week.exposures.length === 1)).toBe(true);
		expect(normalized.weeks.flatMap((week) => week.exposures)).toEqual(before.cycle!.weeks.flatMap((week) => week.exposures));
		expect(new Set(normalized.weeks.map((week) => week.id)).size).toBe(6);
		expect(new Set(normalized.weeks.map((week) => week.name)).size).toBe(6);
		expect(normalized.weeks[3].id).toBe(before.cycle!.weeks[1].id);
		expect(normalizeCycle(def)).toEqual(normalized);
		expect(normalizeCycle({ ...def, cycle: normalized })).toEqual(normalized);
		expect(() => validateCycle({ ...def, cycle: normalized }, [bench, squat])).not.toThrow();
		normalized.weeks[1].exposures[0].templates[0].sets[0].percentage = .1;
		expect(def).toEqual(before);
	});
	it('assigns consistent missing exercise identities across flattened weeks', () => {
		const def = definition();
		def.cycle!.weeks[0].exposures.push(structuredClone(def.cycle!.weeks[0].exposures[0]));
		for (const week of def.cycle!.weeks) {
			for (const exposure of week.exposures) {
				for (const template of exposure.templates) delete template.id;
			}
		}
		expect(normalizeCycle(def).weeks.map((week) => week.exposures[0].templates.map((template) => template.id)))
			.toEqual(Array.from({ length: 5 }, () => ['bench:0', 'squat:0']));
		expect(def.cycle!.weeks[0].exposures[0].templates[0].id).toBeUndefined();
	});
	it('preserves legacy frozen iteration stages and restored snapshots until the next iteration', () => {
		const def = definition();
		def.cycle!.weeks[0].exposures.push(structuredClone(def.cycle!.weeks[0].exposures[0]));
		const legacy = start(def);
		for (const exercise of legacy.progress.exercises) {
			exercise.steps.forEach((step, index) => {
				step.weekCount = 4;
				step.week = index < 2 ? 1 : index;
				step.exposure = index === 1 ? 2 : 1;
				step.exposureCount = index < 2 ? 2 : 1;
				step.weekName = def.cycle!.weeks[step.week - 1].name;
			});
		}
		legacy.workout = workoutFromProgress(def, legacy.progress);
		const restored: CycleSessionSnapshot = JSON.parse(JSON.stringify(legacy));
		const before = structuredClone(restored);
		const normalized = { ...def, cycle: normalizeCycle(def) };
		const firstReview = finishCycle(restored, completed(restored));
		expect(firstReview.transitions[0]).toMatchObject({ current: 'Week 1/4', next: 'Week 1/4' });
		let next = start(normalized, [{ ...bench, trainingMax: 999 }, squat], firstReview.progress);
		expect(next.workout.exercises[0].cycleStage).toMatchObject({ week: 1, weekCount: 4, exposure: 2, exposureCount: 2 });
		expect(next.progress.exercises[0].steps).toEqual(restored.progress.exercises[0].steps);
		expect(next.workout.exercises[0].sets[0].weight).toBe(650);
		expect(restored).toEqual(before);
		for (let index = 1; index < 5; index++) {
			next = start(normalized, [bench, squat], finishCycle(next, completed(next)).progress);
		}
		expect(next.workout.exercises[0].cycleStage).toMatchObject({ iteration: 2, week: 1, weekCount: 5, exposure: 1, exposureCount: 1 });
		expect(legacy).toEqual(before);
	});
	it('retains ordinary top/backoff eligible-set progression despite other incomplete sets', () => {
		const snapshot = start(ordinary(), [bench]);
		const results = completed(snapshot);
		results[0][1].completed = false;
		const review = finishCycle(snapshot, results);
		expect(review.proposals[0]).toMatchObject({ proposedTopSetWeight: 152.5, proposedBackoffWeight: 100 });
		expect(review.progress.exercises[0].complete).toBe(false);
	});
	it('keeps newer shared baselines when a frozen ordinary workout is skipped', () => {
		const snapshot = start(ordinary(), [bench]);
		const skipped = completed(snapshot).map((sets) => sets.map((result) => ({ ...result, completed: false })));
		const shared = { ...bench, topSetWeight: 160, backoffWeight: 110 };
		const review = finishCycle(snapshot, skipped, snapshot.progress, [shared]);
		expect(review.proposals[0]).toMatchObject({
			currentTopSetWeight: 160, proposedTopSetWeight: 160,
			currentBackoffWeight: 110, proposedBackoffWeight: 110,
		});
		expect(review.progress.exercises[0].configs[0].topSetWeight).toBe(150);
	});
	it('retains actual-weight proposals without reverting an unchanged backoff field', () => {
		const snapshot = start(ordinary(), [bench]);
		const results = completed(snapshot);
		results[0][0].actualWeight = 175;
		results[0][0].actualReps = 0;
		results[0][1].completed = false;
		const review = finishCycle(snapshot, results, snapshot.progress, [{
			...bench, topSetWeight: 160, backoffWeight: 110,
		}]);
		expect(review.proposals[0]).toMatchObject({
			currentTopSetWeight: 175, proposedTopSetWeight: 175,
			currentBackoffWeight: 110, proposedBackoffWeight: 110,
		});
	});
	it('defers multi-exposure top-set progression until its exercise boundary', () => {
		const def = ordinary();
		def.cycle = normalizeCycle(def);
		def.cycle.weeks.push(structuredClone(def.cycle.weeks[0]));
		def.cycle.weeks[1].exposures[0].templates[0].sets.forEach((set) => { set.percentage = .5; });
		const first = start(def, [bench]);
		const review = finishCycle(first, completed(first));
		expect(review.proposals).toEqual([]);
		const last = start(def, [bench], review.progress);
		expect(finishCycle(last, completed(last)).proposals[0].proposedTopSetWeight).toBe(152.5);
	});
	it('evaluates completed exposure results together so deload loads cannot replace earlier 100% references', () => {
		const def = ordinary();
		def.cycle = normalizeCycle(def);
		def.cycle.weeks.push(structuredClone(def.cycle.weeks[0]));
		def.cycle.weeks[1].exposures[0].templates[0].sets.forEach((set) => { set.percentage = .5; });
		const first = start(def, [bench]);
		const firstResults = completed(first);
		firstResults[0][0].actualWeight = 175;
		firstResults[0][1].actualWeight = 110;
		const review = finishCycle(first, firstResults);
		expect(review.proposals).toEqual([]);
		expect(review.progress.exercises[0].completedResults).toHaveLength(1);
		firstResults[0][0].actualWeight = 999;
		const restored = JSON.parse(JSON.stringify(review.progress)) as CycleProgress;
		const last = start(def, [{ ...bench, increment: 100 }], restored);
		const deload = completed(last);
		deload[0][0].actualWeight = 100; // At 50%, this is not a new 200-lb progression baseline.
		deload[0][1].actualWeight = 70;
		const boundary = finishCycle(last, deload);
		expect(boundary.proposals[0]).toMatchObject({
			currentTopSetWeight: 175, proposedTopSetWeight: 275,
			currentBackoffWeight: 110, proposedBackoffWeight: 210,
			topSetHit: true, backoffHit: true,
		});
		expect(boundary.progress.exercises[0].completedResults).toHaveLength(2);
		expect(finishCycle(last, deload, boundary.progress).proposals).toEqual([]);
		const next = start(def, [bench], boundary.progress);
		expect(next.progress.exercises[0].completedResults).toBeUndefined();
	});
	it('does not accumulate partial exposure signals before the entire prescribed exposure is completed', () => {
		const def = ordinary();
		def.cycle = normalizeCycle(def);
		def.cycle.weeks.push(structuredClone(def.cycle.weeks[0]));
		const first = start(def, [bench]);
		const partial = completed(first);
		partial[0][1].completed = false;
		const review = finishCycle(first, partial);
		expect(review.progress.exercises[0].completedResults).toBeUndefined();
		const retry = start(def, [bench], review.progress);
		const failed = completed(retry);
		failed[0][0].actualReps = 0;
		const next = start(def, [bench], finishCycle(retry, failed).progress);
		const nextResults = completed(next);
		nextResults[0][0].actualReps = 0;
		expect(finishCycle(next, nextResults).proposals[0].proposedTopSetWeight).toBe(150);
	});
	it('retains legacy shared-lift grouping and actual-weight override recovery across exercise rows', () => {
		const def = ordinary();
		const assistance = structuredClone(def.templates[0]);
		assistance.role = 'assistance';
		assistance.sets.forEach((set) => { set.percentage = .5; });
		def.templates.push(assistance);
		const snapshot = start(def, [bench]);
		const results = completed(snapshot);
		results[0][0].actualWeight = 175;
		results[0][1].actualWeight = 110;
		results[1][0].actualWeight = 110;
		results[1][1].actualWeight = 80;
		expect(finishCycle(snapshot, results).proposals).toEqual(
			computeProgression(snapshot.workout.exercises, results, [bench], snapshot.templates),
		);
		expect(finishCycle(snapshot, results).proposals[0].proposedTopSetWeight).toBe(177.5);
	});
	it('requires programmed non-warmups, or all sets in warmup-only prescriptions', () => {
		const template = ordinary().templates[0];
		template.sets.unshift({ ...set(.5, 5), setType: 'warmup' });
		const results = template.sets.map((s) => ({ actualWeight: 1, actualReps: 0, actualSetType: s.setType, completed: s.setType !== 'warmup' }));
		expect(exerciseCompleted(template, results)).toBe(true);
		const warmupOnly: ExerciseTemplate = { ...template, sets: [template.sets[0]] };
		expect(exerciseCompleted(warmupOnly, results)).toBe(false);
		results[0].completed = true;
		expect(exerciseCompleted(warmupOnly, results)).toBe(true);
	});
});

describe('validation and history', () => {
	it.each([0, -1, Infinity, NaN])('rejects invalid explicit TM %s with an actionable error', (trainingMax) => {
		expect(() => start(definition(), [{ ...bench, trainingMax }, squat])).toThrow('training max');
	});
	it('defaults TM and its increment independently without using the normal increment', () => {
		const def = definition();
		def.cycle!.weeks = [def.cycle!.weeks[0]];
		const snapshot = start(def, [
			{ ...bench, trainingMax: undefined, increment: 99 },
			{ ...squat, trainingMaxIncrement: undefined, increment: 99 },
		]);
		const review = finishCycle(snapshot, completed(snapshot));
		expect(review.trainingMaxProposals).toMatchObject([
			{ current: 150, proposed: 155, increment: 5 },
			{ current: 300, proposed: 310, increment: 10 },
		]);
	});
	it('recalculates default TM from the latest top-set weight during the iteration', () => {
		const { trainingMax: _tm, trainingMaxIncrement: _increment, ...legacyBench } = bench;
		const { trainingMax: _squatTm, trainingMaxIncrement: _squatIncrement, ...legacySquat } = squat;
		const configs = [{ ...legacyBench, topSetWeight: 200 }, { ...legacySquat, topSetWeight: 300 }];
		const expected = [[130, 150, 170], [350, 400, 450], [375, 425, 475], [200, 250, 300]];
		let progress: CycleProgress | undefined;
		for (let week = 0; week < 4; week++) {
			const current = week === 0 ? configs : configs.map((config) => ({
				...config, topSetWeight: 500, trainingMaxIncrement: 99,
			}));
			const snapshot = start(definition(), current, progress);
			expect(snapshot.workout.exercises[0].sets.map((set) => set.weight)).toEqual(expected[week]);
			const review = finishCycle(snapshot, completed(snapshot));
			expect(review.trainingMaxProposals).toHaveLength(week === 3 ? 2 : 0);
			if (week === 3) {
				expect(review.trainingMaxProposals.map((proposal) => proposal.proposed)).toEqual([599, 599]);
			}
			progress = review.progress;
		}
		const next = start(definition(), configs.map((config) => ({ ...config, topSetWeight: 400 })), progress);
		expect(next.workout.exercises[0].sets[0].weight).toBe(260);
		expect(configs[0]).not.toHaveProperty('trainingMax');
		expect(configs[0]).not.toHaveProperty('trainingMaxIncrement');
	});
	it('offers the current shared default when keeping TM without altering the frozen proposal', () => {
		const def = definition();
		def.cycle!.weeks = [def.cycle!.weeks[0]];
		const snapshot = start(def, [bench, squat]);
		const review = finishCycle(snapshot, completed(snapshot), snapshot.progress, [
			{ ...bench, trainingMax: undefined, topSetWeight: 225 }, squat,
		]);
		expect(review.trainingMaxProposals[0]).toMatchObject({ frozen: 200, current: 225, proposed: 205 });
	});
	it.each([0, -1, Infinity, NaN])('rejects invalid default TM from top-set weight %s', (topSetWeight) => {
		expect(() => start(definition(), [{ ...bench, trainingMax: undefined, topSetWeight }, squat])).toThrow('training max');
	});
	it.each([-1, Infinity, NaN])('rejects invalid TM progression increment %s', (trainingMaxIncrement) => {
		expect(() => start(definition(), [{ ...bench, trainingMaxIncrement }, squat])).toThrow('separate training-max increment');
	});
	it('accepts zero TM increment and only requires an increment when progressing TM-based work', () => {
		const def = definition();
		def.cycle!.weeks = [def.cycle!.weeks[0]];
		const noBump = start(def, [{ ...bench, trainingMaxIncrement: 0 }, squat]);
		expect(finishCycle(noBump, completed(noBump)).trainingMaxProposals[0]).toMatchObject({ current: 200, proposed: 200 });
		def.cycle!.baseline = 'topSet';
		const topSet = start(def, [
			{ ...bench, trainingMaxIncrement: undefined }, { ...squat, trainingMaxIncrement: undefined },
		]);
		expect(finishCycle(topSet, completed(topSet)).trainingMaxProposals).toEqual([]);
	});
	it('does not require or bump TM for fixed/bodyweight or cross-reference-only assistance', () => {
		const def = definition();
		const assistance = { ...bench, id: 'assistance', name: 'Assistance', trainingMax: undefined, trainingMaxIncrement: undefined };
		const referenced = { ...assistance, id: 'reference', name: 'Reference' };
		for (const week of def.cycle!.weeks) {
			week.exposures[0].templates.push(
				{ id: 'assistance', liftId: 'assistance', name: 'Assistance', role: 'assistance',
					sets: [{ ...set(1, 10), weightBasis: { kind: 'fixed', weight: 0 } }] },
				{ id: 'reference', liftId: 'reference', name: 'Reference', role: 'assistance',
					sets: [{ ...set(.5, 10), weightBasis: { kind: 'crossReference', liftId: 'bench' } }] },
			);
		}
		let progress: CycleProgress | undefined;
		for (let week = 0; week < 4; week++) {
			const snapshot = start(def, [bench, squat, assistance, referenced], progress);
			const review = finishCycle(snapshot, completed(snapshot));
			expect(review.proposals).toEqual([]);
			expect(review.trainingMaxProposals.map((proposal) => proposal.liftId)).toEqual(week === 3 ? ['bench', 'squat'] : []);
			progress = review.progress;
		}
	});
	it('defaults TM for warmup calculations without proposing a TM bump', () => {
		const def = definition();
		def.cycle!.weeks = [def.cycle!.weeks[0]];
		def.cycle!.weeks[0].exposures[0].templates = [def.cycle!.weeks[0].exposures[0].templates[0]];
		def.cycle!.weeks[0].exposures[0].templates[0].sets = [{ ...set(.5, 5), setType: 'warmup' }];
		const snapshot = start(def, [{ ...bench, trainingMaxIncrement: undefined }]);
		expect(finishCycle(snapshot, completed(snapshot)).trainingMaxProposals).toEqual([]);
		const defaulted = start(def, [{ ...bench, trainingMax: undefined, trainingMaxIncrement: undefined }]);
		expect(defaulted.workout.exercises[0].sets[0].weight).toBe(80);
		expect(finishCycle(defaulted, completed(defaulted)).trainingMaxProposals).toEqual([]);
	});
	it('uses rounding/minimums for TM and retains exact fixed/bar weights', () => {
		const config = { ...bench, trainingMax: 101, minimumWeight: 45 };
		const configs = new Map([[config.id, config]]);
		expect(computeSetWeight(set(.65, 5), config, configs)).toBe(65);
		expect(computeSetWeight(set(.40, 5), config, configs)).toBe(45);
		expect(computeSetWeight({ ...set(1, 5), weightBasis: { kind: 'fixed', weight: 12.5 } }, config, configs)).toBe(12.5);
		expect(computeSetWeight({ ...set(1, 5), weightBasis: { kind: 'barWeight' } }, { ...config, barWeight: 35 }, configs)).toBe(35);
	});
	it('validates counts, reps, percentages, references, and invalid exercise identity', () => {
		const def = definition();
		def.cycle!.weeks = [];
		expect(() => validateCycle(def, [bench, squat])).toThrow('week');
		for (const value of [0, -1, .5, NaN]) {
			const bad = definition();
			bad.cycle!.weeks[0].exposures[0].templates[0].sets[0].minReps = value;
			expect(() => validateCycle(bad, [bench, squat])).toThrow('rep range');
		}
		const badReference = definition();
		badReference.cycle!.weeks[0].exposures[0].templates[0].sets[0].weightBasis = { kind: 'crossReference', liftId: 'missing' };
		expect(() => validateCycle(badReference, [bench, squat])).toThrow('missing');
		const cards = previewCycles([], [definition()], []);
		expect(cards[0].error).toContain('existing exercise');
		expect(cards[0].id).toBe('531');
	});
	it('keeps an empty legacy week editable without silently dropping it and rejects missing exercises', () => {
		const def = definition();
		def.cycle!.weeks[0].exposures = [];
		const normalized = normalizeCycle(def);
		expect(normalized.weeks).toHaveLength(4);
		expect(normalized.weeks[0].exposures).toHaveLength(1);
		expect(normalized.weeks[0].exposures[0].templates).toEqual([]);
		expect(() => validateCycle(def, [bench, squat])).toThrow('at least one exercise');
	});
	it('does not require legacy session names for the single weekly workout', () => {
		const def = definition();
		def.cycle!.weeks[0].exposures[0].name = '';
		expect(() => validateCycle(def, [bench, squat])).not.toThrow();
	});
	it('only compares matching exercise/iteration/week/exposure and planned structure', () => {
		const first = start();
		const exercise = first.workout.exercises[0];
		const result = completed(first)[0][0];
		const row = {
			...buildLogRow({ date: '2026-01-01', startTime: '2026-01-01T10:00', endTime: '2026-01-01T11:00', workoutId: first.workout.id },
				exercise.name, exercise.liftId, 1, 'work', exercise.sets[0], result),
			cycleStage: exercise.cycleStage,
		};
		expect(findPreviousWorkoutSets([row], first.workout.id, first)?.[0][0]).toEqual({ weight: 130, reps: 5 });
		const next = start(definition(), [bench, squat], finishCycle(first, completed(first)).progress);
		expect(findPreviousWorkoutSets([row], next.workout.id, next)?.[0][0]).toBeUndefined();
		const changed = { ...row, plannedTemplate: { ...row.plannedTemplate!, minReps: 99 } };
		expect(findPreviousWorkoutSets([changed], first.workout.id, first)?.[0][0]).toBeUndefined();
	});
});

describe('refreshing saved cycle sessions', () => {
	it('refreshes reloaded targets without resetting identity, stage, occurrence, or completed history', () => {
		const first = start();
		const history = structuredClone(first);
		const progress = finishCycle(first, completed(first)).progress;
		const second = createCycleSession(definition(), [bench, squat], progress, { occurrenceId: 'scheduled' }, ids);
		const saved: CycleSessionSnapshot = JSON.parse(JSON.stringify(second));
		const refreshed = refreshCycleSession(saved, [{ ...bench, trainingMax: 250 }, squat]);
		expect(refreshed.id).toBe(saved.id);
		expect(refreshed.occurrenceId).toBe('scheduled');
		expect(refreshed.progress.revision).toBe(saved.progress.revision);
		expect(refreshed.templates).toEqual(saved.templates);
		expect(refreshed.workout.exercises[0].cycleStage).toEqual(saved.workout.exercises[0].cycleStage);
		expect(refreshed.workout.exercises[0].sets.map((set) => set.weight)).toEqual([175, 200, 225]);
		expect(saved).toEqual(second);
		expect(first).toEqual(history);
		const review = finishCycle(refreshed, completed(refreshed), saved.progress);
		expect(review.progress.exercises[0].cursor).toBe(2);
	});

	it('refreshes untouched defaults but keeps actual results, custom weights, and session-added sets/exercises', () => {
		const saved = start();
		const execution = structuredClone(saved.workout);
		execution.exercises[0].sets.push({ ...execution.exercises[0].sets[2], weight: 42 });
		execution.exercises.push(structuredClone(execution.exercises[1]));
		const results: SetResult[][] = execution.exercises.map((exercise) => exercise.sets.map((set) => ({
			actualWeight: set.weight, actualReps: set.maxReps, actualSetType: set.setType, completed: false,
		})));
		results[0][0].completed = true;
		results[0][1].actualWeight = 123;
		results[0][2].actualReps = 7;
		const originalResults = structuredClone(results);
		const refreshed = refreshCycleSession(saved, [{ ...bench, trainingMax: 250 }, squat]);
		const workout = refreshExecutionWorkout(saved.workout, refreshed.workout, execution);
		const updatedResults = refreshDefaultResults(execution, workout, results);
		expect(workout.exercises[0].sets.map((set) => set.weight)).toEqual([165, 190, 215, 42]);
		expect(workout.exercises[2]).toEqual(execution.exercises[2]);
		expect(updatedResults[0].map((set) => set.actualWeight)).toEqual([130, 123, 215, 42]);
		expect(updatedResults[0][2].actualReps).toBe(7);
		expect(updatedResults[0][0].completed).toBe(true);
		expect(updatedResults[2]).toEqual(results[2]);
		expect(results).toEqual(originalResults);
		expect(refreshDefaultResults(workout, workout, updatedResults)).toEqual(updatedResults);
	});

	it('does not silently fall back to stale inputs when the library is missing or invalid', () => {
		const saved = start();
		expect(() => refreshCycleSession(saved, [bench])).toThrow('existing exercise');
		expect(() => refreshCycleSession(saved, [{ ...bench, trainingMax: 0 }, squat])).toThrow('training max');
		const def = definition();
		def.cycle!.weeks[0].exposures[0].templates[0].sets[0].weightBasis = { kind: 'crossReference', liftId: 'squat' };
		const crossReferenced = start(def);
		expect(() => refreshCycleSession(crossReferenced, [bench])).toThrow('cross-referenced');
		expect(saved.workout.exercises[0].sets[0].weight).toBe(130);
	});

	it('refreshes every library-based weight while keeping fixed prescriptions exact', () => {
		const def = definition();
		def.cycle!.weeks[0].exposures[0].templates[0].sets = [
			{ ...set(1, 5), weightBasis: { kind: 'topSet' } },
			{ ...set(1, 5), weightBasis: { kind: 'backoff' } },
			{ ...set(1, 5), weightBasis: { kind: 'relative', reference: 'topSet', offset: -10 } },
			set(1, 5),
			{ ...set(.5, 5), weightBasis: { kind: 'crossReference', liftId: 'squat' } },
			{ ...set(1, 5), weightBasis: { kind: 'barWeight' } },
			{ ...set(1, 5), weightBasis: { kind: 'fixed', weight: 12 } },
		];
		const saved = start(def);
		const refreshed = refreshCycleSession(saved, [
			{ ...bench, topSetWeight: 200, backoffWeight: 150, trainingMax: 250, barWeight: 35 },
			{ ...squat, topSetWeight: 300 },
		]);
		expect(refreshed.workout.exercises[0].sets.map((set) => set.weight)).toEqual([200, 150, 190, 250, 150, 35, 12]);
	});
});

describe('discarding an unfinished session', () => {
	it('releases first-stage iterations so edits apply, but keeps mid-iteration exercises frozen', () => {
		const first = start();
		const discarded = discardCycleSession(first);
		expect(discarded.revision).toBe(first.progress.revision + 1);
		expect(discarded.exercises).toEqual([]);
		const edited = definition();
		for (const template of edited.cycle!.weeks[0].exposures[0].templates) template.sets[0].percentage = .5;
		const restarted = start(edited, [bench, squat], discarded);
		expect(restarted.workout.exercises[0].sets[0].weight).toBe(100);
		expect(restarted.workout.exercises[0].cycleStage).toMatchObject({ week: 1, iteration: 1 });

		// Complete bench only; squat stays on its first stage.
		const results = completed(restarted);
		results[1] = results[1].map((value) => ({ ...value, completed: false }));
		const advanced = finishCycle(restarted, results).progress;
		const second = start(definition(), [bench, squat], advanced);
		const released = discardCycleSession(second);
		expect(released.exercises.map((item) => [item.exerciseId, item.cursor])).toEqual([['bench', 1]]);
		const again = start(edited, [bench, squat], released);
		expect(again.workout.exercises.map((exercise) => exercise.cycleStage?.week)).toEqual([2, 1]);
		expect(again.workout.exercises[1].sets[0].weight).toBe(150);
	});

	describe('recovering incompatible cycle drafts', () => {
		it('chooses a compatible saved session over stale local content, then its newest edit version', () => {
			const stale = { ...start(), draftVersion: 99 };
			const current = { ...start(definition(), [bench, squat], stale.progress), draftVersion: 1 };
			const edited = { ...current, draftVersion: 2 };
			expect(selectCycleDraft([stale, current, edited], current.progress)).toEqual({ draft: edited, conflict: false });
		});

		it('requires explicit recovery for stale revisions or ambiguous current sessions and ignores completed drafts', () => {
			const stale = start();
			expect(selectCycleDraft([stale], { ...stale.progress, revision: 3 })).toEqual({ conflict: true });
			const competing = { ...stale, id: 'another-session' };
			expect(selectCycleDraft([stale, competing], stale.progress)).toEqual({ conflict: true });
			expect(selectCycleDraft([stale], { ...stale.progress, lastSessionId: stale.id })).toEqual({ conflict: false });
		});

		it('replaces drafts at current mixed stages, invalidates every abandoned revision, and leaves history untouched', () => {
			const first = start();
			const results = completed(first);
			results[1][0].completed = false;
			const current = finishCycle(first, results).progress;
			const before = structuredClone(current);
			const stale = structuredClone(first);
			stale.id = 'uncommitted-session';
			stale.progress.revision = 8;
			const replacement = replaceCycleSession(
				definition(), [{ ...bench, trainingMax: 250 }, squat], current, [first, stale],
				{ occurrenceId: 'new-appointment' }, ids,
			);
			expect(replacement.id).not.toBe(first.id);
			expect(replacement.progress.revision).toBe(9);
			expect(replacement.occurrenceId).toBe('new-appointment');
			expect(replacement.workout.exercises.map((exercise) => exercise.cycleStage?.week)).toEqual([2, 1]);
			expect(replacement.workout.exercises.map((exercise) => exercise.cycleStage?.iteration)).toEqual([1, 1]);
			expect(replacement.workout.exercises[0].sets[0].weight).toBe(175);
			expect(() => finishCycle(stale, results, replacement.progress)).toThrow('current cycle progress');
			expect(current).toEqual(before);
			expect(first.progress.exercises[0].cursor).toBe(0);
		});

		it('validates replacement inputs before any saved state can be discarded', () => {
			const stale = start();
			const before = structuredClone(stale);
			expect(() => replaceCycleSession(definition(), [], stale.progress, [stale])).toThrow('existing exercise');
			expect(() => replaceCycleSession({ ...definition(), id: 'other' }, [bench, squat], undefined, [stale]))
				.toThrow('different workout');
			expect(stale).toEqual(before);
		});
	});

	describe('resetting an unfinished cycle', () => {
		it('replaces mixed frozen stages with current first-week prescriptions without advancing iterations', () => {
			const first = start();
			const results = completed(first);
			results[1][0].completed = false;
			const advanced = finishCycle(first, results).progress;
			const active = start(definition(), [bench, squat], advanced);
			const edited = definition();
			edited.cycle!.weeks[0].exposures[0].templates[0].sets[0].percentage = .5;
			const reset = resetCycleSession(active, edited, [{ ...bench, trainingMax: 250 }, squat], {}, ids);
			expect(reset.id).not.toBe(active.id);
			expect(reset.progress.revision).toBe(active.progress.revision + 1);
			expect(reset.progress.exercises.map((item) => [item.cursor, item.iteration, item.complete]))
				.toEqual([[0, 1, false], [0, 1, false]]);
			expect(reset.workout.exercises.map((exercise) => exercise.cycleStage?.week)).toEqual([1, 1]);
			expect(reset.workout.exercises[0].sets[0].weight).toBe(125);
			expect(reset.progress.exercises[0].completedResults).toBeUndefined();
			expect(() => finishCycle(active, completed(active), reset.progress)).toThrow('current cycle progress');
			expect(active.workout.exercises[0].cycleStage?.week).toBe(2);
		});

		it('keeps the current iteration number and calendar occurrence when restarting a later iteration', () => {
			const active = start();
			active.progress.exercises[0].iteration = 3;
			active.occurrenceId = 'scheduled';
			const reset = resetCycleSession(active, definition(), [bench, squat], {}, ids);
			expect(reset.occurrenceId).toBe('scheduled');
			expect(reset.workout.exercises[0].cycleStage).toMatchObject({ week: 1, iteration: 3 });
			expect(reset.workout.exercises[1].cycleStage).toMatchObject({ week: 1, iteration: 1 });
		});

		it('leaves the active draft intact when the edited first week cannot be resolved', () => {
			const active = start();
			const broken = definition();
			broken.cycle!.weeks[0].exposures[0].templates[0].sets = [];
			expect(() => resetCycleSession(active, broken, [bench, squat])).toThrow();
			expect(active.progress.exercises[0].complete).toBe(false);
		});
	});

	it('keeps iteration numbering when releasing a later iteration', () => {
		const snapshot = start();
		snapshot.progress.exercises = snapshot.progress.exercises.map((item) => ({ ...item, iteration: 3 }));
		const released = discardCycleSession(snapshot);
		expect(released.exercises.every((item) => item.complete && item.iteration === 2)).toBe(true);
		expect(start(definition(), [bench, squat], released).workout.exercises[0].cycleStage?.iteration).toBe(3);
	});
});
