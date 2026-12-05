import type { AppState, Theater } from '../types';
import { resolveTheaterUtcOffsetHours } from './timezone';

export type ReminderType = 'day_before' | 'morning_of' | 'two_hours';

export interface TheaterReminderSettings {
  enabled: boolean;
  types: ReminderType[];
  /** Час «утра» в день репетиции (локальное время театра), по умолчанию 9 */
  morningHour?: number;
}

export interface RehearsalReminderSent {
  kind: ReminderType | 'T-24h' | 'T-2h' | 'custom' | 'rsvp_prompt';
  at: string;
  actorId?: string;
  offsetHours?: number;
}

export const REMINDER_TYPES: ReminderType[] = ['day_before', 'morning_of', 'two_hours'];

export const REMINDER_TYPE_LABELS: Record<ReminderType, string> = {
  day_before: 'За сутки',
  morning_of: 'Утром в день репетиции',
  two_hours: 'За 2 часа',
};

export const DEFAULT_THEATER_REMINDER_SETTINGS: TheaterReminderSettings = {
  enabled: false,
  types: ['day_before', 'two_hours'],
  morningHour: 9,
};

/** Москва (UTC+3) — значение по умолчанию, если у театра не задан timezone. */
export const DEFAULT_REHEARSAL_UTC_OFFSET_HOURS = 3;

export function resolveReminderUtcOffsetHours(
  theater?: Pick<Theater, 'timezone'> | null,
  date = new Date()
): number {
  return resolveTheaterUtcOffsetHours(theater, date);
}

export const DEFAULT_REMINDER_MORNING_HOUR = 9;

function normalizeTypes(types: ReminderType[] | undefined): ReminderType[] {
  const unique = REMINDER_TYPES.filter((type) => types?.includes(type));
  return unique.length > 0 ? unique : DEFAULT_THEATER_REMINDER_SETTINGS.types;
}

export function resolveTheaterReminderSettings(
  theater: Pick<Theater, 'reminderSettings'>,
  appMeta?: AppState['appMeta']
): TheaterReminderSettings {
  if (theater.reminderSettings) {
    return {
      enabled: theater.reminderSettings.enabled,
      types: normalizeTypes(theater.reminderSettings.types),
      morningHour:
        theater.reminderSettings.morningHour ?? DEFAULT_THEATER_REMINDER_SETTINGS.morningHour,
    };
  }

  const legacy = appMeta?.reminders;
  if (legacy) {
    const types: ReminderType[] = [];
    if (legacy.offsetsHours?.includes(24)) types.push('day_before');
    if (legacy.offsetsHours?.includes(2)) types.push('two_hours');
    return {
      enabled: legacy.enabled,
      types: normalizeTypes(types),
      morningHour: DEFAULT_THEATER_REMINDER_SETTINGS.morningHour,
    };
  }

  return { ...DEFAULT_THEATER_REMINDER_SETTINGS };
}

/** @deprecated используйте resolveTheaterReminderSettings */
export function resolveReminderSettings(appMeta: AppState['appMeta']) {
  const legacy = resolveTheaterReminderSettings({}, appMeta);
  const offsetsHours: number[] = [];
  if (legacy.types.includes('day_before')) offsetsHours.push(24);
  if (legacy.types.includes('two_hours')) offsetsHours.push(2);
  return {
    enabled: legacy.enabled,
    offsetsHours: offsetsHours.length > 0 ? offsetsHours : [24, 2],
  };
}

export function reminderSentKey(kind: ReminderType, actorId: string): string {
  return `${kind}:${actorId}`;
}

export function hasReminderBeenSent(
  sent: RehearsalReminderSent[] | undefined,
  kind: RehearsalReminderSent['kind'],
  actorId: string
): boolean {
  const key = reminderSentKey(kind as ReminderType, actorId);
  return (sent ?? []).some((entry) => {
    if (entry.actorId !== actorId) return false;
    if (entry.kind === kind) return true;
    if (kind === 'day_before' && entry.kind === 'T-24h') return true;
    if (kind === 'two_hours' && entry.kind === 'T-2h') return true;
    return reminderSentKey(entry.kind as ReminderType, entry.actorId ?? '') === key;
  });
}

const REMINDER_KINDS = new Set<RehearsalReminderSent['kind']>([
  'day_before',
  'morning_of',
  'two_hours',
  'T-24h',
  'T-2h',
]);

/** Было ли уже любое напоминание (не RSVP) этому участнику по репетиции. */
export function hasAnyActorReminderBeenSent(
  sent: RehearsalReminderSent[] | undefined,
  actorId: string
): boolean {
  return (sent ?? []).some(
    (entry) => entry.actorId === actorId && REMINDER_KINDS.has(entry.kind)
  );
}

export function formatReminderKindLabel(kind: RehearsalReminderSent['kind'], offsetHours?: number): string {
  if (kind === 'day_before' || kind === 'T-24h') return 'за сутки';
  if (kind === 'morning_of') return 'утром в день репетиции';
  if (kind === 'two_hours' || kind === 'T-2h') return 'за 2 ч';
  if (kind === 'custom') return `за ${offsetHours ?? '?'} ч`;
  if (kind === 'rsvp_prompt') return 'запрос RSVP';
  return String(kind);
}

export function parseRehearsalStartUtc(
  date: string,
  startTime: string,
  utcOffsetHours = DEFAULT_REHEARSAL_UTC_OFFSET_HOURS
): Date {
  const [year, month, day] = date.split('-').map(Number);
  const [hours, minutes] = startTime.split(':').map(Number);
  return new Date(
    Date.UTC(year, month - 1, day, hours - utcOffsetHours, minutes, 0, 0)
  );
}

/** Момент, с которого напоминание уже пора отправить (до начала репетиции). */
export function reminderTriggerMs(
  type: ReminderType,
  date: string,
  startTime: string,
  utcOffsetHours = DEFAULT_REHEARSAL_UTC_OFFSET_HOURS,
  morningHour = DEFAULT_REMINDER_MORNING_HOUR
): number {
  const start = parseRehearsalStartUtc(date, startTime, utcOffsetHours);
  if (type === 'day_before') return start.getTime() - 24 * 60 * 60 * 1000;
  if (type === 'two_hours') return start.getTime() - 2 * 60 * 60 * 1000;
  const [year, month, day] = date.split('-').map(Number);
  const hour = morningHour ?? DEFAULT_REMINDER_MORNING_HOUR;
  return Date.UTC(year, month - 1, day, hour - utcOffsetHours, 0, 0, 0);
}

/**
 * Напоминание пора отправить: момент наступил и репетиция ещё не началась.
 * Узкое окно в несколько минут больше не используется — пропущенный тик досылается позже.
 * `windowMinutes` оставлен в сигнатуре для совместимости вызовов.
 */
export function isReminderTypeDue(
  type: ReminderType,
  date: string,
  startTime: string,
  now: Date,
  _windowMinutes: number,
  utcOffsetHours = DEFAULT_REHEARSAL_UTC_OFFSET_HOURS,
  morningHour = DEFAULT_REMINDER_MORNING_HOUR
): boolean {
  const startMs = parseRehearsalStartUtc(date, startTime, utcOffsetHours).getTime();
  const triggerMs = reminderTriggerMs(type, date, startTime, utcOffsetHours, morningHour);
  const nowMs = now.getTime();
  return nowMs >= triggerMs && nowMs < startMs;
}

/** Одно актуальное напоминание: самое позднее из уже наступивших и ещё не отправленных. */
export function pickReminderTypeToSend(
  types: ReminderType[],
  sent: RehearsalReminderSent[] | undefined,
  actorId: string,
  date: string,
  startTime: string,
  now: Date,
  utcOffsetHours = DEFAULT_REHEARSAL_UTC_OFFSET_HOURS,
  morningHour = DEFAULT_REMINDER_MORNING_HOUR
): ReminderType | null {
  const due = types.filter(
    (type) =>
      !hasReminderBeenSent(sent, type, actorId) &&
      isReminderTypeDue(type, date, startTime, now, 0, utcOffsetHours, morningHour)
  );
  if (due.length === 0) return null;
  return due.reduce((latest, type) =>
    reminderTriggerMs(type, date, startTime, utcOffsetHours, morningHour) >
    reminderTriggerMs(latest, date, startTime, utcOffsetHours, morningHour)
      ? type
      : latest
  );
}

/** Более ранние типы, которые уже не нужно слать отдельно, если ушло более позднее. */
export function supersededReminderTypes(
  picked: ReminderType,
  types: ReminderType[],
  date: string,
  startTime: string,
  utcOffsetHours = DEFAULT_REHEARSAL_UTC_OFFSET_HOURS,
  morningHour = DEFAULT_REMINDER_MORNING_HOUR
): ReminderType[] {
  const pickedMs = reminderTriggerMs(picked, date, startTime, utcOffsetHours, morningHour);
  return types.filter(
    (type) =>
      type !== picked &&
      reminderTriggerMs(type, date, startTime, utcOffsetHours, morningHour) <= pickedMs
  );
}

export function isRehearsalInFuture(
  date: string,
  startTime: string,
  now = new Date(),
  utcOffsetHours = DEFAULT_REHEARSAL_UTC_OFFSET_HOURS
): boolean {
  return parseRehearsalStartUtc(date, startTime, utcOffsetHours).getTime() > now.getTime();
}

export function clearRemindersOnScheduleChange<
  T extends { date: string; startTime: string; remindersSent?: RehearsalReminderSent[] },
>(next: T, prev?: Pick<T, 'date' | 'startTime' | 'remindersSent'>): T {
  if (!prev) return next;
  if (prev.date === next.date && prev.startTime === next.startTime) return next;
  return { ...next, remindersSent: undefined };
}
