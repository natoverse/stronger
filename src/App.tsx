import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import type { Workout, LiftConfig, SetResult, ComputedSet, PreviousSetData, ProgressionProposal, DayFlags, DayFlagEntry, WorkoutScheduleEntry, CardioActivity, AppSettings, AppBooleanSettingKey, AppNumericSettingKey, GarminWellnessEntry } from './model/index.js';
import { REST_ID } from './model/index.js';
import type { CycleProgress, CycleSessionSnapshot } from './model/types.js';
import { createCycleSession, cycleWeekOptions, discardCycleSession, finishCycle, previewCycles, refreshCycleSession, refreshDefaultResults, refreshExecutionWorkout, replaceCycleSession, resetCycleSession, selectCycleWeek } from './model/cycles.js';
import { selectCycleDraft } from './model/cycle-drafts.js';
import { getTrainingMax } from './model/training-max.js';
import type { BaselineUpdate, CycleFinish } from './model/cycles.js';
import { createScheduleOpportunity, scheduleOccurrenceId } from './model/schedule.js';
import { readCycleProgress, readCycleDrafts, writeCycleStart, writeCycleDraftResults, discardCycleSessionDraft, resetCycleSessionDraft, finishCycleSession } from './firebase/index.js';
import type { StoredCycleDraft } from './firebase/index.js';
import { buildLogRow, findPreviousWorkoutSets, goalsFromSettings, goalsToSettings, bodyGoalsFromSettings, bodyGoalsToSettings, liftGoalsFromSettings, liftGoalsToSettings, DEFAULT_APP_SETTINGS, appSettingsFromMap, appSettingsToMap } from './model/index.js';
import { appendLogRows, clearOfflineUserState, ensureUser, hasPendingMutations, readConfigZone, readLogZone, setActiveSyncUser, writeConfigValues, writeDefaultConfig, readFlags, writeFlagDates, readWorkoutSchedule, writeWorkoutScheduleDates, writeWorkoutDefs, readWorkoutDefs, writeDefaultWorkoutDefs, updateLogRows, deleteLogSession, readCardioActivities, writeCardioActivities, writeDefaultCardioActivities, readGarminActivities, readGarminWellnessEntries, readWithingsMeasurements, readSettings, writeSettings, mergeWorkoutSessionRows, mergeYearScopedEntries } from './firebase/index.js';
import type { DateWindow, FirestoreReadSource, YearBucketReadScope } from './firebase/index.js';
import { addDateDays, buildFirebaseLoadQueue, initialDateWindow, runFirebaseLoadQueue } from './firebase/load-plan.js';
import type { FirebaseLoadRequest } from './firebase/load-plan.js';
import { CalendarDateState } from './firebase/calendar-state.js';
import { withTimeout } from './firebase/timeout.js';
import type { LiftGoal } from './model/index.js';
import { signOutOfStronger } from './firebase/index.js';
import { authorizeCalendar, disconnectCalendar, syncScheduleWithCalendar, generateStrongerId, listEventsInRange, isStrongerEvent, getEventDate } from './google/index.js';
import type { CalendarSyncResult } from './google/index.js';
import type { WorkoutDefinition } from './data/sample-workouts.js';
import type { ParsedLogRow } from './model/index.js';
import { buildWorkoutsFromConfigs, createDefaultWorkoutImportDrafts, createDuplicateWorkoutDraft, createLibraryWorkoutDraft, defaultWorkoutLibrary, workoutDefinitions, defaultCardioActivities } from './data/sample-workouts.js';
import { decodeSharedWorkout, encodeSharedWorkout, getImportedWorkoutName } from './data/workout-sharing.js';
import type { SharedWorkout } from './data/workout-sharing.js';
import { WorkoutSelect } from './components/WorkoutSelect.js';
import { WorkoutView } from './components/WorkoutView.js';
import { WorkoutEditor } from './components/WorkoutEditor.js';
import { ExerciseLibrary } from './components/ExerciseLibrary.js';
import { ExerciseEditor } from './components/ExerciseEditor.js';
import { ProgressionReview } from './components/ProgressionReview.js';
import { CalendarView, SessionDetail } from './components/CalendarView.js';
import type { LogSession } from './components/CalendarView.js';
import type { ClearOptions, ClearResult } from './components/CalendarClear.js';
import { ProgressView } from './components/ProgressView.js';
import { ActivitiesView } from './components/ActivitiesView.js';
import { SettingsView } from './components/SettingsView.js';
import { SetupPage } from './components/SetupPage.js';
import { GoogleAuth } from './components/GoogleAuth.js';
import { getSettingsRouteRedirect, useHashRouter } from './hooks/useHashRouter.js';
import { loadDraft, saveDraft, clearDraft } from './hooks/useWorkoutDraft.js';
import { clearSentinel as clearTimerSentinel } from './hooks/useRestTimer.js';
import type { StravaActivity, StravaGoal, StravaMetric, StravaTimeRange, StravaAggregation } from './model/strava.js';
import { filterActivitiesByRange } from './model/strava.js';
import type { WithingsMeasurement } from './model/types.js';
import type { WithingsGoal, WithingsMetric } from './model/withings.js';
import { toDisplayUnit } from './model/withings.js';
import { formatFreshnessLabel } from './model/freshness.js';
import { WithingsView } from './components/WithingsView.js';
import { GarminWellnessView } from './components/GarminWellnessView.js';
import { ActivityFilterControls, GarminActivitiesListView, getSelectableActivityTypes } from './components/GarminActivitiesListView.js';
import { DateRangeSelector } from './components/DateRangeSelector.js';
import { createMockAppData } from './data/mock-app-data.js';
import { isMockMode } from './data/mock-mode.js';
import './App.css';

const FIREBASE_LOAD_TIMEOUT_MS = 20_000;
const CALENDAR_SYNC_ID_SETTING = 'calendar.syncCalendarId';

function firebaseLoadKey(
  request: FirebaseLoadRequest,
  userId: string,
  connectionGeneration: number,
): string {
  return `${connectionGeneration}:${userId}:${request.dataset}:${request.scope}`;
}

function AppContent() {
  const { route, navigateTo, replaceTo } = useHashRouter();
  const mockMode = isMockMode();
  const mockData = useMemo(() => mockMode ? createMockAppData() : null, [mockMode]);
  const [activeWorkout, setActiveWorkout] = useState<Workout | null>(null);
  const [cycleProgress, setCycleProgress] = useState<CycleProgress[]>([]);
  const cycleProgressRef = useRef<CycleProgress[]>([]);
  const cycleMutationVersionRef = useRef(0);
  const cycleDraftsRef = useRef<StoredCycleDraft[]>([]);
  const [activeSnapshot, setActiveSnapshot] = useState<CycleSessionSnapshot | null>(null);
  const [cycleFinish, setCycleFinish] = useState<CycleFinish | null>(null);
  const [finishSaving, setFinishSaving] = useState(false);
  const finishSavingRef = useRef(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  const [draftConflict, setDraftConflict] = useState<{ workout: Workout; occurrenceId?: string } | null>(null);
  const [draftRecoveryError, setDraftRecoveryError] = useState<string | null>(null);
  const [previousSets, setPreviousSets] = useState<PreviousSetData[][] | null>(null);
  const previousSetsRequestRef = useRef(0);
  const [sessionReady, setSessionReady] = useState(mockMode);
  const [workouts, setWorkouts] = useState<Workout[]>(() => mockData?.workouts ?? []);
  const [startTime, setStartTime] = useState<string | null>(null);
  const [firebaseUid, setFirebaseUid] = useState<string | null>(null);
  const [configs, setConfigs] = useState<LiftConfig[]>(() => mockData?.configs ?? []);
  const [definitions, setDefinitions] = useState<WorkoutDefinition[]>(
    () => mockData?.workoutDefinitions ?? [],
  );
  const [progressionProposals, setProgressionProposals] = useState<ProgressionProposal[] | null>(null);
  const [workoutSchedule, setWorkoutSchedule] = useState<WorkoutScheduleEntry[]>(
    () => mockData?.workoutSchedule ?? [],
  );
  const [dayFlags, setDayFlags] = useState<DayFlagEntry[]>(() => mockData?.dayFlags ?? []);
  const [logRows, setLogRows] = useState<ParsedLogRow[]>(() => mockData?.logRows ?? []);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [viewingSession, setViewingSession] = useState<LogSession | null>(null);
  const [cardioActivities, setCardioActivities] = useState<CardioActivity[]>(
    () => mockData?.cardioActivities ?? [],
  );
  const [stravaGoals, setStravaGoals] = useState<StravaGoal[]>(() => mockData?.stravaGoals ?? []);
  const [garminActivities, setGarminActivities] = useState<StravaActivity[]>(
    () => mockData?.garminActivities ?? [],
  );
  const [wellnessEntries, setWellnessEntries] = useState<GarminWellnessEntry[]>(
    () => mockData?.garminWellness ?? [],
  );
  const [chartRange, setChartRange] = useState<StravaTimeRange>(String(new Date().getFullYear()));
  const [garminRange, setGarminRange] = useState<StravaTimeRange>('month');
  const [garminActivitiesRange, setGarminActivitiesRange] = useState<StravaTimeRange>('month');
  const [garminActivityQuery, setGarminActivityQuery] = useState('');
  const [selectedGarminActivityTypes, setSelectedGarminActivityTypes] = useState<Set<string>>(
    () => new Set(getSelectableActivityTypes(mockData?.garminActivities ?? [])),
  );
  const knownGarminActivityTypes = useRef(
    new Set(getSelectableActivityTypes(mockData?.garminActivities ?? [])),
  );
  const [chartAggregation, setChartAggregation] = useState<StravaAggregation>('day');
  const [withingsMeasurements, setWithingsMeasurements] = useState<WithingsMeasurement[]>(
    () => mockData?.withingsMeasurements ?? [],
  );
  const [withingsGoals, setWithingsGoals] = useState<WithingsGoal[]>(
    () => mockData?.withingsGoals ?? [],
  );
  const [liftGoals, setLiftGoals] = useState<LiftGoal[]>(() => mockData?.liftGoals ?? []);
  const [draftResults, setDraftResults] = useState<SetResult[][] | null>(null);
  const [pendingFinish, setPendingFinish] = useState<{
    workout: Workout;
    results: SetResult[][];
    endTime: string;
    baselineConfigs: LiftConfig[];
  } | null>(null);
  const [appSettings, setAppSettings] = useState<AppSettings>(
    () => mockData?.appSettings ?? DEFAULT_APP_SETTINGS,
  );
  const [calendarSyncId, setCalendarSyncId] = useState<string | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(mockMode);
  const [dataLoadError, setDataLoadError] = useState<string | null>(null);
  const [calendarMutationError, setCalendarMutationError] = useState<string | null>(null);
  const [priorityLoadPending, setPriorityLoadPending] = useState(false);
  const [onlineGeneration, setOnlineGeneration] = useState(0);
  const [showDefaultWorkoutImportPrompt, setShowDefaultWorkoutImportPrompt] = useState(false);
  const [defaultWorkoutImportError, setDefaultWorkoutImportError] = useState<string | null>(null);
  const [duplicateWorkoutDraft, setDuplicateWorkoutDraft] = useState<WorkoutDefinition | undefined>(undefined);
  const settingsRef = useRef(new Map<string, string>());
  const definitionsRef = useRef<WorkoutDefinition[]>(mockData?.workoutDefinitions ?? []);
  // Ref so callbacks can read the current value without being in their dependency arrays.
  const roundWarmupPlateMathRef = useRef(DEFAULT_APP_SETTINGS.roundWarmupPlateMath);

  const logScopesLoadedRef = useRef(new Set<YearBucketReadScope>());
  const dataLoadsRef = useRef(new Map<string, Promise<void>>());
  const completedDataLoadsRef = useRef(new Set<string>());
  const loadQueueKeyRef = useRef<string | null>(null);
  const loadQueueGenerationRef = useRef(0);
  const calendarWindowRef = useRef(initialDateWindow());
  const calendarWindowLoadRef = useRef(Promise.resolve());
  const calendarMutationRef = useRef<Promise<unknown>>(Promise.resolve());
  const scheduleStateRef = useRef(new CalendarDateState(workoutSchedule));
  const flagsStateRef = useRef(new CalendarDateState(dayFlags));
  const connectedUserRef = useRef<string | null>(null);
  const connectionGenerationRef = useRef(0);
  const sessionMutationRef = useRef(new Map<string, Promise<void>>());
  const selectableGarminActivityTypes = useMemo(
    () => getSelectableActivityTypes(garminActivities),
    [garminActivities],
  );

  useEffect(() => {
    const newTypes = selectableGarminActivityTypes.filter(
      (type) => !knownGarminActivityTypes.current.has(type),
    );
    knownGarminActivityTypes.current = new Set(selectableGarminActivityTypes);
    if (newTypes.length > 0) {
      setSelectedGarminActivityTypes((selected) => new Set([...selected, ...newTypes]));
    }
  }, [selectableGarminActivityTypes]);

  useEffect(() => {
    const handleOnline = () => setOnlineGeneration((generation) => generation + 1);
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, []);

  useEffect(() => {
    const handleMutationError = (event: Event) => {
      const { uid, message } = (event as CustomEvent<{ uid: string; message: string }>).detail;
      if (uid === connectedUserRef.current) setDataLoadError(message);
    };
    window.addEventListener('stronger:mutation-error', handleMutationError);
    return () => window.removeEventListener('stronger:mutation-error', handleMutationError);
  }, []);

  const queueSessionMutation = useCallback((key: string, mutation: () => Promise<void>): Promise<void> => {
    const previous = sessionMutationRef.current.get(key) ?? Promise.resolve();
    let queued: Promise<void>;
    queued = previous
      .catch(() => undefined)
      .then(mutation)
      .finally(() => {
        if (sessionMutationRef.current.get(key) === queued) {
          sessionMutationRef.current.delete(key);
        }
      });
    sessionMutationRef.current.set(key, queued);
    return queued;
  }, []);

  const queueCalendarMutation = useCallback(<T,>(mutation: () => Promise<T>): Promise<T> => {
    const userId = connectedUserRef.current;
    const generation = connectionGenerationRef.current;
    const queued = calendarMutationRef.current
      .catch(() => undefined)
      .then(async () => {
        if (connectedUserRef.current !== userId || connectionGenerationRef.current !== generation) {
          throw new Error('Firebase user changed before calendar changes could be saved.');
        }
        const result = await mutation();
        if (connectedUserRef.current === userId && connectionGenerationRef.current === generation) {
          setCalendarMutationError(null);
        }
        return result;
      })
      .catch((error: unknown) => {
        if (connectedUserRef.current === userId && connectionGenerationRef.current === generation) {
          setCalendarMutationError(`Could not save calendar changes: ${error instanceof Error ? error.message : String(error)}`);
        }
        throw error;
      });
    calendarMutationRef.current = queued;
    // Void event handlers still report errors without an unhandled rejection.
    void queued.catch(() => undefined);
    return queued;
  }, []);

  const handleConnected = useCallback(
    (userId: string) => {
      if (connectedUserRef.current === userId) return;
      if (connectedUserRef.current) disconnectCalendar();
      connectedUserRef.current = userId;
      void setActiveSyncUser(userId);
      connectionGenerationRef.current += 1;
      setCalendarSyncId(null);
      setFirebaseUid(userId);
      setSessionReady(true);
      setNeedsSetup(false);
      setDataLoadError(null);
      setCalendarMutationError(null);
      setPriorityLoadPending(true);
      setShowDefaultWorkoutImportPrompt(false);
      setDefaultWorkoutImportError(null);
      setDuplicateWorkoutDraft(undefined);
      logScopesLoadedRef.current.clear();
      dataLoadsRef.current.clear();
      completedDataLoadsRef.current.clear();
      loadQueueKeyRef.current = null;
      loadQueueGenerationRef.current += 1;
      calendarWindowRef.current = initialDateWindow();
      calendarWindowLoadRef.current = Promise.resolve();
      calendarMutationRef.current = Promise.resolve();
      setCalendarMutationError(null);
      scheduleStateRef.current = new CalendarDateState<WorkoutScheduleEntry>();
      flagsStateRef.current = new CalendarDateState<DayFlagEntry>();
      setSettingsLoaded(false);
      cycleProgressRef.current = [];
      cycleMutationVersionRef.current += 1;
      cycleDraftsRef.current = [];
      setCycleProgress([]);
      setActiveSnapshot(null);
      setDraftConflict(null);
      setDraftRecoveryError(null);
    },
    [],
  );

  const handleSetupConfirm = useCallback(
    async (configs: LiftConfig[]) => {
      if (!firebaseUid) return;
      const setupUserId = firebaseUid;

      await writeDefaultConfig(setupUserId, configs);
      if (connectedUserRef.current !== setupUserId) return;
      setConfigs(configs);

      // Read or write default workout definitions
      const liftNames = new Map(configs.map((c) => [c.id, c.name]));
      let defs = await readWorkoutDefs(setupUserId, liftNames);
      if (connectedUserRef.current !== setupUserId) return;
      if (!defs) {
        defs = [];
        setShowDefaultWorkoutImportPrompt(true);
        setDefaultWorkoutImportError(null);
      } else {
        setShowDefaultWorkoutImportPrompt(false);
        setDefaultWorkoutImportError(null);
      }
      setDefinitions(defs);

      // Read or seed default cardio activities
      let cardio = await readCardioActivities(setupUserId);
      if (connectedUserRef.current !== setupUserId) return;
      if (!cardio) {
        await writeDefaultCardioActivities(setupUserId, defaultCardioActivities);
        if (connectedUserRef.current !== setupUserId) return;
        cardio = [...defaultCardioActivities];
      }
      setCardioActivities(cardio);

      const builtWorkouts = buildWorkoutsFromConfigs(configs, defs, { roundWarmupPlateMath: roundWarmupPlateMathRef.current });
      setWorkouts(builtWorkouts);
      setNeedsSetup(false);
      setDataLoadError(null);
    },
    [firebaseUid],
  );

  const handleDisconnected = useCallback(() => {
    disconnectCalendar();
    if (!connectedUserRef.current) return;
    connectedUserRef.current = null;
    void setActiveSyncUser(null);
    connectionGenerationRef.current += 1;
    clearDraft();
    setSessionReady(false);
    cycleProgressRef.current = [];
    cycleMutationVersionRef.current += 1;
    cycleDraftsRef.current = [];
    setCycleProgress([]);
    setActiveSnapshot(null);
    setDraftConflict(null);
    setDraftRecoveryError(null);
    setActiveWorkout(null);
    setPreviousSets(null);
    setWorkouts([]);
    setConfigs([]);
    setDefinitions([]);
    setFirebaseUid(null);
    setStartTime(null);
    setProgressionProposals(null);
    setWorkoutSchedule([]);
    setDayFlags([]);
    setLogRows([]);
    setNeedsSetup(false);
    setShowDefaultWorkoutImportPrompt(false);
    setDefaultWorkoutImportError(null);
    setDuplicateWorkoutDraft(undefined);
    setCardioActivities([]);
    setGarminActivities([]);
    setWellnessEntries([]);
    setWithingsMeasurements([]);
    setWithingsGoals([]);
    setCalendarSyncId(null);
    logScopesLoadedRef.current.clear();
    dataLoadsRef.current.clear();
    completedDataLoadsRef.current.clear();
    loadQueueKeyRef.current = null;
    loadQueueGenerationRef.current += 1;
    calendarWindowRef.current = initialDateWindow();
    calendarWindowLoadRef.current = Promise.resolve();
    calendarMutationRef.current = Promise.resolve();
    scheduleStateRef.current = new CalendarDateState<WorkoutScheduleEntry>();
    flagsStateRef.current = new CalendarDateState<DayFlagEntry>();
    setSettingsLoaded(false);
    replaceTo({ view: 'list' });
  }, [replaceTo]);

  const handleSignOut = useCallback(async () => {
    if (firebaseUid && await hasPendingMutations(firebaseUid)) {
      const confirmed = window.confirm('Some changes are still waiting to sync. Sign out anyway?');
      if (!confirmed) return;
    }
    if (firebaseUid) await clearOfflineUserState(firebaseUid);
    await signOutOfStronger();
    handleDisconnected();
  }, [handleDisconnected, firebaseUid]);

  const loadPreviousSets = useCallback(
    async (userId: string, workoutId: string, snapshot?: CycleSessionSnapshot) => {
      const request = ++previousSetsRequestRef.current;
      try {
        if (connectedUserRef.current !== userId) return;
        // If log data is already loaded, use it directly
        const loadedScopes = logScopesLoadedRef.current;
        if (loadedScopes.has('all')
          || (loadedScopes.has('currentYear') && loadedScopes.has('otherYears'))) {
          const prev = findPreviousWorkoutSets(logRows, workoutId, snapshot);
          if (connectedUserRef.current !== userId) return;
          setPreviousSets(prev);
          return;
        }
        // Otherwise fetch the complete Firestore history before starting.
        const rows = await readLogZone(userId);
        if (connectedUserRef.current !== userId) return;
        setLogRows(rows);
        logScopesLoadedRef.current.add('all');
        const prev = findPreviousWorkoutSets(rows, workoutId, snapshot);
        if (previousSetsRequestRef.current === request) setPreviousSets(prev);
      } catch {
        // Silently ignore — previous data is optional context
      }
    },
    [logRows],
  );

  const handleSelectWorkout = useCallback((workout: Workout, occurrenceId?: string, discardSaved = false) => {
    try {
      const uid = firebaseUid ?? 'mock';
      const definition = definitions.find((item) => item.id === workout.id);
      if (!definition) throw new Error('This cycle definition is missing.');
      const previous = cycleProgressRef.current.find((item) => item.workoutId === workout.id);
      let local = loadDraft(uid, workout.id);
      if (local?.snapshot?.id === previous?.lastSessionId) {
        clearDraft(uid, workout.id);
        local = null;
      }
      const candidates: StoredCycleDraft[] = [
        ...(local?.snapshot ? [{
          ...local.snapshot, results: local.results, startTime: local.startTime,
          draftVersion: local.draftVersion, executionWorkout: local.executionWorkout,
        }] : []),
        ...cycleDraftsRef.current.filter((item) => item.workout.id === workout.id),
      ];
      const selected = selectCycleDraft(candidates, previous);
      if (selected.conflict && !discardSaved) {
        setDraftConflict({ workout, occurrenceId });
        setDraftRecoveryError(null);
        return;
      }
      const restored = discardSaved ? undefined : selected.draft;
      const options = { roundWarmupPlateMath: roundWarmupPlateMathRef.current, occurrenceId };
      const snapshot = restored ? refreshCycleSession(restored, configs, options)
        : discardSaved ? replaceCycleSession(definition, configs, previous, candidates, options)
          : createCycleSession(definition, configs, previous, options);
      const draft = discardSaved ? undefined : restored ?? (!local?.snapshot ? local : undefined);
      const now = draft?.startTime || new Date().toISOString();
      const executionWorkout = restored
        ? refreshExecutionWorkout(restored.workout, snapshot.workout, draft?.executionWorkout ?? restored.workout)
        : snapshot.workout;
      const results = restored
        ? refreshDefaultResults(draft?.executionWorkout ?? restored.workout, executionWorkout, draft?.results ?? [])
        : draft?.results ?? [];
      if (!restored) {
        if (discardSaved) {
          clearDraft(uid, workout.id);
          clearTimerSentinel();
        }
        const updated = [...cycleProgressRef.current.filter((item) => item.workoutId !== workout.id), snapshot.progress];
        cycleProgressRef.current = updated;
        cycleMutationVersionRef.current += 1;
        setCycleProgress(updated);
        cycleDraftsRef.current = [...cycleDraftsRef.current.filter((item) => item.workout.id !== workout.id), { ...snapshot, startTime: now }];
        saveDraft({ workoutId: workout.id, startTime: now, results, snapshot }, uid);
        if (firebaseUid) {
          const replacedIds = discardSaved ? candidates.map((item) => item.id) : [];
          void queueSessionMutation(`cycle:${workout.id}`, () => writeCycleStart(firebaseUid, { ...snapshot, startTime: now }, replacedIds))
            .catch((error) => setDataLoadError(String(error)));
        }
      } else {
        const draftVersion = saveDraft({
          workoutId: workout.id, startTime: now, results, snapshot, executionWorkout,
          draftVersion: (draft?.draftVersion ?? 0) + 1,
        }, uid);
        const refreshed = { ...snapshot, startTime: now, results, executionWorkout, draftVersion };
        cycleDraftsRef.current = [...cycleDraftsRef.current.filter((item) => item.workout.id !== workout.id), refreshed];
        if (firebaseUid) {
          void queueSessionMutation(`cycle:${workout.id}`, () => writeCycleDraftResults(firebaseUid, refreshed, results, now, executionWorkout))
            .catch((error) => setDataLoadError(String(error)));
        }
      }
      setStartTime(now);
      setDraftResults(results.length ? results : null);
      setActiveSnapshot(snapshot);
      setActiveWorkout(executionWorkout);
      setPreviousSets(null);
      setFinishError(null);
      setResetError(null);
      setDraftConflict(null);
      setDraftRecoveryError(null);
      setDataLoadError(null);
      navigateTo({ view: 'workout', workoutId: workout.id });
      if (firebaseUid) void loadPreviousSets(firebaseUid, workout.id, snapshot);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (discardSaved) setDraftRecoveryError(message);
      else setDataLoadError(message);
    }
  }, [firebaseUid, loadPreviousSets, navigateTo, definitions, configs, queueSessionMutation]);

  const handleDraftChange = useCallback((workout: Workout, results: SetResult[][]) => {
    if (!activeSnapshot || !startTime) return;
    const draftVersion = saveDraft({ workoutId: workout.id, startTime, results, snapshot: activeSnapshot, executionWorkout: workout }, firebaseUid ?? 'mock');
    if (firebaseUid) {
      void queueSessionMutation(`cycle:${workout.id}`, () => writeCycleDraftResults(firebaseUid, { ...activeSnapshot, draftVersion }, results, startTime, workout));
    }
  }, [activeSnapshot, startTime, firebaseUid, queueSessionMutation]);

  useEffect(() => {
    if (!activeSnapshot || !activeWorkout || pendingFinish) return;
    const unchanged = activeSnapshot.progress.exercises.every((item) =>
      JSON.stringify(item.configs) === JSON.stringify(configs)
      && item.roundWarmupPlateMath === appSettings.roundWarmupPlateMath);
    if (unchanged) return;
    try {
      const snapshot = refreshCycleSession(activeSnapshot, configs, appSettings);
      const workout = refreshExecutionWorkout(activeSnapshot.workout, snapshot.workout, activeWorkout);
      setActiveSnapshot(snapshot);
      setActiveWorkout(workout);
    } catch (error) {
      setDataLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [activeSnapshot, activeWorkout, pendingFinish, configs, appSettings.roundWarmupPlateMath]);

  const handleFinish = useCallback(
    (workout: Workout, results: SetResult[][]) => {
      const endTime = new Date().toISOString();

      // Store pending finish data — workout will be saved when user confirms
      setPendingFinish({ workout, results, endTime, baselineConfigs: structuredClone(configs) });
      setDraftResults(results);
      setActiveWorkout(workout);
      setFinishError(null);
      if (activeSnapshot) {
        try {
          const review = finishCycle(activeSnapshot, results, cycleProgressRef.current.find((item) => item.workoutId === workout.id), configs);
          setCycleFinish(review);
          setProgressionProposals(review.proposals);
        } catch (error) {
          setDataLoadError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [activeSnapshot, configs],
  );

  const handleProgressionConfirm = useCallback(
    async (updates: Map<string, BaselineUpdate>) => {
      if (finishSavingRef.current || !pendingFinish || !activeSnapshot || !cycleFinish || !startTime) return;
      finishSavingRef.current = true;
      setFinishSaving(true);
      setFinishError(null);
      try {
        const { workout, results, endTime, baselineConfigs } = pendingFinish;
        const reviewed = finishCycle(activeSnapshot, results, cycleProgressRef.current.find((item) => item.workoutId === workout.id), baselineConfigs);
        const rows = workoutResultRows(workout, results, startTime, endTime, activeSnapshot.occurrenceId);
        // Keeping a baseline produces no write and never overwrites a newer shared setting.
        const changes = new Map<string, BaselineUpdate>();
        for (const [id, update] of updates) {
          const config = baselineConfigs.find((item) => item.id === id);
          const changed = Object.fromEntries(Object.entries(update).filter(([field, value]) =>
            (config && field === 'trainingMax' ? getTrainingMax(config) : config?.[field as keyof LiftConfig]) !== value));
          if (Object.keys(changed).length) changes.set(id, changed);
        }
        let savedRows = rows;
        if (firebaseUid) {
          await queueSessionMutation(`cycle:${workout.id}`, async () => {
            savedRows = await finishCycleSession(firebaseUid, activeSnapshot, reviewed.progress, rows, changes, baselineConfigs);
          });
        }
        if (firebaseUid && connectedUserRef.current !== firebaseUid) return;
        const updated = [...cycleProgressRef.current.filter((item) => item.workoutId !== workout.id), reviewed.progress];
        cycleProgressRef.current = updated;
        cycleMutationVersionRef.current += 1;
        cycleDraftsRef.current = cycleDraftsRef.current.filter((item) => item.id !== activeSnapshot.id);
        setCycleProgress(updated);
        setLogRows((existing) => mergeWorkoutSessionRows(existing, savedRows));
        setConfigs((current) => current.map((config) => ({ ...config, ...changes.get(config.id) })));
        clearDraft(firebaseUid ?? 'mock', workout.id);
        clearTimerSentinel();
        setProgressionProposals(null);
        setPendingFinish(null);
        setCycleFinish(null);
        setActiveSnapshot(null);
        setActiveWorkout(null);
        setStartTime(null);
        setPreviousSets(null);
        navigateTo({ view: 'list' });
      } catch (error) {
        setFinishError(error instanceof Error ? error.message : String(error));
      } finally {
        setFinishSaving(false);
        finishSavingRef.current = false;
      }
    },
    [firebaseUid, startTime, pendingFinish, configs, navigateTo, activeSnapshot, cycleFinish, queueSessionMutation],
  );

  const handleProgressionBack = useCallback(() => {
    // Return to the active workout — discard pending finish and proposals
    setProgressionProposals(null);
    setPendingFinish(null);
  }, []);

  const handleBack = useCallback(() => {
    // Don't clear the draft or timer sentinel — the user may return to this
    // workout later and expects to resume where they left off.
    setActiveWorkout(null);
    setStartTime(null);
    setPreviousSets(null);
    setDraftResults(null);
    navigateTo({ view: 'list' });
  }, [navigateTo]);

  const handleDiscard = useCallback(() => {
    const workoutId = activeWorkout?.id ?? activeSnapshot?.workout.id;
    if (!workoutId) return;
    const uid = firebaseUid ?? 'mock';
    clearDraft(uid, workoutId);
    clearTimerSentinel();
    if (activeSnapshot) {
      const current = cycleProgressRef.current.find((item) => item.workoutId === workoutId);
      // Only release progress that still belongs to this session.
      if (!current || current.revision === activeSnapshot.progress.revision) {
        const released = discardCycleSession(activeSnapshot);
        const updated = [...cycleProgressRef.current.filter((item) => item.workoutId !== workoutId), released];
        cycleProgressRef.current = updated;
        cycleMutationVersionRef.current += 1;
        setCycleProgress(updated);
        if (firebaseUid) {
          const snapshot = activeSnapshot;
          void queueSessionMutation(`cycle:${workoutId}`, () => discardCycleSessionDraft(firebaseUid, snapshot, released))
            .catch((error) => setDataLoadError(String(error)));
        }
      }
      cycleDraftsRef.current = cycleDraftsRef.current.filter((item) => item.workout.id !== workoutId);
    }
    setActiveSnapshot(null);
    setActiveWorkout(null);
    setStartTime(null);
    setPreviousSets(null);
    setDraftResults(null);
    setFinishError(null);
    navigateTo({ view: 'list' });
  }, [activeWorkout, activeSnapshot, firebaseUid, queueSessionMutation, navigateTo]);

  const replaceActiveCycleDraft = useCallback((action: { kind: 'reset' } | { kind: 'week'; week?: number }) => {
    if (!activeSnapshot) return;
    const workoutId = activeSnapshot.workout.id;
    const current = cycleProgressRef.current.find((item) => item.workoutId === workoutId);
    if (current?.revision !== activeSnapshot.progress.revision) {
      setResetError('This workout no longer matches current cycle progress. Resume the current session before making changes.');
      return;
    }
    try {
      const options = { roundWarmupPlateMath: roundWarmupPlateMathRef.current };
      let next: CycleSessionSnapshot;
      if (action.kind === 'reset') {
        const definition = definitions.find((item) => item.id === workoutId);
        if (!definition) throw new Error('This cycle definition is missing.');
        next = resetCycleSession(activeSnapshot, definition, configs, options);
      } else {
        next = selectCycleWeek(activeSnapshot, action.week, configs, options);
      }
      const now = (action.kind === 'week' && startTime) || new Date().toISOString();
      const uid = firebaseUid ?? 'mock';
      clearTimerSentinel();
      saveDraft({ workoutId, startTime: now, results: [], snapshot: next }, uid);
      const updated = [...cycleProgressRef.current.filter((item) => item.workoutId !== workoutId), next.progress];
      cycleProgressRef.current = updated;
      cycleMutationVersionRef.current += 1;
      cycleDraftsRef.current = [...cycleDraftsRef.current.filter((item) => item.workout.id !== workoutId), { ...next, startTime: now }];
      setCycleProgress(updated);
      setActiveSnapshot(next);
      setActiveWorkout(next.workout);
      setStartTime(now);
      setDraftResults(null);
      setPreviousSets(null);
      setFinishError(null);
      setResetError(null);
      if (firebaseUid) {
        void queueSessionMutation(`cycle:${workoutId}`, () => resetCycleSessionDraft(firebaseUid, activeSnapshot, { ...next, startTime: now }))
          .catch((error) => setDataLoadError(String(error)));
        void loadPreviousSets(firebaseUid, workoutId, next);
      }
    } catch (error) {
      setResetError(error instanceof Error ? error.message : String(error));
    }
  }, [activeSnapshot, configs, definitions, firebaseUid, loadPreviousSets, queueSessionMutation, startTime]);

  const loadExercisesData = useCallback(async (
    userId: string,
    connectionGeneration: number,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    const loaded = await readConfigZone(userId, source);
    if (
      connectedUserRef.current !== userId
      || connectionGenerationRef.current !== connectionGeneration
    ) return;
    if (!loaded) {
      if (source === 'server') return;
      setNeedsSetup(true);
      return;
    }
    setConfigs(loaded);
    setNeedsSetup(false);
  }, []);

  const loadWorkoutDefinitionsData = useCallback(async (
    userId: string,
    connectionGeneration: number,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    let loaded = await readWorkoutDefs(userId, undefined, source);
    if (
      connectedUserRef.current !== userId
      || connectionGenerationRef.current !== connectionGeneration
    ) return;
    if (!loaded) {
      if (source === 'server') return;
      loaded = [];
      setShowDefaultWorkoutImportPrompt(true);
      setDefaultWorkoutImportError(null);
    } else {
      setShowDefaultWorkoutImportPrompt(false);
      setDefaultWorkoutImportError(null);
    }
    setDefinitions(loaded);
  }, []);

  const handleImportDefaultWorkouts = useCallback(async () => {
    if (!firebaseUid) {
      setDefaultWorkoutImportError('Cannot import defaults right now. Sign in to Stronger and try again.');
      return;
    }
    const userId = firebaseUid;
    const defaultsToImport = createDefaultWorkoutImportDrafts(workoutDefinitions, generateStrongerId);
    try {
      await writeDefaultWorkoutDefs(userId, defaultsToImport);
      if (connectedUserRef.current !== userId) return;
      const updatedDefinitions = [
        ...definitionsRef.current,
        ...defaultsToImport,
      ];
      setDefinitions(updatedDefinitions);
      setWorkouts(buildWorkoutsFromConfigs(configs, updatedDefinitions, { roundWarmupPlateMath: roundWarmupPlateMathRef.current }));
      setShowDefaultWorkoutImportPrompt(false);
      setDefaultWorkoutImportError(null);
    } catch (error) {
      if (connectedUserRef.current !== userId) return;
      setDefaultWorkoutImportError(error instanceof Error ? error.message : String(error));
    }
  }, [firebaseUid, configs]);

  const handleDismissDefaultWorkoutImportPrompt = useCallback(() => {
    setShowDefaultWorkoutImportPrompt(false);
    setDefaultWorkoutImportError(null);
  }, []);

  const handleShowDefaultWorkoutImportPrompt = useCallback(() => {
    setShowDefaultWorkoutImportPrompt(true);
    setDefaultWorkoutImportError(null);
  }, []);

  const loadCardioActivitiesData = useCallback(async (
    userId: string,
    connectionGeneration: number,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    let loaded = await readCardioActivities(userId, source);
    if (
      connectedUserRef.current !== userId
      || connectionGenerationRef.current !== connectionGeneration
    ) return;
    if (!loaded) {
      if (source === 'server') return;
      const defaults = [...defaultCardioActivities];
      setCardioActivities(defaults);
      void writeDefaultCardioActivities(userId, defaults)
        .catch((error) => console.error('Unable to persist default cardio activities:', error));
      return;
    }
    setCardioActivities(loaded);
  }, []);

  // Schedule handlers
  const loadFlagsData = useCallback(async (
    userId: string,
    window?: DateWindow,
    required = false,
    connectionGeneration = connectionGenerationRef.current,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    const state = flagsStateRef.current;
    const readVersion = state.version;
    try {
      const flags = await readFlags(userId, window, source);
      if (
        connectedUserRef.current !== userId
        || connectionGenerationRef.current !== connectionGeneration
      ) return;
      setDayFlags(state.load(flags, window, readVersion));
    } catch (error) {
      if (window && required) throw error;
      // Silently ignore — flags data is optional
    }
  }, []);

  const loadWorkoutScheduleData = useCallback(async (
    userId: string,
    window?: DateWindow,
    required = false,
    connectionGeneration = connectionGenerationRef.current,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    const state = scheduleStateRef.current;
    const readVersion = state.version;
    try {
      const schedule = await readWorkoutSchedule(userId, window, source);
      if (
        connectedUserRef.current !== userId
        || connectionGenerationRef.current !== connectionGeneration
      ) return;
      setWorkoutSchedule(state.load(schedule, window, readVersion));
    } catch (error) {
      if (window && required) throw error;
      // Silently ignore — schedule data is optional
    }
  }, []);

  const loadLogData = useCallback(async (
    userId: string,
    scope: YearBucketReadScope = 'all',
    connectionGeneration = connectionGenerationRef.current,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    try {
      const rows = await readLogZone(userId, scope, source);
      if (
        connectedUserRef.current !== userId
        || connectionGenerationRef.current !== connectionGeneration
      ) return;
      if (source === 'server' && rows.length === 0) return;
      setLogRows((existing) => mergeYearScopedEntries(existing, rows, scope));
      logScopesLoadedRef.current.add(scope);
    } catch {
      // Silently ignore — log data is optional for calendar history
    }
  }, []);

  const loadSettingsData = useCallback(async (
    userId: string,
    connectionGeneration = connectionGenerationRef.current,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    try {
      const settings = await readSettings(userId, source);
      if (
        connectedUserRef.current !== userId
        || connectionGenerationRef.current !== connectionGeneration
      ) return;
      if (source === 'server' && settings.size === 0) return;
      settingsRef.current = settings;
      setStravaGoals(goalsFromSettings(settings));
      setWithingsGoals(bodyGoalsFromSettings(settings));
      setLiftGoals(liftGoalsFromSettings(settings));
      const parsed = appSettingsFromMap(settings);
      roundWarmupPlateMathRef.current = parsed.roundWarmupPlateMath;
      setAppSettings(parsed);
      setCalendarSyncId(settings.get(CALENDAR_SYNC_ID_SETTING)?.trim() || null);
    } catch {
      // Silently ignore — settings data is optional
    } finally {
      if (
        connectedUserRef.current === userId
        && connectionGenerationRef.current === connectionGeneration
      ) setSettingsLoaded(true);
    }
  }, []);

  const loadGarminData = useCallback(async (
    userId: string,
    scope: YearBucketReadScope = 'all',
    connectionGeneration = connectionGenerationRef.current,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    try {
      const activities = await readGarminActivities(userId, scope, source);
      if (
        connectedUserRef.current !== userId
        || connectionGenerationRef.current !== connectionGeneration
      ) return;
      if (source === 'server' && activities.length === 0) return;
      setGarminActivities((existing) => mergeYearScopedEntries(existing, activities, scope));
    } catch {
      // Silently ignore — Garmin data is optional
    }
  }, []);

  const loadWellnessData = useCallback(async (
    userId: string,
    scope: YearBucketReadScope = 'all',
    connectionGeneration = connectionGenerationRef.current,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    try {
      const entries = await readGarminWellnessEntries(userId, scope, source);
      if (
        connectedUserRef.current !== userId
        || connectionGenerationRef.current !== connectionGeneration
      ) return;
      if (source === 'server' && entries.length === 0) return;
      setWellnessEntries((existing) => mergeYearScopedEntries(existing, entries, scope));
    } catch {
      // Silently ignore — wellness data is optional
    }
  }, []);

  const loadWithingsData = useCallback(async (
    userId: string,
    scope: YearBucketReadScope = 'all',
    connectionGeneration = connectionGenerationRef.current,
    source: FirestoreReadSource = 'cacheFirst',
  ) => {
    try {
      const measurements = await readWithingsMeasurements(userId, scope, source);
      if (
        connectedUserRef.current !== userId
        || connectionGenerationRef.current !== connectionGeneration
      ) return;
      if (source === 'server' && measurements.length === 0) return;
      setWithingsMeasurements((existing) => mergeYearScopedEntries(existing, measurements, scope));
    } catch {
      // Silently ignore — Withings data is optional
    }
  }, []);

  const loadCalendarWindow = useCallback((requestedWindow: DateWindow): Promise<void> => {
    const userId = firebaseUid;
    if (!userId) return Promise.resolve();
    const generation = connectionGenerationRef.current;
    const pending = calendarWindowLoadRef.current.then(async () => {
      if (connectedUserRef.current !== userId || connectionGenerationRef.current !== generation) return;
      const current = calendarWindowRef.current;
      const scheduleState = scheduleStateRef.current;
      const flagsState = flagsStateRef.current;
      const scheduleVersion = scheduleState.version;
      const flagsVersion = flagsState.version;
      const source = navigator.onLine ? 'server' : 'cache';
      const [schedule, flags] = await withTimeout(Promise.all([
        readWorkoutSchedule(userId, requestedWindow, source),
        readFlags(userId, requestedWindow, source),
      ]), FIREBASE_LOAD_TIMEOUT_MS, 'Loading calendar dates timed out. Try again.');
      if (connectedUserRef.current !== userId || connectionGenerationRef.current !== generation) return;
      setWorkoutSchedule(scheduleState.load(schedule, requestedWindow, scheduleVersion));
      setDayFlags(flagsState.load(flags, requestedWindow, flagsVersion));
      calendarWindowRef.current = {
        startDate: requestedWindow.startDate < current.startDate ? requestedWindow.startDate : current.startDate,
        endDate: requestedWindow.endDate > current.endDate ? requestedWindow.endDate : current.endDate,
      };
    });
    calendarWindowLoadRef.current = pending.catch(() => undefined);
    return pending;
  }, [firebaseUid]);

  const handleScheduleAssign = useCallback(
    (date: string, workoutId: string, occurrenceId?: string) => {
      const userId = firebaseUid;
      void queueCalendarMutation(async () => {
        const window = { startDate: date, endDate: addDateDays(date, 1) };
        const persisted = scheduleStateRef.current.mutationBase(userId
          ? await readWorkoutSchedule(userId, window, 'cache')
          : undefined, window);
        if (userId && connectedUserRef.current !== userId) return;
        const opportunity = createScheduleOpportunity(date, workoutId);
        const updatedDate = [...persisted, { ...opportunity, strongerId: occurrenceId ?? opportunity.strongerId ?? generateStrongerId() }];
        const state = scheduleStateRef.current;
        setWorkoutSchedule(state.update(updatedDate, window, [date], true));
        try {
          if (userId) await writeWorkoutScheduleDates(userId, updatedDate, [date]);
        } finally {
          state.finishMutation([date]);
        }
      });
    },
    [queueCalendarMutation, firebaseUid],
  );

  const handleBulkSchedule = useCallback(
    (entries: WorkoutScheduleEntry[]) => {
      const userId = firebaseUid;
      void queueCalendarMutation(async () => {
        const changedDates = [...new Set(entries.map((entry) => entry.date))].sort();
        if (changedDates.length === 0) return;
        const window = {
          startDate: changedDates[0],
          endDate: addDateDays(changedDates[changedDates.length - 1], 1),
        };
        const persisted = scheduleStateRef.current.mutationBase(userId
          ? await readWorkoutSchedule(userId, window, 'cache')
          : undefined, window);
        if (userId && connectedUserRef.current !== userId) return;
        const datesToRest = new Set(
          entries.filter((entry) => entry.workoutId === '__rest__').map((entry) => entry.date),
        );
        const toAdd = entries.filter((entry) => entry.workoutId !== '__rest__');
        let updatedRange = persisted.map((entry) => {
          if (datesToRest.has(entry.date) && entry.workoutId) {
            return { ...entry, workoutId: '' };
          }
          return entry;
        });
        for (const entry of toAdd) {
          const occurrenceId = scheduleOccurrenceId(entry);
          const exists = updatedRange.some(
            (current) => occurrenceId
              ? scheduleOccurrenceId(current) === occurrenceId
              : current.date === entry.date && current.workoutId === entry.workoutId,
          );
          if (!exists) {
            const opportunity = createScheduleOpportunity(entry.date, entry.workoutId);
            updatedRange.push({ ...opportunity, ...entry, strongerId: entry.strongerId ?? entry.occurrenceId ?? opportunity.strongerId ?? generateStrongerId() });
          }
        }
        const state = scheduleStateRef.current;
        setWorkoutSchedule(state.update(updatedRange, window, changedDates, true));
        try {
          if (userId) await writeWorkoutScheduleDates(userId, updatedRange, changedDates);
        } finally {
          state.finishMutation(changedDates);
        }
      });
    },
    [queueCalendarMutation, firebaseUid],
  );

  const handleScheduleRemove = useCallback(
    (date: string, workoutId: string, occurrenceId?: string) => {
      const userId = firebaseUid;
      void queueCalendarMutation(async () => {
        const window = { startDate: date, endDate: addDateDays(date, 1) };
        const persisted = scheduleStateRef.current.mutationBase(userId
          ? await readWorkoutSchedule(userId, window, 'cache')
          : undefined, window);
        if (userId && connectedUserRef.current !== userId) return;
        let blanked = false;
        const updatedDate = persisted.map((entry) => {
          if (!blanked && entry.workoutId === workoutId && (!occurrenceId || scheduleOccurrenceId(entry) === occurrenceId)) {
            blanked = true;
            return { ...entry, workoutId: '' };
          }
          return entry;
        });
        if (!blanked) return;
        const state = scheduleStateRef.current;
        setWorkoutSchedule(state.update(updatedDate, window, [date], true));
        try {
          if (userId) await writeWorkoutScheduleDates(userId, updatedDate, [date]);
        } finally {
          state.finishMutation([date]);
        }
      });
    },
    [queueCalendarMutation, firebaseUid],
  );

  const handleUpdateLabel = useCallback(
    (date: string, workoutId: string, label: string, occurrenceId?: string) => {
      const trimmed = label.trim();
      const userId = firebaseUid;
      void queueCalendarMutation(async () => {
        const window = { startDate: date, endDate: addDateDays(date, 1) };
        const persisted = scheduleStateRef.current.mutationBase(userId
          ? await readWorkoutSchedule(userId, window, 'cache')
          : undefined, window);
        if (userId && connectedUserRef.current !== userId) return;
        let updated = false;
        const updatedDate = persisted.map((entry) => {
          if (!updated && entry.workoutId === workoutId && (!occurrenceId || scheduleOccurrenceId(entry) === occurrenceId)) {
            updated = true;
            return { ...entry, ...(trimmed ? { label: trimmed } : { label: undefined }) };
          }
          return entry;
        });
        if (!updated) return;
        const state = scheduleStateRef.current;
        setWorkoutSchedule(state.update(updatedDate, window, [date], true));
        try {
          if (userId) await writeWorkoutScheduleDates(userId, updatedDate, [date]);
        } finally {
          state.finishMutation([date]);
        }
      });
    },
    [queueCalendarMutation, firebaseUid],
  );

  const handleUpdateFlags = useCallback(
    (date: string, key: keyof DayFlags) => {
      const userId = firebaseUid;
      void queueCalendarMutation(async () => {
        const window = { startDate: date, endDate: addDateDays(date, 1) };
        const persisted = flagsStateRef.current.mutationBase(userId
          ? await readFlags(userId, window, 'cache')
          : undefined, window);
        if (userId && connectedUserRef.current !== userId) return;
        const currentFlags = persisted[0]?.flags ?? {
          home: false,
          elsewhere: false,
          travel: false,
          visitors: false,
          alcohol: false,
          blocked: false,
        };
        const locationKeys: Array<keyof DayFlags> = ['home', 'elsewhere', 'travel'];
        let flags: DayFlags;
        if (locationKeys.includes(key)) {
          const currentLocation = currentFlags.travel
            ? 'travel'
            : currentFlags.elsewhere
              ? 'elsewhere'
              : 'home';
          flags = {
            ...currentFlags,
            home: false,
            elsewhere: false,
            travel: false,
            [key]: currentLocation !== key,
          };
        } else {
          flags = { ...currentFlags, [key]: !currentFlags[key] };
        }
        const hasFlags = Object.values(flags).some(Boolean);
        const updatedDate = hasFlags ? [{ date, flags }] : [];
        const state = flagsStateRef.current;
        setDayFlags(state.update(updatedDate, window, [date], true));
        try {
          if (userId) await writeFlagDates(userId, updatedDate, [date]);
        } finally {
          state.finishMutation([date]);
        }
      });
    },
    [queueCalendarMutation, firebaseUid],
  );

  const handleCalendarOpenWorkout = useCallback(
    (workoutId: string, occurrenceId?: string) => {
      const match = workouts.find((w) => w.id === workoutId);
      if (match) {
        handleSelectWorkout(match, occurrenceId);
      }
    },
    [workouts, handleSelectWorkout],
  );

  const handleSyncCalendar = useCallback(
    (calendarId: string): Promise<CalendarSyncResult> => queueCalendarMutation(async () => {
      const syncUserId = firebaseUid;
      if (!syncUserId) throw new Error('Not connected to Firebase.');
      if (!navigator.onLine) throw new Error('Google Calendar sync is unavailable while offline.');
      if (calendarSyncId && calendarSyncId !== calendarId) {
        throw new Error(
          'This Stronger account is linked to a different Google Calendar. '
          + 'Select the configured calendar before syncing.',
        );
      }
      const persistedSchedule = scheduleStateRef.current.mutationBase(await readWorkoutSchedule(syncUserId));
      if (connectedUserRef.current !== syncUserId) {
        throw new Error('Firebase user changed during calendar sync.');
      }
      const resolveWorkoutName = (workoutId: string): string | null => {
        if (workoutId === REST_ID) return 'Rest';
        if (workoutId.startsWith('cardio:')) {
          const cardioId = workoutId.slice('cardio:'.length);
          const c = cardioActivities.find((a) => a.id === cardioId);
          return c?.name ?? null;
        }
        const w = workouts.find((wk) => wk.id === workoutId);
        return w?.name ?? null;
      };

      const resolveWorkoutId = (name: string): string | null => {
        if (name === 'Rest') return REST_ID;
        // Try strength workouts first
        const w = workouts.find((wk) => wk.name === name);
        if (w) return w.id;
        // Try cardio activities
        const c = cardioActivities.find((a) => a.name === name);
        if (c) return `cardio:${c.id}`;
        return null;
      };

      const scheduleWithIds = persistedSchedule.map((entry) =>
        entry.workoutId && !entry.strongerId
          ? { ...entry, strongerId: entry.occurrenceId ?? generateStrongerId() }
          : entry,
      );
      if (scheduleWithIds.some((entry, index) => entry !== persistedSchedule[index])) {
        await writeWorkoutScheduleDates(
          syncUserId,
          scheduleWithIds,
          new Set(scheduleWithIds.map((entry) => entry.date)),
        );
        if (connectedUserRef.current !== syncUserId) throw new Error('Firebase user changed during calendar sync.');
        setWorkoutSchedule(scheduleStateRef.current.update(scheduleWithIds));
      }

      const hasLinkedEntries = scheduleWithIds.some((entry) => Boolean(entry.calendarEventId));
      const { updatedSchedule, result, calendarVerified } = await syncScheduleWithCalendar(
        calendarId,
        scheduleWithIds,
        resolveWorkoutName,
        resolveWorkoutId,
        {
          allowRemoteDeletions: calendarSyncId === calendarId,
          requireLinkedMatch: !calendarSyncId && hasLinkedEntries,
        },
      );

      if (connectedUserRef.current !== syncUserId) throw new Error('Firebase user changed during calendar sync.');
      if (!calendarVerified) return result;
      await writeWorkoutScheduleDates(
        syncUserId,
        updatedSchedule,
        new Set([
          ...scheduleWithIds.map((entry) => entry.date),
          ...updatedSchedule.map((entry) => entry.date),
        ]),
      );
      if (!calendarSyncId) {
        const latestSettings = await readSettings(syncUserId);
        latestSettings.set(CALENDAR_SYNC_ID_SETTING, calendarId);
        await writeSettings(syncUserId, latestSettings);
        if (connectedUserRef.current !== syncUserId) throw new Error('Firebase user changed during calendar sync.');
        settingsRef.current = latestSettings;
        setCalendarSyncId(calendarId);
      }
      setWorkoutSchedule(scheduleStateRef.current.update(updatedSchedule));
      return result;
    }),
    [queueCalendarMutation, workouts, cardioActivities, firebaseUid, calendarSyncId],
  );

  const handleClearSchedule = useCallback(
    (options: ClearOptions): Promise<ClearResult> => {
      return queueCalendarMutation(async () => {
        const { startDate, weeks, clearFlags: shouldClearFlags, clearSchedule: shouldClearSchedule } = options;
        const result: ClearResult = { flagsCleared: 0, scheduleCleared: 0, calendarEventsDeleted: 0, errors: [] };
        const calendarId = shouldClearSchedule ? calendarSyncId : null;
        let calendarAuthorized = false;
        if (calendarId) {
          try {
            await authorizeCalendar();
            calendarAuthorized = true;
          } catch (err) {
            result.errors.push(`Could not authorize Google Calendar cleanup: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // Compute date range
        const [sy, sm, sd] = startDate.split('-').map(Number);
        const start = new Date(sy, sm - 1, sd);
        const dateSet = new Set<string>();
        for (let i = 0; i < weeks * 7; i++) {
          const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
          const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          dateSet.add(dateStr);
        }
        // End date for calendar API queries (one day past the range)
        const rangeEnd = new Date(sy, sm - 1, sd + weeks * 7);
        const endDate = `${rangeEnd.getFullYear()}-${String(rangeEnd.getMonth() + 1).padStart(2, '0')}-${String(rangeEnd.getDate()).padStart(2, '0')}`;
        const dateWindow = { startDate, endDate };
        const [loadedFlags, loadedSchedule] = await Promise.all([
          shouldClearFlags && firebaseUid
            ? readFlags(firebaseUid, dateWindow)
            : Promise.resolve([]),
          shouldClearSchedule && firebaseUid
            ? readWorkoutSchedule(firebaseUid, dateWindow)
            : Promise.resolve([]),
        ]);
        if (firebaseUid && connectedUserRef.current !== firebaseUid) {
          throw new Error('Firebase user changed while clearing the calendar.');
        }
        const persistedFlags = flagsStateRef.current.mutationBase(loadedFlags, dateWindow);
        const persistedSchedule = scheduleStateRef.current.mutationBase(loadedSchedule, dateWindow);
        // Clear flags
        if (shouldClearFlags) {
          const before = persistedFlags.length;
          const updatedFlags = persistedFlags.filter((e) => !dateSet.has(e.date));
          result.flagsCleared = before - updatedFlags.length;
          const state = flagsStateRef.current;
          setDayFlags(state.update(updatedFlags, dateWindow, dateSet, true));
          if (firebaseUid) {
            try {
              await writeFlagDates(firebaseUid, updatedFlags, dateSet);
            } catch (err) {
              result.errors.push(`Failed to write flags: ${err instanceof Error ? err.message : String(err)}`);
            }
            state.finishMutation(dateSet);
          }
        }

        // Clear workout schedule
        if (shouldClearSchedule) {
          // Collect entries in the date range that have workoutIds
          const entriesToClear = persistedSchedule.filter((e) => dateSet.has(e.date) && e.workoutId);
          result.scheduleCleared = entriesToClear.length;

          // Blank out workoutIds (preserves calendarEventId/strongerId for cleanup)
          const updatedSchedule = persistedSchedule.map((e) => {
            if (dateSet.has(e.date) && e.workoutId) {
              return { ...e, workoutId: '' };
            }
            return e;
          });

          // Try to delete Google Calendar events for cleared entries
          const deletedEventIds = new Set<string>();
          if (calendarId && calendarAuthorized) {
            const gapi = window.gapi;
            if (gapi) {
              // Delete events we have direct references to
              for (const entry of entriesToClear) {
                if (entry.calendarEventId) {
                  try {
                    await gapi.client.calendar.events.delete({
                      calendarId,
                      eventId: entry.calendarEventId,
                    });
                    deletedEventIds.add(entry.calendarEventId);
                    result.calendarEventsDeleted++;
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    result.errors.push(`Delete event ${entry.calendarEventId}: ${msg}`);
                  }
                }
              }

              // Also delete orphaned Stronger events in the date range that have
              // no schedule entry (e.g., pushed from Planner without sync)
              try {
                const allEvents = await listEventsInRange(calendarId, startDate, endDate);
                for (const calEvent of allEvents) {
                  if (!calEvent.id || deletedEventIds.has(calEvent.id)) continue;
                  if (calEvent.status === 'cancelled') continue;
                  const eventDate = getEventDate(calEvent);
                  if (!eventDate || !dateSet.has(eventDate)) continue;
                  if (!isStrongerEvent(calEvent)) continue;
                  try {
                    await gapi.client.calendar.events.delete({
                      calendarId,
                      eventId: calEvent.id,
                    });
                    result.calendarEventsDeleted++;
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    result.errors.push(`Delete orphaned event ${calEvent.id}: ${msg}`);
                  }
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                result.errors.push(`Failed to list calendar events for orphan cleanup: ${msg}`);
              }
            } else {
              result.errors.push('Google Calendar client did not initialize for cleanup.');
            }
          }

          // After deleting calendar events, remove entries that no longer serve a purpose
          // (those with no workoutId and whose calendar events were deleted or had none)
          const finalSchedule = updatedSchedule.filter((e) => {
            if (!dateSet.has(e.date)) return true; // keep entries outside range
            if (e.workoutId) return true; // keep entries with workoutIds
            // Retain linkage unless the referenced event was confirmed deleted.
            if (e.calendarEventId && !deletedEventIds.has(e.calendarEventId)) return true;
            return false;
          });

          const state = scheduleStateRef.current;
          setWorkoutSchedule(state.update(finalSchedule, dateWindow, dateSet, true));
          if (firebaseUid) {
            try {
              await writeWorkoutScheduleDates(firebaseUid, finalSchedule, dateSet);
            } catch (err) {
              result.errors.push(`Failed to write schedule: ${err instanceof Error ? err.message : String(err)}`);
            }
            state.finishMutation(dateSet);
          }
        }

        return result;
      });
    },
    [queueCalendarMutation, firebaseUid, calendarSyncId],
  );

  const handleUpdateLogRows = useCallback(
    async (sessionDate: string, sessionWorkoutId: string, sessionStartTime: string, updatedRows: ParsedLogRow[]) => {
      const userId = firebaseUid;
      if (!userId) throw new Error('Not connected to Firebase.');
      const sessionKey = `${sessionDate}|${sessionWorkoutId}|${sessionStartTime}`;
      await queueSessionMutation(sessionKey, () =>
        updateLogRows(userId, sessionDate, sessionWorkoutId, sessionStartTime, updatedRows));
      if (connectedUserRef.current !== userId) return;
      setLogRows((prev) => {
        const next = [...prev];
        for (const updated of updatedRows) {
          const idx = next.findIndex(
            (r) =>
              r.date === sessionDate &&
              r.workoutId === sessionWorkoutId &&
              r.startTime === sessionStartTime &&
              r.exerciseName === updated.exerciseName &&
              r.setNumber === updated.setNumber,
          );
          if (idx >= 0) {
            next[idx] = updated;
          }
        }
        return next;
      });
    },
    [queueSessionMutation, firebaseUid],
  );

  const handleDeleteSession = useCallback(
    async (sessionDate: string, sessionWorkoutId: string, sessionStartTime: string) => {
      const userId = firebaseUid;
      if (!userId) throw new Error('Not connected to Firebase.');
      const sessionKey = `${sessionDate}|${sessionWorkoutId}|${sessionStartTime}`;
      await queueSessionMutation(sessionKey, () =>
        deleteLogSession(userId, sessionDate, sessionWorkoutId, sessionStartTime));
      if (connectedUserRef.current !== userId) return;
      setLogRows((prev) =>
        prev.filter(
          (r) =>
            !(r.date === sessionDate && r.workoutId === sessionWorkoutId && r.startTime === sessionStartTime),
        ),
      );
    },
    [queueSessionMutation, firebaseUid],
  );

  const handleViewSession = useCallback((session: LogSession) => {
    setViewingSession(session);
  }, []);

  const handleViewSessionSave = useCallback(
    async (updatedRows: ParsedLogRow[]) => {
      if (!viewingSession) return;
      const { date, workoutId, startTime } = viewingSession.key;
      await handleUpdateLogRows(date, workoutId, startTime, updatedRows);
    },
    [viewingSession, handleUpdateLogRows],
  );

  const handleViewSessionClose = useCallback(() => {
    setViewingSession(null);
  }, []);

  const handleGoToList = useCallback(() => {
    navigateTo({ view: 'list' });
  }, [navigateTo]);

  const handleOpenCalendar = useCallback(() => {
    navigateTo({ view: 'calendar' });
  }, [navigateTo]);

  const handleOpenExercises = useCallback(() => {
    navigateTo({ view: 'exercises' });
  }, [navigateTo]);

  const handleOpenProgress = useCallback(() => {
    navigateTo({ view: 'progress' });
  }, [navigateTo]);

  const handleOpenSettings = useCallback(() => {
    navigateTo({ view: 'settings' });
  }, [navigateTo]);

  const handleOpenGarmin = useCallback(() => {
    navigateTo({ view: 'garmin' });
  }, [navigateTo]);

  const handleOpenGarminActivities = useCallback(() => {
    navigateTo({ view: 'garmin-activities' });
  }, [navigateTo]);

  const handleOpenWellness = useCallback(() => {
    navigateTo({ view: 'wellness' });
  }, [navigateTo]);

  const handleOpenWithings = useCallback(() => {
    navigateTo({ view: 'withings' });
  }, [navigateTo]);

  const handleWithingsGoalChange = useCallback((metric: WithingsMetric, value: number | null) => {
    setWithingsGoals((prev) => {
      const updated = prev.filter((g) => g.metric !== metric);
      if (value !== null) {
        updated.push({ metric, value });
      }
      if (firebaseUid) {
        bodyGoalsToSettings(updated, settingsRef.current);
        void writeSettings(firebaseUid, settingsRef.current).catch(() => {});
      }
      return updated;
    });
  }, [firebaseUid]);

  const handleStravaGoalChange = useCallback((metric: StravaMetric, value: number | null) => {
    setStravaGoals((prev) => {
      const updated = prev.filter((g) => g.metric !== metric);
      if (value !== null) {
        updated.push({ metric, value });
      }
      if (firebaseUid) {
        // Merge goals into settings and write the full settings map
        goalsToSettings(updated, settingsRef.current);
        void writeSettings(firebaseUid, settingsRef.current).catch(() => {});
      }
      return updated;
    });
  }, [firebaseUid]);

  const handleLiftGoalChange = useCallback((liftId: string, weight: number | null) => {
    setLiftGoals((prev) => {
      const updated = prev.filter((g) => g.liftId !== liftId);
      if (weight !== null) {
        updated.push({ liftId, weight });
      }
      if (firebaseUid) {
        liftGoalsToSettings(updated, settingsRef.current);
        void writeSettings(firebaseUid, settingsRef.current).catch(() => {});
      }
      return updated;
    });
  }, [firebaseUid]);

  const handleAppSettingChange = useCallback((key: AppBooleanSettingKey, value: boolean) => {
    setAppSettings((prev) => {
      const updated = { ...prev, [key]: value };
      if (key === 'roundWarmupPlateMath') {
        roundWarmupPlateMathRef.current = value;
      }
      if (firebaseUid) {
        appSettingsToMap(updated, settingsRef.current);
        void writeSettings(firebaseUid, settingsRef.current).catch(() => {});
      }
      return updated;
    });
  }, [firebaseUid]);

  const handleAppNumericSettingChange = useCallback((key: AppNumericSettingKey, value: number) => {
    setAppSettings((prev) => {
      const updated = { ...prev, [key]: value };
      if (firebaseUid) {
        appSettingsToMap(updated, settingsRef.current);
        void writeSettings(firebaseUid, settingsRef.current).catch(() => {});
      }
      return updated;
    });
  }, [firebaseUid]);

  // Editor handlers
  const handleEditWorkout = useCallback((workoutId: string) => {
    setDuplicateWorkoutDraft(undefined);
    navigateTo({ view: 'editor', workoutId });
  }, [navigateTo]);

  const handleNewWorkout = useCallback(() => {
    setDuplicateWorkoutDraft(undefined);
    navigateTo({ view: 'editor' });
  }, [navigateTo]);

  const handleDuplicateWorkout = useCallback(
    (workoutId: string) => {
      const source = definitions.find((d) => d.id === workoutId);
      if (!source) return;
      const newId = generateStrongerId();
      const newDef = createDuplicateWorkoutDraft(source, newId);
      setDuplicateWorkoutDraft(newDef);
      navigateTo({ view: 'editor' });
    },
    [definitions, navigateTo],
  );

  const handleShareWorkout = useCallback(
    async (workoutId: string) => {
      const definition = definitions.find((item) => item.id === workoutId);
      if (!definition) return;
      const data = encodeSharedWorkout(definition);
      const url = `${window.location.origin}${window.location.pathname}#/import/${data}`;
      try {
        if (navigator.share) {
          await navigator.share({ title: definition.name, text: 'Import this workout into Stronger', url });
        } else if (navigator.clipboard) {
          await navigator.clipboard.writeText(url);
          window.alert('Workout link copied.');
        } else {
          window.prompt('Copy this workout link:', url);
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        window.prompt('Copy this workout link:', url);
      }
    },
    [definitions],
  );

  const handleCopyDefaultProgram = useCallback((programId: string) => {
    const source = defaultWorkoutLibrary.find((definition) => definition.id === programId);
    if (!source) return;
    setDuplicateWorkoutDraft(createLibraryWorkoutDraft(
      source, generateStrongerId(), definitions.map((definition) => definition.name),
    ));
    navigateTo({ view: 'editor' });
  }, [definitions, navigateTo]);

  const handleImportWorkout = useCallback(
    (shared: SharedWorkout) => {
      const imported: WorkoutDefinition = {
        ...shared,
        id: generateStrongerId(),
        name: getImportedWorkoutName(shared.name, definitions.map((item) => item.name)),
      };
      const updatedDefs = [...definitions, imported];
      setDefinitions(updatedDefs);
      setWorkouts(buildWorkoutsFromConfigs(configs, updatedDefs, { roundWarmupPlateMath: roundWarmupPlateMathRef.current }));
      if (firebaseUid) {
        void writeWorkoutDefs(firebaseUid, updatedDefs);
      }
      navigateTo({ view: 'list' });
    },
    [definitions, configs, firebaseUid, navigateTo],
  );

  const handleDeleteWorkoutFromList = useCallback(
    (workoutId: string) => {
      if (!confirm('Delete this workout?')) return;
      const updatedDefs = definitions.filter((d) => d.id !== workoutId);
      setDefinitions(updatedDefs);
      setWorkouts(buildWorkoutsFromConfigs(configs, updatedDefs, { roundWarmupPlateMath: roundWarmupPlateMathRef.current }));
      if (firebaseUid) {
        void writeWorkoutDefs(firebaseUid, updatedDefs);
      }
    },
    [definitions, configs, firebaseUid],
  );

  const handleToggleFavorite = useCallback(
    (workoutId: string, favorite: boolean) => {
      const updatedDefs = definitions.map((d) =>
        d.id === workoutId ? { ...d, favorite } : d,
      );
      setDefinitions(updatedDefs);
      setWorkouts(buildWorkoutsFromConfigs(configs, updatedDefs, { roundWarmupPlateMath: roundWarmupPlateMathRef.current }));
      if (firebaseUid) {
        void writeWorkoutDefs(firebaseUid, updatedDefs);
      }
    },
    [definitions, configs, firebaseUid],
  );

  const handleCardioSave = useCallback(
    (updated: CardioActivity[]) => {
      setCardioActivities(updated);
      if (firebaseUid) {
        void writeCardioActivities(firebaseUid, updated);
      }
    },
    [firebaseUid],
  );

  const handleEditorCancel = useCallback(() => {
    setDuplicateWorkoutDraft(undefined);
    navigateTo({ view: 'list' });
  }, [navigateTo]);

  const handleDeleteWorkout = useCallback(
    (workoutId: string) => {
      const updatedDefs = definitions.filter((d) => d.id !== workoutId);
      setDefinitions(updatedDefs);
      setWorkouts(buildWorkoutsFromConfigs(configs, updatedDefs, { roundWarmupPlateMath: roundWarmupPlateMathRef.current }));
      if (firebaseUid) {
        void writeWorkoutDefs(firebaseUid, updatedDefs);
      }
      navigateTo({ view: 'list' });
    },
    [definitions, configs, firebaseUid, navigateTo],
  );

  // Exercise editor handlers
  const handleEditExercise = useCallback((exerciseId: string) => {
    navigateTo({ view: 'exerciseEditor', exerciseId });
  }, [navigateTo]);

  const handleNewExercise = useCallback(() => {
    navigateTo({ view: 'exerciseEditor' });
  }, [navigateTo]);

  const handleExerciseEditorCancel = useCallback(() => {
    navigateTo({ view: 'exercises' });
  }, [navigateTo]);

  const handleExerciseSave = useCallback(
    (config: LiftConfig) => {
      const isNew = !configs.some((c) => c.id === config.id);
      const updatedConfigs = isNew
        ? [...configs, config]
        : configs.map((c) => (c.id === config.id ? config : c));

      setConfigs(updatedConfigs);
      setWorkouts(buildWorkoutsFromConfigs(updatedConfigs, definitions, { roundWarmupPlateMath: roundWarmupPlateMathRef.current }));

      if (firebaseUid) {
        void writeConfigValues(firebaseUid, updatedConfigs);
      }

      navigateTo({ view: 'exercises' });
    },
    [configs, definitions, firebaseUid, navigateTo],
  );

  const handleEditorSave = useCallback(
    (definition: WorkoutDefinition) => {
      const isNew = !definitions.some((d) => d.id === definition.id);
      const updatedDefs = isNew
        ? [...definitions, definition]
        : definitions.map((d) => (d.id === definition.id ? definition : d));

      setDefinitions(updatedDefs);
      setWorkouts(buildWorkoutsFromConfigs(configs, updatedDefs, { roundWarmupPlateMath: roundWarmupPlateMathRef.current }));

      if (firebaseUid) {
        void writeWorkoutDefs(firebaseUid, updatedDefs);
      }

      setDuplicateWorkoutDraft(undefined);
      navigateTo({ view: 'list' });
    },
    [definitions, configs, firebaseUid, navigateTo],
  );

  // Deep-link resolution: when auth completes and workouts are loaded,
  // check if the URL contains a workout ID and auto-select it.
  // If a draft exists in localStorage for this workout, restore startTime
  // and set results so the user doesn't lose progress after a refresh.
  useEffect(() => {
    if (!sessionReady || priorityLoadPending || dataLoadError || workouts.length === 0) return;
    if (route.view !== 'workout') return;
    // Already showing the right workout — nothing to do
    if (activeWorkout?.id === route.workoutId) return;

    const match = workouts.find((w) => w.id === route.workoutId);
    if (match) {
      handleSelectWorkout(match);
    } else {
      // Invalid workout ID — redirect to list
      replaceTo({ view: 'list' });
    }
  }, [sessionReady, priorityLoadPending, dataLoadError, workouts, route, activeWorkout?.id, handleSelectWorkout, replaceTo]);

  // Sync state when the user presses the browser back button:
  // if the URL changed to list while a workout is active, clear React state
  // but preserve the localStorage draft/timer so the user can resume later.
  useEffect(() => {
    if (route.view === 'list' && activeWorkout && !progressionProposals) {
      setActiveWorkout(null);
      setStartTime(null);
      setPreviousSets(null);
      setDraftResults(null);
    }
  }, [route, activeWorkout, progressionProposals]);

  useEffect(() => {
    if (route.view !== 'editor' && duplicateWorkoutDraft) {
      setDuplicateWorkoutDraft(undefined);
    }
  }, [route.view, duplicateWorkoutDraft]);

  const executeDatasetLoad = useCallback((
    request: FirebaseLoadRequest,
    userId: string,
    connectionGeneration: number,
    phase: 'priority' | 'deferred',
    source: FirestoreReadSource = 'cacheFirst',
  ): Promise<void> => {
    const { dataset, scope } = request;
    const window = scope === 'initialWindow' ? calendarWindowRef.current : undefined;
    const yearScope: YearBucketReadScope = scope === 'initialWindow' ? 'all' : scope;
    switch (dataset) {
      case 'exercises': return loadExercisesData(userId, connectionGeneration, source);
      case 'workouts': return loadWorkoutDefinitionsData(userId, connectionGeneration, source);
      case 'cycleProgress': {
        const mutationVersion = cycleMutationVersionRef.current;
        return Promise.all([...sessionMutationRef.current.values()])
          .then(() => Promise.all([readCycleProgress(userId, source), readCycleDrafts(userId, source)]))
          .then(([progress, drafts]) => {
            if (connectedUserRef.current !== userId || connectionGenerationRef.current !== connectionGeneration
              || cycleMutationVersionRef.current !== mutationVersion) return;
            // Last committed entity mutation wins. Only discard reads overtaken by a local write.
            cycleProgressRef.current = progress;
            setCycleProgress(progress);
            cycleDraftsRef.current = drafts.filter((draft) => progress.find((item) => item.workoutId === draft.workout.id)?.lastSessionId !== draft.id);
          });
      }
      case 'cardioActivities': return loadCardioActivitiesData(userId, connectionGeneration, source);
      case 'schedule': return loadWorkoutScheduleData(
        userId,
        window,
        phase === 'priority',
        connectionGeneration,
        source,
      );
      case 'dayFlags': return loadFlagsData(
        userId,
        window,
        phase === 'priority',
        connectionGeneration,
        source,
      );
      case 'workoutSessions': return loadLogData(userId, yearScope, connectionGeneration, source);
      case 'settings': return loadSettingsData(userId, connectionGeneration, source);
      case 'garminActivities': return loadGarminData(userId, yearScope, connectionGeneration, source);
      case 'garminWellness': return loadWellnessData(userId, yearScope, connectionGeneration, source);
      case 'withingsMeasurements': return loadWithingsData(userId, yearScope, connectionGeneration, source);
    }
  }, [
    loadCardioActivitiesData,
    loadExercisesData,
    loadFlagsData,
    loadGarminData,
    loadLogData,
    loadSettingsData,
    loadWellnessData,
    loadWithingsData,
    loadWorkoutDefinitionsData,
    loadWorkoutScheduleData,
  ]);

  const loadDataset = useCallback((
    request: FirebaseLoadRequest,
    userId: string,
    connectionGeneration: number,
    phase: 'priority' | 'deferred',
  ): Promise<void> => {
    const key = firebaseLoadKey(request, userId, connectionGeneration);
    if (completedDataLoadsRef.current.has(key)) return Promise.resolve();
    const existing = dataLoadsRef.current.get(key);
    if (existing) return existing;
    const pending = withTimeout(
      executeDatasetLoad(request, userId, connectionGeneration, phase),
      FIREBASE_LOAD_TIMEOUT_MS,
      `Loading ${request.dataset} timed out. Check your connection and retry.`,
    ).then(() => {
      completedDataLoadsRef.current.add(key);
    }).catch((error) => {
      completedDataLoadsRef.current.delete(key);
      if (!navigator.onLine) {
        throw new Error('No cached data is available yet. Connect once to finish setting up offline mode.');
      }
      throw error;
    }).finally(() => {
      dataLoadsRef.current.delete(key);
    });
    dataLoadsRef.current.set(key, pending);
    return pending;
  }, [executeDatasetLoad]);

  useEffect(() => {
    if (!firebaseUid) return;
    const queueKey = `${firebaseUid}:${route.view}:${onlineGeneration}`;
    if (loadQueueKeyRef.current === queueKey) return;
    loadQueueKeyRef.current = queueKey;
    const generation = ++loadQueueGenerationRef.current;
    const userId = firebaseUid;
    const connectionGeneration = connectionGenerationRef.current;
    const queue = buildFirebaseLoadQueue(route.view);
    const needsPriorityLoad = queue.priority.some(
      (request) => !completedDataLoadsRef.current.has(
        firebaseLoadKey(request, userId, connectionGeneration),
      ),
    );
    setPriorityLoadPending(needsPriorityLoad);
    setDataLoadError(null);
    void runFirebaseLoadQueue(
      queue,
      (request, phase) => loadDataset(request, userId, connectionGeneration, phase),
      async () => {
        if (
          connectedUserRef.current !== userId
          || loadQueueGenerationRef.current !== generation
        ) return;
        setPriorityLoadPending(false);
        if (navigator.onLine) {
          void Promise.allSettled(queue.priority.map((request) =>
            withTimeout(
              executeDatasetLoad(request, userId, connectionGeneration, 'deferred', 'server'),
              FIREBASE_LOAD_TIMEOUT_MS,
              `Refreshing ${request.dataset} timed out.`,
            )));
        }
        void withTimeout(
          ensureUser(userId),
          FIREBASE_LOAD_TIMEOUT_MS,
          'Updating your account timed out.',
        ).catch((error) => console.error('Unable to update Firebase user metadata:', error));
      },
      (request, reason) => {
        console.warn(`Deferred Firebase load failed for ${request.dataset}:`, reason);
      },
      async (request) => {
        if (!navigator.onLine || connectedUserRef.current !== userId) return;
        await withTimeout(
          executeDatasetLoad(request, userId, connectionGeneration, 'deferred', 'server'),
          FIREBASE_LOAD_TIMEOUT_MS,
          `Caching ${request.dataset} timed out.`,
        );
      },
    ).catch((reason) => {
      if (
        connectedUserRef.current !== userId
        || loadQueueGenerationRef.current !== generation
      ) return;
      setPriorityLoadPending(false);
      setDataLoadError(reason instanceof Error ? reason.message : String(reason));
    });
  }, [executeDatasetLoad, loadDataset, onlineGeneration, route.view, firebaseUid]);

  // Rebuild computed workouts whenever roundWarmupPlateMath changes so warmup weights update immediately.
  useEffect(() => {
    if (configs.length > 0) {
      setWorkouts(previewCycles(configs, definitions, cycleProgress, { roundWarmupPlateMath: appSettings.roundWarmupPlateMath }));
    }
  }, [appSettings.roundWarmupPlateMath, configs, definitions, cycleProgress]);

  useEffect(() => {
    definitionsRef.current = definitions;
  }, [definitions]);

  useEffect(() => {
    const redirect = getSettingsRouteRedirect(route, settingsLoaded, appSettings);
    if (redirect) replaceTo(redirect);
  }, [
    route.view,
    settingsLoaded,
    appSettings.showCalendarTab,
    appSettings.showGarminTab,
    replaceTo,
  ]);

  // Gate: require a restored Firebase session before showing workouts
  if (!sessionReady) {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
        />
      </>
    );
  }

  if (draftConflict) {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          hideConnectedUi
        />
        <div className="auth-screen">
          <h1 className="app-title">Recover {draftConflict.workout.name}</h1>
          <p className="auth-error">This saved workout does not match current cycle progress.</p>
          <p className="subtitle">
            Start a new workout from your current cycle position using the latest exercise weights.
            This replaces unfinished drafts for this workout only. Completed history, other workouts,
            and exercise settings are not changed.
          </p>
          {draftRecoveryError && <p className="auth-error" role="alert">{draftRecoveryError}</p>}
          <button className="btn-primary" onClick={() => {
            if (window.confirm(`Discard unfinished results for ${draftConflict.workout.name} and start a new workout? Completed history and current cycle position will be kept.`)) {
              handleSelectWorkout(draftConflict.workout, draftConflict.occurrenceId, true);
            }
          }}>Discard saved draft and start new</button>
          <button className="btn-link" onClick={() => {
            setDraftConflict(null);
            setDraftRecoveryError(null);
            navigateTo({ view: 'list' });
          }}>Back to workouts</button>
        </div>
      </>
    );
  }

  if (dataLoadError) {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          hideConnectedUi
        />
        <div className="auth-screen">
          <p className="auth-error">{dataLoadError}</p>
          <button className="btn-primary" onClick={() => window.location.reload()}>Retry</button>
          <button className="btn-link" onClick={() => void handleSignOut()}>Sign out</button>
        </div>
      </>
    );
  }

  if (priorityLoadPending) {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          hideConnectedUi
        />
        <div className="auth-screen"><p className="auth-status">Loading workout data…</p></div>
      </>
    );
  }

  // Show setup page for first-time users (empty config zone)
  if (needsSetup) {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          hideConnectedUi
        />
        <SetupPage
          onConfirm={handleSetupConfirm}
        />
      </>
    );
  }

  const onOpenCalendar = appSettings.showCalendarTab ? handleOpenCalendar : undefined;
  const onOpenGarmin = appSettings.showGarminTab ? handleOpenGarmin : undefined;
  const onOpenWellness = appSettings.showGarminTab ? handleOpenWellness : undefined;
  const onOpenGarminActivities = appSettings.showGarminTab ? handleOpenGarminActivities : undefined;
  const onOpenWithings = undefined;

  if (route.view === 'import') {
    const shared = decodeSharedWorkout(route.data);
    const importedName = shared
      ? getImportedWorkoutName(shared.name, definitions.map((item) => item.name))
      : null;
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <section className="workout-import" aria-labelledby="workout-import-title">
          {shared ? (
            <>
              <h1 id="workout-import-title">Import workout?</h1>
              <p><strong>{shared.name}</strong></p>
              <p className="workout-import-details">
                {shared.templates.length} {shared.templates.length === 1 ? 'exercise' : 'exercises'}
                {importedName !== shared.name && <> · Will be named <strong>{importedName}</strong></>}
              </p>
              <div className="workout-import-actions">
                <button className="btn-link" onClick={() => navigateTo({ view: 'list' })}>Cancel</button>
                <button className="btn-primary" onClick={() => handleImportWorkout(shared)}>Import</button>
              </div>
            </>
          ) : (
            <>
              <h1 id="workout-import-title">Invalid workout link</h1>
              <p className="workout-import-details">This shared workout could not be read.</p>
              <button className="btn-primary" onClick={() => navigateTo({ view: 'list' })}>Back to workouts</button>
            </>
          )}
        </section>
      </>
    );
  }

  // Show progression review / confirm page after clicking Finish
  if (progressionProposals && pendingFinish) {
    const totalSets = pendingFinish.results.flat().length;
    const completedSets = pendingFinish.results.flat().filter((s) => s.completed).length;
    return (
      <ProgressionReview
        proposals={progressionProposals}
        completedSets={completedSets}
        totalSets={totalSets}
        onConfirm={handleProgressionConfirm}
        onBack={handleProgressionBack}
        trainingMaxProposals={cycleFinish?.trainingMaxProposals}
        transitions={cycleFinish?.transitions}
        saving={finishSaving}
        error={finishError}
      />
    );
  }

  if (activeWorkout) {
    return (
      <WorkoutView
        key={activeSnapshot?.id}
        workout={activeWorkout}
        previousSets={previousSets}
        startTime={startTime ?? new Date().toISOString()}
        draftResults={draftResults}
        appSettings={appSettings}
        configs={configs}
        onBack={handleBack}
        onFinish={handleFinish}
        onDiscard={handleDiscard}
        onResetCycle={() => replaceActiveCycleDraft({ kind: 'reset' })}
        cycleWeeks={activeSnapshot ? cycleWeekOptions(activeSnapshot.progress) : []}
        selectedCycleWeek={activeSnapshot?.selectedWeek}
        onSelectCycleWeek={(week) => replaceActiveCycleDraft({ kind: 'week', week })}
        hasDraftAdditions={!!activeSnapshot && (
          activeWorkout.exercises.length !== activeSnapshot.workout.exercises.length
          || activeWorkout.exercises.some((exercise, index) => exercise.sets.length !== activeSnapshot.workout.exercises[index]?.sets.length)
        )}
        resetError={resetError}
        userId={firebaseUid ?? 'mock'}
        onDraftChange={handleDraftChange}
      />
    );
  }

  if (route.view === 'exerciseEditor') {
    const editConfig = route.exerciseId
      ? configs.find((c) => c.id === route.exerciseId)
      : undefined;
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <ExerciseEditor
          existing={editConfig}
          allConfigs={configs}
          onSave={handleExerciseSave}
          onCancel={handleExerciseEditorCancel}
        />
      </>
    );
  }

  if (route.view === 'exercises') {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <ExerciseLibrary
          configs={configs}
          onEdit={handleEditExercise}
          onNew={handleNewExercise}
        />
      </>
    );
  }

  if (route.view === 'editor') {
    const editDef = route.workoutId
      ? definitions.find((d) => d.id === route.workoutId)
      : undefined;
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <WorkoutEditor
          key={editDef?.id ?? duplicateWorkoutDraft?.id ?? 'new'}
          existing={editDef}
          initialDefinition={editDef ? undefined : duplicateWorkoutDraft}
          roundWarmupPlateMath={appSettings.roundWarmupPlateMath}
          allDefinitions={definitions}
          reservedIds={cycleProgress.map((item) => item.workoutId)}
          configs={configs}
          onSave={handleEditorSave}
          onCancel={handleEditorCancel}
          onDelete={editDef ? handleDeleteWorkout : undefined}
        />
      </>
    );
  }

  if (route.view === 'calendar') {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <CalendarView
          workouts={workouts}
          workoutDefinitions={definitions}
          definitions={definitions}
          cardioActivities={cardioActivities}
          workoutSchedule={workoutSchedule}
          dayFlags={dayFlags}
          logRows={logRows}
          garminActivities={garminActivities}
          onAssign={handleScheduleAssign}
          onRemove={handleScheduleRemove}
          onUpdateLabel={handleUpdateLabel}
          onOpenWorkout={handleCalendarOpenWorkout}
          onUpdateLogRows={handleUpdateLogRows}
          onDeleteSession={handleDeleteSession}
          onBulkSchedule={handleBulkSchedule}
          onUpdateFlags={handleUpdateFlags}
          onSyncCalendar={handleSyncCalendar}
          calendarSyncId={calendarSyncId}
          onClearSchedule={handleClearSchedule}
          onLoadDateRange={loadCalendarWindow}
          mutationError={calendarMutationError}
        />
      </>
    );
  }

  if (route.view === 'progress') {
    const withingsFreshness = formatFreshnessLabel(withingsMeasurements.map((m) => m.date));
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <div className="chart-controls-sticky">
          <DateRangeSelector value={chartRange} onChange={setChartRange} />
          <div className="strava-agg-group">
            {(['day', 'week', 'month'] as StravaAggregation[]).map((agg) => (
              <button
                key={agg}
                className={`strava-agg-btn${chartAggregation === agg ? ' active' : ''}`}
                onClick={() => setChartAggregation(agg)}
              >
                {agg.charAt(0).toUpperCase() + agg.slice(1)}
              </button>
            ))}
          </div>
        </div>
        <ProgressView
          logRows={logRows}
          liftGoals={liftGoals}
          onLiftGoalChange={handleLiftGoalChange}
          dipThresholdPercent={appSettings.progressDipThresholdPercent}
          skipDips={appSettings.skipProgressDips}
          range={chartRange}
          bodyWeights={withingsMeasurements.map((m) => ({
            date: m.date,
            weight: toDisplayUnit('weight', m.weight),
          }))}
        />
        {withingsMeasurements.length > 0 && (
          <div className="strava-view">
            <h3 className="strava-section-title">
              Body Composition
              {withingsFreshness && (
                <span className="strava-section-freshness">{withingsFreshness}</span>
              )}
            </h3>
            <WithingsView
              measurements={withingsMeasurements}
              goals={withingsGoals}
              dipThresholdPercent={appSettings.withingsDipThresholdPercent}
              skipDips={appSettings.skipBodyCompDips}
              range={chartRange}
              aggregation={chartAggregation}
              onGoalChange={handleWithingsGoalChange}
              embedded
            />
          </div>
        )}
      </>
    );
  }


  if (route.view === 'garmin') {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <div className="chart-controls-sticky">
          <DateRangeSelector value={garminRange} onChange={setGarminRange} />
          <div className="strava-agg-group">
            {(['day', 'week', 'month'] as StravaAggregation[]).map((agg) => (
              <button
                key={agg}
                className={`strava-agg-btn${chartAggregation === agg ? ' active' : ''}`}
                onClick={() => setChartAggregation(agg)}
              >
                {agg.charAt(0).toUpperCase() + agg.slice(1)}
              </button>
            ))}
          </div>
        </div>
        <div className="strava-view">
          <GarminWellnessView
            entries={wellnessEntries}
            range={garminRange}
            aggregation={chartAggregation}
            stepsGoal={appSettings.garminDailyStepsGoal}
            floorsGoal={appSettings.garminDailyFloorsGoal}
            sleepHoursGoal={appSettings.garminDailySleepHoursGoal}
            weeklyIntensityMinGoal={appSettings.garminWeeklyIntensityMinGoal}
            embedded
          />
        </div>
      </>
    );
  }

  if (route.view === 'garmin-activities') {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <div className="chart-controls-sticky">
          <DateRangeSelector value={garminActivitiesRange} onChange={setGarminActivitiesRange} />
          <div className="strava-agg-group">
            {(['day', 'week', 'month'] as StravaAggregation[]).map((agg) => (
              <button
                key={agg}
                className={`strava-agg-btn${chartAggregation === agg ? ' active' : ''}`}
                onClick={() => setChartAggregation(agg)}
              >
                {agg.charAt(0).toUpperCase() + agg.slice(1)}
              </button>
            ))}
          </div>
        </div>
        <div className="strava-view">
          <ActivityFilterControls
            activities={garminActivities}
            selectedTypes={selectedGarminActivityTypes}
            query={garminActivityQuery}
            onSelectedTypesChange={setSelectedGarminActivityTypes}
            onQueryChange={(query) => {
              setGarminActivityQuery(query);
              if (query.trim()) setGarminActivitiesRange('all');
            }}
          />
          <ActivitiesView
            activities={garminActivities}
            goals={stravaGoals}
            range={garminActivitiesRange}
            aggregation={chartAggregation}
            selectedTypes={selectedGarminActivityTypes}
            query={garminActivityQuery}
            onGoalChange={handleStravaGoalChange}
            title={null}
            emptyText="No Garmin data yet. Run the Garmin sync to populate the 'Stronger - Garmin' tab."
            embedded
          />
          <GarminActivitiesListView
            activities={garminActivities}
            range={garminActivitiesRange}
            selectedTypes={selectedGarminActivityTypes}
            query={garminActivityQuery}
          />
        </div>
      </>
    );
  }

  if (route.view === 'withings') {
    navigateTo({ view: 'progress' });
    return null;
  }

  if (route.view === 'settings' && (firebaseUid || mockMode)) {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <SettingsView
          onSignOut={handleSignOut}
          appSettings={appSettings}
          onAppSettingChange={handleAppSettingChange}
          onAppNumericSettingChange={handleAppNumericSettingChange}
        />
      </>
    );
  }

  // Compute missing liftIds: referenced in definitions but absent from configs
  const configIds = new Set(configs.map((c) => c.id));
  const missingLiftIds = [...new Set(
    definitions.flatMap((d) => d.templates.map((t) => t.liftId))
  )].filter((id) => !configIds.has(id));

  // Build workout names map for SessionDetail
  const workoutNames = new Map<string, string>(workouts.map((w) => [w.id, w.name]));

  if (viewingSession) {
    return (
      <>
        <GoogleAuth
          onConnected={handleConnected}
          onDisconnected={handleDisconnected}
          onGoToList={handleGoToList}
          onOpenCalendar={onOpenCalendar}
          onOpenExercises={handleOpenExercises}
          onOpenProgress={handleOpenProgress}
          onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
          onOpenWithings={onOpenWithings}
          onOpenSettings={handleOpenSettings}
        />
        <SessionDetail
          session={viewingSession}
          workoutNames={workoutNames}
          onSave={handleViewSessionSave}
          onClose={handleViewSessionClose}
        />
      </>
    );
  }

  return (
    <>
      <GoogleAuth
        onConnected={handleConnected}
        onDisconnected={handleDisconnected}
        onGoToList={handleGoToList}
        onOpenCalendar={onOpenCalendar}
        onOpenExercises={handleOpenExercises}
        onOpenProgress={handleOpenProgress}
        onOpenGarmin={onOpenGarmin}
          onOpenWellness={onOpenWellness}
          onOpenGarminActivities={onOpenGarminActivities}
        onOpenWithings={onOpenWithings}
        onOpenSettings={handleOpenSettings}
      />
      <WorkoutSelect
        workouts={workouts}
        defaultPrograms={defaultWorkoutLibrary}
        onCopyDefaultProgram={handleCopyDefaultProgram}
        missingLiftIds={missingLiftIds}
        workoutSchedule={workoutSchedule}
        logRows={logRows}
        showDefaultWorkoutImportPrompt={showDefaultWorkoutImportPrompt}
        defaultWorkoutImportError={defaultWorkoutImportError}
        onImportDefaultWorkouts={handleImportDefaultWorkouts}
        onShowDefaultWorkoutImportPrompt={handleShowDefaultWorkoutImportPrompt}
        onDismissDefaultWorkoutImportPrompt={handleDismissDefaultWorkoutImportPrompt}
        onSelect={handleSelectWorkout}
        onViewSession={handleViewSession}
        onEdit={handleEditWorkout}
        onDuplicate={handleDuplicateWorkout}
        onShare={handleShareWorkout}
        onDelete={handleDeleteWorkoutFromList}
        onNew={handleNewWorkout}
        onToggleFavorite={handleToggleFavorite}
        cardioActivities={cardioActivities}
        onCardioSave={handleCardioSave}
      />
    </>
  );
}

function App() {
  const mockMode = isMockMode();
  return (
    <>
      <AppContent />
      {mockMode && <div className="mock-mode-badge">Mock review data</div>}
    </>
  );
}

export default App;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function workoutResultRows(
  workout: Workout,
  results: SetResult[][],
  startTime: string,
  endTime: string,
  occurrenceId?: string,
): ParsedLogRow[] {
  const now = new Date(endTime);
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const ctx = { date, startTime, endTime, workoutId: workout.id };

  const rows: ParsedLogRow[] = [];
  for (let ei = 0; ei < workout.exercises.length; ei++) {
    const exercise = workout.exercises[ei];
    for (let si = 0; si < (results[ei]?.length ?? 0); si++) {
      const planned: ComputedSet =
        si < exercise.sets.length
          ? exercise.sets[si]
          : {
              setType: results[ei][si].actualSetType,
              weight: results[ei][si].actualWeight,
              minReps: results[ei][si].actualReps,
              maxReps: results[ei][si].actualReps,
              amrap: false,
            };
      rows.push(
        { ...buildLogRow(
          ctx,
          exercise.name,
          exercise.liftId,
          si + 1,
          results[ei][si].actualSetType,
          planned,
          results[ei][si],
        ),
          ...(exercise.cycleStage ? { cycleStage: exercise.cycleStage } : {}),
          ...(occurrenceId ? { occurrenceId } : {}),
        },
      );
    }
  }

  return rows;
}
