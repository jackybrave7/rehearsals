import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isReminderTypeDue,
  pickReminderTypeToSend,
  parseRehearsalStartUtc,
} from './reminders';

const date = '2026-12-10';
const startTime = '18:00';
const offset = 3;

describe('reminder catch-up', () => {
  it('sends two-hours reminder after the 10-minute slot has passed', () => {
    const start = parseRehearsalStartUtc(date, startTime, offset);
    const now = new Date(start.getTime() - 90 * 60 * 1000);
    assert.equal(isReminderTypeDue('two_hours', date, startTime, now, 10, offset), true);
    assert.equal(isReminderTypeDue('day_before', date, startTime, now, 10, offset), true);
    assert.equal(
      pickReminderTypeToSend(
        ['day_before', 'two_hours'],
        undefined,
        'actor-1',
        date,
        startTime,
        now,
        offset
      ),
      'two_hours'
    );
  });

  it('does not send before the trigger', () => {
    const start = parseRehearsalStartUtc(date, startTime, offset);
    const now = new Date(start.getTime() - 3 * 60 * 60 * 1000);
    assert.equal(isReminderTypeDue('two_hours', date, startTime, now, 10, offset), false);
  });

  it('does not send after the rehearsal has started', () => {
    const start = parseRehearsalStartUtc(date, startTime, offset);
    const now = new Date(start.getTime() + 5 * 60 * 1000);
    assert.equal(isReminderTypeDue('two_hours', date, startTime, now, 10, offset), false);
  });
});
