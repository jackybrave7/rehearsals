import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { AppDatabase } from './db.js';
import { collectDueDripSends } from './onboardingDrip.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function openDb(): AppDatabase {
  const db = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  db.exec(`
    ALTER TABLE platform_settings ADD COLUMN registration_notify_enabled INTEGER DEFAULT 0;
    ALTER TABLE platform_settings ADD COLUMN registration_notify_email TEXT;
    ALTER TABLE platform_settings ADD COLUMN email_drip_enabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE platform_settings ADD COLUMN email_drip_include_legacy INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE platform_settings ADD COLUMN email_drip_launched_at TEXT;
    ALTER TABLE platform_settings ADD COLUMN email_drip_templates_version INTEGER NOT NULL DEFAULT 0;
    UPDATE platform_settings
       SET email_drip_enabled = 1,
           email_drip_include_legacy = 0,
           email_drip_launched_at = '${daysAgo(40)}'
     WHERE id = 1;
  `);
  return db as unknown as AppDatabase;
}

function insertUser(
  db: AppDatabase,
  input: { id: string; email: string; createdAt: string; verifiedAt?: string | null; approved?: boolean }
): void {
  db.prepare(
    `INSERT INTO users (id, email, name, created_at, email_verified_at, registration_approved_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.email,
    input.id,
    input.createdAt,
    input.verifiedAt === undefined ? input.createdAt : input.verifiedAt,
    input.approved === false ? null : input.createdAt
  );
}

function insertStep(
  db: AppDatabase,
  input: {
    id: string;
    sortOrder: number;
    title: string;
    checklist: string;
    enabled?: boolean;
    delayDays?: number;
  }
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO email_drip_steps (
      id, sort_order, enabled, title, condition_type, condition_checklist_step,
      delay_days, delay_hours, delay_minutes,
      subject, body_text, body_format, action_label, action_path, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'checklist_pending', ?, ?, 0, 0, ?, 'text', 'plain', 'Открыть', '/app', ?, ?)`
  ).run(
    input.id,
    input.sortOrder,
    input.enabled === false ? 0 : 1,
    input.title,
    input.checklist,
    input.delayDays ?? 2,
    input.title,
    now,
    now
  );
}

test('after email 1, the next pending step is due even when hundreds of zero-send accounts sit in front', () => {
  const db = openDb();
  insertStep(db, { id: 'step-theater', sortOrder: 0, title: 'Создать театр', checklist: 'theater' });
  insertStep(db, { id: 'step-actors', sortOrder: 1, title: 'Участники', checklist: 'actors' });

  for (let i = 0; i < 500; i += 1) {
    insertUser(db, {
      id: `legacy-${i}`,
      email: `legacy-${i}@example.com`,
      createdAt: daysAgo(100),
    });
  }

  insertUser(db, {
    id: 'chain-user',
    email: 'bl-school+rh2@example.com',
    createdAt: daysAgo(16),
  });
  db.prepare(`INSERT INTO email_drip_sent (user_id, step_id, sent_at) VALUES (?, ?, ?)`).run(
    'chain-user',
    'step-theater',
    daysAgo(14)
  );

  const due = collectDueDripSends(db, { limit: 30 });
  assert.equal(due.length, 1);
  assert.equal(due[0]?.user.id, 'chain-user');
  assert.equal(due[0]?.step.id, 'step-actors');
  db.close();
});

test('a step whose delay has not elapsed holds the queue', () => {
  const db = openDb();
  insertStep(db, { id: 'step-theater', sortOrder: 0, title: 'Создать театр', checklist: 'theater' });
  insertStep(db, { id: 'step-actors', sortOrder: 1, title: 'Участники', checklist: 'actors' });
  insertStep(db, { id: 'step-play', sortOrder: 2, title: 'Постановка', checklist: 'play' });
  insertUser(db, {
    id: 'recent',
    email: 'recent@example.com',
    createdAt: daysAgo(3),
  });
  db.prepare(`INSERT INTO email_drip_sent (user_id, step_id, sent_at) VALUES (?, ?, ?)`).run(
    'recent',
    'step-theater',
    daysAgo(1)
  );

  const due = collectDueDripSends(db);
  assert.equal(due.length, 0);
  db.close();
});

test('a finished checklist step is skipped and the next pending letter is chosen', () => {
  const db = openDb();
  insertStep(db, { id: 'step-theater', sortOrder: 0, title: 'Создать театр', checklist: 'theater' });
  insertStep(db, { id: 'step-actors', sortOrder: 1, title: 'Участники', checklist: 'actors', enabled: false });
  insertStep(db, { id: 'step-play', sortOrder: 2, title: 'Постановка', checklist: 'play' });
  insertUser(db, {
    id: 'has-theater',
    email: 'theater@example.com',
    createdAt: daysAgo(10),
  });
  db.prepare(
    `INSERT INTO theaters (id, name, owner_user_id, reminder_settings) VALUES (?, ?, ?, '{}')`
  ).run('theater-1', 'Театр', 'has-theater');

  const due = collectDueDripSends(db);
  assert.equal(due.length, 1);
  assert.equal(due[0]?.step.id, 'step-play');
  db.close();
});
