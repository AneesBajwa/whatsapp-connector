'use strict';
/**
 * Routine schedules, in the machine's local time:
 *   { at: "2026-12-03T07:30" }        once
 *   { daily: "07:30" }                every day
 *   { weekly: "mon 07:30" }           every week
 * A routine missed while the runtime was down runs once when it is back, then
 * keeps its schedule (no catching up on every missed time).
 */

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** { schedule } or { error } from bot-tool's --at / --daily / --weekly. */
function parseSchedule({ at, daily, weekly }, now = Date.now()) {
  const given = [at, daily, weekly].filter((v) => typeof v === 'string');
  if (given.length !== 1) return { error: 'give exactly one of --at "YYYY-MM-DDTHH:MM", --daily HH:MM or --weekly "mon HH:MM"' };
  if (typeof at === 'string') {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at)) return { error: '--at must be local time like 2026-12-03T07:30' };
    const t = new Date(`${at}:00`).getTime();
    if (!Number.isFinite(t)) return { error: '--at is not a real date' };
    if (t <= now) return { error: '--at must be in the future' };
    return { schedule: { at } };
  }
  if (typeof daily === 'string') return HHMM.test(daily) ? { schedule: { daily } } : { error: '--daily must be HH:MM (24-hour)' };
  const m = /^([a-z]{3}) (\d{2}:\d{2})$/i.exec(weekly.trim());
  if (!m || !DAYS.includes(m[1].toLowerCase()) || !HHMM.test(m[2])) return { error: '--weekly must be like "mon 07:30"' };
  return { schedule: { weekly: `${m[1].toLowerCase()} ${m[2]}` } };
}

/** The next time (ms) the schedule is due strictly after `after`, or null for a one-off already past. */
function nextDue(schedule, after) {
  if (schedule.at) {
    const t = new Date(`${schedule.at}:00`).getTime();
    return t > after ? t : null;
  }
  const [hhmm, day] = schedule.daily ? [schedule.daily, null] : [schedule.weekly.split(' ')[1], DAYS.indexOf(schedule.weekly.split(' ')[0])];
  const [h, mi] = hhmm.split(':').map(Number);
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setHours(h, mi);
  for (let i = 0; i < 8; i++) {
    if (d.getTime() > after && (day === null || d.getDay() === day)) return d.getTime();
    d.setDate(d.getDate() + 1);
    d.setHours(h, mi);
  }
  return null;
}

function describe(schedule) {
  if (schedule.at) return `once at ${schedule.at.replace('T', ' ')}`;
  if (schedule.daily) return `every day at ${schedule.daily}`;
  return `every ${schedule.weekly.split(' ')[0]} at ${schedule.weekly.split(' ')[1]}`;
}

module.exports = { parseSchedule, nextDue, describe };
