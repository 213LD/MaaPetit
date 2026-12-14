import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DndContext, KeyboardSensor, MouseSensor, TouchSensor, closestCenter,
  useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { moveItem } from '@/stores/helpers';
import { ArrowDown, ArrowUp, Copy, GripVertical, Plus, Trash2 } from 'lucide-react';
import { directions, parseSteps, validStep, type Direction, type MovementStep } from '@/utils/movementSteps';

interface Props {
  label: ReactNode;
  value: string;
  disabled: boolean;
  error: string;
  onChange: (value: string) => void;
}

function SortableMovementStep({
  id, step, index, total, disabled, error, onChange, onMove, onDuplicate, onRemove,
}: {
  id: string;
  step: MovementStep;
  index: number;
  total: number;
  disabled: boolean;
  error: string;
  onChange: (step: MovementStep) => void;
  onMove: (delta: number) => void;
  onDuplicate: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  const [direction, seconds] = step;
  const control = 'h-9 min-w-0 rounded-lg border border-border bg-bg-secondary px-2 text-text-primary';
  return (
    <div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform && { ...transform, x: 0, scaleX: 1, scaleY: 1 }), transition }}
      className="relative grid min-w-0 grid-cols-[auto_minmax(0,1fr)_5.5rem] @min-[400px]:grid-cols-[auto_minmax(0,1fr)_6.5rem_auto] data-[dragging=true]:z-10 data-[dragging=true]:shadow-lg data-[dragging=true]:border-accent items-center gap-2 rounded-lg border border-border bg-bg-secondary p-2"
      data-testid="movement-step" data-dragging={isDragging}>
      <button type="button" {...attributes} {...listeners} disabled={disabled}
        className="flex min-h-9 min-w-9 touch-none cursor-grab items-center justify-center gap-1 rounded-md text-text-secondary hover:bg-bg-hover active:cursor-grabbing"
        title={t('movementSteps.drag')} aria-label={`${t('movementSteps.drag')} ${index + 1}`}>
        <GripVertical size={17} /><span className="text-xs tabular-nums">{index + 1}</span>
      </button>
      <select className={control} value={direction} aria-label={`${t('movementSteps.direction')} ${index + 1}`}
        disabled={disabled} onChange={event => onChange([event.target.value as Direction, seconds])}>
        {directions.map(item => <option key={item} value={item}>{t(`movementSteps.${item}`)}</option>)}
      </select>
      <label className="flex min-w-0 items-center gap-1 text-xs text-text-secondary">
        <input className={`${control} w-full tabular-nums text-center aria-invalid:border-error`}
          inputMode="decimal" aria-invalid={!validStep(step)} disabled={disabled || direction === 'off'}
          value={seconds} onChange={event => onChange([direction, event.target.value])} />
        {t('movementSteps.seconds')}
      </label>
      <div className="col-span-full flex items-center justify-end @min-[400px]:col-span-1">
        <button type="button" title={t('movementSteps.up')} aria-label={`${t('movementSteps.up')} ${index + 1}`}
          disabled={disabled || index === 0} onClick={() => onMove(-1)}
          className="rounded-md p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-30"><ArrowUp size={16} /></button>
        <button type="button" title={t('movementSteps.down')} aria-label={`${t('movementSteps.down')} ${index + 1}`}
          disabled={disabled || index === total - 1} onClick={() => onMove(1)}
          className="rounded-md p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-30"><ArrowDown size={16} /></button>
        <button type="button" title={t('movementSteps.copy')} aria-label={`${t('movementSteps.copy')} ${index + 1}`}
          disabled={disabled} onClick={onDuplicate}
          className="rounded-md p-1.5 text-text-secondary hover:bg-bg-hover disabled:opacity-30"><Copy size={15} /></button>
        <button type="button" title={t('movementSteps.remove')} aria-label={`${t('movementSteps.remove')} ${index + 1}`}
          disabled={disabled} onClick={onRemove}
          className="rounded-md p-1.5 text-text-secondary hover:bg-bg-hover hover:text-error disabled:opacity-30"><Trash2 size={15} /></button>
      </div>
      {!validStep(step) && <p className="col-span-full text-xs text-error">{error}</p>}
    </div>
  );
}

export function MovementStepsEditor({ label, value, disabled, error, onChange }: Props) {
  const { t } = useTranslation();
  const steps = parseSteps(value);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  if (!steps) {
    return <div className="space-y-2 text-sm">
      <p className="text-error">{error}</p>
      <button type="button" disabled={disabled} onClick={() => onChange('[]')}>{t('movementSteps.clear')}</button>
    </div>;
  }
  const save = (next: MovementStep[]) => onChange(JSON.stringify(next));
  const move = (index: number, delta: number) => {
    save(moveItem(steps, index, index + delta));
  };
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    save(moveItem(steps, ids.indexOf(String(active.id)), ids.indexOf(String(over.id))));
  };
  const ids = steps.map((_, index) => `step-${index}`);
  const invalid = steps.some(step => !validStep(step));
  const total = steps.reduce((sum, [direction, seconds]) => direction === 'off' ? sum : sum + Number(seconds), 0);
  return (
    <div className="@container min-w-0 space-y-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-0">{label}</div>
        {steps.length > 0 && !invalid && <span className="shrink-0 text-xs tabular-nums text-text-secondary">
          {t('movementSteps.summary', { count: steps.length, time: Number(total.toFixed(2)) })}
        </span>}
      </div>
      {steps.length === 0 && <p className="rounded-lg border border-dashed border-border p-4 text-center text-sm text-text-secondary">
        {t('movementSteps.empty')}
      </p>}
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          <div className="space-y-2">
            {steps.map((step, index) => (
              <SortableMovementStep key={ids[index]} id={ids[index]} step={step} index={index} total={steps.length}
                disabled={disabled} error={error} onChange={updated => {
                  const next = steps.slice(); next[index] = updated; save(next);
                }} onMove={delta => move(index, delta)} onDuplicate={() => save([
                  ...steps.slice(0, index + 1), [...step] as MovementStep, ...steps.slice(index + 1),
                ])} onRemove={() => save(steps.filter((_, item) => item !== index))} />
            ))}
          </div>
        </SortableContext>
      </DndContext>
      <button type="button" disabled={disabled} onClick={() => save([...steps, ['forward', '1']])}
        className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-dashed border-border px-3 text-sm text-text-secondary hover:border-accent hover:text-accent disabled:opacity-40">
        <Plus size={16} />{t('movementSteps.add')}
      </button>
      <p className="text-xs text-text-secondary">{t('movementSteps.hint')}</p>
    </div>
  );
}
