import { and, asc, desc, eq, gte, lt, sum } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { employeeEarningLedger, employeePayments, employeeProfiles, users } from '../../db/schema.js';
import type { ownerPaymentSchema } from './schema.js';
import type { z } from 'zod';

type OwnerPayment = z.infer<typeof ownerPaymentSchema>;

type LedgerEntryRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  avatarUrl: string | null;
  employeeCode: string;
  entryType: string;
  sourceType: string;
  amountInr: number;
  earningDate: string;
  description: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  runningBalanceInr?: number;
};

function paymentDescription(method: string, note: string | null) {
  return note?.trim() || `Payment recorded · ${method.replace('_', ' ').toLowerCase()}`;
}

async function fetchLedgerEntries(
  organisationId: string,
  employeeId?: string,
  range?: { from: string; to: string },
): Promise<LedgerEntryRow[]> {
  const ledgerConditions = [
    eq(employeeEarningLedger.organisationId, organisationId),
    ...(employeeId ? [eq(employeeEarningLedger.employeeId, employeeId)] : []),
    ...(range ? [gte(employeeEarningLedger.earningDate, range.from), lt(employeeEarningLedger.earningDate, range.to)] : []),
  ];
  const paymentConditions = [
    eq(employeePayments.organisationId, organisationId),
    ...(employeeId ? [eq(employeePayments.employeeId, employeeId)] : []),
    ...(range ? [gte(employeePayments.paymentDate, range.from), lt(employeePayments.paymentDate, range.to)] : []),
  ];

  const [ledgerRows, paymentRows] = await Promise.all([
    db.select({
      id: employeeEarningLedger.id,
      employeeId: employeeEarningLedger.employeeId,
      employeeName: employeeProfiles.fullName,
      avatarUrl: users.photoUrl,
      employeeCode: employeeProfiles.employeeCode,
      entryType: employeeEarningLedger.entryType,
      sourceType: employeeEarningLedger.sourceType,
      amountInr: employeeEarningLedger.amountInr,
      earningDate: employeeEarningLedger.earningDate,
      description: employeeEarningLedger.description,
      metadata: employeeEarningLedger.metadata,
      createdAt: employeeEarningLedger.createdAt,
    })
      .from(employeeEarningLedger)
      .innerJoin(employeeProfiles, eq(employeeProfiles.id, employeeEarningLedger.employeeId))
      .leftJoin(users, eq(users.id, employeeProfiles.userId))
      .where(and(...ledgerConditions))
      .orderBy(asc(employeeEarningLedger.earningDate), asc(employeeEarningLedger.createdAt), asc(employeeEarningLedger.id)),
    db.select({
      id: employeePayments.id,
      employeeId: employeePayments.employeeId,
      employeeName: employeeProfiles.fullName,
      avatarUrl: users.photoUrl,
      employeeCode: employeeProfiles.employeeCode,
      amountInr: employeePayments.amountInr,
      paymentDate: employeePayments.paymentDate,
      method: employeePayments.method,
      note: employeePayments.note,
      createdAt: employeePayments.createdAt,
    })
      .from(employeePayments)
      .innerJoin(employeeProfiles, eq(employeeProfiles.id, employeePayments.employeeId))
      .leftJoin(users, eq(users.id, employeeProfiles.userId))
      .where(and(...paymentConditions))
      .orderBy(asc(employeePayments.paymentDate), asc(employeePayments.createdAt), asc(employeePayments.id)),
  ]);

  const ledgerEntries: LedgerEntryRow[] = ledgerRows.map(row => ({
    ...row,
    amountInr: Number(row.amountInr),
    metadata: row.metadata ?? null,
  }));
  const paymentEntries: LedgerEntryRow[] = paymentRows.map(row => ({
    id: row.id,
    employeeId: row.employeeId,
    employeeName: row.employeeName,
    avatarUrl: row.avatarUrl,
    employeeCode: row.employeeCode,
    entryType: 'PAYMENT',
    sourceType: 'PAYMENT',
    amountInr: -Number(row.amountInr),
    earningDate: row.paymentDate,
    description: paymentDescription(row.method, row.note),
    metadata: { paymentMethod: row.method },
    createdAt: row.createdAt,
  }));

  return [...ledgerEntries, ...paymentEntries];
}

/**
 * Owner-facing running statement: earnings and salary payments merged into one
 * chronological history so the UI can show a single ledger balance per employee.
 */
export async function listOwnerEarnings(organisationId: string, employeeId?: string, limit?: number) {
  const rows = await fetchLedgerEntries(organisationId, employeeId);
  rows.sort((a, b) =>
    a.employeeId.localeCompare(b.employeeId)
    || a.earningDate.localeCompare(b.earningDate)
    || a.createdAt.getTime() - b.createdAt.getTime()
    || a.id.localeCompare(b.id));

  let currentEmployee = '';
  let runningBalanceInr = 0;
  for (const row of rows) {
    if (row.employeeId !== currentEmployee) {
      currentEmployee = row.employeeId;
      runningBalanceInr = 0;
    }
    runningBalanceInr += row.amountInr;
    row.runningBalanceInr = runningBalanceInr;
  }

  return rows
    .sort((a, b) =>
      b.earningDate.localeCompare(a.earningDate)
      || b.createdAt.getTime() - a.createdAt.getTime()
      || b.id.localeCompare(a.id))
    .slice(0, limit ?? (employeeId ? 500 : 250))
    .map(row => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

/**
 * Ledger history for one employee within a date range. Used by the employee
 * salary view, which does not need running balances or other employees.
 */
export async function listEmployeeLedgerEntries(
  organisationId: string,
  employeeId: string,
  from: string,
  to: string,
) {
  const rows = await fetchLedgerEntries(organisationId, employeeId, { from, to });
  return rows
    .filter(row => row.amountInr !== 0)
    .sort((a, b) =>
      b.earningDate.localeCompare(a.earningDate)
      || b.createdAt.getTime() - a.createdAt.getTime()
      || b.id.localeCompare(a.id))
    .map(row => ({
      id: row.id,
      earningDate: row.earningDate,
      entryType: row.entryType,
      sourceType: row.sourceType,
      amountInr: row.amountInr,
      description: row.description,
    }));
}

/** Earned totals come from the earnings ledger; paid totals from payments. */
export async function getEmployeeLedgerTotals(
  organisationId: string,
  employeeId: string,
  range?: { from: string; to: string },
) {
  const ledgerConditions = [
    eq(employeeEarningLedger.organisationId, organisationId),
    eq(employeeEarningLedger.employeeId, employeeId),
    ...(range ? [gte(employeeEarningLedger.earningDate, range.from), lt(employeeEarningLedger.earningDate, range.to)] : []),
  ];
  const paymentConditions = [
    eq(employeePayments.organisationId, organisationId),
    eq(employeePayments.employeeId, employeeId),
    ...(range ? [gte(employeePayments.paymentDate, range.from), lt(employeePayments.paymentDate, range.to)] : []),
  ];
  const [[earned], [paid]] = await Promise.all([
    db.select({ total: sum(employeeEarningLedger.amountInr) }).from(employeeEarningLedger).where(and(...ledgerConditions)),
    db.select({ total: sum(employeePayments.amountInr) }).from(employeePayments).where(and(...paymentConditions)),
  ]);
  return {
    earnedInr: Math.round(Number(earned?.total ?? 0)),
    paidInr: Math.round(Number(paid?.total ?? 0)),
  };
}

type PaymentRecord = {
  id: string;
  employeeId: string;
  amountInr: number;
  paymentDate: string;
  method: string;
};

function serializePayment(row: PaymentRecord) {
  return {
    id: row.id,
    employeeId: row.employeeId,
    amountInr: -Number(row.amountInr),
    earningDate: row.paymentDate,
    entryType: 'PAYMENT',
    sourceType: 'PAYMENT',
    metadata: { paymentMethod: row.method },
  };
}

export async function recordOwnerPayment(organisationId: string, value: OwnerPayment, createdByUserId?: string) {
  return db.transaction(async tx => {
    const [existing] = await tx.select({
      id: employeePayments.id,
      employeeId: employeePayments.employeeId,
      amountInr: employeePayments.amountInr,
      paymentDate: employeePayments.paymentDate,
      method: employeePayments.method,
    }).from(employeePayments).where(and(
      eq(employeePayments.organisationId, organisationId),
      eq(employeePayments.idempotencyKey, value.idempotencyKey),
    )).limit(1);
    if (existing) {
      const samePayment = existing.employeeId === value.employeeId
        && Number(existing.amountInr) === value.amountInr
        && existing.paymentDate === value.paymentDate
        && existing.method === value.method;
      return samePayment ? { type: 'already-recorded' as const, entry: serializePayment(existing) } : { type: 'idempotency-conflict' as const };
    }

    const [employee] = await tx.select({ id: employeeProfiles.id })
      .from(employeeProfiles)
      .where(and(
        eq(employeeProfiles.id, value.employeeId),
        eq(employeeProfiles.organisationId, organisationId),
      ))
      .for('update')
      .limit(1);
    if (!employee) return { type: 'employee-not-found' as const };

    const [earned] = await tx.select({ total: sum(employeeEarningLedger.amountInr) })
      .from(employeeEarningLedger)
      .where(and(
        eq(employeeEarningLedger.organisationId, organisationId),
        eq(employeeEarningLedger.employeeId, employee.id),
      ));
    const [paid] = await tx.select({ total: sum(employeePayments.amountInr) })
      .from(employeePayments)
      .where(and(
        eq(employeePayments.organisationId, organisationId),
        eq(employeePayments.employeeId, employee.id),
      ));
    const dueInr = Number(earned?.total ?? 0) - Number(paid?.total ?? 0);
    if (value.amountInr > dueInr) return { type: 'payment-exceeds-balance' as const };

    const [entry] = await tx.insert(employeePayments).values({
      organisationId,
      employeeId: employee.id,
      amountInr: value.amountInr,
      paymentDate: value.paymentDate,
      method: value.method,
      note: value.note?.trim() || null,
      idempotencyKey: value.idempotencyKey,
      createdByUserId: createdByUserId ?? null,
    }).onConflictDoNothing().returning({
      id: employeePayments.id,
      employeeId: employeePayments.employeeId,
      amountInr: employeePayments.amountInr,
      paymentDate: employeePayments.paymentDate,
      method: employeePayments.method,
    });
    if (!entry) {
      const [replayed] = await tx.select({
        id: employeePayments.id,
        employeeId: employeePayments.employeeId,
        amountInr: employeePayments.amountInr,
        paymentDate: employeePayments.paymentDate,
        method: employeePayments.method,
      }).from(employeePayments).where(and(
        eq(employeePayments.organisationId, organisationId),
        eq(employeePayments.idempotencyKey, value.idempotencyKey),
      )).limit(1);
      if (replayed
        && replayed.employeeId === value.employeeId
        && Number(replayed.amountInr) === value.amountInr
        && replayed.paymentDate === value.paymentDate
        && replayed.method === value.method) {
        return { type: 'already-recorded' as const, entry: serializePayment(replayed) };
      }
      return { type: 'idempotency-conflict' as const };
    }
    return { type: 'recorded' as const, entry: serializePayment(entry) };
  });
}
