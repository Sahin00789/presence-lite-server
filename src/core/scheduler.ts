import type { FastifyInstance } from 'fastify';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { premises } from '../db/schema.js';
import { addDays, localDate } from './date.js';
import { publishOrganisationUpdate, type RealtimeTopic } from './realtime.js';
import { ensureScheduledAssignments } from '../modules/assignshifts/service.js';
import { finalizeOrganisation } from '../modules/attendance/finalizer.service.js';

const SCHEDULE_HORIZON_DAYS = 14;

let timer: NodeJS.Timeout | null = null;
let running = false;
let stopped = false;

export async function runSchedulerOnce(app: FastifyInstance) {
  if (running) return;
  running = true;
  try {
    const locations = await db.select({
      organisationId: premises.organisationId,
      timezone: premises.timezone,
    }).from(premises);

    for (const location of locations) {
      try {
        const today = localDate(new Date(), location.timezone);
        const created = await ensureScheduledAssignments(
          location.organisationId,
          undefined,
          today,
          addDays(today, SCHEDULE_HORIZON_DAYS),
        );

        const result = await finalizeOrganisation(location.organisationId);
        const changedTopics = new Set<RealtimeTopic>();
        if (result && (result.attendanceProcessed > 0 || result.leaveSettled > 0 || result.dayRecordsProcessed > 0)) {
          for (const topic of ['attendance', 'earnings', 'holidays', 'employees', 'assignments', 'leave'] as const) {
            changedTopics.add(topic);
          }
          app.log.info(result, 'Attendance finalizer posted earnings');
        }
        if (created > 0) changedTopics.add('assignments');
        if (result && (result.leaveSettlementError || result.dayRecordErrors > 0)) {
          app.log.warn(result, 'Attendance finalizer completed with errors');
        }
        if (changedTopics.size > 0) {
          publishOrganisationUpdate(location.organisationId, [...changedTopics]);
        }
      } catch (error) {
        app.log.error({ err: error, organisationId: location.organisationId }, 'Attendance finalizer failed for organisation');
      }
    }
  } catch (error) {
    app.log.error({ err: error }, 'Attendance scheduler run failed');
  } finally {
    running = false;
  }
}

/**
 * Starts the in-process attendance/payroll scheduler. It runs immediately and
 * then on a fixed delay. Timers are unref'ed so the process can still exit.
 */
export function startScheduler(app: FastifyInstance) {
  if (env.SCHEDULER_ENABLED !== 'true') {
    app.log.info('Attendance scheduler is disabled');
    return () => {};
  }

  stopped = false;
  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      void runSchedulerOnce(app).finally(scheduleNext);
    }, env.SCHEDULER_INTERVAL_MS);
    timer.unref();
  };

  app.log.info({ intervalMs: env.SCHEDULER_INTERVAL_MS }, 'Attendance scheduler started');
  void runSchedulerOnce(app).finally(scheduleNext);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
