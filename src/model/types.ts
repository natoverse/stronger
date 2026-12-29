/**
 * Exercise data model types.
 *
 * Three-layer model:
 *   1. LiftConfig      – per-lift settings stored in Firestore
 *   2. SetTemplate /    – the ordered list of sets for an exercise, each with a set type,
 *      ExerciseTemplate   percentage, weight basis, rep range, and optional comment
 *   3. ComputedSet /    – a concrete workout instance with calculated weights
 *      ComputedExercise
 */

// ---------------------------------------------------------------------------
// Layer 1 – Lift configuration
// ---------------------------------------------------------------------------

/**
 * Per-lift configuration that controls how weights are calculated and
 * progressed. Persisted in the user's Firestore exercises collection.
 */
/** Equipment type for an exercise. */
export type GearType = 'barbell' | 'dumbbell' | 'band' | 'bodyweight' | 'other';

export interface LiftConfig {
	/** Stable identifier for cross-referencing between lifts. */
	id: string;
	/** Human-readable name (e.g. "Bench Press"). */
	name: string;
	/** The reference weight for "top set" / work sets (lbs). */
	topSetWeight: number;
	/** The reference weight for backoff sets, tracked independently (lbs). */
	backoffWeight: number;
	/** Weight added on successful progression (e.g. 2.5 or 5 lbs). */
	increment: number;
	/** Optional shared training max; defaults to topSetWeight when omitted. */
	trainingMax?: number;
	/** Cycle-boundary increase; defaults to 10 for squat/deadlift, 5 for bench/press, otherwise 1. */
	trainingMaxIncrement?: number;
	/** Starting minimum — no set will be programmed below this weight (lbs). */
	minimumWeight: number;
	/** All calculated weights are rounded to the nearest multiple of this value. */
	roundingFactor: number;
	/** Warmup weights are rounded to the nearest multiple of this value. */
	warmupRoundingFactor: number;
	/** Minimum allowable weight for the exercise (e.g. empty bar = 45 lbs). */
	barWeight: number;
	/** Equipment type used for this exercise. */
	gear: GearType;

}

// ---------------------------------------------------------------------------
// Layer 2 – Exercise / set templates
// ---------------------------------------------------------------------------

/** Categorises a set within a workout. */
export type SetType = 'warmup' | 'work' | 'backoff' | 'joker';

/**
 * Determines which reference weight the set's percentage is applied to.
 *
 * - `topSet`        → this lift's own top-set weight
 * - `backoff`       → this lift's own backoff weight
 * - `crossReference` → another lift's top-set weight (e.g. secondary press
 *                      derives from primary press)
 * - `fixed`         → an absolute weight, not percentage-based (e.g. empty
 *                      bar warmup at 45 lbs)
 * - `barWeight`     → the lift's configured bar weight (minimum allowable
 *                      weight for the equipment)
 * - `relative`      → a fixed offset (plus or minus) applied to this lift's
 *                      own top-set or backoff weight (e.g. backoff minus
 *                      20 lbs). The set's percentage is ignored.
 */
export type WeightBasis =
	| { kind: 'topSet' }
	| { kind: 'trainingMax' }
	| { kind: 'backoff' }
	| { kind: 'crossReference'; liftId: string }
	| { kind: 'fixed'; weight: number }
	| { kind: 'barWeight' }
	| { kind: 'relative'; reference: 'topSet' | 'backoff'; offset: number };

/** A single set within an exercise template. */
export interface SetTemplate {
	/** warmup / work / backoff */
	setType: SetType;
	/**
	 * Fraction of the reference weight (0 – 1).
	 * Ignored when weightBasis is `fixed`.
	 */
	percentage: number;
	/** Which reference weight the percentage applies to. */
	weightBasis: WeightBasis;
	/** Minimum reps for this set. */
	minReps: number;
	/** Maximum reps for this set. Equal to minReps for fixed-rep sets. */
	maxReps: number;
	/** If true the lifter should perform as many reps as possible beyond minReps. */
	amrap: boolean;
	/** Optional note (e.g. progression rule) shown in the app. */
	comment?: string;
}

/** Role of an exercise within a workout (e.g. primary lift vs. accessory). */
export type ExerciseRole = 'primary' | 'secondary' | 'assistance';

/**
 * The ordered list of sets for a single exercise in a workout.
 * Combined with a LiftConfig it fully determines every set weight.
 */
export interface ExerciseTemplate {
	/** Stable identity across a cycle's week/exposure variations. */
	id?: string;
	/** References a LiftConfig.id — the lift whose config governs this exercise. */
	liftId: string;
	/** Display name (e.g. "Bench Press"). */
	name: string;
	/** Role within the workout. */
	role: ExerciseRole;
	/** Ordered set list. */
	sets: SetTemplate[];
}

// ---------------------------------------------------------------------------
// Layer 3 – Computed weekly instance
// ---------------------------------------------------------------------------

/** A concrete set with a calculated weight, ready for display or logging. */
export interface ComputedSet {
	setType: SetType;
	/** Calculated weight after percentage × reference → round → clamp. */
	weight: number;
	minReps: number;
	maxReps: number;
	amrap: boolean;
	comment?: string;
	prescription?: SetTemplate;
}

/** A fully computed exercise for a specific week. */
export interface ComputedExercise {
	/** References the originating LiftConfig.id. */
	liftId: string;
	/** Display name. */
	name: string;
	/** Role within the workout. */
	role: ExerciseRole;
	/** Ordered computed sets. */
	sets: ComputedSet[];
	cycleStage?: ExerciseCycleStage;
}

// ---------------------------------------------------------------------------
// Layer 4 – Workout (named collection of exercises)
// ---------------------------------------------------------------------------

/** A named workout containing an ordered list of computed exercises. */
export interface Workout {
	/** Short identifier (e.g. "A", "B", "C", "D"). */
	id: string;
	/** Display name (e.g. "Workout A – Bench / Squat"). */
	name: string;
	/** Whether this workout appears in the favorites list. */
	favorite: boolean;
	/** Ordered list of exercises for this workout. */
	exercises: ComputedExercise[];
	/** Actionable configuration error; invalid prescriptions cannot be started. */
	error?: string;
}

export type CycleBaseline = 'topSet' | 'trainingMax';

export interface CycleExposure {
	id: string;
	name: string;
	templates: ExerciseTemplate[];
}

export interface CycleWeek {
	id: string;
	name: string;
	/** One workout after normalization; the array remains readable for legacy definitions. */
	exposures: CycleExposure[];
}

export interface CycleDefinition {
	baseline: CycleBaseline;
	weeks: CycleWeek[];
}

export interface ExerciseCycleStage {
	exerciseId: string;
	iterationId: string;
	iteration: number;
	week: number;
	weekCount: number;
	exposure: number;
	exposureCount: number;
	weekName: string;
	exposureName: string;
}

export interface FrozenExerciseStep {
	week: number;
	weekCount: number;
	exposure: number;
	exposureCount: number;
	weekName: string;
	exposureName: string;
	template: ExerciseTemplate;
}

export interface ExerciseCycleProgress {
	exerciseId: string;
	iterationId: string;
	iteration: number;
	cursor: number;
	baseline: CycleBaseline;
	steps: FrozenExerciseStep[];
	configs: LiftConfig[];
	roundWarmupPlateMath: boolean;
	/** A boundary waits for the next load to capture the next iteration's prescriptions. */
	complete: boolean;
	/** Actual results from completed exposures, evaluated together at the boundary. */
	completedResults?: Array<{ step: number; results: SetResult[] }>;
}

export interface CycleProgress {
	workoutId: string;
	revision: number;
	exercises: ExerciseCycleProgress[];
	lastSessionId?: string;
}

export interface CycleSessionSnapshot {
	id: string;
	workout: Workout;
	templates: ExerciseTemplate[];
	progress: CycleProgress;
	occurrenceId?: string;
	selectedWeek?: number;
}

// ---------------------------------------------------------------------------
// Layer 5 – Execution state (tracking what the user actually does)
// ---------------------------------------------------------------------------

/** Previous-session data for a single set (read-only context). */
export interface PreviousSetData {
	/** The weight used in the previous session. */
	weight: number;
	/** The reps performed in the previous session. */
	reps: number;
}

/** Tracks the user's actual performance for a single set during workout execution. */
export interface SetResult {
	/** The weight actually used (pre-filled with planned weight). */
	actualWeight: number;
	/** The reps actually performed (pre-filled with planned minReps). */
	actualReps: number;
	/** Whether the user has marked this set as complete. */
	completed: boolean;
	/** The set type after any user override (pre-filled with planned setType). */
	actualSetType: SetType;
}

// ---------------------------------------------------------------------------
// Layer 6 – Day flags (calendar annotations)
// ---------------------------------------------------------------------------

/** Boolean flags that can be applied to any calendar day. */
export interface DayFlags {
	/** At home. */
	home: boolean;
	/** Away / vacation. */
	elsewhere: boolean;
	/** Traveling. */
	travel: boolean;
	/** Have visitors. */
	visitors: boolean;
	/** Had alcohol. */
	alcohol: boolean;
	/** Blocked – all-day or firm commitment, unavailable. */
	blocked: boolean;
}

/** A single day-flags entry stored in the Firestore dayFlags collection. */
export interface DayFlagEntry {
	/** Date in YYYY-MM-DD format. */
	date: string;
	/** Day-level flags for this date. */
	flags: DayFlags;
}

// ---------------------------------------------------------------------------
// Layer 6b – Workout schedule (date→workout mapping for calendar planning)
// ---------------------------------------------------------------------------

/** A workout schedule entry stored in a Firestore schedule day document. */
export interface WorkoutScheduleEntry {
	/** Date in YYYY-MM-DD format. */
	date: string;
	/** References a Workout.id (e.g. "A", "B"). Empty string for blanked-out entries. */
	workoutId: string;
	/** Google Calendar event ID linking this entry to a calendar event. */
	calendarEventId?: string;
	/**
	 * Unique Stronger-generated ID for two-way calendar sync.
	 * Written to the Google Calendar event's description/notes so we can
	 * match schedule entries ↔ calendar events regardless of direction.
	 */
	strongerId?: string;
	/**
	 * Optional custom label for this scheduled entry, e.g. "Angel's Rest Trail"
	 * for a hike. Overrides the workout/cardio name for display purposes only;
	 * `workoutId` still determines which workout/activity is opened or logged.
	 */
	label?: string;
	/** Recurring opportunities always open the cycle's current pending stages. */
	cycleId?: string;
	/** Read compatibility; new calendar entries use strongerId as their occurrence identity. */
	occurrenceId?: string;
}

/**
 * Sentinel workoutId used to schedule an intentional Rest day.
 * A Rest entry is neither strength nor cardio; it is a plannable, visible
 * schedule item that marks a day as deliberate recovery.
 */
export const REST_ID = 'rest';

/**
 * Sentinel workoutId used to schedule a Blocker: a plannable item marking a
 * day (or part of it) as unavailable for a firm personal commitment. Unlike
 * the {@link DayFlags.blocked} flag, a Blocker is a visible schedule item
 * with its own customizable label, sorted first in the day's item list.
 * Blocker entries never sync to Google Calendar — they exist purely to give
 * Stronger context when planning workouts around a commitment already on the
 * user's personal calendar.
 */
export const BLOCKER_ID = 'blocker';

// ---------------------------------------------------------------------------
// Cardio activity (read-only, used for planning / calendar sync)
// ---------------------------------------------------------------------------

/** A simple cardio activity loaded from cardio.json. Not editable in-app. */
export interface CardioActivity {
	/** Stable identifier (e.g. "running"). */
	id: string;
	/** Human-readable name (e.g. "Running"). */
	name: string;
}

// ---------------------------------------------------------------------------
// Strava activity (synced externally via GitHub Actions)
// ---------------------------------------------------------------------------

/** A single activity synced from the Strava API. */
export interface StravaActivity {
	/** ISO 8601 activity timestamp. */
	timestamp: string;
	/** Strava activity ID (used for deduplication). */
	stravaId: string;
	/** Strava activity type (e.g. "Run", "Ride", "WeightTraining"). */
	activityType: string;
	/** Activity name as set in Strava. */
	name: string;
	/** Duration in seconds. */
	duration: number;
	/** Distance in meters (0 for stationary activities). */
	distance: number;
	/** Total elevation gain in meters. */
	elevationGain: number;
	/** Total elevation loss in meters (Garmin activities only). */
	elevationLoss?: number;
	/** Calories burned. */
	calories: number;
	/** Average heart rate in bpm (0 if not recorded). */
	avgHR: number;
	/** Max heart rate in bpm (0 if not recorded). */
	maxHR: number;
}

// ---------------------------------------------------------------------------
// Withings body composition (synced externally via GitHub Actions)
// ---------------------------------------------------------------------------

/**
 * A single body-composition measurement synced from the Withings API.
 * Each entry is one weigh-in. Body-composition fields are optional because a
 * scale without those sensors (or a weigh-in that didn't capture them) reports
 * only weight.
 */
export interface WithingsMeasurement {
	/** Measurement date in YYYY-MM-DD format. */
	date: string;
	/** Withings measurement group ID (used for deduplication). */
	grpId: string;
	/** Body weight in kg. */
	weight: number;
	/** Fat mass in kg, or null if not measured. */
	fatMass: number | null;
	/** Body fat percentage, or null if not measured. */
	fatRatio: number | null;
	/** Muscle mass in kg, or null if not measured. */
	muscleMass: number | null;
	/** Bone mass in kg, or null if not measured. */
	boneMass: number | null;
	/** Body water in kg, or null if not measured. */
	hydration: number | null;
	/** Fat-free (lean) mass in kg, or null if not measured. */
	fatFreeMass: number | null;
	/** Resting heart rate in bpm at weigh-in, or null if not measured. */
	heartRate: number | null;
	/** Visceral fat score at weigh-in, or null if not measured. */
	visceralFat: number | null;
}

// ---------------------------------------------------------------------------
// App settings (persisted as key-value pairs in Firestore settings/app)
// ---------------------------------------------------------------------------

/** User-configurable app settings. */
export interface AppSettings {
	/** Whether to show the between-set rest timer in the workout view. */
	showRestTimer: boolean;
	/** Whether to show set comments (AMRAP and notes) in the workout view. */
	showSetComments: boolean;
	/** Whether to acquire a wake lock to prevent the phone from sleeping during workouts. */
	keepScreenOn: boolean;
	/**
	 * When true, warmup set weights are snapped to the nearest "easy plate math"
	 * weight (45 lb bar + up to two pairs of 10 lb plates, up to one pair of 25 lb plates, any number of 45 lb pairs) if the computed
	 * weight is within 5 lbs of such a value.
	 */
	roundWarmupPlateMath: boolean;
	/** Whether to show the Garmin activities/wellness tab in the toolbar. */
	showGarminTab: boolean;
	/** Whether to show the calendar tab in the toolbar. */
	showCalendarTab: boolean;
	/** Percent threshold for filtering Withings "dip" points when Skip Dips is enabled. */
	withingsDipThresholdPercent: number;
	/** Percent drop threshold for filtering progress-chart dips when Skip Dips is enabled. */
	progressDipThresholdPercent: number;
	/** Whether to filter deload dips from strength-progress charts. */
	skipProgressDips: boolean;
	/** Whether to filter spikes/dips from body-composition charts. */
	skipBodyCompDips: boolean;
	/** Daily step goal used to color the Garmin steps chart (0 disables goal coloring). Auto-synced from Garmin. */
	garminDailyStepsGoal: number;
	/** Daily floors goal used to color the Garmin floors chart (0 disables goal coloring). Auto-synced from Garmin. */
	garminDailyFloorsGoal: number;
	/** Daily sleep target in hours used to color the Garmin sleep-duration chart (0 disables goal coloring). */
	garminDailySleepHoursGoal: number;
	/** Weekly intensity minutes goal used to color the Garmin intensity chart (0 disables goal coloring). Auto-synced from Garmin. */
	garminWeeklyIntensityMinGoal: number;
}

export type AppBooleanSettingKey =
	| 'showRestTimer'
	| 'showSetComments'
	| 'keepScreenOn'
	| 'roundWarmupPlateMath'
	| 'showGarminTab'
	| 'showCalendarTab'
	| 'skipProgressDips'
	| 'skipBodyCompDips';
export type AppNumericSettingKey =
	| 'withingsDipThresholdPercent'
	| 'progressDipThresholdPercent'
	| 'garminDailyStepsGoal'
	| 'garminDailyFloorsGoal'
	| 'garminDailySleepHoursGoal'
	| 'garminWeeklyIntensityMinGoal';

// ---------------------------------------------------------------------------
// Layer 8 – Garmin Wellness (daily metrics from Garmin Connect)
// ---------------------------------------------------------------------------

/**
 * A single day's aggregated wellness metrics fetched from Garmin Connect
 * and stored in Firestore.
 *
 * All numeric fields are `null` when the value was not available for that day.
 * String fields are `''` when unavailable.
 */
export interface GarminWellnessEntry {
	/** ISO date string (YYYY-MM-DD). */
	date: string;
	/** Sync timestamp from the containing Firestore year bucket, when available. */
	syncedAt?: string;

	// HRV
	/** Rolling 5-day weekly HRV average, in ms. */
	hrvWeeklyAvg: number | null;
	/** Garmin HRV status string (e.g. BALANCED, UNBALANCED, LOW). */
	hrvStatus: string;

	// Sleep
	/** Total sleep duration, in seconds. */
	sleepDurationSec: number | null;
	/** Deep sleep duration, in seconds. */
	sleepDeepSec: number | null;
	/** Light sleep duration, in seconds. */
	sleepLightSec: number | null;
	/** REM sleep duration, in seconds. */
	sleepRemSec: number | null;
	/** Awake time during sleep window, in seconds. */
	sleepAwakeSec: number | null;
	/** Overall sleep score (0–100). */
	sleepScore: number | null;
	/** Garmin wall-clock milliseconds, decoded with UTC accessors (not UTC instants). */
	sleepStartTimestampLocal?: number | null;
	sleepEndTimestampLocal?: number | null;
	/** Actual UTC instants in milliseconds; optional for older wellness entries. */
	sleepStartTimestampGMT?: number | null;
	sleepEndTimestampGMT?: number | null;

	// Body battery
	/** Highest body battery reading during the day (0–100). */
	bodyBatteryHigh: number | null;
	/** Lowest body battery reading during the day (0–100). */
	bodyBatteryLow: number | null;

	// Training readiness
	/** Training readiness score (0–100). */
	readinessScore: number | null;

	// Training status & load
	/** Garmin training status string (e.g. PRODUCTIVE, MAINTAINING, RECOVERY). */
	trainingStatus: string;
	/** Acute (short-term) training load. */
	trainingAcuteLoad: number | null;
	/** Chronic (long-term) training load. */
	trainingChronicLoad: number | null;

	// Activity
	/** Total step count for the day. */
	steps: number | null;
	/** Floors ascended during the day. */
	floors: number | null;
	/** Resting heart rate, in bpm. */
	restingHR: number | null;
	/** Running VO2 max estimate. */
	vo2Max: number | null;
	/** Moderate-intensity minutes for the day. */
	intensityMinModerate: number | null;
	/** Vigorous-intensity minutes for the day. */
	intensityMinVigorous: number | null;

	// Fitness scores
	/** Hill Score (0–100). */
	hillScore: number | null;
	/** Endurance Score (0–100). */
	enduranceScore: number | null;
	/** Heat acclimation percentage (0–100). */
	heatAcclimationPct: number | null;
	/** Altitude to which the user is currently acclimated, in meters. */
	altitudeAcclimationPct: number | null;
	/** Daily altitude seen by Garmin's acclimation model, in meters. */
	currentAltitude: number | null;

	// Calories
	/** Active (exercise) calories burned during the day, in kcal. */
	activeCalories: number | null;
	/** Basal metabolic rate (resting) calories for the day, in kcal. */
	bmrCalories: number | null;

	// Stress
	/** Daily average stress level (0–100), or null when no data. */
	avgStress: number | null;

	// Running lactate threshold history from Garmin's daily range endpoint.
	/** Lactate threshold heart rate, in bpm. */
	lactateThresholdHr: number | null;
	/** Lactate threshold running speed, in m/s. */
	lactateThresholdSpeed: number | null;
	/** Lactate threshold power, in watts. */
	lactateThresholdPower: number | null;

	// Slow-moving profile estimates (also fetched every hourly run)
	/** Garmin Fitness Age estimate, in years. */
	fitnessAge: number | null;
	/**
	 * Estimated max heart rate, in bpm — the physiological-ceiling value
	 * Garmin uses for heart-rate zone calculation. This is distinct from any
	 * day's observed peak heart rate.
	 */
	maxHrEstimate: number | null;

	// Load focus (training load balance)
	// Each bucket is a monthly (rolling ~28-day) load total, with Garmin's
	// optimal target range (min/max) that shifts daily with recent training.
	/** Low-aerobic monthly load. */
	loadFocusAerobicLow: number | null;
	/** Optimal-range minimum for low-aerobic load. */
	loadFocusAerobicLowMin: number | null;
	/** Optimal-range maximum for low-aerobic load. */
	loadFocusAerobicLowMax: number | null;
	/** High-aerobic monthly load. */
	loadFocusAerobicHigh: number | null;
	/** Optimal-range minimum for high-aerobic load. */
	loadFocusAerobicHighMin: number | null;
	/** Optimal-range maximum for high-aerobic load. */
	loadFocusAerobicHighMax: number | null;
	/** Anaerobic monthly load. */
	loadFocusAnaerobic: number | null;
	/** Optimal-range minimum for anaerobic load. */
	loadFocusAnaerobicMin: number | null;
	/** Optimal-range maximum for anaerobic load. */
	loadFocusAnaerobicMax: number | null;

	// HRV baseline
	/** Lower bound of Garmin's personal balanced HRV range, in ms. */
	hrvBaselineMin: number | null;
	/** Upper bound of Garmin's personal balanced HRV range, in ms. */
	hrvBaselineMax: number | null;
}

// ---------------------------------------------------------------------------
// Layer 7 – Progression (post-workout weight update proposals)
// ---------------------------------------------------------------------------

/** A proposed weight change for a single lift after completing a workout. */
export interface ProgressionProposal {
	/** References the LiftConfig.id this proposal applies to. */
	liftId: string;
	/** Human-readable lift name. */
	liftName: string;
	/** Effective top-set reference weight derived from the user's actual completed weight. */
	currentTopSetWeight: number;
	/** Effective backoff reference weight derived from the user's actual completed weight. */
	currentBackoffWeight: number;
	/** Proposed new top-set weight after progression. */
	proposedTopSetWeight: number;
	/** Proposed new backoff weight after progression. */
	proposedBackoffWeight: number;
	/** The configured increment for this lift. */
	increment: number;
	/** Rounding factor for this lift's weights (used as step size for +/− buttons). */
	roundingFactor: number;
	/** Whether the top-set rep target was met or exceeded. */
	topSetHit: boolean;
	/** Whether the backoff rep target was met or exceeded. */
	backoffHit: boolean;
}
