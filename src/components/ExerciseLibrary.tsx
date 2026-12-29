import { useMemo, useState } from 'react';
import type { CardioActivity, LiftConfig, GearType } from '../model/index.js';
import { BicepsFlexed, Check, Pencil, Plus, Trash2, X } from 'lucide-react';

/** Generate a kebab-case ID from a name. */
export function nameToId(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '');
}

/** Default values for a new strength exercise. */
export const DEFAULT_STRENGTH_CONFIG: Omit<LiftConfig, 'id' | 'name'> = {
	topSetWeight: 45,
	backoffWeight: 45,
	increment: 5,
	minimumWeight: 45,
	roundingFactor: 5,
	warmupRoundingFactor: 5,
	barWeight: 45,
	gear: 'barbell' as GearType,
};

interface ExerciseLibraryProps {
	configs: LiftConfig[];
	onEdit: (exerciseId: string) => void;
	onNew: () => void;
	cardioActivities?: CardioActivity[];
	onCardioSave?: (activities: CardioActivity[]) => void;
}

function ExerciseCard({
	config,
	onEdit,
}: {
	config: LiftConfig;
	onEdit: (id: string) => void;
}) {
	return (
		<div className="exercise-card-wrapper">
			<button
				className="exercise-card"
				onClick={() => onEdit(config.id)}
			>
				<span className="strength-badge"><BicepsFlexed size={24} /></span>
				<div className="exercise-card-info">
					<span className="exercise-name">{config.name}</span>
					<span className="exercise-detail">
						Top set {config.topSetWeight} lbs · {config.gear}
						{config.trainingMax !== undefined && <> · TM {config.trainingMax} lbs</>}
						{config.trainingMaxIncrement !== undefined && <> · TM increment {config.trainingMaxIncrement} lbs</>}
					</span>
				</div>
			</button>
			<button
				className="btn-edit-exercise"
				aria-label={`Edit ${config.name}`}
				onClick={() => onEdit(config.id)}
			>
				<Pencil size={16} />
			</button>
		</div>
	);
}

export function ExerciseLibrary({ configs, onEdit, onNew, cardioActivities, onCardioSave }: ExerciseLibraryProps) {
	const sorted = useMemo(() => {
		return [...configs].sort((a, b) => a.name.localeCompare(b.name));
	}, [configs]);

	return (
		<div className="exercise-library">
			<h2 className="exercise-library-title">Exercises</h2>

			<div className="exercise-list">
				{sorted.map((c) => (
					<ExerciseCard key={c.id} config={c} onEdit={onEdit} />
				))}

				<button className="btn-new-workout" onClick={onNew}>
					<Plus size={20} /> New Exercise
				</button>
			</div>

			{cardioActivities && onCardioSave && (
				<CardioSection activities={cardioActivities} onSave={onCardioSave} />
			)}
		</div>
	);
}

/* ------------------------------------------------------------------ */
/*  Cardio section                                                     */
/* ------------------------------------------------------------------ */

/** Generate a kebab-case id from a name. */
function nameToCardioId(name: string): string {
	return name.trim().toLowerCase().replace(/\s+/g, '-');
}

export function CardioSection({ activities, onSave }: { activities: CardioActivity[]; onSave: (a: CardioActivity[]) => void }) {
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editName, setEditName] = useState('');
	const [adding, setAdding] = useState(false);
	const [newName, setNewName] = useState('');

	const handleEdit = (a: CardioActivity) => {
		setEditingId(a.id);
		setEditName(a.name);
		setAdding(false);
	};

	const handleEditSave = () => {
		const trimmed = editName.trim();
		if (!trimmed || !editingId) return;
		const newId = nameToCardioId(trimmed);
		const updated = activities
			.map((a) => a.id === editingId ? { id: newId, name: trimmed } : a)
			.sort((a, b) => a.name.localeCompare(b.name));
		onSave(updated);
		setEditingId(null);
		setEditName('');
	};

	const handleEditCancel = () => {
		setEditingId(null);
		setEditName('');
	};

	const handleDelete = (id: string) => {
		onSave(activities.filter((a) => a.id !== id));
	};

	const handleAddStart = () => {
		setAdding(true);
		setNewName('');
		setEditingId(null);
	};

	const handleAddSave = () => {
		const trimmed = newName.trim();
		if (!trimmed) return;
		const id = nameToCardioId(trimmed);
		if (activities.some((a) => a.id === id)) return;
		onSave([...activities, { id, name: trimmed }].sort((a, b) => a.name.localeCompare(b.name)));
		setAdding(false);
		setNewName('');
	};

	const handleAddCancel = () => {
		setAdding(false);
		setNewName('');
	};

	return (
		<section className="cardio-section" aria-labelledby="cardio-section-title">
			<h2 id="cardio-section-title" className="exercise-library-title">Cardio</h2>
			<div className="cardio-list">
				{[...activities].sort((a, b) => a.name.localeCompare(b.name)).map((a) => (
					<div key={a.id} className="cardio-item">
						{editingId === a.id ? (
							<div className="cardio-edit-row">
								<input
									className="cardio-edit-input"
									value={editName}
									onChange={(e) => setEditName(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === 'Enter') handleEditSave();
										if (e.key === 'Escape') handleEditCancel();
									}}
									autoFocus
								/>
								<button className="btn-cardio-action btn-cardio-confirm" onClick={handleEditSave} aria-label="Save"><Check size={14} /></button>
								<button className="btn-cardio-action btn-cardio-cancel" onClick={handleEditCancel} aria-label="Cancel"><X size={14} /></button>
							</div>
						) : (
							<>
								<span className="cardio-name">{a.name}</span>
								<button className="btn-cardio-action" onClick={() => handleEdit(a)} aria-label={`Edit ${a.name}`}><Pencil size={14} /></button>
								<button className="btn-cardio-action btn-cardio-delete" onClick={() => handleDelete(a.id)} aria-label={`Delete ${a.name}`}><Trash2 size={14} /></button>
							</>
						)}
					</div>
				))}
				{adding ? (
					<div className="cardio-edit-row cardio-add-row">
						<input
							className="cardio-edit-input"
							value={newName}
							onChange={(e) => setNewName(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'Enter') handleAddSave();
								if (e.key === 'Escape') handleAddCancel();
							}}
							placeholder="Activity name"
							autoFocus
						/>
						<button className="btn-cardio-action btn-cardio-confirm" onClick={handleAddSave} aria-label="Save"><Check size={14} /></button>
						<button className="btn-cardio-action btn-cardio-cancel" onClick={handleAddCancel} aria-label="Cancel"><X size={14} /></button>
					</div>
				) : (
					<button className="btn-new-cardio" onClick={handleAddStart}>
						<Plus size={16} /> New Activity
					</button>
				)}
			</div>
		</section>
	);
}
