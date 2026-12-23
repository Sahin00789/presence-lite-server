import { and, desc, eq, gte } from 'drizzle-orm';
import { localDate } from '../../core/date.js';
import { db } from '../../db/index.js';
import { employeeDayRecords, employeeGeneralPaymentRules, employeeProfiles, premises } from '../../db/schema.js';

export async function listEmployeePaymentRules(organisationId: string, employeeId: string) {
  const [employee] = await db.select({ id: employeeProfiles.id })
    .from(employeeProfiles)
    .where(and(eq(employeeProfiles.id, employeeId), eq(employeeProfiles.organisationId, organisationId)))
    .limit(1);
  if (!employee) return null;
  return db.select({
    id: employeeGeneralPaymentRules.id,
    effectiveFrom: employeeGeneralPaymentRules.effectiveFrom,
    holidayPay: employeeGeneralPaymentRules.holidayPay,
    offDayPay: employeeGeneralPaymentRules.offDayPay,
    createdAt: employeeGeneralPaymentRules.createdAt,
  }).from(employeeGeneralPaymentRules)
    .where(and(
      eq(employeeGeneralPaymentRules.organisationId, organisationId),
      eq(employeeGeneralPaymentRules.employeeId, employeeId),
    ))
    .orderBy(desc(employeeGeneralPaymentRules.effectiveFrom));
}

export async function updateEmployeeUnworkPay(
  organisationId: string,
  employeeId: string,
  holidayPay: number,
  offDayPay: number,
  userId: string,
  requestedEffectiveFrom?: string,
) {
  return db.transaction(async tx => {
    const [employee] = await tx.select({ id: employeeProfiles.id })
      .from(employeeProfiles)
      .where(and(eq(employeeProfiles.id, employeeId), eq(employeeProfiles.organisationId, organisationId)))
      .limit(1);
    if (!employee) return { type: 'not-found' as const };
    const [location] = await tx.select({ timezone: premises.timezone })
      .from(premises)
      .where(eq(premises.organisationId, organisationId))
      .limit(1);
    if (!location) return { type: 'premises-required' as const };
    const today = localDate(new Date(), location.timezone);
    const effectiveFrom = requestedEffectiveFrom ?? today;
    if (effectiveFrom < today) return { type: 'past-effective-date' as const };
    const [processedDay] = await tx.select({ id: employeeDayRecords.id })
      .from(employeeDayRecords)
      .where(and(
        eq(employeeDayRecords.organisationId, organisationId),
        eq(employeeDayRecords.employeeId, employeeId),
        gte(employeeDayRecords.recordDate, effectiveFrom),
      ))
      .limit(1);
    if (processedDay) return { type: 'date-already-processed' as const };
    await tx.insert(employeeGeneralPaymentRules).values({
      organisationId,
      employeeId,
      effectiveFrom,
      holidayPay,
      offDayPay,
      createdByUserId: userId,
    }).onConflictDoUpdate({
      target: [employeeGeneralPaymentRules.employeeId, employeeGeneralPaymentRules.effectiveFrom],
      set: { holidayPay, offDayPay, createdByUserId: userId },
    });
    if (effectiveFrom === today) {
      await tx.update(employeeProfiles)
        .set({ holidayPay, offDayPay, updatedAt: new Date() })
        .where(and(eq(employeeProfiles.id, employeeId), eq(employeeProfiles.organisationId, organisationId)));
    }
    return { type: 'updated' as const, effectiveFrom };
  });
}
