import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildTodaysPlan, WorkoutSelect } from '../WorkoutSelect.js';
import type { Workout, WorkoutScheduleEntry } from '../../model/index.js';
import { defaultWorkoutLibrary } from '../../data/sample-workouts.js';

const workout: Workout = { id: 'A', name: 'Squat Day', exercises: [], favorite: false };

const schedule: WorkoutScheduleEntry[] = [
	{ date: '2026-01-02', workoutId: 'A' },
	{ date: '2026-01-02', workoutId: 'rest' },
	{ date: '2026-01-02', workoutId: 'cardio:run', label: 'Riverside loop' },
	{ date: '2026-01-02', workoutId: 'blocker', label: 'Dentist' },
	{ date: '2026-01-03', workoutId: 'A' },
];

describe('buildTodaysPlan', () => {
	it('orders blockers, cardio, strength, then rest', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workoutSchedule: schedule,
			workouts: [workout],
			cardioActivities: [{ id: 'run', name: 'Run' }],
		});
		expect(plan.map((i) => i.kind)).toEqual(['blocker', 'cardio', 'strength', 'rest']);
		expect(plan.map((i) => (i.kind === 'strength' ? i.workout.name : i.name)))
			.toEqual(['Dentist', 'Riverside loop', 'Squat Day', 'Rest']);
	});

	it('sorts each plan group by the rendered name rather than ID or schedule order', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workouts: [
				{ ...workout, id: 'a', name: 'Zulu workout' },
				{ ...workout, id: 'z', name: 'Alpha workout' },
			],
			cardioActivities: [{ id: 'a', name: 'Alpha activity' }, { id: 'z', name: 'Zulu activity' }],
			workoutSchedule: [
				{ date: '2026-01-02', workoutId: 'a' },
				{ date: '2026-01-02', workoutId: 'z' },
				{ date: '2026-01-02', workoutId: 'cardio:a', label: 'Zulu route' },
				{ date: '2026-01-02', workoutId: 'cardio:z', label: 'Alpha route' },
			],
		});
		expect(plan.map((item) => item.kind === 'strength' ? item.workout.name : item.name))
			.toEqual(['Alpha route', 'Zulu route', 'Alpha workout', 'Zulu workout']);
	});

	it('falls back to the cardio activity name and skips unknown workouts', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workoutSchedule: [
				{ date: '2026-01-02', workoutId: 'cardio:run' },
				{ date: '2026-01-02', workoutId: 'missing' },
			],
			workouts: [workout],
			cardioActivities: [{ id: 'run', name: 'Run' }],
		});
		expect(plan).toEqual([{ kind: 'cardio', workoutId: 'cardio:run', name: 'Run' }]);
	});

	it('marks strength workouts logged today as done', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workoutSchedule: [{ date: '2026-01-02', workoutId: 'A' }],
			workouts: [workout],
			logRows: [{ date: '2026-01-02', workoutId: 'A' } as never],
		});
		expect(plan[0]).toMatchObject({ kind: 'strength', done: true });
	});

	it('includes a completed strength session when no matching schedule entry remains', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workoutSchedule: [],
			workouts: [workout],
			logRows: [{ date: '2026-01-02', workoutId: 'A', startTime: '09:00' } as never],
		});
		expect(plan).toMatchObject([{ kind: 'strength', workoutId: 'A', done: true }]);
	});

	it('does not duplicate a completed strength session that still matches the schedule', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workoutSchedule: [{ date: '2026-01-02', workoutId: 'A', occurrenceId: 'first' }],
			workouts: [workout],
			logRows: [{ date: '2026-01-02', workoutId: 'A', startTime: '09:00', occurrenceId: 'first' } as never],
		});
		expect(plan).toHaveLength(1);
		expect(plan[0]).toMatchObject({ kind: 'strength', workoutId: 'A', done: true, occurrenceId: 'first' });
	});

	it('treats a same-day session logged without occurrence identity as completing the scheduled cycle occurrence', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workoutSchedule: [
				{ date: '2026-01-02', workoutId: 'A', cycleId: 'A', strongerId: 'first' },
				{ date: '2026-01-02', workoutId: 'A', cycleId: 'A', strongerId: 'second' },
			],
			workouts: [workout],
			logRows: [{ date: '2026-01-02', workoutId: 'A', startTime: '09:00' } as never],
		});
		expect(plan).toHaveLength(2);
		expect(plan[0]).toMatchObject({ kind: 'strength', done: true, occurrenceId: 'first' });
		expect(plan[1]).toMatchObject({ kind: 'strength', done: false, occurrenceId: 'second' });
	});

	it('does not claim a session bound to a different occurrence', () => {
		const plan = buildTodaysPlan({
			date: '2026-01-02',
			workoutSchedule: [{ date: '2026-01-02', workoutId: 'A', occurrenceId: 'first' }],
			workouts: [workout],
			logRows: [{ date: '2026-01-02', workoutId: 'A', startTime: '09:00', occurrenceId: 'other' } as never],
		});
		expect(plan).toHaveLength(2);
		expect(plan.map((item) => item.kind === 'strength' && item.done)).toEqual([false, true]);
	});

	it('marks a completed library workout done even without a scheduled occurrence', () => {
		const now = new Date();
		const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
		const markup = renderToStaticMarkup(createElement(WorkoutSelect, {
			workouts: [{ ...workout, favorite: true }],
			logRows: [{ date, workoutId: 'A', startTime: '09:00' } as never],
			onSelect: () => undefined,
			onViewSession: () => undefined,
		}));
		expect(markup).toContain('workout-card-done');
	});
});

describe('WorkoutSelect today plan rendering', () => {
	it('sorts favorite cards by displayed names rather than generated IDs', () => {
		const workouts: Workout[] = [
			{ ...workout, id: 'generated-a', name: 'Zulu', favorite: true },
			{ ...workout, id: 'generated-z', name: 'Alpha', favorite: true },
		];
		const markup = renderToStaticMarkup(createElement(WorkoutSelect, {
			workouts, onSelect: () => undefined,
		}));
		expect(markup.indexOf('>Alpha</span>')).toBeLessThan(markup.indexOf('>Zulu</span>'));
		expect(workouts.map((w) => w.name)).toEqual(['Zulu', 'Alpha']);
	});

	it.each([{ workouts: [] }, { workouts: [workout] }])('offers a collapsed defaults library with or without user workouts', ({ workouts }) => {
		const markup = renderToStaticMarkup(createElement(WorkoutSelect, {
			workouts, defaultPrograms: defaultWorkoutLibrary,
			onCopyDefaultProgram: () => {}, onSelect: () => {},
		}));
		expect(markup).toContain('<details class="default-program-library">');
		expect(markup).not.toContain('<details class="default-program-library" open');
		expect(markup).toContain('Default program library');
		expect(markup).toContain('Copy 5/3/1 — Squat to my library');
		expect(markup).toContain('Copy 5/3/1 — Bench Press to my library');
		expect(markup).toContain('Copy 5/3/1 — Deadlift to my library');
		expect(markup).toContain('Copy 5/3/1 — Overhead Press to my library');
		expect(markup).toContain('90% of its one-rep max');
	});

	it('renders cardio, rest and blocker items without buttons', () => {
		const today = new Date();
		const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
		const markup = renderToStaticMarkup(createElement(WorkoutSelect, {
			workouts: [workout],
			workoutSchedule: [
				{ date, workoutId: 'cardio:run', label: 'Riverside loop' },
				{ date, workoutId: 'rest' },
				{ date, workoutId: 'blocker', label: 'Dentist' },
			],
			cardioActivities: [{ id: 'run', name: 'Run' }],
			onSelect: () => undefined,
		}));
		expect(markup).toContain('plan-info-card-cardio');
		expect(markup).toContain('Riverside loop');
		expect(markup).toContain('plan-info-card-rest');
		expect(markup).toContain('plan-info-card-blocker');
		expect(markup).not.toMatch(/cardio-section|New Activity/);
		expect(markup).toContain('Dentist');
		expect(markup.indexOf('plan-info-card-blocker')).toBeLessThan(markup.indexOf('plan-info-card-cardio'));
		expect(markup.indexOf('plan-info-card-cardio')).toBeLessThan(markup.indexOf('plan-info-card-rest'));
	});
});
