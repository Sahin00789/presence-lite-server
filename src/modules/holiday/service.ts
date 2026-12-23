import { and, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { addDays, businessWeekday, localDate } from '../../core/date.js';
import { db } from '../../db/index.js';
import {
  assignShifts,
  employeeAttendance,
  employeeDayRecords,
  employeeEarningLedger,
  employeeGeneralPaymentRules,
  employeeProfiles,
  holidays,
  premises,
  premisesShifts,
} from '../../db/schema.js';
import { ensureScheduledAssignments } from '../assignshifts/service.js';
import type { createHolidaySchema, updateHolidaySchema } from './schema.js';
import type { z } from 'zod';

type CreateHoliday = z.infer<typeof createHolidaySchema>;
type UpdateHoliday = z.infer<typeof updateHolidaySchema>;

export async function listHolidays(organisationId: string, from?: string, to?: string) {
  return db.select({
    id: holidays.id,
    date: holidays.holidayDate,
    name: holidays.name,
    createdAt: holidays.createdAt,
    processedEmployeeCount: sql<number>`count(${employeeDayRecords.id})`.mapWith(Number),
    creditedAmountInr: sql<number>`coalesce(sum(${employeeDayRecords.amountInr}), 0)`.mapWith(Number),
    processedAt: sql<Date | null>`max(${employeeDayRecords.createdAt})`,
  }).from(holidays)
    .leftJoin(employeeDayRecords, eq(employeeDayRecords.holidayId, holidays.id))
    .where(and(
      eq(holidays.organisationId, organisationId),
      ...(from ? [gte(holidays.holidayDate, from)] : []),
      ...(to ? [lte(holidays.holidayDate, to)] : []),
    ))
    .groupBy(holidays.id)
    .orderBy(holidays.holidayDate);
}

export async function deleteHoliday(organisationId: string, holidayId: string) {
  const [existing] = await db.select({ id: holidays.id, date: holidays.holidayDate })
    .from(holidays)
    .where(and(eq(holidays.id, holidayId), eq(holidays.organisationId, organisationId)))
    .limit(1);
  if (!existing) return { type: 'not-found' as const };
  const [processedDay] = await db.select({ id: employeeDayRecords.id })
    .from(employeeDayRecords)
    .where(and(
      eq(employeeDayRecords.organisationId, organisationId),
      eq(employeeDayRecords.recordDate, existing.date),
    ))
    .limit(1);
  if (processedDay) return { type: 'date-processed' as const };
  const [deleted] = await db.delete(holidays)
    .where(and(eq(holidays.id, holidayId), eq(holidays.organisationId, organisationId)))
    .returning({ id: holidays.id });
  if (!deleted) return { type: 'not-found' as const };

  // The date is a normal working day again; recreate its recurring template rows.
  const [location] = await db.select({ timezone: premises.timezone }).from(premises)
    .where(eq(premises.organisationId, organisationId))
    .limit(1);
  if (location) {
    const today = localDate(new Date(), location.timezone);
    const from = existing.date > today ? existing.date : today;
    await ensureScheduledAssignments(organisationId, undefined, from, addDays(today, 60));
  }
  return { type: 'deleted' as const };
}

export async function createHoliday(organisationId: string, userId: string, value: CreateHoliday) {
  return db.transaction(async tx => {
    const [existingHoliday] = await tx.select({ id: holidays.id }).from(holidays)
      .where(and(eq(holidays.organisationId, organisationId), eq(holidays.holidayDate, value.date)))
      .limit(1);
    if (existingHoliday) return { type: 'duplicate' as const };

    const [processedDay] = await tx.select({ id: employeeDayRecords.id }).from(employeeDayRecords)
      .where(and(eq(employeeDayRecords.organisationId, organisationId), eq(employeeDayRecords.recordDate, value.date)))
      .limit(1);
    if (processedDay) return { type: 'date-processed' as const };

    const assignments = await tx.select({
      id: assignShifts.id,
      employeeShiftScheduleId: assignShifts.employeeShiftScheduleId,
    }).from(assignShifts)
      .where(and(
        eq(assignShifts.organisationId, organisationId),
        eq(assignShifts.workDate, value.date),
        eq(assignShifts.status, 'ACTIVE'),
      ));
    if (assignments.length) {
      // Recurring template rows can be replaced by the holiday. Manual rows and
      // recorded attendance are real work and must be resolved by the owner.
      const [attendance] = await tx.select({ id: employeeAttendance.id }).from(employeeAttendance)
        .where(inArray(employeeAttendance.shiftAssignmentId, assignments.map(assignment => assignment.id)))
        .limit(1);
      if (attendance || assignments.some(assignment => !assignment.employeeShiftScheduleId)) {
        return { type: 'assignments-exist' as const };
      }
      await tx.update(assignShifts)
        .set({ status: 'INACTIVE' })
        .where(and(
          eq(assignShifts.organisationId, organisationId),
          eq(assignShifts.workDate, value.date),
          eq(assignShifts.status, 'ACTIVE'),
        ));
    }

    const [holiday] = await tx.insert(holidays).values({
      organisationId,
      holidayDate: value.date,
      name: value.name,
      createdByUserId: userId,
    }).onConflictDoNothing().returning({
      id: holidays.id,
      date: holidays.holidayDate,
      name: holidays.name,
    });
    return holiday ? { type: 'created' as const, holiday } : { type: 'duplicate' as const };
  });
}

export async function renameHoliday(organisationId: string, holidayId: string, value: UpdateHoliday) {
  const [existing] = await db.select({ id: holidays.id, date: holidays.holidayDate })
    .from(holidays)
    .where(and(eq(holidays.id, holidayId), eq(holidays.organisationId, organisationId)))
    .limit(1);
  if (!existing) return { type: 'not-found' as const };
  const [processedDay] = await db.select({ id: employeeDayRecords.id })
    .from(employeeDayRecords)
    .where(and(
      eq(employeeDayRecords.organisationId, organisationId),
      eq(employeeDayRecords.recordDate, existing.date),
    ))
    .limit(1);
  if (processedDay) return { type: 'date-processed' as const };
  const [holiday] = await db.update(holidays)
    .set({ name: value.name, updatedAt: new Date() })
    .where(and(eq(holidays.id, holidayId), eq(holidays.organisationId, organisationId)))
    .returning({ id: holidays.id, date: holidays.holidayDate, name: holidays.name });
  return holiday ? { type: 'updated' as const, holiday } : { type: 'not-found' as const };
}

export async function processDailyEarnings(
  organisationId: string,
  date: string,
  options: { strict?: boolean; dryRun?: boolean } = {},
) {
  const strict = options.strict ?? true;
  const dryRun = options.dryRun ?? false;
  return db.transaction(async tx => {
    const [location] = await tx.select({ timezone: premises.timezone }).from(premises)
      .where(eq(premises.organisationId, organisationId))
      .limit(1);
    if (!location) return { type: 'premises-required' as const };
    if (date > localDate(new Date(), location.timezone)) return { type: 'future-date' as const };
    const [holiday] = await tx.select({ id: holidays.id, name: holidays.name })
      .from(holidays)
      .where(and(eq(holidays.organisationId, organisationId), eq(holidays.holidayDate, date)))
      .limit(1);
    const assignments = await tx.select({
      employeeId: assignShifts.employeeId,
    }).from(assignShifts).where(and(
      eq(assignShifts.organisationId, organisationId),
      eq(assignShifts.workDate, date),
      eq(assignShifts.status, 'ACTIVE'),
    ));
    if (holiday && assignments.length) return { type: 'holiday-has-assignments' as const };
    const assignedEmployeeIds = new Set(assignments.map(item => item.employeeId));
    const employees = await tx.select({
      id: employeeProfiles.id,
      fullName: employeeProfiles.fullName,
      employeeCode: employeeProfiles.employeeCode,
      joiningDate: employeeProfiles.joiningDate,
      createdAt: employeeProfiles.createdAt,
    }).from(employeeProfiles).where(and(
      eq(employeeProfiles.organisationId, organisationId),
      eq(employeeProfiles.status, 'ACTIVE'),
    ));
    const activeShiftsForWeekday = holiday ? [] : await tx.select({ id: premisesShifts.id })
      .from(premisesShifts)
      .where(and(
        eq(premisesShifts.organisationId, organisationId),
        eq(premisesShifts.dayName, businessWeekday(date)),
        eq(premisesShifts.isActive, true),
      ))
      .limit(1);
    const alreadyPosted = dryRun
      ? new Set((await tx.select({ employeeId: employeeDayRecords.employeeId }).from(employeeDayRecords)
        .where(and(
          eq(employeeDayRecords.organisationId, organisationId),
          eq(employeeDayRecords.recordDate, date),
          isNull(employeeDayRecords.shiftAssignmentId),
        ))).map(row => row.employeeId))
      : new Set<string>();
    const prepared: Array<{
      employeeId: string;
      employeeName: string;
      employeeCode: string;
      paymentRuleId: string;
      dayType: 'HOLIDAY' | 'OFF_DAY';
      reason: string;
      amountInr: number;
    }> = [];
    for (const employee of employees) {
      if (!holiday && assignedEmployeeIds.has(employee.id)) continue;
      if (alreadyPosted.has(employee.id)) continue;
      const employmentStart = employee.joiningDate ?? localDate(employee.createdAt, location.timezone);
      if (employmentStart > date) continue;
      const [rule] = await tx.select({
        id: employeeGeneralPaymentRules.id,
        holidayPay: employeeGeneralPaymentRules.holidayPay,
        offDayPay: employeeGeneralPaymentRules.offDayPay,
      }).from(employeeGeneralPaymentRules)
        .where(and(
          eq(employeeGeneralPaymentRules.organisationId, organisationId),
          eq(employeeGeneralPaymentRules.employeeId, employee.id),
          lte(employeeGeneralPaymentRules.effectiveFrom, date),
        ))
        .orderBy(desc(employeeGeneralPaymentRules.effectiveFrom))
        .limit(1);
      if (!rule) {
        if (strict) return { type: 'payment-rule-missing' as const, employeeId: employee.id };
        continue;
      }
      const dayType = holiday ? 'HOLIDAY' : 'OFF_DAY';
      prepared.push({
        employeeId: employee.id,
        employeeName: employee.fullName,
        employeeCode: employee.employeeCode,
        paymentRuleId: rule.id,
        dayType,
        amountInr: holiday ? rule.holidayPay : rule.offDayPay,
        reason: holiday ? 'HOLIDAY' : activeShiftsForWeekday.length ? 'EMPLOYEE_OFFDAY' : 'PREMISES_OFFDAY',
      });
    }
    if (dryRun) {
      return {
        type: 'dry-run' as const,
        dayType: holiday ? 'HOLIDAY' as const : 'OFF_DAY' as const,
        items: prepared,
      };
    }
    let processed = 0;
    let credited = 0;
    for (const item of prepared) {
      const [record] = await tx.insert(employeeDayRecords).values({
        organisationId,
        employeeId: item.employeeId,
        recordDate: date,
        dayType: item.dayType,
        reason: item.reason,
        holidayId: holiday?.id ?? null,
        paymentRuleId: item.paymentRuleId,
        amountInr: item.amountInr,
      }).onConflictDoNothing().returning({ id: employeeDayRecords.id });
      if (!record) continue;
      processed += 1;
      if (item.amountInr > 0) {
        const [ledger] = await tx.insert(employeeEarningLedger).values({
          organisationId,
          employeeId: item.employeeId,
          entryType: 'CREDIT',
          amountInr: item.amountInr,
          earningDate: date,
          sourceType: item.dayType,
          sourceId: record.id,
          idempotencyKey: `day:${record.id}`,
          description: holiday ? `Holiday pay · ${holiday.name}` : item.reason === 'PREMISES_OFFDAY' ? 'Premises off-day pay' : 'Employee off-day pay',
        }).onConflictDoNothing().returning({ id: employeeEarningLedger.id });
        if (ledger) credited += 1;
      }
    }
    return { type: 'processed' as const, processed, credited, dayType: holiday ? 'HOLIDAY' as const : 'OFF_DAY' as const };
  });
}
