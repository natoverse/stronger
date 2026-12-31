# Feature: Month view calendar

> Add an at-a-glance monthly schedule above the existing detailed day list.

## Acceptance Criteria

- [x] The schedule page shows the current month by default.
- [x] Each day shows one dot per scheduled workout.
- [x] “Show next month” appends the following month below the existing calendars and can be used repeatedly.
- [x] Each appended month has a close control that removes only that month; the current month remains fixed.
- [x] An activities-style multi-select lists every workout type present in the schedule.
- [x] Selecting workout types controls which dots appear without changing the saved schedule or detailed day list.
- [x] Strength workouts use pink dots, cardio workouts use blue dots, and rest uses grey dots.
- [x] The current-day marker is grey so it is visually distinct from workout dots.
- [x] Selecting a day scrolls its detailed workout schedule card into view below the month calendar.
- [x] Active day flags appear as a row of color-coded squares below the workout dots.
- [x] A control next to the workout filter toggles month-view flag squares without changing saved flags.

## Notes

- The existing day list remains the place to assign, remove, open, and inspect workouts.
- Month calendars use the persisted workout schedule and include strength, cardio, rest, and unknown legacy workout IDs.

## Iteration: month calendar legibility and controls

- Future months are tracked independently so removing one does not renumber or remove the other visible months. “Show next month” always appends the month after the furthest one currently shown.
- Day selection works by click or keyboard activation. Dates outside the initially rendered detail range are added to the detailed list before their card is scrolled into view.
- Flag squares reuse the established flag colors: home green, elsewhere orange, travel pink, visitors purple, alcohol blue, and blocked red.

## Iteration: fixed controls and aligned flags

- Every month day reserves five flag squares in the same order as the detailed day cards. Inactive flags are grey so active colors never shift position.
- A compact “Monthly” toolbar control toggles the monthly calendar without changing its filters or visible-month state.
- The toolbar, open management panel, and optional month calendar remain fixed while the detailed day cards scroll independently below them.
- Selecting a month day scrolls its card within the independent detailed-day region, leaving the month calendar visible.

## Iteration: persistent app navigation and consistent calendar controls

- The main app tab bar remains fixed at the top while page content scrolls.
- Time range and aggregation controls remain fixed directly below the tab bar on pages that provide them.
- Calendar management controls continue to expand and collapse their associated content, including the monthly view.
- Historical schedule days are loaded from a control at the top of the detailed card list rather than from the fixed calendar toolbar.

## Iteration: consistent toolbar tabs

- Monthly behaves like Plan, Sync, and Clear: selecting any toolbar tab closes the active tab and opens the selected one, while selecting the active tab closes it.

## Iteration: toolbar-controlled panels

- Plan, Sync, and Clear no longer render redundant close buttons; their corresponding toolbar tabs are the sole visibility toggles.

## Iteration: hide alcohol day flag

- The alcohol day flag remains in the persisted Firestore data model, but is not shown or editable from daily cards or the monthly calendar.

## Iteration: scheduled workout tags

- Each day renders up to two scheduled workouts as stacked, full-width labeled tags rather than dots.
- Strength and cardio tags retain their existing pink and blue colors, with black text for contrast.

## Iteration: compact scheduled workout tags

- Month-view workout tags use smaller text, minimal vertical and horizontal padding, and subtly rounded corners.
- Labels that exceed the available width are clipped without an ellipsis.

## Iteration: exclusive location display

- Home, elsewhere, and travel are edited as mutually exclusive location options. If legacy data contains multiple locations, the last active option in home → elsewhere → travel order wins.
- Month days no longer show flag squares or a flag visibility toggle.
- A single compact, full-color location icon appears to the left of the right-aligned day number, using the same icon and color for every location.

## Iteration: wider scheduled workout tags

- Month-view workout tags use the full available day-cell width so more of each label remains visible.

## Iteration: distinct location icons

- Month days use a green house for home, an orange palm tree for elsewhere, and a red airplane for travel.

## Iteration: default home location

- Days without an explicit home, elsewhere, or travel flag display as home in both the monthly calendar and detailed day list.

## Iteration: full-width schedule panels

- Schedule toolbar controls, management panels, and month calendars align with the full width of the detailed day-list cards.

## Iteration: monthly toolbar position

- Monthly is the leftmost control in the schedule toolbar.

## Iteration: activity ordering and day status

- Cardio activities are always shown before strength workouts in both month cells and detailed day lists, independent of stored entry order. Rest follows both activity types.
- Month cells show up to three workout tags and are slightly taller to accommodate the additional tag.
- Month headers show the purple visitors icon beside the location icon, and blocked dates use a red day number.
- Travel icons use the neon yellow accent in both month headers and detailed day-list controls.

## Iteration: consolidate schedule planning controls

- Clear schedule controls appear below the schedule-filling controls within the Plan panel.
- Clear is no longer a separate schedule toolbar tab.
- The Plan panel uses a taller scroll area to accommodate both sets of controls.

## Iteration: continuous detail-day navigation

- Selecting a month day outside the loaded detail-day range loads every intervening day before scrolling to the selected card.
- The detail-day list remains continuous when navigating either forward or backward.

## Iteration: load selected month remainder

- Selecting a month day loads detailed cards through the final day of that month before scrolling to the selected card.

## Iteration: three-month schedule default (superseded)

- The monthly calendar initially shows the current month and the following two months.
- The detailed day list initially loads the next 90 days, matching the three-month planning horizon.

## Iteration: 60-day windowed loading

- The monthly view opens with the current month, while the detailed day list
  extends from today through the end of the loaded window.
- The initial 60-day data window begins on the first of the current month so
  past dates shown in the default monthly calendar include schedule and flag
  data.
- "Show next month" and "Load more days" perform the same action: both add one
  month to the monthly view, add 30 detailed days, and request the next 30 days
  of schedule and day-flag data.
- "Load previous days" adds and requests 30 days at a time.

## Iteration: scheduled workout names

- Scheduled strength workouts resolve display names from the persisted workout definitions, even when a workout cannot be computed for execution.
- Workout IDs remain the fallback only for legacy schedule entries that have no matching definition.

## Iteration: optional calendar tab

- Settings includes a Calendar toggle under Optional Tabs.
- The Calendar tab is shown by default.
- Disabling the toggle persists the preference and hides the Calendar toolbar tab.
- Direct calendar routes return to the workout list while the tab is disabled.

## Iteration: restore three-month schedule default

- The monthly calendar initially renders the current month and the following two months.
- The detailed day list retains its existing windowed-loading behavior.

## Iteration: completed workout consistency

- Monthly cells include completed strength sessions on their actual completion date even when no schedule entry exists.
- Completed monthly tags use a completion treatment and do not duplicate a matching scheduled workout.
- Scheduled cardio tags use same-day Garmin activity type matches to determine completion.

## Iteration: reliable edits beyond the initial window

- There is no future-date editing limit. Selecting a month day requests the
  entire detailed date range through that month's end before showing its cards.
- Month and detail-list expansion request the dates actually rendered, rather
  than assuming a calendar month is always 30 days.
- Flag and schedule edits use cached data plus the latest local edits; an empty
  date must not trigger a network request that blocks the mutation queue.
- In-flight calendar reads preserve newer local edits and deletions. Rapid
  edits on the same date compose even before Firestore updates its local cache.
- Calendar load and mutation failures remain visible and retryable.

## Iteration: hide blocked flag and sort names

- The blocked day flag is no longer shown or editable in the calendar; existing
  flag data is preserved. The separately scheduled Blocker remains available.
- Workout and cardio choices in the day picker and weekly planner are sorted
  alphabetically by name within their groups; the cycle selector is also sorted
  by name.
- Scheduled entries in month cells and day cards retain their existing type
  order, but sort alphabetically by their visible labels within each type.
- Browser coverage checks both assignment controls against their rendered
  names, and confirms that saved blocked flags have no date-color effect.

## Iteration: keep the assigned date visible

- After assigning a workout, bring the selected day header into view if scrolling
  through the picker moved it outside the detailed day list's viewport.
