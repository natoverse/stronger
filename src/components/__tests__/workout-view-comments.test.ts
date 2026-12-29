import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../../model/settings.js';
import type { Workout } from '../../model/types.js';
import { WorkoutView } from '../WorkoutView.js';

describe('workout set comments', () => {
	it('shows only notes and planned AMRAP tags, not generated prescription details', () => {
		const workout: Workout = {
			id: 'a',
			name: 'Workout A',
			favorite: false,
			exercises: [{
				liftId: 'squat',
				name: 'Squat',
				role: 'primary',
				sets: [
					{
						setType: 'work',
						weight: 150,
						minReps: 3,
						maxReps: 5,
						amrap: false,
						prescription: {
							setType: 'work',
							percentage: 0.75,
							weightBasis: { kind: 'topSet' },
							minReps: 3,
							maxReps: 5,
							amrap: false,
						},
					},
					{
						setType: 'work',
						weight: 170,
						minReps: 3,
						maxReps: 5,
						amrap: true,
						comment: 'Pause each rep',
						prescription: {
							setType: 'work',
							percentage: 0.85,
							weightBasis: { kind: 'trainingMax' },
							minReps: 3,
							maxReps: 5,
							amrap: true,
						},
					},
				],
			}],
		};

		const markup = renderToStaticMarkup(createElement(WorkoutView, {
			workout,
			startTime: '2026-10-13T22:00:00.000Z',
			appSettings: { ...DEFAULT_APP_SETTINGS, showRestTimer: false, keepScreenOn: false },
			configs: [],
			onBack: () => {},
			onFinish: () => {},
			cycleWeeks: [{ week: 1, name: 'Week 1' }],
			onSelectCycleWeek: () => {},
			hasDraftAdditions: false,
		}));

		expect(markup).not.toContain('75% topSet');
		expect(markup).not.toContain('85% Training max (TM)');
		expect(markup).not.toContain('3–5 reps');
		expect(markup).toContain('AMRAP · Pause each rep');
		expect(markup).not.toContain('class="set-comment">75%');
		expect(markup).not.toContain('Cycle week');
	});

	it('shows the chosen cycle week and other weeks without session counters', () => {
		const markup = renderToStaticMarkup(createElement(WorkoutView, {
			workout: {
				id: 'cycle', name: 'Cycle', favorite: false, exercises: [{
					liftId: 'squat', name: 'Squat', role: 'primary', sets: [],
					cycleStage: {
						exerciseId: 'squat', iterationId: 'iteration', iteration: 1,
						week: 2, weekCount: 2, weekName: 'Deload',
						exposure: 1, exposureCount: 1, exposureName: 'Workout',
					},
				}],
			},
			startTime: '2026-10-13T22:00:00.000Z',
			appSettings: DEFAULT_APP_SETTINGS,
			configs: [],
			onBack: () => {},
			onFinish: () => {},
			cycleWeeks: [{ week: 1, name: 'Week 1' }, { week: 2, name: 'Deload' }],
			selectedCycleWeek: 2,
			onSelectCycleWeek: () => {},
			hasDraftAdditions: false,
		}));
		expect(markup).toContain('Cycle week');
		expect(markup).toContain('<option value="1">Week 1</option>');
		expect(markup).toContain('<option value="2" selected="">Week 2 — Deload</option>');
		expect(markup).toContain('Week 2/2 — Deload');
		expect(markup).not.toContain('Session 1/1');
	});
});
