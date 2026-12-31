import { expect, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'

const views = [
	{ name: 'home', hash: '/' },
	{ name: 'calendar', hash: '/calendar' },
	{ name: 'exercises', hash: '/exercises' },
	{ name: 'progress', hash: '/progress' },
	{ name: 'garmin-wellness', hash: '/garmin' },
	{ name: 'garmin-activities', hash: '/garmin-activities' },
	{ name: 'settings', hash: '/settings' },
]

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' })
})

test('sorts visible workout names across home and calendar assignment controls', async ({ page }) => {
	await page.goto('?mock=1#/')
	for (const [oldName, newName] of [['Lower Strength', 'Zulu workout'], ['Upper Strength', 'Alpha workout']]) {
		await page.getByRole('button', { name: `Actions for ${oldName}`, exact: true }).click()
		await page.getByRole('button', { name: 'Edit', exact: true }).click()
		await page.getByLabel('Workout Name', { exact: true }).fill(newName)
		await page.getByRole('button', { name: 'Save', exact: true }).click()
	}
	const libraryNames = page.locator('.workout-select > .workout-list .workout-name')
	await expect(libraryNames).toHaveText(['Alpha workout', 'Zulu workout'])
	for (const name of ['Alpha workout', 'Zulu workout']) {
		await page.getByRole('button', { name: `Remove ${name} from favorites`, exact: true }).click()
	}
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await expect(libraryNames).toHaveText(['Alpha workout', 'Zulu workout'])

	await page.evaluate(() => { window.location.hash = '/calendar' })
	await page.locator('.calendar-add-btn').first().click()
	await expect(page.locator('.calendar-picker-item-strength')).toHaveText(['Alpha workout', 'Zulu workout'])
	await expect(page.locator('.calendar-picker-item-cardio')).toHaveText(['Bike', 'Hike', 'Run'])
	await page.getByRole('button', { name: 'Plan', exact: true }).click()
	const firstDay = page.locator('.calendar-push-day-row select').first()
	await expect(firstDay.locator('optgroup[label="Strength"] option')).toHaveText(['Alpha workout', 'Zulu workout'])
	await expect(firstDay.locator('optgroup[label="Cardio"] option')).toHaveText(['Bike', 'Hike', 'Run'])
	await page.getByLabel('Planning mode').selectOption('cycle')
	await expect(page.getByLabel('Named workout / cycle').locator('option')).toHaveText([
		'Choose a workout', 'Alpha workout', 'Zulu workout',
	])
})

test('legacy blocked flags do not change calendar date colors', async ({ page }) => {
	await page.clock.install({ time: new Date('2026-11-21T12:00:00-08:00') })
	await page.goto('?mock=1#/calendar')
	const blockedDay = page.getByRole('button', { name: /^2026-11-22/ })
	const ordinaryDay = page.getByRole('button', { name: /^2026-11-23/ })
	const dateColors = await Promise.all([blockedDay, ordinaryDay].map((day) =>
		day.locator('.calendar-month-day-number').evaluate((element) => getComputedStyle(element).color)))
	expect(dateColors[0]).toBe(dateColors[1])
	await expect(blockedDay).not.toHaveClass(/blocked/)
	await expect(page.getByRole('button', { name: 'Toggle blocked', exact: true })).toHaveCount(0)
	await page.locator('.calendar-add-btn').first().click()
	await expect(page.getByRole('button', { name: 'Blocker', exact: true })).toBeVisible()
})

test('edit future calendar dates beyond the initial window without losing earlier changes', async ({ page }) => {
	await page.clock.install({ time: new Date('2026-11-21T12:00:00-08:00') })
	await page.goto('?mock=1#/calendar')
	await page.getByRole('button', { name: /^2027-01-15/ }).click()
	const day = page.locator('[data-calendar-date="2027-01-15"]')
	await expect(page.locator('[data-calendar-date="2027-01-31"]')).toHaveCount(1)
	await day.getByRole('button', { name: 'Toggle travel', exact: true }).click()
	await day.getByRole('button', { name: 'Toggle visitors', exact: true }).click()
	await expect(day.locator('.calendar-flag-travel')).toHaveClass(/calendar-flag-active/)
	await expect(day.locator('.calendar-flag-visitors')).toHaveClass(/calendar-flag-active/)
	await day.locator('.calendar-add-btn').click()
	const firstWorkout = day.locator('.calendar-picker-item-strength').first()
	const workoutName = (await firstWorkout.innerText()).trim()
	await firstWorkout.click()
	await day.locator('.calendar-add-btn').click()
	await day.getByRole('button', { name: 'Rest', exact: true }).click()
	await expect(day.locator('.calendar-workout-item')).toHaveCount(2)
	await expect(day).toContainText(workoutName)
	await day.getByRole('button', { name: 'Toggle visitors', exact: true }).click()
	await expect(day.locator('.calendar-flag-visitors')).not.toHaveClass(/calendar-flag-active/)
	await expect(day.locator('.calendar-flag-travel')).toHaveClass(/calendar-flag-active/)
	await page.getByRole('button', { name: /^2026-11-10/ }).click()
	await page.getByRole('button', { name: /^2027-01-15/ }).click()
	await expect(day.locator('.calendar-workout-item')).toHaveCount(2)
	await expect(day.locator('.calendar-flag-travel')).toHaveClass(/calendar-flag-active/)
	await expect(page.locator('[data-calendar-date="2026-11-10"]')).toHaveCount(1)
	await page.getByRole('button', { name: 'Show next month', exact: true }).click()
	await expect(page.locator('[data-calendar-date="2027-02-28"]')).toHaveCount(1)
})

test('keeps the selected date visible after assigning a workout', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 })
	await page.goto('?mock=1#/calendar')
	const day = page.locator('.calendar-day').nth(10)
	await day.locator('.calendar-add-btn').click()
	const workout = day.locator('.calendar-picker-item-cardio').last()
	await workout.scrollIntoViewIfNeeded()
	await workout.click()
	await expect(day.locator('.calendar-workout-item')).toHaveCount(1)
	await expect.poll(() => day.locator('.calendar-day-header').evaluate((header) => {
		const viewport = header.closest('.calendar-days-scroll')!.getBoundingClientRect()
		const bounds = header.getBoundingClientRect()
		return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
	})).toBe(true)
})

test('copy default cycles as independent single-workout weeks', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 })
	await page.goto('?mock=1#/')
	const library = page.locator('.default-program-library')
	await expect(library).not.toHaveAttribute('open')
	await library.locator('summary').click()
	await library.getByRole('button', { name: 'Copy 5/3/1 — Bench Press to my library', exact: true }).click()
	await expect(page.getByLabel('Workout Name', { exact: true })).toHaveValue('5/3/1 — Bench Press')
	await expect(page.locator('.editor-id-input')).toHaveCount(0)
	const weekEditor = page.getByRole('combobox', { name: 'Week to edit', exact: true })
	await expect(weekEditor.locator('option')).toHaveCount(4)
	await expect(page.getByRole('button', { name: /Add session|Duplicate session/ })).toHaveCount(0)
	await expect(page.locator('.editor-set-row')).toHaveCount(7)
	await page.getByRole('button', { name: 'Preview cycle', exact: true }).click()
	const weeks = page.locator('.cycle-preview-week')
	await expect(weeks.first().locator('.cycle-preview-sets li')).toHaveCount(7)
	await expect(weeks.first().locator('.cycle-preview-sets')).toContainText('5+')
	await expect(weeks.last().locator('.cycle-preview-sets')).not.toContainText('+')
	await weekEditor.selectOption('week-4')
	await page.getByLabel('Week name', { exact: true }).fill('My recovery week')
	await page.getByRole('button', { name: 'Save', exact: true }).click()
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await expect(page.getByRole('button', { name: 'Actions for 5/3/1 — Bench Press', exact: true })).toBeVisible()
	await page.locator('.default-program-library summary').click()
	await page.getByRole('button', { name: 'Copy 5/3/1 — Bench Press to my library', exact: true }).click()
	await expect(page.getByLabel('Workout Name', { exact: true })).toHaveValue('5/3/1 — Bench Press copy')
	await expect(page.locator('.editor-id-input')).toHaveCount(0)
	await weekEditor.selectOption('week-4')
	await expect(page.getByLabel('Week name', { exact: true })).toHaveValue('Deload')
	await page.getByRole('button', { name: 'Cancel', exact: true }).click()
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await expect(page.getByRole('button', { name: 'Actions for 5/3/1 — Bench Press copy', exact: true })).toHaveCount(0)
})

test('copy an assistance exercise to all weeks without linking subsequent edits', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 })
	await page.goto('?mock=1#/')
	await page.locator('.default-program-library summary').click()
	await page.getByRole('button', { name: 'Copy 5/3/1 — Bench Press to my library', exact: true }).click()
	await page.getByLabel('Week to edit or preview').selectOption('week-4')
	await page.getByRole('button', { name: 'Add Exercise', exact: true }).click()
	const assistance = page.locator('.editor-exercise').nth(1)
	await assistance.getByRole('combobox', { name: 'Lift', exact: true }).selectOption('bench-press')
	await assistance.getByLabel('Minimum reps for set 1', { exact: true }).fill('8')
	await assistance.getByLabel('Maximum reps for set 1', { exact: true }).fill('12')
	await assistance.getByRole('button', { name: 'Copy to all weeks', exact: true }).click()
	await assistance.getByRole('button', { name: 'Copy to all weeks', exact: true }).click()
	for (const week of ['week-1', 'week-2', 'week-3', 'week-4']) {
		await page.getByLabel('Week to edit or preview').selectOption(week)
		await expect(page.locator('.editor-exercise')).toHaveCount(2)
		await expect(page.locator('.editor-exercise').first().locator('.editor-set-row')).toHaveCount(6)
		await expect(assistance.getByRole('combobox', { name: 'Role', exact: true })).toHaveValue('assistance')
		await expect(assistance.getByLabel('Minimum reps for set 1', { exact: true })).toHaveValue('8')
		await expect(assistance.getByLabel('Maximum reps for set 1', { exact: true })).toHaveValue('12')
	}
	await assistance.getByLabel('Maximum reps for set 1', { exact: true }).fill('15')
	await page.getByLabel('Week to edit or preview').selectOption('week-1')
	await expect(assistance.getByLabel('Maximum reps for set 1', { exact: true })).toHaveValue('12')
	await page.getByRole('button', { name: 'Save', exact: true }).click()
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await page.getByRole('button', { name: 'Actions for 5/3/1 — Bench Press', exact: true }).click()
	await page.getByRole('button', { name: 'Edit', exact: true }).click()
	await expect(assistance.getByLabel('Maximum reps for set 1', { exact: true })).toHaveValue('12')
	await page.getByLabel('Week to edit or preview').selectOption('week-4')
	await expect(assistance.getByLabel('Maximum reps for set 1', { exact: true })).toHaveValue('15')
})

test('create same-named workouts with hidden random IDs and preserve identity when editing', async ({ page }) => {
	await page.goto('?mock=1#/')
	const ids: string[] = []
	for (const name of ['Repeated assistance', 'Repeated assistance']) {
		await page.getByRole('button', { name: 'New Workout', exact: true }).click()
		await expect(page.locator('.editor-id-input')).toHaveCount(0)
		await page.getByLabel('Workout Name', { exact: true }).fill(name)
		await page.getByRole('button', { name: 'Add Exercise', exact: true }).click()
		await expect(page.getByRole('button', { name: 'Copy to all weeks', exact: true })).toBeDisabled()
		await page.getByRole('button', { name: 'Save', exact: true }).click()
		await page.getByRole('button', { name: 'More…', exact: true }).click()
		await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).last().click()
		await page.getByRole('button', { name: 'Edit', exact: true }).click()
		const id = new URL(page.url()).hash.replace('#/edit/', '')
		expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
		ids.push(id)
		await page.getByRole('button', { name: 'Cancel', exact: true }).click()
	}
	expect(ids[0]).not.toBe(ids[1])
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await expect(page.getByRole('button', { name: 'Actions for Repeated assistance', exact: true })).toHaveCount(2)
	await page.getByRole('button', { name: 'Actions for Repeated assistance', exact: true }).last().click()
	await page.getByRole('button', { name: 'Edit', exact: true }).click()
	await page.getByLabel('Workout Name', { exact: true }).fill('Renamed assistance')
	await page.getByRole('button', { name: 'Save', exact: true }).click()
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await page.getByRole('button', { name: 'Actions for Renamed assistance', exact: true }).click()
	await page.getByRole('button', { name: 'Edit', exact: true }).click()
	expect(new URL(page.url()).hash).toBe(`#/edit/${ids[1]}`)
	await expect(page.locator('.editor-id-input')).toHaveCount(0)
})

test('set starting TM to 90% of 1RM once and preview default work sets', async ({ page }) => {
	await page.goto('?mock=1#/exercise/bench-press')
	await expect(page.getByRole('heading', { name: 'Edit Bench Press', exact: true })).toBeVisible()
	const topSet = await page.getByLabel('Top Set Weight (lbs)', { exact: true }).inputValue()
	await page.locator('.tm-calculator summary').click()
	await expect(page.getByRole('button', { name: 'Use 90% as TM' })).toBeDisabled()
	await page.getByLabel('One-rep max (lbs)', { exact: true }).fill('200')
	await page.getByRole('button', { name: 'Use 90% as TM' }).click()
	await expect(page.getByLabel('Training Max (TM, lbs) — optional', { exact: true })).toHaveValue('180')
	await page.getByRole('button', { name: 'Use 90% as TM' }).click()
	await expect(page.getByLabel('Training Max (TM, lbs) — optional', { exact: true })).toHaveValue('180')
	await expect(page.getByLabel('Top Set Weight (lbs)', { exact: true })).toHaveValue(topSet)
	await page.getByRole('button', { name: 'Save', exact: true }).click()
	await page.getByRole('button', { name: 'Workouts', exact: true }).click()
	await page.locator('.default-program-library summary').click()
	await page.getByRole('button', { name: 'Copy 5/3/1 — Bench Press to my library', exact: true }).click()
	await page.getByRole('button', { name: 'Preview cycle', exact: true }).click()
	const weights = page.locator('.cycle-preview-week').first().locator('.cycle-preview-sets strong')
	await expect(weights).toHaveText(['5 × 45 lbs', '5 × 95 lbs', '5 × 95 lbs', '3 × 110 lbs', '5 × 115 lbs', '5 × 135 lbs', '5+ × 155 lbs'])
})

test('toggle wellness averages without changing existing reference lines', async ({ page }) => {
	await page.goto('?mock=1#/garmin')
	const toggle = page.getByRole('button', { name: 'Show averages', exact: true })
	const averages = page.locator('.wellness-average-line')
	const sleepReferences = page.locator('svg[aria-label="Sleep Schedule"] line.strava-goal-line')
	await expect(toggle).toHaveAttribute('aria-pressed', 'false')
	await expect(averages).toHaveCount(0)
	await expect(sleepReferences).toHaveCount(2)
	await toggle.click()
	await expect(toggle).toHaveAttribute('aria-pressed', 'true')
	await expect(averages.first()).toBeAttached()
	await expect(averages.first()).toHaveCSS('stroke-dasharray', '6px, 4px')
	for (const aggregation of ['Week', 'Month', 'Day']) {
		await page.locator('.strava-agg-group').getByRole('button', { name: aggregation, exact: true }).click()
		await expect(toggle).toHaveAttribute('aria-pressed', 'true')
		await expect(averages.first()).toBeAttached()
	}
	await toggle.click()
	await expect(toggle).toHaveAttribute('aria-pressed', 'false')
	await expect(averages).toHaveCount(0)
	await expect(sleepReferences).toHaveCount(2)
})

test('refresh cycle weights from the library in previews, next weeks, and resumed sessions', async ({ page }) => {
	const editLibrary = async (topSet: string, trainingMax: string) => {
		await page.evaluate(() => { window.location.hash = '/exercise/bench-press' })
		await page.getByLabel('Top Set Weight (lbs)', { exact: true }).fill(topSet)
		await page.getByLabel('Training Max (TM, lbs) — optional', { exact: true }).fill(trainingMax)
		await page.getByLabel('Rounding Factor', { exact: true }).fill('5')
		await page.getByRole('button', { name: 'Save', exact: true }).click()
	}
	await page.goto('?mock=1#/exercise/bench-press')
	await editLibrary('150', '200')
	await page.getByRole('button', { name: 'Workouts', exact: true }).click()
	await page.getByRole('button', { name: 'New Workout', exact: true }).click()
	await page.getByLabel('Workout Name', { exact: true }).fill('Live library weights')
	await page.getByRole('button', { name: 'Add Exercise', exact: true }).click()
	await page.getByRole('combobox', { name: 'Lift', exact: true }).selectOption('bench-press')
	await page.getByRole('button', { name: 'Add Set', exact: true }).click()
	await page.getByRole('button', { name: 'Add Set', exact: true }).click()
	await page.getByLabel('Weight basis for set 3', { exact: true }).selectOption('trainingMax')
	await page.getByRole('button', { name: 'Duplicate week', exact: true }).click()
	await page.getByRole('button', { name: 'Save', exact: true }).click()
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await page.locator('.workout-card').filter({ hasText: 'Live library weights' }).click()
	const workoutHash = new URL(page.url()).hash
	await expect(page.getByRole('group', { name: 'Cycle week' })).toContainText('Week 1/2')
	for (const checkbox of await page.locator('.set-checkbox input').all()) await checkbox.check()
	await page.getByRole('button', { name: 'Finish', exact: true }).click()
	await page.getByRole('button', { name: 'Confirm', exact: true }).click()

	await editLibrary('200', '250')
	await page.getByRole('button', { name: 'Workouts', exact: true }).click()
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await page.getByRole('button', { name: 'Actions for Live library weights', exact: true }).click()
	await page.getByRole('button', { name: 'Edit', exact: true }).click()
	await page.getByRole('button', { name: 'Preview cycle', exact: true }).click()
	await expect(page.locator('.cycle-preview-sets strong')).toHaveText([
		'5 × 200 lbs', '5 × 200 lbs', '5 × 250 lbs',
		'5 × 200 lbs', '5 × 200 lbs', '5 × 250 lbs',
	])
	await page.getByRole('button', { name: 'Cancel', exact: true }).click()
	await page.evaluate((hash) => { window.location.hash = hash }, workoutHash)
	await expect(page.getByRole('group', { name: 'Cycle week' })).toContainText('Week 2/2')
	const weightInputs = page.locator('.set-row .field-group').filter({ hasText: 'lbs' }).locator('input')
	await expect(weightInputs.nth(0)).toHaveValue('200')
	await expect(weightInputs.nth(2)).toHaveValue('250')
	await page.locator('.set-checkbox input').first().check()
	await weightInputs.nth(1).fill('123')
	const draftKey = `stronger_workout_draft:mock:${encodeURIComponent(workoutHash.split('/').pop()!)}`
	const saved = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), draftKey)
	await page.getByRole('button', { name: 'Back', exact: true }).click()
	await editLibrary('300', '400')
	await page.evaluate((hash) => { window.location.hash = hash }, workoutHash)
	await expect(page.getByRole('group', { name: 'Cycle week' })).toContainText('Week 2/2')
	await expect(weightInputs.nth(0)).toHaveValue('200')
	await expect(weightInputs.nth(1)).toHaveValue('123')
	await expect(weightInputs.nth(2)).toHaveValue('400')
	await expect(page.locator('.set-checkbox input').first()).toBeChecked()
	const refreshed = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), draftKey)
	expect(refreshed.snapshot.id).toBe(saved.snapshot.id)
	expect(refreshed.snapshot.progress.revision).toBe(saved.snapshot.progress.revision)
	expect(refreshed.startTime).toBe(saved.startTime)
	expect(refreshed.snapshot.workout.exercises[0].sets.map((set: { weight: number }) => set.weight)).toEqual([300, 300, 400])
	expect(refreshed.results.map((sets: Array<{ actualWeight: number }>) => sets.map((set) => set.actualWeight))).toEqual([[200, 123, 400]])
})

test('switch cycle weeks while working out and advance from the selected week', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 })
	await page.goto('?mock=1#/')
	const library = page.locator('.default-program-library')
	await library.locator('summary').click()
	await library.getByRole('button', { name: 'Copy 5/3/1 — Bench Press to my library', exact: true }).click()
	await page.getByRole('button', { name: 'Save', exact: true }).click()
	await page.getByRole('button', { name: 'More…', exact: true }).click()
	await page.locator('.workout-card').filter({ hasText: '5/3/1 — Bench Press' }).click()
	const workoutHash = new URL(page.url()).hash
	const stage = page.getByRole('group', { name: 'Cycle week' })
	const previous = stage.getByRole('button', { name: 'Previous week' })
	const next = stage.getByRole('button', { name: 'Next week' })
	const firstSet = page.locator('.set-checkbox input').first()
	await expect(stage).toContainText('Week 1/4')
	await firstSet.check()

	page.once('dialog', (dialog) => dialog.dismiss())
	await previous.click()
	await expect(stage).toContainText('Week 1/4')
	await expect(firstSet).toBeChecked()

	page.once('dialog', (dialog) => dialog.accept())
	await previous.click()
	await expect(stage).toContainText('Week 4/4')
	await next.click()
	await expect(stage).toContainText('Week 1/4')
	await previous.click()
	await previous.click()
	await expect(stage).toContainText('Week 3/4')
	await expect(page.locator('.workout-view')).not.toContainText(/Next pending week|Iteration|Session \d/)
	await expect(firstSet).not.toBeChecked()

	await page.getByRole('button', { name: 'Back', exact: true }).click()
	await page.evaluate((hash) => { window.location.hash = hash }, workoutHash)
	await expect(stage).toContainText('Week 3/4')
	for (const checkbox of await page.locator('.set-checkbox input').all()) await checkbox.check()
	await page.getByRole('button', { name: 'Finish', exact: true }).click()
	await page.getByRole('button', { name: 'Confirm', exact: true }).click()
	await page.evaluate((hash) => { window.location.hash = hash }, workoutHash)
	await expect(stage).toContainText('Week 4/4')
})

test('resume a compatible workout instead of a stale local revision', async ({ page }) => {
	await page.goto('?mock=1#/workout/mock-upper')
	await expect(page.getByRole('heading', { name: 'Upper Strength', exact: true })).toBeVisible()
	const key = 'stronger_workout_draft:mock:mock-upper'
	const saved = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key)
	await page.getByRole('button', { name: 'Back', exact: true }).click()
	await page.evaluate((key) => {
		const draft = JSON.parse(localStorage.getItem(key)!)
		draft.snapshot.progress.revision += 5
		draft.draftVersion = 99
		localStorage.setItem(key, JSON.stringify(draft))
		window.location.hash = '/workout/mock-upper'
	}, key)
	await expect(page.getByRole('heading', { name: 'Upper Strength', exact: true })).toBeVisible()
	const resumed = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key)
	expect(resumed.snapshot.id).toBe(saved.snapshot.id)
	expect(resumed.snapshot.progress.revision).toBe(saved.snapshot.progress.revision)
})

test('recover a conflicting saved workout with cancellation, scoped discard, and reload', async ({ page }) => {
	await page.goto('?mock=1#/workout/mock-upper')
	await expect(page.getByRole('heading', { name: 'Upper Strength', exact: true })).toBeVisible()
	for (const checkbox of await page.locator('.set-checkbox input').all()) await checkbox.check()
	const key = 'stronger_workout_draft:mock:mock-upper'
	const saved = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key)
	await page.getByRole('button', { name: 'Finish', exact: true }).click()
	await page.getByRole('button', { name: 'Confirm', exact: true }).click()
	const stale = await page.evaluate(({ key, draft }) => {
		draft.snapshot.id = 'conflicting-session'
		localStorage.setItem(key, JSON.stringify(draft))
		localStorage.setItem('stronger_workout_draft:mock:mock-lower', 'unrelated-workout')
		localStorage.setItem('stronger_workout_draft:other-user:mock-upper', 'unrelated-user')
		window.location.hash = '/workout/mock-upper'
		return draft
	}, { key, draft: saved })
	const heading = page.getByRole('heading', { name: 'Recover Upper Strength', exact: true })
	const startFresh = page.getByRole('button', { name: 'Discard saved draft and start new', exact: true })
	await expect(heading).toBeVisible()
	await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
	await page.getByRole('button', { name: 'Back to workouts', exact: true }).click()
	expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key)).toEqual(stale)
	await page.evaluate(() => { window.location.hash = '/workout/mock-upper' })
	await expect(heading).toBeVisible()
	page.once('dialog', (dialog) => dialog.dismiss())
	await startFresh.click()
	await expect(heading).toBeVisible()
	expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key)).toEqual(stale)
	page.once('dialog', (dialog) => dialog.accept())
	await startFresh.click()
	await expect(page.getByRole('heading', { name: 'Upper Strength', exact: true })).toBeVisible()
	await expect(page.locator('.set-checkbox input:checked')).toHaveCount(0)
	const replacement = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key)
	expect(replacement.snapshot.id).not.toBe(stale.snapshot.id)
	expect(replacement.snapshot.progress.revision).toBeGreaterThan(stale.snapshot.progress.revision)
	expect(replacement.snapshot.workout.exercises[0].cycleStage).not.toHaveProperty('iteration')
	expect(await page.evaluate(() => [
		localStorage.getItem('stronger_workout_draft:mock:mock-lower'),
		localStorage.getItem('stronger_workout_draft:other-user:mock-upper'),
	])).toEqual(['unrelated-workout', 'unrelated-user'])
	await page.reload()
	await expect(page.getByRole('heading', { name: 'Upper Strength', exact: true })).toBeVisible()
	const restored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key)
	expect(restored.snapshot.id).toBe(replacement.snapshot.id)
})

for (const view of views) {
	test(`capture ${view.name}`, async ({ page }, testInfo) => {
		await page.goto(`?mock=1#${view.hash}`)
		await expect(page.locator('.mock-mode-badge')).toHaveText('Mock review data')
		await expect(page.getByText('Restoring session…')).toHaveCount(0)
		await expect(page.getByText('Loading workout data…')).toHaveCount(0)
		await expect(page.getByText('Something went wrong')).toHaveCount(0)
		if (view.name === 'garmin-wellness') {
			const sleepChart = page.locator('svg[aria-label="Sleep Schedule"]')
			await expect(sleepChart.getByText('9:00 PM', { exact: true })).toBeVisible()
			await expect(sleepChart.getByText('10:00 AM', { exact: true })).toBeVisible()
			await expect(sleepChart.locator('rect[fill^="url("]').first()).toBeVisible()
			await expect(sleepChart.locator('line.strava-goal-line')).toHaveCount(2)
		}
		await page.addStyleTag({
			content: `
				*, *::before, *::after {
					animation-duration: 0s !important;
					transition-duration: 0s !important;
					caret-color: transparent !important;
				}
			`,
		})

		const screenshotDir = path.resolve('artifacts/screenshots')
		await mkdir(screenshotDir, { recursive: true })
		const screenshotPath = path.join(screenshotDir, `${view.name}.png`)
		await page.screenshot({ path: screenshotPath, fullPage: true })
		await testInfo.attach(view.name, {
			path: screenshotPath,
			contentType: 'image/png',
		})
	})
}
