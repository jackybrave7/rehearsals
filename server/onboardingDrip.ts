import type { Express, Request } from 'express';
import { getDb } from './db.js';
import { isMailConfigured, sendOnboardingDripEmail } from './mail.js';
import { getUserSetupStepProgress, getChecklistStepAnchorAt, type UserSetupStepProgress } from './onboardingDripProgress.js';
import { getOnboardingDripSettings, updateOnboardingDripSettings } from './onboardingDripSettings.js';
import {
  CHECKLIST_STEP_OPTIONS,
  DRIP_ACTION_PATH_OPTIONS,
  DRIP_CONDITION_LABELS,
  type ChecklistStepId,
  type DripConditionType,
} from './onboardingDripSteps.js';
import {
  countDripEmailsSent,
  createEmailDripStep,
  deleteEmailDripStep,
  dripStepDelayMs,
  duplicateEmailDripStep,
  listEmailDripSteps,
  listEnabledEmailDripSteps,
  markDripStepSent,
  type EmailDripStep,
  updateEmailDripStep,
  wasDripStepSent,
} from './onboardingDripRules.js';
import { getRegistrationMode, isRegistrationApproved } from './platformSettings.js';
import { isPlatformAdminEmail, requirePlatformAdmin } from './platformAdmin.js';
import { createDripDelivery, getDripChainEngagementStats, listDripStepDeliveries } from './dripEmailTracking.js';
import { getOnboardingDripDiagnostics } from './onboardingDripDiagnostics.js';

const BATCH_SIZE = 30;
const SEND_FAILURE_COOLDOWN_MS = 60 * 60 * 1000;

const sendFailureUntil = new Map<string, number>();

function coolingDownUserIds(now = Date.now()): Set<string> {
  const cooling = new Set<string>();
  for (const [userId, until] of sendFailureUntil) {
    if (until <= now) sendFailureUntil.delete(userId);
    else cooling.add(userId);
  }
  return cooling;
}

export function noteDripSendFailure(userId: string, now = Date.now()): void {
  sendFailureUntil.set(userId, now + SEND_FAILURE_COOLDOWN_MS);
}

export function clearDripSendFailure(userId: string): void {
  sendFailureUntil.delete(userId);
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value?.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isUserEligibleForDrip(
  db: ReturnType<typeof getDb>,
  user: {
    id: string;
    email: string;
    created_at: string;
    email_verified_at: string | null;
  },
  settings: ReturnType<typeof getOnboardingDripSettings>
): boolean {
  if (!user.email_verified_at) return false;
  if (isPlatformAdminEmail(user.email)) return false;
  if (getRegistrationMode(db) === 'beta' && !isRegistrationApproved(db, user.id)) return false;

  if (!settings.includeLegacyUsers && settings.launchedAt) {
    const createdMs = parseIsoMs(user.created_at);
    const launchedMs = parseIsoMs(settings.launchedAt);
    if (createdMs != null && launchedMs != null && createdMs < launchedMs) {
      return false;
    }
  }

  return true;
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

function isDelayMet(
  step: EmailDripStep,
  user: { id: string; email_verified_at: string | null; created_at: string },
  db: ReturnType<typeof getDb>,
  lastSentAt: string | null
): boolean {
  if (step.conditionType === 'days_after_checklist_done') {
    if (!step.conditionChecklistStep) return false;
    const anchorRaw = getChecklistStepAnchorAt(db, user.id, step.conditionChecklistStep);
    const anchorMs = parseIsoMs(anchorRaw);
    if (anchorMs == null) return false;
    return Date.now() - anchorMs >= dripStepDelayMs(step);
  }

  const registrationAnchor =
    parseIsoMs(user.email_verified_at) ?? parseIsoMs(user.created_at);
  const anchorMs = lastSentAt ? parseIsoMs(lastSentAt) : registrationAnchor;
  if (anchorMs == null) return false;
  return Date.now() - anchorMs >= dripStepDelayMs(step);
}

function findAnchoredDripStep(
  db: ReturnType<typeof getDb>,
  user: { id: string; email_verified_at: string | null; created_at: string },
  steps: EmailDripStep[],
  progress: UserSetupStepProgress[]
): EmailDripStep | null {
  const anchored = steps.filter((s) => s.conditionType === 'days_after_checklist_done');
  for (const step of anchored) {
    if (wasDripStepSent(user.id, step.id, db)) continue;
    if (!isConditionMet(step, progress)) continue;
    if (!isDelayMet(step, user, db, null)) continue;
    return step;
  }
  return null;
}

function findSequentialDripStep(
  db: ReturnType<typeof getDb>,
  user: { id: string; email_verified_at: string | null; created_at: string },
  steps: EmailDripStep[],
  progress: UserSetupStepProgress[],
  lastSentAt: string | null
): EmailDripStep | null {
  for (const step of steps) {
    if (step.conditionType === 'days_after_checklist_done') continue;
    if (wasDripStepSent(user.id, step.id, db)) continue;
    if (!isConditionMet(step, progress)) continue;
    if (!isDelayMet(step, user, db, lastSentAt)) return null;
    return step;
  }
  return null;
}

export interface DripCandidateUser {
  id: string;
  email: string;
  name: string;
  created_at: string;
  email_verified_at: string | null;
}

export interface DueDripSend {
  user: DripCandidateUser;
  step: EmailDripStep;
}

function findDripStepToSend(
  db: ReturnType<typeof getDb>,
  user: { id: string; email_verified_at: string | null; created_at: string },
  steps: EmailDripStep[]
): EmailDripStep | null {
  const progress = getUserSetupStepProgress(db, user.id);
  const lastSentAt = getLastDripSentAt(user.id, db);

  const anchored = findAnchoredDripStep(db, user, steps, progress);
  if (anchored) return anchored;

  return findSequentialDripStep(db, user, steps, progress, lastSentAt);
}

/** Дольше всех ждут те, кому последнее письмо цепочки ушло раньше всех.
 *  Счётчик «сколько уже отправлено» сюда не входит: иначе после письма 1
 *  аккаунт уходит за все ящики с нулём писем и шаги 2+ не наступают. */
export function listDripCandidateUsers(db: ReturnType<typeof getDb>): DripCandidateUser[] {
  return db
    .prepare(
      `SELECT u.id, u.email, u.name, u.created_at, u.email_verified_at
       FROM users u
       WHERE u.email_verified_at IS NOT NULL
       ORDER BY COALESCE(
         (SELECT MAX(ds.sent_at) FROM email_drip_sent ds WHERE ds.user_id = u.id),
         u.email_verified_at
       ) ASC,
       u.created_at ASC`
    )
    .all() as unknown as DripCandidateUser[];
}

export function collectDueDripSends(
  db: ReturnType<typeof getDb>,
  options?: { limit?: number; skipUserIds?: ReadonlySet<string> }
): DueDripSend[] {
  const settings = getOnboardingDripSettings(db);
  if (!settings.enabled) return [];

  const limit = options?.limit ?? BATCH_SIZE;
  const skip = options?.skipUserIds;
  const steps = listEnabledEmailDripSteps(db);
  if (steps.length === 0) return [];

  const due: DueDripSend[] = [];
  for (const user of listDripCandidateUsers(db)) {
    if (due.length >= limit) break;
    if (skip?.has(user.id)) continue;
    if (!isUserEligibleForDrip(db, user, settings)) continue;
    const step = findDripStepToSend(db, user, steps);
    if (!step) continue;
    due.push({ user, step });
  }
  return due;
}

function getLastDripSentAt(userId: string, db: ReturnType<typeof getDb>): string | null {
  const row = db
    .prepare(`SELECT MAX(sent_at) AS sent_at FROM email_drip_sent WHERE user_id = ?`)
    .get(userId) as { sent_at: string | null } | undefined;
  return row?.sent_at ?? null;
}

let dripTickRunning = false;

export async function processOnboardingDripBatch(): Promise<{ sent: number }> {
  if (dripTickRunning) return { sent: 0 };
  if (!isMailConfigured()) return { sent: 0 };

  const db = getDb();
  const settings = getOnboardingDripSettings(db);
  if (!settings.enabled) return { sent: 0 };

  dripTickRunning = true;
  try {
    const appUrl = (process.env.APP_URL?.trim() || 'https://rehears.ru').replace(/\/$/, '');
    const due = collectDueDripSends(db, {
      limit: BATCH_SIZE,
      skipUserIds: coolingDownUserIds(),
    });

    let sent = 0;
    let failed = 0;

    for (const { user, step } of due) {
      try {
        const actionUrl = `${appUrl}${step.actionPath.startsWith('/') ? step.actionPath : `/${step.actionPath}`}`;
        const deliveryId = createDripDelivery(step.id, user.id, user.email, step.subject, db);
        await sendOnboardingDripEmail({
          to: user.email,
          name: user.name,
          subject: step.subject,
          bodyText: step.bodyText,
          bodyFormat: step.bodyFormat,
          bodyHtml: step.bodyHtml,
          actionLabel: step.actionLabel,
          actionUrl,
          dripDeliveryId: deliveryId,
        });
        markDripStepSent(user.id, step.id, db);
        clearDripSendFailure(user.id);
        sent += 1;
      } catch (error) {
        failed += 1;
        noteDripSendFailure(user.id);
        console.error('[onboarding-drip] send failed', user.id, step.id, step.title, error);
      }
    }

    if (sent > 0 || failed > 0) {
      console.log(`[onboarding-drip] sent ${sent} email(s)${failed > 0 ? `, failed ${failed}` : ''}`);
    }
    return { sent };
  } finally {
    dripTickRunning = false;
  }
}

function parseStepBody(req: Request): Partial<EmailDripStep> & { title?: string; subject?: string; bodyText?: string } {
  const b = req.body ?? {};
  const num = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v !== '' ? Number(v) : fallback;

  return {
    sortOrder: b.sortOrder !== undefined ? num(b.sortOrder, 0) : undefined,
    enabled: b.enabled === undefined ? undefined : Boolean(b.enabled),
    title: typeof b.title === 'string' ? b.title : undefined,
    conditionType:
      b.conditionType === 'checklist_pending' ||
      b.conditionType === 'checklist_done' ||
      b.conditionType === 'days_after_checklist_done' ||
      b.conditionType === 'always'
        ? (b.conditionType as DripConditionType)
        : undefined,
    conditionChecklistStep:
      typeof b.conditionChecklistStep === 'string'
        ? (b.conditionChecklistStep as ChecklistStepId)
        : b.conditionChecklistStep === null
          ? null
          : undefined,
    delayDays: b.delayDays !== undefined ? num(b.delayDays, 0) : undefined,
    delayHours: b.delayHours !== undefined ? num(b.delayHours, 0) : undefined,
    delayMinutes: b.delayMinutes !== undefined ? num(b.delayMinutes, 0) : undefined,
    subject: typeof b.subject === 'string' ? b.subject : undefined,
    bodyText: typeof b.bodyText === 'string' ? b.bodyText : undefined,
    bodyHtml: b.bodyHtml === null ? null : typeof b.bodyHtml === 'string' ? b.bodyHtml : undefined,
    bodyFormat: b.bodyFormat === 'html' || b.bodyFormat === 'plain' ? b.bodyFormat : undefined,
    actionLabel: typeof b.actionLabel === 'string' ? b.actionLabel : undefined,
    actionPath: typeof b.actionPath === 'string' ? b.actionPath : undefined,
  };
}

function serializeStep(step: EmailDripStep) {
  return {
    id: step.id,
    sortOrder: step.sortOrder,
    enabled: step.enabled,
    title: step.title,
    conditionType: step.conditionType,
    conditionChecklistStep: step.conditionChecklistStep,
    delayDays: step.delayDays,
    delayHours: step.delayHours,
    delayMinutes: step.delayMinutes,
    subject: step.subject,
    bodyText: step.bodyText,
    bodyHtml: step.bodyHtml,
    bodyFormat: step.bodyFormat,
    actionLabel: step.actionLabel,
    actionPath: step.actionPath,
    sentCount: step.sentCount,
    createdAt: step.createdAt,
    updatedAt: step.updatedAt,
  };
}

export function registerOnboardingDripAdminRoutes(app: Express): void {
  app.get('/api/admin/onboarding-drip', (req, res) => {
    if (!requirePlatformAdmin(req, res)) return;
    const db = getDb();
    res.json({
      settings: getOnboardingDripSettings(db),
      mailConfigured: isMailConfigured(),
      steps: listEmailDripSteps(db).map(serializeStep),
      meta: {
        checklistSteps: CHECKLIST_STEP_OPTIONS,
        conditionTypes: Object.entries(DRIP_CONDITION_LABELS).map(([value, label]) => ({
          value,
          label,
        })),
        actionPaths: DRIP_ACTION_PATH_OPTIONS,
      },
      stats: { totalSent: countDripEmailsSent(db) },
      engagement: getDripChainEngagementStats(db),
      diagnostics: getOnboardingDripDiagnostics(db),
    });
  });

  app.patch('/api/admin/onboarding-drip', (req, res) => {
    if (!requirePlatformAdmin(req, res)) return;
    const enabled =
      req.body?.enabled === undefined
        ? undefined
        : req.body.enabled === true || req.body.enabled === 1 || req.body.enabled === 'true';
    const includeLegacyUsers =
      req.body?.includeLegacyUsers === undefined
        ? undefined
        : req.body.includeLegacyUsers === true ||
          req.body.includeLegacyUsers === 1 ||
          req.body.includeLegacyUsers === 'true';

    if (enabled === undefined && includeLegacyUsers === undefined) {
      res.status(400).json({ error: 'INVALID_BODY' });
      return;
    }

    res.json({ settings: updateOnboardingDripSettings({ enabled, includeLegacyUsers }) });
  });

  app.post('/api/admin/onboarding-drip/steps', (req, res) => {
    if (!requirePlatformAdmin(req, res)) return;
    const patch = parseStepBody(req);
    if (!patch.title?.trim() || !patch.subject?.trim() || !patch.bodyText?.trim()) {
      res.status(400).json({ error: 'MISSING_FIELDS' });
      return;
    }
    try {
      const step = createEmailDripStep(
        {
          ...patch,
          title: patch.title,
          subject: patch.subject,
          bodyText: patch.bodyText,
        },
        getDb()
      );
      res.status(201).json({ step: serializeStep(step) });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'INVALID' });
    }
  });

  app.patch('/api/admin/onboarding-drip/steps/:id', (req, res) => {
    if (!requirePlatformAdmin(req, res)) return;
    const id = req.params.id;
    try {
      const step = updateEmailDripStep(id, parseStepBody(req), getDb());
      if (!step) {
        res.status(404).json({ error: 'NOT_FOUND' });
        return;
      }
      res.json({ step: serializeStep(step) });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'INVALID' });
    }
  });

  app.delete('/api/admin/onboarding-drip/steps/:id', (req, res) => {
    if (!requirePlatformAdmin(req, res)) return;
    if (!deleteEmailDripStep(req.params.id, getDb())) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/admin/onboarding-drip/steps/:id/duplicate', (req, res) => {
    if (!requirePlatformAdmin(req, res)) return;
    const step = duplicateEmailDripStep(req.params.id, getDb());
    if (!step) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    res.status(201).json({ step: serializeStep(step) });
  });

  app.get('/api/admin/onboarding-drip/steps/:id/engagement', (req, res) => {
    if (!requirePlatformAdmin(req, res)) return;
    const db = getDb();
    const step = listEmailDripSteps(db).find((item) => item.id === req.params.id);
    if (!step) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    const deliveries = listDripStepDeliveries(step.id, db);
    const opened = deliveries.filter((item) => item.openCount > 0).length;
    const clicked = deliveries.filter((item) => item.clickCount > 0).length;
    res.json({
      stepId: step.id,
      stepTitle: step.title,
      subject: step.subject,
      stats: {
        deliveries: deliveries.length,
        openedCount: opened,
        clickedCount: clicked,
        openRatePercent:
          deliveries.length > 0 ? Math.round((opened / deliveries.length) * 1000) / 10 : 0,
        clickRatePercent:
          deliveries.length > 0 ? Math.round((clicked / deliveries.length) * 1000) / 10 : 0,
      },
      deliveries,
    });
  });

  app.post('/api/admin/onboarding-drip/test-send', async (req, res) => {
    const session = requirePlatformAdmin(req, res);
    if (!session) return;

    if (!isMailConfigured()) {
      res.status(503).json({ error: 'MAIL_NOT_CONFIGURED' });
      return;
    }

    const patch = parseStepBody(req);
    if (!patch.subject?.trim() || !patch.bodyText?.trim() || !patch.bodyHtml?.trim()) {
      res.status(400).json({ error: 'MISSING_FIELDS' });
      return;
    }

    const appUrl = (process.env.APP_URL?.trim() || 'https://rehears.ru').replace(/\/$/, '');
    const rawPath = patch.actionPath?.trim() || '/app';
    const actionPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const actionUrl = `${appUrl}${actionPath}`;

    try {
      let dripDeliveryId: string | undefined;
      const stepId = typeof req.body?.stepId === 'string' ? req.body.stepId.trim() : '';
      if (stepId) {
        dripDeliveryId = createDripDelivery(
          stepId,
          session.user.id,
          session.user.email,
          `[Тест] ${patch.subject.trim()}`,
          getDb()
        );
      }

      await sendOnboardingDripEmail({
        to: session.user.email,
        name: session.user.name?.trim() || session.user.email,
        subject: `[Тест] ${patch.subject.trim()}`,
        bodyText: patch.bodyText.trim(),
        bodyFormat: 'html',
        bodyHtml: patch.bodyHtml.trim(),
        actionLabel: patch.actionLabel?.trim() || 'Открыть приложение',
        actionUrl,
        dripDeliveryId,
      });
      res.json({ ok: true, sentTo: session.user.email });
    } catch (error) {
      console.error('[onboarding-drip] test send failed', error);
      res.status(500).json({ error: 'SEND_FAILED' });
    }
  });
}
