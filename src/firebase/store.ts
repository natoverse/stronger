import {
	collection,
	doc,
	documentId,
	getDocs,
	getDocsFromCache,
	getDocsFromServer,
	getDoc,
	getDocFromCache,
	getDocFromServer,
	query,
	setDoc,
	where,
	writeBatch,
	type DocumentData,
	type DocumentReference,
	type Query,
	type QueryDocumentSnapshot,
} from 'firebase/firestore'
import type {
	CardioActivity,
	DayFlagEntry,
	GarminWellnessEntry,
	LiftConfig,
	WithingsMeasurement,
	WorkoutScheduleEntry,
} from '../model/index.ts'
import type { CycleProgress, CycleSessionSnapshot, ExerciseCycleStage, SetResult, SetTemplate, StravaActivity } from '../model/types.ts'
import type { WorkoutDefinition } from '../data/sample-workouts.ts'
import type { ParsedLogRow } from '../model/logs.ts'
import { firestore } from './client.ts'
import { readFailedMutationRecoveries, trackMutation } from './offline.ts'
import { loadDraft, saveDraft } from '../hooks/useWorkoutDraft.ts'

export const SCHEMA_VERSION = 2
const BATCH_WRITE_LIMIT = 400
const TRANSACTIONAL_WRITE_LIMIT = 250
export type YearBucketReadScope = 'all' | 'currentYear' | 'otherYears'
export type FirestoreReadSource = 'cache' | 'cacheFirst' | 'server'
export type StoredCycleDraft = CycleSessionSnapshot & { results?: SetResult[][]; startTime?: string; executionWorkout?: CycleSessionSnapshot['workout']; draftVersion?: number }
export type CycleConfigUpdate = { topSetWeight?: number; backoffWeight?: number; trainingMax?: number }
type FirestoreCycleDraft = Omit<StoredCycleDraft, 'results'> & { results?: Array<{ sets: SetResult[] }> }
export type DateWindow = {
	startDate: string
	endDate: string
}

function hydrationKey(uid: string, dataset: string, scope = 'all'): string {
	return `stronger:hydrated:${uid}:${dataset}:${scope}`
}

function isHydrated(key?: string): boolean {
	if (!key || typeof localStorage === 'undefined') return false
	try {
		return localStorage.getItem(key) === '1'
	} catch {
		return false
	}
}

function markHydrated(key?: string): void {
	if (!key || typeof localStorage === 'undefined') return
	try {
		localStorage.setItem(key, '1')
	} catch {
		// Firestore's IndexedDB cache remains usable when localStorage is blocked.
	}
}

type DatedEntry = { date: string; timestamp?: never } | { timestamp: string; date?: never }

function datedTimestamp(entry: DatedEntry): string {
	return entry.timestamp ?? entry.date
}

type StoredYearBucket<T> = {
	period: string
	count: number
	entries: T[]
}

type StoredWorkoutSet = Pick<
	ParsedLogRow,
	| 'setNumber'
	| 'setType'
	| 'plannedWeight'
	| 'plannedReps'
	| 'actualWeight'
	| 'actualReps'
	| 'completed'
> & { plannedTemplate?: SetTemplate }

type StoredWorkoutExercise = {
	liftId: string
	exerciseName: string
	sets: StoredWorkoutSet[]
	cycleStage?: ExerciseCycleStage
}

type StoredWorkoutSession = {
	date: string
	year?: string
	deleted?: boolean
	replaces?: string
	startTime: string
	endTime: string
	workoutId: string
	exercises: StoredWorkoutExercise[]
	occurrenceId?: string
	cycleSnapshot?: FirestoreCycleDraft
}

type StoredScheduleDay = {
	date: string
	events: Omit<WorkoutScheduleEntry, 'date'>[]
}

type CollectionName =
	| 'exercises'
	| 'workouts'
	| 'cycleProgress'
	| 'workoutDrafts'
	| 'workoutSessions'
	| 'dayFlags'
	| 'schedule'
	| 'cardioActivities'
	| 'garminActivities'
	| 'garminWellness'
	| 'withingsMeasurements'

function userDoc(uid: string) {
	return doc(firestore, 'users', uid)
}

function userCollection(uid: string, name: CollectionName) {
	return collection(userDoc(uid), name)
}

function clean<T>(snapshot: QueryDocumentSnapshot<DocumentData>): T {
	return cleanValue<T>(snapshot.data())
}

function cleanValue<T>(data: DocumentData): T {
	const value = { ...data }
	delete value.createdAt
	delete value.updatedAt
	delete value._cycleUpdate
	return value as T
}

function idPart(value: string): string {
	return encodeURIComponent(value).split('.').join('%2E')
}

function yearForDate(date: string): string {
	const year = date.slice(0, 4)
	if (!/^\d{4}$/.test(year)) throw new Error(`Cannot create year bucket for invalid date: ${date}`)
	return year
}

function sortDatedEntries<T extends DatedEntry>(entries: T[]): T[] {
	return [...entries].sort((left, right) =>
		datedTimestamp(left).localeCompare(datedTimestamp(right)))
}

export function groupYearBuckets<T extends DatedEntry>(entries: T[]): StoredYearBucket<T>[] {
	const buckets = new Map<string, StoredYearBucket<T>>()
	for (const entry of sortDatedEntries(entries)) {
		const period = yearForDate(datedTimestamp(entry))
		if (!buckets.has(period)) buckets.set(period, { period, count: 0, entries: [] })
		const bucket = buckets.get(period)!
		bucket.entries.push(entry)
		bucket.count = bucket.entries.length
	}
	return [...buckets.values()]
}

export function flattenYearBuckets<T extends DatedEntry>(buckets: StoredYearBucket<T>[]): T[] {
	return sortDatedEntries(buckets.flatMap((bucket) => bucket.entries))
}

export function mergeYearScopedEntries<T extends DatedEntry>(
	existing: T[],
	loaded: T[],
	scope: YearBucketReadScope,
	currentYear = String(new Date().getFullYear()),
): T[] {
	if (scope === 'all') return sortDatedEntries(loaded)
	const retained = existing.filter((entry) =>
		scope === 'currentYear'
			? !datedTimestamp(entry).startsWith(currentYear)
			: datedTimestamp(entry).startsWith(currentYear))
	return sortDatedEntries([...retained, ...loaded])
}

async function readYearBucketCollection<T extends DatedEntry>(
	uid: string,
	name: CollectionName,
	scope: YearBucketReadScope = 'all',
	source: FirestoreReadSource = 'cacheFirst',
	mapEntry?: (entry: T, bucketData: DocumentData) => T,
): Promise<T[]> {
	const collectionRef = userCollection(uid, name)
	const currentYear = String(new Date().getFullYear())
	const cacheKey = hydrationKey(uid, name, scope)
	let buckets: StoredYearBucket<T>[]
	const decodeBucket = (data: DocumentData): StoredYearBucket<T> => {
		const bucket = cleanValue<StoredYearBucket<T>>(data)
		return mapEntry
			? { ...bucket, entries: bucket.entries.map((entry) => mapEntry(entry, data)) }
			: bucket
	}
	if (scope === 'currentYear') {
		const snapshot = await readDocument(doc(collectionRef, currentYear), source, cacheKey)
		buckets = snapshot.exists()
			? [decodeBucket(snapshot.data())]
			: []
	} else if (scope === 'otherYears') {
		const [past, future] = await Promise.all([
			readQuery(query(collectionRef, where(documentId(), '<', currentYear)), source, `${cacheKey}:past`),
			readQuery(query(collectionRef, where(documentId(), '>', currentYear)), source, `${cacheKey}:future`),
		])
		buckets = [...past.docs, ...future.docs].map((item) => decodeBucket(item.data()))
	} else {
		const snapshot = await readQuery(collectionRef, source, cacheKey)
		buckets = snapshot.docs.map((item) => decodeBucket(item.data()))
	}
	return flattenYearBuckets(buckets)
}

function replaceYearBucketCollection<T extends DatedEntry>(
	uid: string,
	name: CollectionName,
	entries: T[],
): Promise<void> {
	return replaceCollection(uid, name, groupYearBuckets(entries), (bucket) => bucket.period)
}

async function readQuery(
	reference: Query<DocumentData>,
	source: FirestoreReadSource,
	cacheKey?: string,
) {
	if (source === 'server') {
		const server = await getDocsFromServer(reference)
		markHydrated(cacheKey)
		return server
	}
	const cached = await getDocsFromCache(reference)
	if (source === 'cache') return cached
	return cached.empty && !isHydrated(cacheKey)
		&& (typeof navigator === 'undefined' || navigator.onLine)
		? getDocs(reference).then((server) => {
				markHydrated(cacheKey)
				return server
			})
		: cached
}

async function readDocument(
	reference: DocumentReference<DocumentData>,
	source: FirestoreReadSource,
	cacheKey?: string,
) {
	if (source === 'cache') return getDocFromCache(reference)
	if (source === 'server') {
		const server = await getDocFromServer(reference)
		markHydrated(cacheKey)
		return server
	}
	const cached = await getDocFromCache(reference)
	return !cached.exists() && !isHydrated(cacheKey)
		&& (typeof navigator === 'undefined' || navigator.onLine)
		? getDoc(reference).then((server) => {
				markHydrated(cacheKey)
				return server
			})
		: cached
}

async function readCollection<T>(
	uid: string,
	name: CollectionName,
	source: FirestoreReadSource = 'cacheFirst',
	cacheKey = hydrationKey(uid, name),
): Promise<T[]> {
	const snapshot = await readQuery(userCollection(uid, name), source, cacheKey)
	return snapshot.docs.map((item) => clean<T>(item))
}

async function readDateWindowCollection<T>(
	uid: string,
	name: CollectionName,
	window: DateWindow,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<T[]> {
	const collectionRef = userCollection(uid, name)
	const snapshot = await readQuery(query(
		collectionRef,
		where(documentId(), '>=', window.startDate),
		where(documentId(), '<', window.endDate),
	), source, hydrationKey(uid, name, `${window.startDate}:${window.endDate}`))
	return snapshot.docs.map((item) => clean<T>(item))
}

export function mergeDateWindowEntries<T extends { date: string }>(
	existing: T[],
	loaded: T[],
	window?: DateWindow,
): T[] {
	if (!window) return loaded
	return [
		...existing.filter((entry) => entry.date < window.startDate || entry.date >= window.endDate),
		...loaded,
	].sort((left, right) => left.date.localeCompare(right.date))
}

async function commitInBatches(
	operations: Array<(batch: ReturnType<typeof writeBatch>) => void>,
): Promise<void> {
	for (let start = 0; start < operations.length; start += BATCH_WRITE_LIMIT) {
		const batch = writeBatch(firestore)
		for (const operation of operations.slice(start, start + BATCH_WRITE_LIMIT)) operation(batch)
		await batch.commit()
	}
}

async function replaceCollection<T>(
	uid: string,
	name: CollectionName,
	values: T[],
	getId: (value: T, index: number) => string,
): Promise<void> {
	const existing = await getDocsFromCache(userCollection(uid, name))
	const desired = new Set(values.map(getId))
	const operations: Array<(batch: ReturnType<typeof writeBatch>) => void> = []

	for (const existingDoc of existing.docs) {
		if (!desired.has(existingDoc.id)) operations.push((batch) => batch.delete(existingDoc.ref))
	}
	values.forEach((value, index) => {
		const ref = doc(userCollection(uid, name), getId(value, index))
		operations.push((batch) => batch.set(ref, { ...value as object, updatedAt: new Date().toISOString() }))
	})

	await commitInBatches(operations)
}

async function addCollectionWithTargetIdGuard<T>(
	uid: string,
	name: CollectionName,
	values: T[],
	getId: (value: T, index: number) => string,
	existingDataDescription: string,
): Promise<void> {
	const collectionRef = userCollection(uid, name)
	const refs = values.map((value, index) => ({
		ref: doc(collectionRef, getId(value, index)),
		value,
	}))
	if (refs.length > TRANSACTIONAL_WRITE_LIMIT) {
		throw new Error(`Default ${existingDataDescription} import is too large to write safely; nothing was changed.`)
	}
	const snapshots = await Promise.all(refs.map(({ ref }) => getDocFromCache(ref)))
	if (snapshots.some((snapshot) => snapshot.exists())) {
		throw new Error(`Default ${existingDataDescription} import generated an existing document ID; nothing was changed.`)
	}
	const now = new Date().toISOString()
	await commitInBatches(refs.map(({ ref, value }) =>
		(batch) => batch.set(ref, { ...value as object, updatedAt: now })))
}

async function writeDateScopedCollection<T>(
	uid: string,
	name: CollectionName,
	values: T[],
	dates: Iterable<string>,
	getId: (value: T) => string,
): Promise<void> {
	const byId = new Map(values.map((value) => [getId(value), value]))
	const operations = [...new Set(dates)].map((date) => {
		const ref = doc(userCollection(uid, name), date)
		const value = byId.get(date)
		return (batch: ReturnType<typeof writeBatch>) => {
			if (value) {
				batch.set(ref, { ...value as object, updatedAt: new Date().toISOString() })
			} else {
				batch.delete(ref)
			}
		}
	})
	await commitInBatches(operations)
}

export async function ensureUser(uid: string): Promise<void> {
	const ref = userDoc(uid)
	const snapshot = await getDoc(ref)
	const now = new Date().toISOString()
	await setDoc(ref, {
		schemaVersion: SCHEMA_VERSION,
		updatedAt: now,
		...(snapshot.exists() ? {} : { createdAt: now }),
	}, { merge: true })
}

export function readConfigZone(
	uid: string,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<LiftConfig[] | null> {
	return readCollection<LiftConfig>(uid, 'exercises', source).then((items) => items.length ? items : null)
}

export function writeDefaultConfig(uid: string, configs: LiftConfig[]): Promise<void> {
	return trackMutation(uid, 'exercises', () =>
		replaceCollection(uid, 'exercises', configs, (item) => idPart(item.id)))
}

export function writeConfigValues(uid: string, configs: LiftConfig[]): Promise<void> {
	return writeDefaultConfig(uid, configs)
}

export function readCycleProgress(
	uid: string,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<CycleProgress[]> {
	return readCollection<CycleProgress>(uid, 'cycleProgress', source)
}

export async function readCycleDrafts(
	uid: string,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<StoredCycleDraft[]> {
	const [documents, recovery] = await Promise.all([
		readCollection<FirestoreCycleDraft>(uid, 'workoutDrafts', source),
		readFailedMutationRecoveries<StoredCycleDraft>(uid),
	])
	const stored = documents.map(({ results, ...context }): StoredCycleDraft => ({
		...context,
		...(results ? { results: results.map((exercise) => exercise.sets) } : {}),
	}))
	const draftKey = (item: StoredCycleDraft) => `${item.workout.id}:${item.id}`
	const drafts = new Map(stored.map((item) => [draftKey(item), item]))
	for (const item of recovery) {
		if (!item.id || !item.workout?.id || item.progress?.workoutId !== item.workout.id) continue
		const existing = drafts.get(draftKey(item))
		if (existing && (existing.progress.revision > item.progress.revision
			|| (existing.progress.revision === item.progress.revision
				&& (existing.draftVersion ?? 0) > (item.draftVersion ?? 0)))) continue
		drafts.set(draftKey(item), item)
	}
	return [...drafts.values()]
}

function validateCycleSnapshot(snapshot: CycleSessionSnapshot): void {
	if (!snapshot.id || !snapshot.workout.id || snapshot.workout.id !== snapshot.progress.workoutId
		|| !Number.isInteger(snapshot.progress.revision) || snapshot.progress.revision < 1) {
		throw new Error('The cycle snapshot has an invalid identity or revision.')
	}
}

function frozenValue<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T
}

function serializeCycleDraft(snapshot: StoredCycleDraft): FirestoreCycleDraft {
	const { results, ...context } = snapshot
	// Firestore does not support an array nested directly inside another array.
	return { ...context, ...(results ? { results: results.map((sets) => ({ sets })) } : {}) }
}

function recoveryDraft(uid: string, snapshot: StoredCycleDraft): StoredCycleDraft {
	const local = loadDraft(uid, snapshot.workout.id)
	return frozenValue({
		...snapshot,
		...(local?.snapshot?.id === snapshot.id ? {
			results: local.results, startTime: local.startTime,
			...(local.draftVersion !== undefined ? { draftVersion: local.draftVersion } : {}),
			...(local.executionWorkout ? { executionWorkout: local.executionWorkout } : {}),
		} : {}),
	})
}

function restoreRecoveryDraft(uid: string, snapshot: StoredCycleDraft): void {
	const existing = loadDraft(uid, snapshot.workout.id)
	// Recovery may improve an earlier rejected start, but never replace newer edits.
	if (existing?.snapshot && (existing.snapshot.id !== snapshot.id
		|| (existing.draftVersion ?? 0) >= (snapshot.draftVersion ?? 0))) return
	saveDraft({
		workoutId: snapshot.workout.id,
		draftVersion: snapshot.draftVersion ?? 0,
		startTime: snapshot.startTime ?? '',
		results: snapshot.results ?? snapshot.workout.exercises.map((exercise) => exercise.sets.map((set) => ({
			actualWeight: set.weight, actualReps: set.minReps, completed: false, actualSetType: set.setType,
		}))),
		snapshot,
		...(snapshot.executionWorkout ? { executionWorkout: snapshot.executionWorkout } : {}),
	}, uid)
}

export async function writeCycleStart(
	uid: string,
	snapshot: StoredCycleDraft,
	replacedSessionIds: string[] = [],
): Promise<void> {
	validateCycleSnapshot(snapshot)
	const frozen = recoveryDraft(uid, snapshot)
	const workoutId = idPart(snapshot.workout.id)
	const abandoned = new Set(replacedSessionIds)
	if (abandoned.size) {
		for (const draft of await readFailedMutationRecoveries<StoredCycleDraft>(uid)) {
			if (draft.workout?.id === snapshot.workout.id && draft.id) abandoned.add(draft.id)
		}
	}
	abandoned.delete(snapshot.id)
	const supersedes = [...abandoned].flatMap((id) =>
		['cycleStart', 'cycleDraft', 'cycleFinish', 'cycleReset', 'cycleDiscard'].map((key) => `${key}:${id}`))
	await trackMutation(uid, `cycleStart:${snapshot.id}`, () => {
		const batch = writeBatch(firestore)
		batch.set(doc(userCollection(uid, 'cycleProgress'), workoutId), frozen.progress)
		batch.set(doc(userCollection(uid, 'workoutDrafts'), workoutId), serializeCycleDraft(frozen))
		return batch.commit()
	}, {
		receipt: { path: ['users', uid, 'workoutDrafts', workoutId], field: 'id', value: snapshot.id },
		recovery: frozen,
		onRejected: () => restoreRecoveryDraft(uid, frozen),
		...(supersedes.length ? { supersedes } : {}),
	})
}

export async function writeCycleDraftResults(
	uid: string,
	snapshot: StoredCycleDraft,
	results: SetResult[][],
	startTime: string,
	executionWorkout?: CycleSessionSnapshot['workout'],
): Promise<void> {
	validateCycleSnapshot(snapshot)
	const frozen = frozenValue({ ...snapshot, results, startTime, ...(executionWorkout ? { executionWorkout } : {}) })
	restoreRecoveryDraft(uid, frozen)
	const workoutId = idPart(snapshot.workout.id)
	await trackMutation(uid, `cycleDraft:${snapshot.id}`, () =>
		setDoc(doc(userCollection(uid, 'workoutDrafts'), workoutId), serializeCycleDraft(frozen)), {
		receipt: { path: ['users', uid, 'workoutDrafts', workoutId], field: 'id', value: snapshot.id },
		recovery: frozen,
		onRejected: () => restoreRecoveryDraft(uid, frozen),
	})
}

export async function discardCycleSessionDraft(
	uid: string,
	snapshot: CycleSessionSnapshot,
	nextProgress: CycleProgress,
): Promise<void> {
	validateCycleSnapshot(snapshot)
	if (nextProgress.workoutId !== snapshot.workout.id || nextProgress.revision !== snapshot.progress.revision + 1) {
		throw new Error('Discarding a workout must advance its cycle revision once.')
	}
	const progress = frozenValue(nextProgress)
	const workoutId = idPart(snapshot.workout.id)
	await trackMutation(uid, `cycleDiscard:${snapshot.id}`, () => {
		const batch = writeBatch(firestore)
		batch.set(doc(userCollection(uid, 'cycleProgress'), workoutId), progress)
		batch.delete(doc(userCollection(uid, 'workoutDrafts'), workoutId))
		return batch.commit()
	}, {
		receipt: { path: ['users', uid, 'cycleProgress', workoutId], field: 'revision', value: progress.revision },
		supersedes: [`cycleStart:${snapshot.id}`, `cycleDraft:${snapshot.id}`, `cycleReset:${snapshot.id}`],
	})
}

export async function resetCycleSessionDraft(
	uid: string,
	oldSnapshot: CycleSessionSnapshot,
	newSnapshot: StoredCycleDraft,
): Promise<void> {
	validateCycleSnapshot(oldSnapshot)
	validateCycleSnapshot(newSnapshot)
	if (newSnapshot.id === oldSnapshot.id || newSnapshot.progress.workoutId !== oldSnapshot.progress.workoutId
		|| newSnapshot.progress.revision !== oldSnapshot.progress.revision + 1) {
		throw new Error('Resetting a workout must replace its session and advance its cycle revision once.')
	}
	const frozen = recoveryDraft(uid, newSnapshot)
	const workoutId = idPart(oldSnapshot.workout.id)
	await trackMutation(uid, `cycleReset:${newSnapshot.id}`, () => {
		const batch = writeBatch(firestore)
		batch.set(doc(userCollection(uid, 'cycleProgress'), workoutId), frozen.progress)
		batch.set(doc(userCollection(uid, 'workoutDrafts'), workoutId), serializeCycleDraft(frozen))
		return batch.commit()
	}, {
		receipt: { path: ['users', uid, 'workoutDrafts', workoutId], field: 'id', value: newSnapshot.id },
		recovery: frozen,
		onRejected: () => restoreRecoveryDraft(uid, frozen),
		supersedes: [`cycleStart:${oldSnapshot.id}`, `cycleDraft:${oldSnapshot.id}`, `cycleReset:${oldSnapshot.id}`],
	})
}

export async function finishCycleSession(
	uid: string,
	snapshot: StoredCycleDraft,
	nextProgress: CycleProgress,
	rows: ParsedLogRow[],
	updates: Map<string, CycleConfigUpdate>,
	configs: LiftConfig[],
): Promise<ParsedLogRow[]> {
	validateCycleSnapshot(snapshot)
	if (nextProgress.workoutId !== snapshot.workout.id
		|| nextProgress.revision !== snapshot.progress.revision + 1
		|| nextProgress.lastSessionId !== snapshot.id) {
		throw new Error('Cycle confirmation must advance its revision once and retain the session identity.')
	}
	const sessions = groupWorkoutSessionRows(rows)
	if (sessions.length !== 1 || sessions[0].workoutId !== snapshot.workout.id) {
		throw new Error('Cycle confirmation must contain exactly one matching workout session.')
	}
	const changes = [...updates].map(([liftId, values]) => {
		if (!configs.some((config) => config.id === liftId)) throw new Error(`Missing shared exercise baseline for ${liftId}.`)
		if (Object.entries(values).some(([key, value]) =>
			!['topSetWeight', 'backoffWeight', 'trainingMax'].includes(key)
			|| typeof value !== 'number' || !Number.isFinite(value) || value < 0
			|| (key === 'trainingMax' && value === 0))) {
			throw new Error(`Invalid shared exercise baseline update for ${liftId}.`)
		}
		return { liftId, values: { ...values } }
	}).filter(({ values }) => Object.keys(values).length > 0)
	if (changes.length + 3 > BATCH_WRITE_LIMIT) throw new Error('Cycle confirmation is too large to save atomically.')
	const draft = recoveryDraft(uid, snapshot)
	const frozen = frozenValue({
		...draft,
		draftVersion: (draft.draftVersion ?? 0) + 1,
		startTime: sessions[0].startTime,
		results: sessions[0].exercises.map((exercise) => exercise.sets.map((set) => ({
			actualWeight: set.actualWeight, actualReps: set.actualReps,
			actualSetType: set.setType as SetResult['actualSetType'], completed: set.completed,
		}))),
	})
	const progress = frozenValue(nextProgress)
	const session = frozenValue({
		...sessions[0],
		...(snapshot.occurrenceId ? { occurrenceId: snapshot.occurrenceId } : {}),
		cycleSnapshot: serializeCycleDraft(frozen),
		year: yearForDate(sessions[0].date),
	})
	const sessionDocumentId = idPart(`cycle:${snapshot.id}`)
	const workoutDocumentId = idPart(snapshot.workout.id)
	await trackMutation(uid, `cycleFinish:${snapshot.id}`, () => {
		const batch = writeBatch(firestore)
		batch.set(doc(userCollection(uid, 'cycleProgress'), workoutDocumentId), progress)
		batch.set(doc(userCollection(uid, 'workoutSessions'), sessionDocumentId), session)
		batch.delete(doc(userCollection(uid, 'workoutDrafts'), workoutDocumentId))
		for (const { liftId, values } of changes) {
			batch.update(doc(userCollection(uid, 'exercises'), idPart(liftId)), values)
		}
		return batch.commit()
	}, {
		receipt: { path: ['users', uid, 'workoutSessions', sessionDocumentId], field: 'cycleSnapshot.id', value: snapshot.id },
		recovery: frozen,
		supersedes: [`cycleStart:${snapshot.id}`, `cycleDraft:${snapshot.id}`, `cycleReset:${snapshot.id}`],
		onRejected: () => restoreRecoveryDraft(uid, frozen),
	})
	return flattenWorkoutSessions([session])
}

export function readWorkoutDefs(
	uid: string,
	_liftNames?: Map<string, string>,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<WorkoutDefinition[] | null> {
	return readCollection<WorkoutDefinition>(uid, 'workouts', source).then((items) => items.length ? items : null)
}

export function writeWorkoutDefs(uid: string, definitions: WorkoutDefinition[]): Promise<void> {
	return trackMutation(uid, 'workouts', () =>
		replaceCollection(uid, 'workouts', definitions, (item) => idPart(item.id)))
}

export function writeDefaultWorkoutDefs(uid: string, definitions: WorkoutDefinition[]): Promise<void> {
	return trackMutation(uid, 'workouts', () =>
		addCollectionWithTargetIdGuard(uid, 'workouts', definitions, (item) => idPart(item.id), 'workouts'))
}

export function readCardioActivities(
	uid: string,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<CardioActivity[] | null> {
	return readCollection<CardioActivity>(uid, 'cardioActivities', source).then((items) => items.length ? items : null)
}

export function writeCardioActivities(uid: string, activities: CardioActivity[]): Promise<void> {
	return trackMutation(uid, 'cardioActivities', () =>
		replaceCollection(uid, 'cardioActivities', activities, (item) => idPart(item.id)))
}

export const writeDefaultCardioActivities = writeCardioActivities

function workoutSessionKey(
	session: Pick<ParsedLogRow, 'date' | 'startTime' | 'workoutId'>,
): string {
	return `${session.date}:${session.startTime}:${session.workoutId}`
}

function workoutSessionDocumentId(
	session: Pick<ParsedLogRow, 'date' | 'startTime' | 'workoutId'>,
): string {
	return idPart(workoutSessionKey(session))
}

async function findStoredWorkoutSession(
	uid: string,
	session: Pick<ParsedLogRow, 'date' | 'startTime' | 'workoutId'>,
) {
	const cached = await getDocsFromCache(query(
		userCollection(uid, 'workoutSessions'),
		where('date', '==', session.date),
		where('startTime', '==', session.startTime),
		where('workoutId', '==', session.workoutId),
	))
	return cached.docs.find((item) => {
		const data = item.data() as StoredWorkoutSession
		return workoutSessionKey(data) === workoutSessionKey(session) && !data.deleted
	})
}

export function groupWorkoutSessionRows(rows: ParsedLogRow[]): StoredWorkoutSession[] {
	const sessions = new Map<string, StoredWorkoutSession>()
	for (const row of rows) {
		const sessionId = workoutSessionKey(row)
		if (!sessions.has(sessionId)) {
			sessions.set(sessionId, {
				date: row.date,
				startTime: row.startTime,
				endTime: row.endTime,
				workoutId: row.workoutId,
				...(row.occurrenceId ? { occurrenceId: row.occurrenceId } : {}),
				exercises: [],
			})
		}

		const session = sessions.get(sessionId)!
		if (row.endTime) session.endTime = row.endTime
		const previousExercise = session.exercises[session.exercises.length - 1]
		const previousSet = previousExercise?.sets[previousExercise.sets.length - 1]
		const sameExercise = previousExercise !== undefined
			&& previousExercise.liftId === row.liftId
			&& previousExercise.exerciseName === row.exerciseName
			&& JSON.stringify(previousExercise.cycleStage) === JSON.stringify(row.cycleStage)
			&& previousSet !== undefined
			&& row.setNumber > previousSet.setNumber
		const exercise: StoredWorkoutExercise = sameExercise
			? previousExercise
			: {
				liftId: row.liftId,
				exerciseName: row.exerciseName,
				...(row.cycleStage ? { cycleStage: row.cycleStage } : {}),
				sets: [],
			}
		if (!sameExercise) session.exercises.push(exercise)
		exercise.sets.push({
			setNumber: row.setNumber,
			setType: row.setType,
			plannedWeight: row.plannedWeight,
			plannedReps: row.plannedReps,
			actualWeight: row.actualWeight,
			actualReps: row.actualReps,
			completed: row.completed,
			...(row.plannedTemplate ? { plannedTemplate: row.plannedTemplate } : {}),
		})
	}
	return [...sessions.values()]
}

export function flattenWorkoutSessions(sessions: StoredWorkoutSession[]): ParsedLogRow[] {
	return [...sessions]
		.sort((left, right) =>
			`${left.date}|${left.startTime}`.localeCompare(`${right.date}|${right.startTime}`))
		.flatMap((session) =>
			session.exercises.flatMap((exercise) =>
				exercise.sets.map((set) => ({
					date: session.date,
					startTime: session.startTime,
					endTime: session.endTime,
					workoutId: session.workoutId,
					exerciseName: exercise.exerciseName,
					liftId: exercise.liftId,
					...(session.occurrenceId ? { occurrenceId: session.occurrenceId } : {}),
					...(exercise.cycleStage ? { cycleStage: exercise.cycleStage } : {}),
					...set,
				}))))
}

export function mergeWorkoutSessionRows(
	existing: ParsedLogRow[],
	incoming: ParsedLogRow[],
): ParsedLogRow[] {
	const incomingKeys = new Set(incoming.map(workoutSessionKey))
	return flattenWorkoutSessions(groupWorkoutSessionRows([
		...existing.filter((row) => !incomingKeys.has(workoutSessionKey(row))),
		...incoming,
	]))
}

export async function appendLogRows(
	uid: string,
	rows: ParsedLogRow[],
): Promise<ParsedLogRow[]> {
	const sessions = groupWorkoutSessionRows(rows)
	await trackMutation(
		uid,
		`workoutSessions:${sessions.map(workoutSessionDocumentId).join(',')}`,
		() => commitInBatches(sessions.map((session) => {
			const ref = doc(userCollection(uid, 'workoutSessions'), workoutSessionDocumentId(session))
			return (batch) => batch.set(ref, {
				...session,
				year: yearForDate(session.date),
				updatedAt: new Date().toISOString(),
			})
		})),
	)
	return rows
}

export function readLogZone(
	uid: string,
	scope: YearBucketReadScope = 'all',
	source: FirestoreReadSource = 'cacheFirst',
): Promise<ParsedLogRow[]> {
	const currentYear = String(new Date().getFullYear())
	return readQuery(
		userCollection(uid, 'workoutSessions'),
		source,
		hydrationKey(uid, 'workoutSessions', scope),
	).then((snapshot) => {
		const legacy: StoredWorkoutSession[] = []
		const stable: StoredWorkoutSession[] = []
		for (const item of snapshot.docs) {
			const data = clean<StoredWorkoutSession | StoredYearBucket<StoredWorkoutSession>>(item)
			if ('entries' in data) legacy.push(...data.entries)
			else stable.push(data)
		}
		const sessions = new Map(legacy.map((session) => [workoutSessionKey(session), session]))
		for (const session of stable) {
			if (session.replaces) sessions.delete(session.replaces)
			const key = workoutSessionKey(session)
			if (session.deleted) sessions.delete(key)
			else sessions.set(key, session)
		}
		const scoped = [...sessions.values()].filter((session) => {
			if (scope === 'all') return true
			const isCurrent = yearForDate(session.date) === currentYear
			return scope === 'currentYear' ? isCurrent : !isCurrent
		})
		return flattenWorkoutSessions(scoped)
	})
}

export async function updateLogRows(
	uid: string,
	sessionDate: string,
	sessionWorkoutId: string,
	sessionStartTime: string,
	updatedRows: ParsedLogRow[],
): Promise<void> {
	const sessions = groupWorkoutSessionRows(updatedRows)
	if (sessions.length !== 1) throw new Error('Updated rows must describe exactly one workout session.')

	const session = sessions[0]
	const originalKey = workoutSessionKey({
		date: sessionDate,
		workoutId: sessionWorkoutId,
		startTime: sessionStartTime,
	})
	await trackMutation(uid, `workoutSession:${idPart(originalKey)}`, async () => {
		const original = await findStoredWorkoutSession(uid, {
			date: sessionDate, workoutId: sessionWorkoutId, startTime: sessionStartTime,
		})
		const originalId = original?.id ?? idPart(originalKey)
		const updatedId = original?.data().cycleSnapshot ? originalId : workoutSessionDocumentId(session)
		const batch = writeBatch(firestore)
		if (originalId !== updatedId) {
			batch.delete(doc(userCollection(uid, 'workoutSessions'), originalId))
		}
		batch.set(doc(userCollection(uid, 'workoutSessions'), updatedId), {
			...session,
			year: yearForDate(session.date),
			...(originalKey === workoutSessionKey(session) ? {} : { replaces: originalKey }),
			updatedAt: new Date().toISOString(),
		}, { merge: true })
		await batch.commit()
	})
}

export async function deleteLogSession(
	uid: string,
	sessionDate: string,
	sessionWorkoutId: string,
	sessionStartTime: string,
): Promise<void> {
	const targetKey = workoutSessionKey({
		date: sessionDate,
		workoutId: sessionWorkoutId,
		startTime: sessionStartTime,
	})
	const targetId = idPart(targetKey)
	await trackMutation(uid, `workoutSession:${targetId}`, async () => {
		const original = await findStoredWorkoutSession(uid, {
			date: sessionDate, workoutId: sessionWorkoutId, startTime: sessionStartTime,
		})
		await setDoc(original?.ref ?? doc(userCollection(uid, 'workoutSessions'), targetId), {
			date: sessionDate,
			year: yearForDate(sessionDate),
			startTime: sessionStartTime,
			endTime: '',
			workoutId: sessionWorkoutId,
			exercises: [],
			deleted: true,
			updatedAt: new Date().toISOString(),
		}, { merge: true })
	})
}

export function readFlags(
	uid: string,
	window?: DateWindow,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<DayFlagEntry[]> {
	return window
		? readDateWindowCollection<DayFlagEntry>(uid, 'dayFlags', window, source)
		: readCollection<DayFlagEntry>(uid, 'dayFlags', source)
}

export function writeFlags(uid: string, flags: DayFlagEntry[]): Promise<void> {
	return trackMutation(uid, 'dayFlags', () =>
		replaceCollection(uid, 'dayFlags', flags, (entry) => entry.date))
}

export function writeFlagDates(
	uid: string,
	flags: DayFlagEntry[],
	dates: Iterable<string>,
): Promise<void> {
	const dateList = [...dates]
	return trackMutation(uid, `dayFlags:${dateList.sort().join(',')}`, () =>
		writeDateScopedCollection(uid, 'dayFlags', flags, dateList, (entry) => entry.date))
}

export function scheduleDayDocumentId(day: Pick<WorkoutScheduleEntry, 'date'>): string {
	return day.date
}

export function groupScheduleEntries(entries: WorkoutScheduleEntry[]): StoredScheduleDay[] {
	const days = new Map<string, StoredScheduleDay>()
	for (const { date, ...event } of entries) {
		if (!days.has(date)) days.set(date, { date, events: [] })
		days.get(date)!.events.push(event)
	}
	return [...days.values()]
}

export function flattenScheduleDays(days: StoredScheduleDay[]): WorkoutScheduleEntry[] {
	return [...days]
		.sort((left, right) => left.date.localeCompare(right.date))
		.flatMap((day) => day.events.map((event) => ({ date: day.date, ...event })))
}

export function readWorkoutSchedule(
	uid: string,
	window?: DateWindow,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<WorkoutScheduleEntry[]> {
	const pending = window
		? readDateWindowCollection<StoredScheduleDay>(uid, 'schedule', window, source)
		: readCollection<StoredScheduleDay>(uid, 'schedule', source)
	return pending.then(flattenScheduleDays)
}

export function writeWorkoutSchedule(uid: string, entries: WorkoutScheduleEntry[]): Promise<void> {
	return trackMutation(uid, 'schedule', () => replaceCollection(
		uid,
		'schedule',
		groupScheduleEntries(entries),
		scheduleDayDocumentId,
	))
}

export function writeWorkoutScheduleDates(
	uid: string,
	entries: WorkoutScheduleEntry[],
	dates: Iterable<string>,
): Promise<void> {
	const dateList = [...dates]
	return trackMutation(uid, `schedule:${dateList.sort().join(',')}`, () => writeDateScopedCollection(
		uid,
		'schedule',
		groupScheduleEntries(entries),
		dateList,
		scheduleDayDocumentId,
	))
}

export async function readSettings(
	uid: string,
	source: FirestoreReadSource = 'cacheFirst',
): Promise<Map<string, string>> {
	const snapshot = await readDocument(
		doc(userDoc(uid), 'settings', 'app'),
		source,
		hydrationKey(uid, 'settings'),
	)
	if (!snapshot.exists()) return new Map()
	const values = snapshot.data().values as Record<string, string> | undefined
	return new Map(Object.entries(values ?? {}))
}

export async function writeSettings(uid: string, settings: Map<string, string>): Promise<void> {
	await trackMutation(uid, 'settings', () =>
		setDoc(doc(userDoc(uid), 'settings', 'app'), {
			values: Object.fromEntries(settings),
			updatedAt: new Date().toISOString(),
		}))
}

export function readGarminActivities(
	uid: string,
	scope: YearBucketReadScope = 'all',
	source: FirestoreReadSource = 'cacheFirst',
): Promise<StravaActivity[]> {
	return readYearBucketCollection<StravaActivity>(uid, 'garminActivities', scope, source)
}

export function writeGarminActivities(uid: string, items: StravaActivity[]): Promise<void> {
	return replaceYearBucketCollection(uid, 'garminActivities', items)
}

export function readGarminWellnessEntries(
	uid: string,
	scope: YearBucketReadScope = 'all',
	source: FirestoreReadSource = 'cacheFirst',
): Promise<GarminWellnessEntry[]> {
	return readYearBucketCollection<GarminWellnessEntry>(uid, 'garminWellness', scope, source,
		(entry, bucket) => typeof bucket.updatedAt === 'string'
			? { ...entry, syncedAt: bucket.updatedAt }
			: entry)
}

export function writeGarminWellnessEntries(uid: string, items: GarminWellnessEntry[]): Promise<void> {
	return replaceYearBucketCollection(uid, 'garminWellness', items)
}

export function readWithingsMeasurements(
	uid: string,
	scope: YearBucketReadScope = 'all',
	source: FirestoreReadSource = 'cacheFirst',
): Promise<WithingsMeasurement[]> {
	return readYearBucketCollection<WithingsMeasurement>(uid, 'withingsMeasurements', scope, source)
}

export function writeWithingsMeasurements(uid: string, items: WithingsMeasurement[]): Promise<void> {
	return replaceYearBucketCollection(uid, 'withingsMeasurements', items)
}
