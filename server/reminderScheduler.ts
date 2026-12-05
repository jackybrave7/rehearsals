import type { AppState, Rehearsal } from '../src/types/index.js';
import { getDb, type AppDatabase } from './db.js';
import { loadState } from './stateRepository.js';
import { getTelegramBotToken, sendTelegramMessageWithInlineKeyboard } from './telegram.js';
import { buildActorReminderTelegramBotMessage, buildActorShortReminderTelegramBotMessage } from '../src/utils/rehearsalTelegramExport.js';
import { buildRsvpChangeTelegramKeyboard, buildRsvpTelegramKeyboard } from '../src/utils/rehearsalRsvp.js';
import { getParticipatingActorIds } from '../src/utils/rehearsalActors.js';
import {
  hasAnyActorReminderBeenSent,
  hasReminderBeenSent,
  isRehearsalInFuture,
  pickReminderTypeToSend,
  supersededReminderTypes,
  resolveTheaterReminderSettings,
  type RehearsalReminderSent,
  type ReminderType,
} from '../src/utils/reminders.js';
import {
  formatDateInTimezone,
  resolveTheaterTimezone,
  resolveTheaterUtcOffsetHours,
} from '../src/utils/timezone.js';
import { getUserSubscriptionPlan } from './subscription.js';

const TICK_MS = Number(process.env.REMINDER_TICK_MINUTES ?? 5) * 60 * 1000;
const WINDOW_MINUTES = Number(process.env.REMINDER_WINDOW_MINUTES ?? 10);
const MORNING_HOUR = Number(process.env.REMINDER_MORNING_HOUR ?? 9);

export function getReminderSchedulerConfig() {
  return {
    active: Boolean(getTelegramBotToken()),
    tickMinutes: Number(process.env.REMINDER_TICK_MINUTES ?? 5),
    windowMinutes: WINDOW_MINUTES,
  };
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function getTheaterOwnerUserId(db: AppDatabase, theaterId: string | null | undefined): string | null {
  if (!theaterId) return null;
  const row = db.prepare(`SELECT owner_user_id FROM theaters WHERE id = ?`).get(theaterId) as
    | { owner_user_id: string | null }
    | undefined;
  return row?.owner_user_id ?? null;
}

function getOwnerTheaterIds(db: AppDatabase, userId: string): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM theaters WHERE owner_user_id = ?
       UNION
       SELECT theater_id AS id FROM theater_members WHERE user_id = ? AND role IN ('owner', 'editor')`
    )
    .all(userId, userId) as Array<{ id: string }>;
  return [...new Set(rows.map((row) => row.id))];
}

function appendReminderSent(
  db: AppDatabase,
  rehearsalId: string,
  entry: RehearsalReminderSent
): void {
  const row = db.prepare(`SELECT reminders_sent FROM rehearsals WHERE id = ?`).get(rehearsalId) as
    | { reminders_sent: string }
    | undefined;
  if (!row) return;
  const current = parseJson<RehearsalReminderSent[]>(row.reminders_sent, []);
  db.prepare(`UPDATE rehearsals SET reminders_sent = ? WHERE id = ?`).run(
    JSON.stringify([...current, entry]),
    rehearsalId
  );
}

async function processRehearsalReminder(
  db: AppDatabase,
  rehearsalRow: Record<string, unknown>,
  state: AppState,
  reminderTypes: ReminderType[],
  morningHour: number,
  utcOffsetHours: number,
  now: Date
): Promise<void> {
  const rehearsal = state.rehearsals.find((item) => item.id === String(rehearsalRow.id));
  if (!rehearsal || rehearsal.reminderOptOut) return;

  const date = String(rehearsalRow.date);
  const startTime = String(rehearsalRow.start_time);
  if (!isRehearsalInFuture(date, startTime, now, utcOffsetHours)) return;

  const token = getTelegramBotToken();
  if (!token) return;

  const participatingActorIds = getParticipatingActorIds(state, rehearsal);

  for (const actorId of participatingActorIds) {
    const actor = state.actors.find((item) => item.id === actorId);
    const chatId = actor?.telegramChatId?.trim();
    if (!chatId) continue;

    const reminderType = pickReminderTypeToSend(
      reminderTypes,
      rehearsal.remindersSent,
      actorId,
      date,
      startTime,
      now,
      utcOffsetHours,
      morningHour
    );
    if (!reminderType) continue;

    {
      const rsvpStatus = rehearsal.rsvp?.[actorId];
      const isRepeat = hasAnyActorReminderBeenSent(rehearsal.remindersSent, actorId);
      const useShortMessage = isRepeat || Boolean(rsvpStatus);

      const html = useShortMessage
        ? buildActorShortReminderTelegramBotMessage(state, rehearsal, actorId, reminderType)
        : buildActorReminderTelegramBotMessage(state, rehearsal, actorId);

      const keyboard = rsvpStatus
        ? buildRsvpChangeTelegramKeyboard(rehearsal.id)
        : buildRsvpTelegramKeyboard(rehearsal.id);

      await sendTelegramMessageWithInlineKeyboard(chatId, html, keyboard, token);

      const entry: RehearsalReminderSent = {
        kind: reminderType,
        at: now.toISOString(),
        actorId,
      };
      appendReminderSent(db, rehearsal.id, entry);
      rehearsal.remindersSent = [...(rehearsal.remindersSent ?? []), entry];

      console.log(
        `[reminders] sent ${reminderType}${useShortMessage ? ' (short)' : ''} to actor ${actorId} for rehearsal ${rehearsal.id} (${date} ${startTime})`
      );

      if (!rsvpStatus && !hasReminderBeenSent(rehearsal.remindersSent, 'rsvp_prompt', actorId)) {
        const rsvpEntry: RehearsalReminderSent = {
          kind: 'rsvp_prompt',
          at: now.toISOString(),
          actorId,
        };
        appendReminderSent(db, rehearsal.id, rsvpEntry);
        rehearsal.remindersSent = [...(rehearsal.remindersSent ?? []), rsvpEntry];
      }

      for (const skipped of supersededReminderTypes(
        reminderType,
        reminderTypes,
        date,
        startTime,
        utcOffsetHours,
        morningHour
      )) {
        if (hasReminderBeenSent(rehearsal.remindersSent, skipped, actorId)) continue;
        const skippedEntry: RehearsalReminderSent = {
          kind: skipped,
          at: now.toISOString(),
          actorId,
        };
        appendReminderSent(db, rehearsal.id, skippedEntry);
        rehearsal.remindersSent = [...(rehearsal.remindersSent ?? []), skippedEntry];
      }
    }
  }
}

export async function runReminderTick(db: AppDatabase = getDb()): Promise<void> {
  if (!getTelegramBotToken()) return;

  const now = new Date();

  const rows = db
    .prepare(`SELECT * FROM rehearsals ORDER BY date, start_time`)
    .all() as Array<Record<string, unknown>>;

  const stateCache = new Map<string, AppState>();

  for (const row of rows) {
    const theaterId = (row.theater_id as string | null) ?? undefined;
    const ownerId = getTheaterOwnerUserId(db, theaterId);
    if (!ownerId || !theaterId) continue;

    const ownerRow = db
      .prepare(`SELECT email FROM users WHERE id = ?`)
      .get(ownerId) as { email: string } | undefined;
    if (!ownerRow) continue;
    if (getUserSubscriptionPlan(db, ownerId, ownerRow.email) !== 'pro') continue;

    let state = stateCache.get(ownerId);
    if (!state) {
      const theaterIds = getOwnerTheaterIds(db, ownerId);
      const loaded = loadState(db, { userId: ownerId, theaterIds });
      if (!loaded) continue;
      state = loaded;
      stateCache.set(ownerId, state);
    }

    const theater = state.theaters.find((item) => item.id === theaterId);
    const timezone = resolveTheaterTimezone(theater);
    const utcOffsetHours = resolveTheaterUtcOffsetHours(theater, now);
    const today = formatDateInTimezone(now, timezone);
    const rehearsalDate = String(row.date);
    if (rehearsalDate < today) continue;

    const settings = resolveTheaterReminderSettings(theater ?? {}, state.appMeta);
    if (!settings.enabled || settings.types.length === 0) continue;

    try {
      await processRehearsalReminder(
        db,
        row,
        state,
        settings.types,
        settings.morningHour ?? MORNING_HOUR,
        utcOffsetHours,
        now
      );
    } catch (error) {
      console.error(`[reminders] failed for rehearsal ${row.id}`, error);
    }
  }
}

export function startReminderScheduler(db: AppDatabase = getDb()): () => void {
  const config = getReminderSchedulerConfig();
  if (!config.active) {
    console.log('[reminders] Telegram bot not configured — scheduler disabled');
    return () => undefined;
  }

  console.log(
    `[reminders] personal reminders every ${config.tickMinutes} min, window ${config.windowMinutes} min, morning ${MORNING_HOUR}:00 (theater timezone)`
  );

  const tick = () => {
    void runReminderTick(db).catch((error) => {
      console.error('[reminders] tick failed', error);
    });
  };

  tick();
  const timer = setInterval(tick, TICK_MS);
  return () => clearInterval(timer);
}
