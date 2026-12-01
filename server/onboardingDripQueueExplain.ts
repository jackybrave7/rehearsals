import type { AppDatabase } from './db.js';
import { getOnboardingDripSettings } from './onboardingDripSettings.js';
import {
  dripStepDelayMs,
  listEnabledEmailDripSteps,
  type EmailDripStep,
  wasDripStepSent,
} from './onboardingDripRules.js';
import {
  getChecklistStepAnchorAt,
  getUserSetupStepProgress,
  resolvePrimaryTheaterId,
  type UserSetupStepProgress,
} from './onboardingDripProgress.js';
import { getRegistrationMode, isRegistrationApproved } from './platformSettings.js';
import { isPlatformAdminEmail } from './platformAdmin.js';

export type DripStepQueueStatus =
  | 'sent'
  | 'next'
  | 'waiting_delay'
  | 'skipped_condition'
  | 'blocked_queue';

export interface DripStepQueueRow {
  stepId: string;
  title: string;
  subject: string;
  status: DripStepQueueStatus;
  detail: string;
}

export interface OnboardingDripQueueExplain {
  eligible: boolean;
  blockers: string[];
  lastSentAt: string | null;
  actorCount: number;
  nextStepTitle: string | null;
  steps: DripStepQueueRow[];
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value?.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isConditionMet(step: EmailDripStep, progress: UserSetupStepProgress[]): boolean {
  if (step.conditionType === 'always') return true;
  if (step.conditionType === 'days_after_checklist_done') {
    if (!step.conditionChecklistStep) return false;
    const item = progress.find((p) => p.id === step.conditionChecklistStep);
    return Boolean(item?.done);
  }
  if (!step.conditionChecklistStep) return false;
  const item = progress.find((p) => p.id === step.conditionChecklistStep);
  if (!item) return false;
  if (step.conditionType === 'checklist_pending') return !item.done;
  if (step.conditionType === 'checklist_done') return item.done;
  return false;
}

function delayDetail(
  step: EmailDripStep,
  user: { id: string; email_verified_at: string | null; created_at: string },
  db: AppDatabase,
  lastSentAt: string | null,
  now: number
): { met: boolean; detail: string } {
  if (step.conditionType === 'days_after_checklist_done') {
    if (!step.conditionChecklistStep) return { met: false, detail: 'не задан шаг чек-листа' };
    const anchorRaw = getChecklistStepAnchorAt(db, user.id, step.conditionChecklistStep);
    const anchorMs = parseIsoMs(anchorRaw);
    if (anchorMs == null) return { met: false, detail: 'шаг чек-листа ещё не выполнен' };
    const waitMs = dripStepDelayMs(step);
    const elapsed = now - anchorMs;
    if (elapsed >= waitMs) return { met: true, detail: 'задержка после выполнения шага прошла' };
    const hoursLeft = Math.ceil((waitMs - elapsed) / 3600000);
    return { met: false, detail: `ещё ~${hoursLeft} ч после выполнения шага «${step.conditionChecklistStep}»` };
  }

  const registrationAnchor = parseIsoMs(user.email_verified_at) ?? parseIsoMs(user.created_at);
  const anchorMs = lastSentAt ? parseIsoMs(lastSentAt) : registrationAnchor;
  if (anchorMs == null) return { met: false, detail: 'нет даты для отсчёта задержки' };
  const waitMs = dripStepDelayMs(step);
  const elapsed = now - anchorMs;
  if (elapsed >= waitMs) {
    return {
      met: true,
      detail: lastSentAt ? 'задержка после прошлого письма прошла' : 'задержка после подтверждения email прошла',
    };
  }
  const hoursLeft = Math.ceil((waitMs - elapsed) / 3600000);
  const anchorLabel = lastSentAt ? 'прошлого письма' : 'подтверждения email';
  return { met: false, detail: `ещё ~${hoursLeft} ч после ${anchorLabel}` };
}

function eligibilityBlockers(
  db: AppDatabase,
  user: {
    id: string;
    email: string;
    created_at: string;
    email_verified_at: string | null;
  }
): string[] {
  const settings = getOnboardingDripSettings(db);
  const blockers: string[] = [];
  if (!settings.enabled) blockers.push('цепочка выключена');
  if (!user.email_verified_at) blockers.push('email не подтверждён');
  if (isPlatformAdminEmail(user.email)) blockers.push('админ');
  if (getRegistrationMode(db) === 'beta' && !isRegistrationApproved(db, user.id)) {
    blockers.push('beta: нет одобрения регистрации');
  }
  if (!settings.includeLegacyUsers && settings.launchedAt) {
    const created = Date.parse(user.created_at);
    const launched = Date.parse(settings.launchedAt);
    if (Number.isFinite(created) && Number.isFinite(launched) && created < launched) {
      blockers.push('зарегистрирован до запуска цепочки (legacy выкл)');
    }
  }
  return blockers;
}

export function explainOnboardingDripQueueForUser(
  userId: string,
  db: AppDatabase
): OnboardingDripQueueExplain | null {
  const user = db
    .prepare(`SELECT id, email, created_at, email_verified_at FROM users WHERE id = ?`)
    .get(userId) as
    | { id: string; email: string; created_at: string; email_verified_at: string | null }
    | undefined;
  if (!user) return null;

  const blockers = eligibilityBlockers(db, user);
  const progress = getUserSetupStepProgress(db, userId);
  const actorsItem = progress.find((p) => p.id === 'actors');
  const theaterId = resolvePrimaryTheaterId(db, userId);
  const actorCount = theaterId
    ? (db.prepare(`SELECT COUNT(*) AS c FROM actors WHERE theater_id = ?`).get(theaterId) as { c: number })
        .c
    : 0;
  const steps = listEnabledEmailDripSteps(db);
  const now = Date.now();

  const lastSentRow = db
    .prepare(`SELECT MAX(sent_at) AS sent_at FROM email_drip_sent WHERE user_id = ?`)
    .get(userId) as { sent_at: string | null } | undefined;
  const lastSentAt = lastSentRow?.sent_at ?? null;

  const rows: DripStepQueueRow[] = [];
  let queueOpen = true;
  let nextStepTitle: string | null = null;

  for (const step of steps) {
    if (step.conditionType === 'days_after_checklist_done') {
      if (wasDripStepSent(userId, step.id, db)) {
        rows.push({
          stepId: step.id,
          title: step.title,
          subject: step.subject,
          status: 'sent',
          detail: 'уже отправлено',
        });
        continue;
      }
      if (!isConditionMet(step, progress)) {
        rows.push({
          stepId: step.id,
          title: step.title,
          subject: step.subject,
          status: 'skipped_condition',
          detail: 'ждёт выполнения условия (привязанное письмо)',
        });
        continue;
      }
      const delay = delayDetail(step, user, db, null, now);
      if (!delay.met) {
        rows.push({
          stepId: step.id,
          title: step.title,
          subject: step.subject,
          status: 'waiting_delay',
          detail: delay.detail,
        });
      } else if (!nextStepTitle) {
        nextStepTitle = step.title;
        rows.push({
          stepId: step.id,
          title: step.title,
          subject: step.subject,
          status: 'next',
          detail: 'следующее при срабатывании планировщика',
        });
      }
      continue;
    }

    if (wasDripStepSent(userId, step.id, db)) {
      rows.push({
        stepId: step.id,
        title: step.title,
        subject: step.subject,
        status: 'sent',
        detail: 'уже отправлено',
      });
      continue;
    }

    if (!isConditionMet(step, progress)) {
      const checklist = step.conditionChecklistStep;
      let detail = 'условие чек-листа больше не подходит';
      if (step.conditionType === 'checklist_pending' && checklist === 'actors' && actorsItem?.done) {
        detail = `в театре уже ${actorCount} участн. — письмо «Участники» не шлём (нужно меньше 2)`;
      } else if (step.conditionType === 'checklist_pending' && checklist) {
        detail = `шаг «${checklist}» уже выполнен — напоминание пропущено`;
      }
      rows.push({
        stepId: step.id,
        title: step.title,
        subject: step.subject,
        status: 'skipped_condition',
        detail,
      });
      continue;
    }

    const delay = delayDetail(step, user, db, lastSentAt, now);

    if (!queueOpen) {
      rows.push({
        stepId: step.id,
        title: step.title,
        subject: step.subject,
        status: 'blocked_queue',
        detail: 'раньше в очереди ещё не готово письмо',
      });
      continue;
    }

    if (!delay.met) {
      queueOpen = false;
      rows.push({
        stepId: step.id,
        title: step.title,
        subject: step.subject,
        status: 'waiting_delay',
        detail: delay.detail,
      });
      continue;
    }

    if (!nextStepTitle) nextStepTitle = step.title;
    queueOpen = false;
    rows.push({
      stepId: step.id,
      title: step.title,
      subject: step.subject,
      status: 'next',
      detail: 'следующее при срабатывании планировщика',
    });
  }

  return {
    eligible: blockers.length === 0,
    blockers,
    lastSentAt,
    actorCount,
    nextStepTitle,
    steps: rows,
  };
}