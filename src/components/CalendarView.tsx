import { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { Workout, WorkoutScheduleEntry, SetType, CardioActivity, DayFlags, DayFlagEntry } from '../model/index.js';
import { REST_ID, BLOCKER_ID } from '../model/index.js';
import type { ParsedLogRow } from '../model/index.js';
import type { CalendarSyncResult } from '../google/index.js';
import { prepareCalendarAuthorization } from '../google/index.js';
import { CalendarPlus, X, ChevronRight, ChevronLeft, ChevronDown, Dumbbell, Save, Check, CalendarCog, HeartPulse, House, Palmtree, Plane, Users, Ban, RefreshCw, Loader, CheckCircle, AlertCircle, Moon, Pencil } from 'lucide-react';
import { CalendarPush } from './CalendarPush.js';
import { CalendarSync } from './CalendarSync.js';
import type { ClearOptions, ClearResult } from './CalendarClear.js';
import { addDateDays, DATE_WINDOW_INCREMENT_DAYS, initialFutureDayCount } from '../firebase/load-plan.js';
import type { DateWindow } from '../firebase/store.js';
import type { WorkoutDefinition } from '../data/sample-workouts.js';
import { createScheduleOpportunity, formatCycleStage, pairScheduledSessions, scheduleOccurrenceId } from '../model/schedule.js';
import { getActivityDate, type StravaActivity } from '../model/strava.js';

interface CalendarViewProps {
	workouts: Workout[];
	workoutDefinitions?: ReadonlyArray<{ id: string; name: string }>;
	definitions?: WorkoutDefinition[];
	cardioActivities: CardioActivity[];
	workoutSchedule: WorkoutScheduleEntry[];
	dayFlags: DayFlagEntry[];
	logRows: ParsedLogRow[];
	garminActivities?: StravaActivity[];
	onAssign: (date: string, workoutId: string, occurrenceId?: string) => void;
	onRemove: (date: string, workoutId: string, occurrenceId?: string) => void;
	onUpdateLabel: (date: string, workoutId: string, label: string, occurrenceId?: string) => void;
	onOpenWorkout: (workoutId: string, occurrenceId?: string) => void;
	onUpdateLogRows: (
		sessionDate: string,
		sessionWorkoutId: string,
		sessionStartTime: string,
		updatedRows: ParsedLogRow[],
	) => Promise<void>;
	onDeleteSession: (
		sessionDate: string,
		sessionWorkoutId: string,
		sessionStartTime: string,
	) => Promise<void>;
	onBulkSchedule: (entries: WorkoutScheduleEntry[]) => void;
	onUpdateFlags: (date: string, key: keyof DayFlags) => void;
	onSyncCalendar: (calendarId: string) => Promise<CalendarSyncResult>;
	calendarSyncId?: string | null;
	onClearSchedule: (options: ClearOptions) => Promise<ClearResult>;
	onLoadDateRange?: (window: DateWindow) => Promise<void>;
	mutationError?: string | null;
}

export type CalendarPanel = 'plan' | 'sync' | 'monthly';

export function toggleCalendarPanel(current: CalendarPanel | null, selected: CalendarPanel): CalendarPanel | null {
	return current === selected ? null : selected;
}

const CARDIO_TYPE_ALIASES: Record<string, string> = {
	bike: 'bike',
	biking: 'bike',
	ride: 'bike',
	cycling: 'bike',
	roadbiking: 'bike',
	indoorcycling: 'bike',
	gravelcycling: 'bike',
	mtb: 'mtb',
	mountainbiking: 'mtb',
	run: 'run',
	running: 'run',
	trailrun: 'trail-run',
	trailrunning: 'trail-run',
	hike: 'hike',
	hiking: 'hike',
	ruck: 'ruck',
	rucking: 'ruck',
	boulder: 'boulder',
	bouldering: 'boulder',
	climb: 'climb',
	climbing: 'climb',
	rockclimbing: 'climb',
	indoorclimbing: 'climb',
	kayak: 'kayak',
	kayaking: 'kayak',
	pickleball: 'pickleball',
	sup: 'sup',
	standuppaddleboarding: 'sup',
	swim: 'swim',
	swimming: 'swim',
	yoga: 'yoga',
};

function canonicalCardioType(value: string): string {
	const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, '');
	return CARDIO_TYPE_ALIASES[normalized] ?? normalized;
}

export function matchesGarminCardioActivity(
	date: string,
	workoutId: string,
	cardioActivities: CardioActivity[],
	garminActivities: StravaActivity[],
): boolean {
	if (!workoutId.startsWith('cardio:')) return false;
	const cardioId = workoutId.slice('cardio:'.length);
	const definition = cardioActivities.find((activity) => activity.id === cardioId);
	const expectedTypes = new Set([
		canonicalCardioType(cardioId),
		...(definition ? [canonicalCardioType(definition.name)] : []),
	]);
	return garminActivities.some((activity) =>
		getActivityDate(activity) === date && expectedTypes.has(canonicalCardioType(activity.activityType)));
}

export function prioritizeCompletedWorkouts(
	orderedWorkoutIds: string[],
	completedWorkoutIds: Set<string>,
	limit = 3,
): string[] {
	if (orderedWorkoutIds.length <= limit) return orderedWorkoutIds;
	const selected = [
		...orderedWorkoutIds.filter((workoutId) => completedWorkoutIds.has(workoutId)),
		...orderedWorkoutIds.filter((workoutId) => !completedWorkoutIds.has(workoutId)),
	].slice(0, limit);
	const selectedSet = new Set(selected);
	return orderedWorkoutIds.filter((workoutId) => selectedSet.has(workoutId));
}

/** Format a YYYY-MM-DD string for display. */
export function formatDate(dateStr: string): { weekday: string; display: string } {
	const [y, m, d] = dateStr.split('-').map(Number);
	const date = new Date(y, m - 1, d);
	const weekday = date.toLocaleDateString('en-US', { weekday: 'short' });
	const display = date.toLocaleDateString('en-US', {
		month: 'short',
		day: 'numeric',
	});
	return { weekday, display };
}

/** Check if a date string falls on a weekend (Saturday or Sunday). */
function isWeekend(dateStr: string): boolean {
	const [y, m, d] = dateStr.split('-').map(Number);
	const day = new Date(y, m - 1, d).getDay();
	return day === 0 || day === 6;
}

/** Get today's YYYY-MM-DD string. */
function todayStr(): string {
	const now = new Date();
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Check if a date string is today. */
function isToday(dateStr: string): boolean {
	return dateStr === todayStr();
}

/** Generate an array of YYYY-MM-DD strings starting from today for `count` days. */
function generateFutureDays(count: number): string[] {
	const days: string[] = [];
	const now = new Date();
	for (let i = 0; i < count; i++) {
		const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
		days.push(
			`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
		);
	}
	return days;
}

/** Generate an array of YYYY-MM-DD strings going backward from a reference date. */
export function generatePastDays(beforeDate: string, count: number): string[] {
	const [y, m, d] = beforeDate.split('-').map(Number);
	const days: string[] = [];
	for (let i = 1; i <= count; i++) {
		const dt = new Date(y, m - 1, d - i);
		days.push(
			`${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`,
		);
	}
	return days;
}

/** Key for grouping log rows into sessions. */
interface SessionKey {
	date: string;
	workoutId: string;
	startTime: string;
	occurrenceId?: string;
}

/** A grouped workout session for a single (date, workoutId, startTime). */
export interface LogSession {
	key: SessionKey;
	workoutName: string;
	rows: ParsedLogRow[];
}

/**
 * Group parsed log rows by (date, workoutId, startTime) to produce sessions.
 * Returns a map of date → LogSession[].
 */
export function groupLogByDate(logRows: ParsedLogRow[], workoutNames?: Map<string, string>): Map<string, LogSession[]> {
	const sessionMap = new Map<string, LogSession>();
	for (const row of logRows) {
		const key = JSON.stringify([row.date, row.workoutId, row.startTime, row.occurrenceId]);
		let session = sessionMap.get(key);
		if (!session) {
			session = {
				key: {
					date: row.date, workoutId: row.workoutId, startTime: row.startTime,
					...(row.occurrenceId ? { occurrenceId: row.occurrenceId } : {}),
				},
				workoutName: workoutNames?.get(row.workoutId) ?? row.workoutId,
				rows: [],
			};
			sessionMap.set(key, session);
		}
		session.rows.push(row);
	}

	// Group sessions by date
	const dateMap = new Map<string, LogSession[]>();
	for (const session of sessionMap.values()) {
		const existing = dateMap.get(session.key.date) ?? [];
		existing.push(session);
		dateMap.set(session.key.date, existing);
	}
	return dateMap;
}

/**
 * Merge schedule entries and log sessions for a list of dates.
 * Returns per-date info: scheduled workouts and completed sessions.
 */
export interface DayInfo {
	date: string;
	scheduled: string[]; // workoutIds from schedule
	sessions: LogSession[]; // completed workout sessions from log
	flags?: DayFlags; // day-level flags
	labels?: Record<string, string>; // workoutId -> custom label, for this date
}

export function buildDayInfos(
	dates: string[],
	scheduleMap: Map<string, string[]>,
	logByDate: Map<string, LogSession[]>,
	flagsMap?: Map<string, DayFlags>,
	labelsMap?: Map<string, Record<string, string>>,
): DayInfo[] {
	return dates.map((date) => ({
		date,
		scheduled: scheduleMap.get(date) ?? [],
		sessions: logByDate.get(date) ?? [],
		flags: flagsMap?.get(date),
		labels: labelsMap?.get(date),
	}));
}

/** Ensure a selected calendar date, every intervening day, and the rest of its month are available. */
export function includeCalendarDate(dates: string[], date: string): string[] {
	const [selectedYear, selectedMonth] = date.split('-').map(Number);
	const monthEnd = new Date(Date.UTC(selectedYear, selectedMonth, 0)).toISOString().slice(0, 10);
	if (dates.includes(date) && dates.includes(monthEnd)) return dates;
	if (dates.length === 0) dates = [date];

	const sorted = [...dates, date, monthEnd].sort();
	const [startYear, startMonth, startDay] = sorted[0].split('-').map(Number);
	const [endYear, endMonth, endDay] = sorted[sorted.length - 1].split('-').map(Number);
	const start = Date.UTC(startYear, startMonth - 1, startDay);
	const end = Date.UTC(endYear, endMonth - 1, endDay);
	const result: string[] = [];

	for (let timestamp = start; timestamp <= end; timestamp += 24 * 60 * 60 * 1000) {
		result.push(new Date(timestamp).toISOString().slice(0, 10));
	}
	return result;
}

export interface MonthGrid {
	year: number;
	month: number;
	label: string;
	dates: (string | null)[];
}

/** Build a Sunday-first calendar grid for a month offset from the provided date. */
export function buildMonthGrid(from: Date, offset: number): MonthGrid {
	const first = new Date(from.getFullYear(), from.getMonth() + offset, 1);
	const year = first.getFullYear();
	const month = first.getMonth();
	const daysInMonth = new Date(year, month + 1, 0).getDate();
	const dates: (string | null)[] = Array(first.getDay()).fill(null);

	for (let day = 1; day <= daysInMonth; day++) {
		dates.push(`${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
	}
	while (dates.length % 7 !== 0) dates.push(null);

	return {
		year,
		month,
		label: first.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
		dates,
	};
}

interface WorkoutTypeFilterProps {
	types: { id: string; name: string }[];
	selected: Set<string>;
	onChange: (selected: Set<string>) => void;
}

function WorkoutTypeFilter({ types, selected, onChange }: WorkoutTypeFilterProps) {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!open) return;
		const handleClick = (event: MouseEvent) => {
			if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
		};
		document.addEventListener('mousedown', handleClick);
		return () => document.removeEventListener('mousedown', handleClick);
	}, [open]);

	const allSelected = selected.size === types.length;
	const label = selected.size === 0
		? 'No workouts'
		: allSelected
			? 'All workouts'
			: `${selected.size} workout${selected.size === 1 ? '' : 's'}`;

	return (
		<div className="activity-type-filter" ref={ref}>
			<button
				className="activity-type-filter-btn"
				onClick={() => setOpen((value) => !value)}
				aria-haspopup="listbox"
				aria-expanded={open}
			>
				<span>{label}</span>
				<ChevronDown size={14} />
			</button>
			{open && (
				<div className="activity-type-filter-menu" role="listbox">
					<div className="activity-type-filter-actions">
						<button onClick={() => onChange(new Set(types.map((type) => type.id)))} disabled={allSelected}>All</button>
						<button onClick={() => onChange(new Set())} disabled={selected.size === 0}>None</button>
					</div>
					{types.map((type) => (
						<label key={type.id} className="activity-type-filter-option">
							<input
								type="checkbox"
								checked={selected.has(type.id)}
								onChange={() => {
									const next = new Set(selected);
									if (next.has(type.id)) next.delete(type.id);
									else next.add(type.id);
									onChange(next);
								}}
							/>
							<span>{type.name}</span>
						</label>
					))}
				</div>
			)}
		</div>
	);
}

const SET_TYPES: SetType[] = ['warmup', 'work', 'backoff', 'joker'];
const LOCATION_FLAG_KEYS = ['home', 'elsewhere', 'travel'] as const;
type LocationFlag = typeof LOCATION_FLAG_KEYS[number];
const LOCATION_ICONS: Record<LocationFlag, typeof House> = {
	home: House,
	elsewhere: Palmtree,
	travel: Plane,
};

function MonthLocationIcon({ location }: { location: LocationFlag }) {
	const Icon = LOCATION_ICONS[location];
	return (
		<Icon
			className={`calendar-month-location calendar-month-location-${location}`}
			size={10}
			role="img"
			aria-label={location}
		/>
	);
}

export function scheduledWorkoutRank(workoutId: string): number {
	if (workoutId === BLOCKER_ID) return -1;
	if (workoutId.startsWith('cardio:')) return 0;
	if (workoutId === REST_ID) return 2;
	return 1;
}

export function orderScheduledWorkouts(workoutIds: string[], displayName: (workoutId: string) => string): string[] {
	return workoutIds.slice().sort((a, b) =>
		scheduledWorkoutRank(a) - scheduledWorkoutRank(b) || displayName(a).localeCompare(displayName(b)));
}

export function getDayLocation(flags?: DayFlags): LocationFlag {
	let location: LocationFlag = 'home';
	for (const key of LOCATION_FLAG_KEYS) {
		if (flags?.[key]) location = key;
	}
	return location;
}

const DAY_FLAG_OPTIONS: [keyof DayFlags, string, typeof House][] = [
	['home', 'Home', House],
	['elsewhere', 'Elsewhere', Palmtree],
	['travel', 'Travel', Plane],
	['visitors', 'Visitors', Users],
];

/** Detail/edit view for a single past workout session. */
export function SessionDetail({
	session,
	workoutNames,
	onSave,
	onClose,
}: {
	session: LogSession;
	workoutNames: Map<string, string>;
	onSave: (updatedRows: ParsedLogRow[]) => Promise<void>;
	onClose: () => void;
}) {
	const [editRows, setEditRows] = useState<ParsedLogRow[]>(() =>
		session.rows.map((r) => ({ ...r })),
	);
	const [saving, setSaving] = useState(false);
	const [dirty, setDirty] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);

	const { display } = formatDate(session.key.date);
	const name = workoutNames.get(session.key.workoutId) ?? session.workoutName;

	const updateRow = useCallback((index: number, patch: Partial<ParsedLogRow>) => {
		setEditRows((prev) => {
			const next = [...prev];
			next[index] = { ...next[index], ...patch };
			return next;
		});
		setDirty(true);
	}, []);

	const handleSave = useCallback(async () => {
		setSaving(true);
		setSaveError(null);
		try {
			await onSave(editRows);
			setDirty(false);
		} catch (error) {
			setSaveError(error instanceof Error ? error.message : String(error));
		} finally {
			setSaving(false);
		}
	}, [editRows, onSave]);

	// Group rows by exercise
	const exerciseOrder: string[] = [];
	const exerciseMap = new Map<string, number[]>();
	for (let i = 0; i < editRows.length; i++) {
		const exerciseKey = editRows[i].cycleStage?.exerciseId ?? editRows[i].exerciseName;
		if (!exerciseMap.has(exerciseKey)) {
			exerciseOrder.push(exerciseKey);
			exerciseMap.set(exerciseKey, []);
		}
		exerciseMap.get(exerciseKey)!.push(i);
	}

	return (
		<div className="session-detail">
			<div className="session-detail-header">
				<button className="session-detail-back" onClick={onClose}>
					<ChevronLeft size={20} />
				</button>
				<div className="session-detail-title">
					<span className="session-detail-name">{name}</span>
					<span className="session-detail-date">{display}</span>
				</div>
				<button
					className={`session-detail-save${dirty ? ' session-detail-save-active' : ''}`}
					onClick={handleSave}
					disabled={!dirty || saving}
				>
					{saving ? <Check size={18} /> : <Save size={18} />}
				</button>
			</div>
			{saveError && <p className="auth-error">{saveError}</p>}

			<div className="session-detail-exercises">
				{exerciseOrder.map((exerciseKey) => {
					const indices = exerciseMap.get(exerciseKey)!;
					const first = editRows[indices[0]];
					return (
						<div key={exerciseKey} className="session-detail-exercise">
							<div className="session-detail-exercise-name">{first.exerciseName}</div>
							{first.cycleStage && (
								<p>{formatCycleStage(first.cycleStage)}</p>
							)}
							<div className="session-detail-sets">
								<div className="session-detail-set-header">
									<span className="session-detail-set-num">#</span>
									<span className="session-detail-set-type">Type</span>
									<span className="session-detail-set-weight">Weight</span>
									<span className="session-detail-set-reps">Reps</span>
									<span className="session-detail-set-done">✓</span>
								</div>
								{indices.map((idx) => {
									const row = editRows[idx];
									const template = row.plannedTemplate;
									const plannedReps = template
										? template.amrap ? `${template.minReps}+`
											: template.minReps === template.maxReps ? `${template.minReps}`
												: `${template.minReps}–${template.maxReps}`
										: `${row.plannedReps}`;
									return (
										<div key={idx}>
										<div className={`session-detail-set-row session-detail-set-${row.setType}`}>
											<span className="session-detail-set-num">{row.setNumber}</span>
											<select
												className="session-detail-set-type-input"
												value={row.setType}
												onChange={(e) => updateRow(idx, { setType: e.target.value as SetType })}
											>
												{SET_TYPES.map((t) => (
													<option key={t} value={t}>{t}</option>
												))}
											</select>
											<input
												className="session-detail-set-weight-input"
												type="number"
												inputMode="decimal"
												value={row.actualWeight}
												onChange={(e) => updateRow(idx, { actualWeight: Number(e.target.value) || 0 })}
											/>
											<input
												className="session-detail-set-reps-input"
												type="number"
												inputMode="numeric"
												value={row.actualReps}
												onChange={(e) => updateRow(idx, { actualReps: Number(e.target.value) || 0 })}
											/>
											<button
												className={`session-detail-set-check${row.completed ? ' session-detail-set-checked' : ''}`}
												onClick={() => updateRow(idx, { completed: !row.completed })}
											>
												{row.completed ? <Check size={14} /> : ''}
											</button>
										</div>
										<small>Planned: {row.plannedWeight} × {plannedReps}
											{template?.weightBasis.kind === 'trainingMax'
												? ` (${Math.round(template.percentage * 10000) / 100}% TM)` : ''}
										</small>
										</div>
									);
								})}
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function CalendarView({
	workouts,
	workoutDefinitions = [],
	definitions,
	cardioActivities,
	workoutSchedule,
	dayFlags,
	logRows,
	garminActivities = [],
	onAssign,
	onRemove,
	onUpdateLabel,
	onOpenWorkout,
	onUpdateLogRows,
	onDeleteSession,
	onBulkSchedule,
	onUpdateFlags,
	onSyncCalendar,
	calendarSyncId = null,
	onClearSchedule,
	onLoadDateRange,
	mutationError,
}: CalendarViewProps) {
	const [addingForDate, setAddingForDate] = useState<string | null>(null);
	const [activePanel, setActivePanel] = useState<CalendarPanel | null>('monthly');
	const [pastDays, setPastDays] = useState<string[]>([]);
	const [activeSession, setActiveSession] = useState<LogSession | null>(null);
	const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
	const [sessionMutationError, setSessionMutationError] = useState<string | null>(null);
	const [editingLabel, setEditingLabel] = useState<{ date: string; workoutId: string; occurrenceId?: string } | null>(null);
	const [labelDraft, setLabelDraft] = useState('');
	const [visibleMonthOffsets, setVisibleMonthOffsets] = useState([0, 1, 2]);
	const [monthDayScrollTarget, setMonthDayScrollTarget] = useState<{ date: string } | null>(null);
	const [loadingDateWindow, setLoadingDateWindow] = useState(false);
	const [dateWindowError, setDateWindowError] = useState<string | null>(null);
	const dayCardRefs = useRef(new Map<string, HTMLDivElement>());
	const assignedDateRef = useRef<string | null>(null);

	useLayoutEffect(() => {
		if (!addingForDate && assignedDateRef.current) {
			dayCardRefs.current.get(assignedDateRef.current)?.querySelector('.calendar-day-header')
				?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
			assignedDateRef.current = null;
		}
	}, [addingForDate]);

	useEffect(() => {
		void prepareCalendarAuthorization().catch(() => undefined);
	}, []);

	const [futureDayCount, setFutureDayCount] = useState(() => initialFutureDayCount());
	const futureDays = useMemo(() => generateFutureDays(futureDayCount), [futureDayCount]);

	// Build a map of date → workoutIds for fast lookup
	const scheduleMap = useMemo(() => {
		const map = new Map<string, string[]>();
		for (const entry of workoutSchedule) {
			if (!entry.workoutId) continue;
			const existing = map.get(entry.date) ?? [];
			existing.push(entry.workoutId);
			map.set(entry.date, existing);
		}
		return map;
	}, [workoutSchedule]);

	const scheduleEntriesByDate = useMemo(() => {
		const map = new Map<string, WorkoutScheduleEntry[]>();
		for (const entry of workoutSchedule) {
			if (!entry.workoutId) continue;
			const entries = map.get(entry.date) ?? [];
			entries.push(entry);
			map.set(entry.date, entries);
		}
		return map;
	}, [workoutSchedule]);

	// Build a map of date → (workoutId → custom label) for fast lookup
	const labelsMap = useMemo(() => {
		const map = new Map<string, Record<string, string>>();
		for (const entry of workoutSchedule) {
			if (!entry.workoutId || !entry.label) continue;
			const existing = map.get(entry.date) ?? {};
			existing[entry.workoutId] = entry.label;
			map.set(entry.date, existing);
		}
		return map;
	}, [workoutSchedule]);

	// Build a map of date → DayFlags from the flags tab
	const flagsMap = useMemo(() => {
		const map = new Map<string, DayFlags>();
		for (const entry of dayFlags) {
			map.set(entry.date, entry.flags);
		}
		return map;
	}, [dayFlags]);

	// Build a map of workoutId → workout name for display
	const workoutNames = useMemo(() => {
		const map = new Map<string, string>();
		for (const definition of definitions ?? workoutDefinitions) {
			map.set(definition.id, definition.name);
		}
		for (const w of workouts) {
			map.set(w.id, w.name);
		}
		for (const c of cardioActivities) {
			map.set(`cardio:${c.id}`, c.name);
		}
		map.set(REST_ID, 'Rest');
		map.set(BLOCKER_ID, 'Blocker');
		return map;
	}, [workouts, workoutDefinitions, definitions, cardioActivities]);
	const displayWorkoutName = useCallback(
		(workoutId: string) =>
			workoutNames.get(workoutId) ?? (workoutId.startsWith('cardio:') ? workoutId.slice('cardio:'.length) : workoutId),
		[workoutNames],
	);
	const sortedWorkouts = useMemo(() => [...workouts].sort((a, b) => a.name.localeCompare(b.name)), [workouts]);
	const sortedCardioActivities = useMemo(() => [...cardioActivities].sort((a, b) => a.name.localeCompare(b.name)), [cardioActivities]);

	const scheduledTypes = useMemo(() => {
		const seen = new Set<string>();
		const types: { id: string; name: string }[] = [];
		for (const workoutId of [
			...workoutSchedule.map((entry) => entry.workoutId),
			...logRows.map((row) => row.workoutId),
		]) {
			if (!workoutId || seen.has(workoutId)) continue;
			seen.add(workoutId);
			types.push({ id: workoutId, name: displayWorkoutName(workoutId) });
		}
		return types.sort((a, b) => a.name.localeCompare(b.name));
	}, [workoutSchedule, logRows, displayWorkoutName]);
	const [selectedWorkoutTypes, setSelectedWorkoutTypes] = useState<Set<string>>(
		() => new Set(scheduledTypes.map((type) => type.id)),
	);
	const previousScheduledTypes = useRef(new Set(scheduledTypes.map((type) => type.id)));

	useEffect(() => {
		const current = new Set(scheduledTypes.map((type) => type.id));
		setSelectedWorkoutTypes((selected) => {
			const previous = previousScheduledTypes.current;
			const hadAllSelected = previous.size === selected.size && [...previous].every((id) => selected.has(id));
			return hadAllSelected
				? current
				: new Set([...selected].filter((id) => current.has(id)));
		});
		previousScheduledTypes.current = current;
	}, [scheduledTypes]);

	const months = useMemo(() => {
		const now = new Date();
		return visibleMonthOffsets.map((offset) => ({ ...buildMonthGrid(now, offset), offset }));
	}, [visibleMonthOffsets]);

	// Build log sessions grouped by date, using workout names for display
	const logByDate = useMemo(() => groupLogByDate(logRows, workoutNames), [logRows, workoutNames]);
	const allSessions = useMemo(() => [...logByDate.values()].flat(), [logByDate]);
	const workoutById = useMemo(() => new Map(workouts.map((workout) => [workout.id, workout])), [workouts]);

	const handleStartEditLabel = useCallback((date: string, workoutId: string, currentLabel: string, occurrenceId?: string) => {
		setEditingLabel({ date, workoutId, occurrenceId });
		setLabelDraft(currentLabel);
	}, []);

	const handleSaveLabel = useCallback(() => {
		if (editingLabel) {
			onUpdateLabel(editingLabel.date, editingLabel.workoutId, labelDraft, editingLabel.occurrenceId);
		}
		setEditingLabel(null);
		setLabelDraft('');
	}, [editingLabel, labelDraft, onUpdateLabel]);

	const handleCancelEditLabel = useCallback(() => {
		setEditingLabel(null);
		setLabelDraft('');
	}, []);

	const handleAssign = useCallback(
		(workoutId: string) => {
			if (addingForDate) {
				const entry = createScheduleOpportunity(addingForDate, workoutId);
				assignedDateRef.current = addingForDate;
				onAssign(addingForDate, workoutId, scheduleOccurrenceId(entry));
				setAddingForDate(null);
			}
		},
		[addingForDate, onAssign],
	);

	// Load the preceding month above the currently visible schedule cards.
	const handleLoadPreviousDays = useCallback(async () => {
		if (loadingDateWindow) return;
		setLoadingDateWindow(true);
		try {
			const oldest = pastDays[pastDays.length - 1] ?? todayStr();
			const previous = generatePastDays(oldest, DATE_WINDOW_INCREMENT_DAYS);
			await onLoadDateRange?.({ startDate: previous[previous.length - 1], endDate: oldest });
			setDateWindowError(null);
			setPastDays((prev) => [...prev, ...previous]);
		} catch {
			setDateWindowError('Could not load more calendar days. Try again.');
		} finally {
			setLoadingDateWindow(false);
		}
	}, [loadingDateWindow, onLoadDateRange, pastDays]);

	// Load through the appended month's end, even when it exceeds 30 days.
	const handleLoadMoreFuture = useCallback(async () => {
		if (loadingDateWindow) return;
		setLoadingDateWindow(true);
		try {
			const nextOffset = Math.max(...visibleMonthOffsets) + 1;
			const monthDates = buildMonthGrid(new Date(), nextOffset).dates.filter((date): date is string => date !== null);
			const days = includeCalendarDate(generateFutureDays(futureDayCount + DATE_WINDOW_INCREMENT_DAYS), monthDates[monthDates.length - 1]);
			await onLoadDateRange?.({ startDate: addDateDays(futureDays[futureDays.length - 1], 1), endDate: addDateDays(days[days.length - 1], 1) });
			setDateWindowError(null);
			setFutureDayCount(days.length);
			setVisibleMonthOffsets((offsets) => [...offsets, nextOffset]);
		} catch {
			setDateWindowError('Could not load more calendar days. Try again.');
		} finally {
			setLoadingDateWindow(false);
		}
	}, [loadingDateWindow, onLoadDateRange, futureDayCount, futureDays, visibleMonthOffsets]);

	// Build day infos for both past and future
	const allDays = useMemo(() => {
		let combined = [...pastDays.slice().reverse(), ...futureDays];
		if (monthDayScrollTarget) {
			combined = includeCalendarDate(combined, monthDayScrollTarget.date);
		}
		return buildDayInfos(combined, scheduleMap, logByDate, flagsMap, labelsMap);
	}, [pastDays, futureDays, monthDayScrollTarget, scheduleMap, logByDate, flagsMap, labelsMap]);

	const handleSelectMonthDay = useCallback(async (date: string) => {
		if (loadingDateWindow) return;
		setLoadingDateWindow(true);
		try {
			const dates = includeCalendarDate(allDays.map((day) => day.date), date);
			await onLoadDateRange?.({ startDate: dates[0], endDate: addDateDays(dates[dates.length - 1], 1) });
			setDateWindowError(null);
			const today = todayStr();
			setPastDays(dates.filter((day) => day < today).reverse());
			setFutureDayCount(dates.filter((day) => day >= today).length);
			setMonthDayScrollTarget({ date });
		} catch {
			setDateWindowError('Could not load more calendar days. Try again.');
		} finally {
			setLoadingDateWindow(false);
		}
	}, [allDays, loadingDateWindow, onLoadDateRange]);

	useEffect(() => {
		if (!monthDayScrollTarget) return;
		const timeout = setTimeout(() => {
			dayCardRefs.current.get(monthDayScrollTarget.date)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
		}, 0);
		return () => clearTimeout(timeout);
	}, [monthDayScrollTarget]);

	const handleOpenSession = useCallback((session: LogSession) => {
		setActiveSession(session);
	}, []);

	const handleCloseSession = useCallback(() => {
		setActiveSession(null);
	}, []);

	const handleSaveSession = useCallback(
		async (updatedRows: ParsedLogRow[]) => {
			if (!activeSession) return;
			await onUpdateLogRows(
				activeSession.key.date,
				activeSession.key.workoutId,
				activeSession.key.startTime,
				updatedRows,
			);
			// Update the active session with saved data
			setActiveSession((prev) =>
				prev ? { ...prev, rows: updatedRows } : null,
			);
		},
		[activeSession, onUpdateLogRows],
	);

	const sessionKeyStr = useCallback((session: LogSession) =>
		`${session.key.date}|${session.key.workoutId}|${session.key.startTime}`,
	[]);

	const handleDeleteSession = useCallback(
		async (session: LogSession) => {
			setSessionMutationError(null);
			try {
				await onDeleteSession(session.key.date, session.key.workoutId, session.key.startTime);
				setConfirmDeleteKey(null);
			} catch (error) {
				setSessionMutationError(error instanceof Error ? error.message : String(error));
			}
		},
		[onDeleteSession],
	);

	// If a session detail is open, show it instead of the calendar
	if (activeSession) {
		return (
			<SessionDetail
				session={activeSession}
				workoutNames={workoutNames}
				onSave={handleSaveSession}
				onClose={handleCloseSession}
			/>
		);
	}

	return (
		<div className="calendar-view">
			{sessionMutationError && <p className="auth-error">{sessionMutationError}</p>}
			<div className={`calendar-fixed-section${activePanel === 'plan' ? ' calendar-fixed-section-plan' : ''}`}>
				<div className="calendar-toolbar">
					<button
						className={`calendar-toolbar-btn${activePanel === 'monthly' ? ' calendar-toolbar-btn-active' : ''}`}
						onClick={() => setActivePanel((current) => toggleCalendarPanel(current, 'monthly'))}
						aria-pressed={activePanel === 'monthly'}
					>
						Monthly
					</button>
					<button
						className={`calendar-toolbar-btn${activePanel === 'plan' ? ' calendar-toolbar-btn-active' : ''}`}
						onClick={() => setActivePanel((current) => toggleCalendarPanel(current, 'plan'))}
					>
						<CalendarCog size={16} /> Plan
					</button>
					<button
						className={`calendar-toolbar-btn${activePanel === 'sync' ? ' calendar-toolbar-btn-active' : ''}`}
						onClick={() => setActivePanel((current) => toggleCalendarPanel(current, 'sync'))}
					>
						<RefreshCw size={16} /> Sync
					</button>
				</div>
				{activePanel === 'plan' && (
					<CalendarPush
						workouts={workouts}
						definitions={definitions}
						cardioActivities={cardioActivities}
						onUpdateSchedule={onBulkSchedule}
						onClear={onClearSchedule}
					/>
				)}
				{activePanel === 'sync' && (
					<CalendarSync
						onSync={onSyncCalendar}
						configuredCalendarId={calendarSyncId}
					/>
				)}
				{activePanel === 'monthly' && (
					<section className="calendar-month-section" aria-label="Monthly schedule">
				<div className="calendar-month-controls">
					<span className="calendar-month-controls-label">Monthly schedule</span>
					<div className="calendar-month-filter-controls">
						{scheduledTypes.length > 0 && (
							<WorkoutTypeFilter
								types={scheduledTypes}
								selected={selectedWorkoutTypes}
								onChange={setSelectedWorkoutTypes}
							/>
						)}
					</div>
				</div>
				<div className="calendar-months">
					{months.map((month) => (
						<div className="calendar-month" key={`${month.year}-${month.month}`}>
							<div className="calendar-month-header">
								<h3 className="calendar-month-title">{month.label}</h3>
								{month.offset > 0 && (
									<button
										className="calendar-month-close"
										onClick={() => {
											setVisibleMonthOffsets((offsets) => offsets.filter((offset) => offset !== month.offset));
										}}
										aria-label={`Remove ${month.label}`}
									>
										<X size={15} />
									</button>
								)}
							</div>
							<div className="calendar-month-grid">
								{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((day) => (
									<span className="calendar-month-weekday" key={day}>{day}</span>
								))}
								{month.dates.map((date, index) => {
									const completedWorkoutIds = date
										? (logByDate.get(date) ?? []).map((session) => session.key.workoutId)
										: [];
									const dayLabels = date ? labelsMap.get(date) : undefined;
									const scheduled = date ? orderScheduledWorkouts(
										[...new Set([...(scheduleMap.get(date) ?? []), ...completedWorkoutIds])]
											.filter((workoutId) => selectedWorkoutTypes.has(workoutId)),
										(workoutId) => dayLabels?.[workoutId] || displayWorkoutName(workoutId),
									) : [];
									const completed = new Set(completedWorkoutIds);
									if (date) {
										for (const workoutId of scheduleMap.get(date) ?? []) {
											if (matchesGarminCardioActivity(date, workoutId, cardioActivities, garminActivities)) {
												completed.add(workoutId);
											}
										}
									}
									const displayed = prioritizeCompletedWorkouts(scheduled, completed);
									const flags = date ? flagsMap.get(date) : undefined;
									const location = date ? getDayLocation(flags) : null;
									return date ? (
										<button
											type="button"
											className={`calendar-month-day${isToday(date) ? ' calendar-month-day-today' : ''}`}
											key={date}
											onClick={() => void handleSelectMonthDay(date)}
											disabled={loadingDateWindow}
											aria-label={`${date}${displayed.length > 0 ? `: ${displayed.map(displayWorkoutName).join(', ')}` : ''}`}
										>
											<div className="calendar-month-day-heading">
												<div className="calendar-month-day-icons">
													{location && <MonthLocationIcon location={location} />}
													{flags?.visitors && (
														<Users
															className="calendar-month-visitors"
															size={10}
															role="img"
															aria-label="visitors"
														/>
													)}
												</div>
												<span className="calendar-month-day-number">{Number(date.slice(-2))}</span>
											</div>
											<div className="calendar-month-tags">
												{displayed.map((workoutId, tagIndex) => {
													const displayName = dayLabels?.[workoutId] || displayWorkoutName(workoutId);
													return (
														<span
															className={`calendar-month-tag calendar-month-tag-${
																workoutId === BLOCKER_ID
																	? 'blocker'
																	: workoutId === REST_ID
																		? 'rest'
																		: workoutId.startsWith('cardio:')
																			? 'cardio'
																			: 'strength'
															}${completed.has(workoutId) ? ' calendar-month-tag-completed' : ''}`}
															key={`${workoutId}-${tagIndex}`}
															title={displayName}
															aria-label={displayName}
														>
															{displayName}
														</span>
													);
												})}
											</div>
										</button>
									) : <div className="calendar-month-day calendar-month-day-empty" key={`empty-${index}`} />;
								})}
							</div>
						</div>
					))}
				</div>
				<div className="calendar-load-more">
					<button
						className="calendar-load-more-btn"
						onClick={handleLoadMoreFuture}
						disabled={loadingDateWindow}
					>
						Show next month
					</button>
				</div>
					</section>
				)}
			</div>

			<div className="calendar-days-scroll">
				{dateWindowError && <p className="auth-error" role="alert">{dateWindowError}</p>}
				{mutationError && <p className="auth-error" role="alert">{mutationError}</p>}
				<div className="calendar-load-more">
					<button
						className="calendar-load-more-btn"
						onClick={handleLoadPreviousDays}
						disabled={loadingDateWindow}
					>
						Load previous days
					</button>
				</div>

				<div className="calendar-days">
				{allDays.map((dayInfo) => {
					const { weekday, display } = formatDate(dayInfo.date);
					const today = isToday(dayInfo.date);
					const weekend = isWeekend(dayInfo.date);
					const isPast = dayInfo.date < todayStr();
					const entries = scheduleEntriesByDate.get(dayInfo.date) ?? [];
					const sessionByEntry = pairScheduledSessions(entries, allSessions);
					const scheduledWorkouts = [...entries].sort((a, b) =>
						scheduledWorkoutRank(a.workoutId) - scheduledWorkoutRank(b.workoutId)
						|| (a.label || displayWorkoutName(a.workoutId)).localeCompare(b.label || displayWorkoutName(b.workoutId)));
					const pairedSessions = new Set(sessionByEntry.values());
					const unscheduledSessions = dayInfo.sessions.filter((session) => !pairedSessions.has(session));

					return (
						<div
							key={dayInfo.date}
							ref={(element) => {
								if (element) dayCardRefs.current.set(dayInfo.date, element);
								else dayCardRefs.current.delete(dayInfo.date);
							}}
							data-calendar-date={dayInfo.date}
							className={`calendar-day${today ? ' calendar-day-today' : ''}${weekend ? ' calendar-day-weekend' : ''}`}
						>
							<div className="calendar-day-header">
								<div className="calendar-day-date">
									<span className="calendar-weekday">{weekday}</span>
									<span className={`calendar-display-date${today ? ' calendar-display-date-today' : ''}`}>{display}</span>
								</div>
								<div className="calendar-day-actions">
									{DAY_FLAG_OPTIONS.map(([key, , Icon]) => {
										const currentFlags: DayFlags = dayInfo.flags ?? { home: false, elsewhere: false, travel: false, visitors: false, alcohol: false, blocked: false };
										const isLocation = LOCATION_FLAG_KEYS.includes(key as LocationFlag);
										const active = isLocation ? getDayLocation(currentFlags) === key : currentFlags[key];
										return (
											<button
												key={key}
												className={`calendar-flag-toggle calendar-flag-${key}${active ? ' calendar-flag-active' : ''}`}
												onClick={() => onUpdateFlags(dayInfo.date, key)}
												aria-label={`Toggle ${key}`}
											>
												<Icon size={18} />
											</button>
										);
									})}
									{!isPast && (
										<button
											className="calendar-add-btn"
											onClick={() => setAddingForDate(dayInfo.date)}
											aria-label={`Add workout to ${display}`}
										>
											<CalendarPlus size={18} />
										</button>
									)}
								</div>
							</div>

							{/* Scheduled workouts */}
							{scheduledWorkouts.length > 0 && (
								<div className="calendar-workouts">
									{scheduledWorkouts.map((entry, idx) => {
										const wid = entry.workoutId;
										const occurrenceId = scheduleOccurrenceId(entry);
										const isCardio = wid.startsWith('cardio:');
										const isRest = wid === REST_ID;
										const isBlocker = wid === BLOCKER_ID;
										const session = sessionByEntry.get(entry);
										const hasLog = !!session;
										const hasGarminActivity = isCardio && matchesGarminCardioActivity(
											dayInfo.date,
											wid,
											cardioActivities,
											garminActivities,
										);
										const workout = workoutById.get(wid);
										const deleteKey = session ? sessionKeyStr(session) : null;
										const isConfirming = deleteKey !== null && confirmDeleteKey === deleteKey;
										const Icon = isRest ? Moon : isBlocker ? Ban : isCardio ? HeartPulse : Dumbbell;
										const workoutName = displayWorkoutName(wid);
										const customLabel = entry.label;
										const displayName = customLabel || workoutName;
										const isEditingThisLabel = !isRest
											&& editingLabel?.date === dayInfo.date
											&& editingLabel.workoutId === wid
											&& editingLabel.occurrenceId === occurrenceId;

										if (isEditingThisLabel) {
											return (
												<div key={`sched-${wid}-${idx}`} className="calendar-workout-item calendar-workout-item-editing">
													<Icon size={14} />
													<input
														type="text"
														className="calendar-label-input"
														value={labelDraft}
														placeholder={workoutName}
														autoFocus
														onChange={(e) => setLabelDraft(e.target.value)}
														onKeyDown={(e) => {
															if (e.key === 'Enter') handleSaveLabel();
															if (e.key === 'Escape') handleCancelEditLabel();
														}}
													/>
													<button
														className="calendar-label-save-btn"
														onClick={handleSaveLabel}
														aria-label={`Save label for ${workoutName}`}
													>
														<Check size={14} />
													</button>
													<button
														className="calendar-remove-btn"
														onClick={handleCancelEditLabel}
														aria-label="Cancel editing label"
													>
														<X size={14} />
													</button>
												</div>
											);
										}

										if (isRest) {
											return (
												<div key={`sched-${wid}-${idx}`} className="calendar-workout-item">
													<span className="calendar-workout-link calendar-workout-link-rest">
														<Icon size={14} />
														<span className="calendar-workout-name">
															{displayName}
														</span>
													</span>
													<button
														className="calendar-remove-btn"
														onClick={() => onRemove(dayInfo.date, wid)}
														aria-label={`Remove ${workoutName}`}
													>
														<X size={14} />
													</button>
												</div>
											);
										}

										if (isBlocker) {
											return (
												<div key={`sched-${wid}-${idx}`} className="calendar-workout-item">
													<span className="calendar-workout-link calendar-workout-link-blocker">
														<Icon size={14} />
														<span className="calendar-workout-name">
															{displayName}
														</span>
													</span>
													<button
														className="calendar-label-edit-btn"
														onClick={() => handleStartEditLabel(dayInfo.date, wid, customLabel ?? '')}
														aria-label={`Edit label for ${workoutName}`}
													>
														<Pencil size={14} />
													</button>
													<button
														className="calendar-remove-btn"
														onClick={() => onRemove(dayInfo.date, wid)}
														aria-label={`Remove ${workoutName}`}
													>
														<X size={14} />
													</button>
												</div>
											);
										}

										if (isCardio) {
											return (
												<div key={`sched-${wid}-${idx}`} className="calendar-workout-item">
													{hasGarminActivity && <span className="calendar-completed-bar" />}
													<span className="calendar-workout-link calendar-workout-link-cardio">
														<Icon size={14} />
														<span className="calendar-workout-name">
															{displayName}
														</span>
													</span>
													<button
														className="calendar-label-edit-btn"
														onClick={() => handleStartEditLabel(dayInfo.date, wid, customLabel ?? '')}
														aria-label={`Edit label for ${workoutName}`}
													>
														<Pencil size={14} />
													</button>
													{!hasGarminActivity && (
														<button
															className="calendar-remove-btn"
															onClick={() => onRemove(dayInfo.date, wid)}
															aria-label={`Remove ${workoutName}`}
														>
															<X size={14} />
														</button>
													)}
												</div>
											);
										}

										return (
											<div key={`sched-${wid}-${idx}`} className="calendar-workout-item">
												{hasLog && <span className="calendar-completed-bar" />}
												{hasLog && session ? (
													<button
														className="calendar-workout-link"
														onClick={() => handleOpenSession(session)}
													>
														<Icon size={14} />
														<span className="calendar-workout-name">
															{displayName}
														</span>
														<ChevronRight size={14} />
													</button>
												) : (
													<button
														className="calendar-workout-link calendar-workout-link-strength"
														onClick={() => onOpenWorkout(wid, occurrenceId)}
														disabled={!workout || !!workout.error}
													>
														<Icon size={14} />
														<span className="calendar-workout-name">
															{displayName}
															{workout?.error && <small className="auth-error" role="alert">
																<br />{workout.error} Check the workout and shared exercise settings before starting.
															</small>}
														</span>
														<ChevronRight size={14} />
													</button>
												)}
												<button
													className="calendar-label-edit-btn"
													onClick={() => handleStartEditLabel(dayInfo.date, wid, customLabel ?? '', occurrenceId)}
													aria-label={`Edit label for ${workoutName}`}
												>
													<Pencil size={14} />
												</button>
												{hasLog && session && !isConfirming && (
													<button
														className="calendar-delete-btn"
														onClick={() => setConfirmDeleteKey(deleteKey)}
														aria-label={`Delete session ${workoutName}`}
													>
														<X size={14} />
													</button>
												)}
												{isConfirming && session && (
													<button
														className="calendar-delete-confirm-btn"
														onClick={() => handleDeleteSession(session)}
													>
														Delete
													</button>
												)}
												{!hasLog && (
													<button
														className="calendar-remove-btn"
														onClick={() => onRemove(dayInfo.date, wid, occurrenceId)}
														aria-label={`Remove ${workoutName}`}
													>
														<X size={14} />
													</button>
												)}
											</div>
										);
									})}
								</div>
							)}

							{/* Logged sessions not already shown via schedule */}
							{unscheduledSessions.length > 0 && (
								<div className="calendar-workouts">
									{unscheduledSessions
										.map((session, idx) => {
											const name = workoutNames.get(session.key.workoutId) ?? session.workoutName;
											const deleteKey = sessionKeyStr(session);
											const isConfirming = confirmDeleteKey === deleteKey;
											return (
												<div key={`log-${session.key.workoutId}-${idx}`} className="calendar-workout-item">
													<span className="calendar-completed-bar" />
													<button
														className="calendar-workout-link"
														onClick={() => handleOpenSession(session)}
													>
														<Dumbbell size={14} />
														<span className="calendar-workout-name">{name}</span>
														<ChevronRight size={14} />
													</button>
													{!isConfirming && (
														<button
															className="calendar-delete-btn"
															onClick={() => setConfirmDeleteKey(deleteKey)}
															aria-label={`Delete session ${name}`}
														>
															<X size={14} />
														</button>
													)}
													{isConfirming && (
														<button
															className="calendar-delete-confirm-btn"
															onClick={() => handleDeleteSession(session)}
														>
															Delete
														</button>
													)}
												</div>
											);
										})}
								</div>
							)}

							{/* Workout picker overlay for this day */}
							{addingForDate === dayInfo.date && (
								<div className="calendar-picker">
									<div className="calendar-picker-header">
										<span>Assign workout</span>
										<button
											className="calendar-picker-close"
											onClick={() => setAddingForDate(null)}
										>
											<X size={16} />
										</button>
									</div>
									<div className="calendar-picker-list">
										<button
											className="calendar-picker-item calendar-picker-item-blocker"
											onClick={() => handleAssign(BLOCKER_ID)}
										>
											<Ban size={14} />
											Blocker
										</button>
										<button
											className="calendar-picker-item calendar-picker-item-rest"
											onClick={() => handleAssign(REST_ID)}
										>
											<Moon size={14} />
											Rest
										</button>
										{workouts.length > 0 && (
											<div className="calendar-picker-divider">Strength</div>
										)}
										{sortedWorkouts.map((w) => (
											<button
												key={w.id}
												className="calendar-picker-item calendar-picker-item-strength"
												onClick={() => handleAssign(w.id)}
											>
												<Dumbbell size={14} />
												{w.name}
											</button>
										))}
										{cardioActivities.length > 0 && (
											<>
												<div className="calendar-picker-divider">Cardio</div>
												{sortedCardioActivities.map((c) => (
													<button
														key={c.id}
														className="calendar-picker-item calendar-picker-item-cardio"
														onClick={() => handleAssign(`cardio:${c.id}`)}
													>
														<HeartPulse size={14} />
														{c.name}
													</button>
												))}
											</>
										)}
									</div>
								</div>
							)}
						</div>
					);
				})}
				</div>

				{/* Load more future days */}
				<div className="calendar-load-more">
					<button
						className="calendar-load-more-btn"
						onClick={handleLoadMoreFuture}
						disabled={loadingDateWindow}
					>
						Load more days
					</button>
				</div>
			</div>
		</div>
	);
}
