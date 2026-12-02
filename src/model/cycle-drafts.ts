import type { CycleProgress, CycleSessionSnapshot } from './types.js';

/** Select a compatible session before comparing versions of edits within that session. */
export function selectCycleDraft<T extends CycleSessionSnapshot & { draftVersion?: number }>(
	candidates: T[],
	progress?: CycleProgress,
): { draft?: T; conflict: boolean } {
	const pending = candidates.filter((draft) => draft.id !== progress?.lastSessionId);
	if (!pending.length) return { conflict: false };
	const revision = progress?.revision ?? Math.max(...pending.map((draft) => draft.progress.revision));
	const compatible = pending.filter((draft) => draft.progress.revision === revision);
	if (new Set(compatible.map((draft) => draft.id)).size !== 1) return { conflict: true };
	const draft = compatible.reduce((latest, candidate) =>
		(candidate.draftVersion ?? 0) > (latest.draftVersion ?? 0) ? candidate : latest);
	return { draft, conflict: false };
}
