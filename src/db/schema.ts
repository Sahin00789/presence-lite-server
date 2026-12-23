import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

// pgvector values are handled as number[] in application code and serialized as
// PostgreSQL's textual vector literal by the postgres.js driver.
export const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (value) => `[${value.join(",")}]`,
  fromDriver: (value) => value.slice(1, -1).split(",").map(Number),
});

export const roleEnum = pgEnum("membership_role", ["OWNER", "EMPLOYEE"]);
export const recordStatus = pgEnum("record_status", ["ACTIVE", "INACTIVE"]);
export const attendanceStatus = pgEnum("attendance_status", [
  "PRESENT",
  "HALF_SHIFT",
  "ABSENT",
  "LEAVE",
  "HOLIDAY",
  "OFF_DAY",
  "PENDING",
]);
export const ledgerEntryType = pgEnum("ledger_entry_type", [
  "CREDIT",
  "REVERSAL",
  "ADJUSTMENT",
]);

export const verificationType = pgEnum("attendance_verification_type", ["ARRIVAL", "DEPARTURE"]);
export const faceEnrollmentStatus = pgEnum("face_enrollment_status", ["NOT_ENROLLED", "PENDING", "ENROLLED", "RE_ENROLLMENT_REQUIRED", "DISABLED"]);
export const employeeDayType = pgEnum("employee_day_type", ["HOLIDAY", "OFF_DAY", "LEAVE"]);
export const overtimeAssignmentStatus = pgEnum("overtime_assignment_status", ["SCHEDULED", "IN_PROGRESS", "COMPLETED", "CANCELLED"]);
export const leaveStatus = pgEnum("leave_status", ["PENDING", "APPROVED", "REJECTED", "CANCELLED"]);

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 160 }),
  email: varchar("email", { length: 320 }).notNull().unique(),
  photoUrl: text("photo_url"),
  profileImagePublicId: text("profile_image_public_id"),
  profileImageVersion: integer("profile_image_version"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
export const authSessions = pgTable(
  "auth_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    refreshTokenHash: varchar("refresh_token_hash", { length: 128 }).notNull(),
    userAgent: text("user_agent"),
    ipAddress: varchar("ip_address", { length: 64 }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("auth_session_refresh_hash_uq").on(t.refreshTokenHash),
    index("auth_session_user_idx").on(t.userId),
  ],
);
export const userIdentities = pgTable(
  "user_identities",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: varchar("provider", { length: 30 }).notNull(),
    providerSubject: varchar("provider_subject", { length: 255 }).notNull(),
    providerEmail: varchar("provider_email", { length: 320 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("user_identity_provider_subject_uq").on(
      t.provider,
      t.providerSubject
    ),
    index("user_identity_user_idx").on(t.userId),
  ]
);
export const otpChallenges = pgTable(
  "otp_challenges",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: varchar("email", { length: 320 }).notNull(),
    otpHash: text("otp_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("otp_challenge_email_idx").on(t.email)]
);
export const organisations = pgTable("organisations", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 180 }).notNull(),
  logoUrl: text("logo_url"),
  logoPublicId: text("logo_public_id"),
  logoVersion: integer("logo_version"),
  ownerUserId: uuid("owner_user_id")
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
}, (t) => [uniqueIndex("organisation_owner_uq").on(t.ownerUserId)]);
export const organisationMembers = pgTable(
  "organisation_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: roleEnum("role").notNull(),
    status: recordStatus("status").default("ACTIVE").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("organisation_member_uq").on(t.organisationId, t.userId),
    index("organisation_member_user_idx").on(t.userId),
  ]
);
export const premises = pgTable(
  "premises",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 160 }).notNull(),
    address: text("address").notNull(),
    latitude: numeric("latitude", { precision: 10, scale: 7 }).notNull(),
    longitude: numeric("longitude", { precision: 10, scale: 7 }).notNull(),
    allowedRadiusMeters: integer("allowed_radius_meters")
      .default(100)
      .notNull(),
    timezone: varchar("timezone", { length: 64 })
      .default("Asia/Kolkata")
      .notNull(),
    status: recordStatus("status").default("ACTIVE").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("premises_org_uq").on(t.organisationId),
    check("premises_radius_positive", sql`${t.allowedRadiusMeters} > 0`),
  ]
);
export const employeeProfiles = pgTable(
  "employee_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    employeeCode: varchar("employee_code", { length: 40 }).notNull(),
    fullName: varchar("full_name", { length: 160 }).notNull(),
    email: varchar("email", { length: 320 }).notNull(),
    phone: varchar("phone", { length: 32 }),
    address: text("address"),
    gender: varchar("gender", { length: 24 }),
    designation: varchar("designation", { length: 100 }),
    joiningDate: date("joining_date"),
    holidayPay: integer("holiday_pay").default(0).notNull(),
    offDayPay: integer("off_day_pay").default(0).notNull(),
    status: recordStatus("status").default("ACTIVE").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("employee_org_code_uq").on(t.organisationId, t.employeeCode),
    uniqueIndex("employee_org_email_uq").on(t.organisationId, t.email),
    index("employee_org_status_idx").on(t.organisationId, t.status),
  ]
);
export const employeeGeneralPaymentRules = pgTable(
  "employee_general_payment_rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id").notNull().references(() => employeeProfiles.id, { onDelete: "cascade" }),
    effectiveFrom: date("effective_from").notNull(),
    holidayPay: integer("holiday_pay").notNull(),
    offDayPay: integer("off_day_pay").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("employee_general_payment_rule_effective_uq").on(t.employeeId, t.effectiveFrom),
    index("employee_general_payment_rule_lookup_idx").on(t.organisationId, t.employeeId, t.effectiveFrom),
    check("employee_general_payment_rule_nonnegative", sql`${t.holidayPay} >= 0 AND ${t.offDayPay} >= 0`),
  ],
);
export const employeeFaceProfiles = pgTable(
  "employee_face_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employeeProfiles.id, { onDelete: "cascade" }),
    faceVector: vector("face_vector").notNull(),
    modelVersion: varchar("model_version", { length: 120 }).notNull(),
    embeddingVersion: varchar("embedding_version", { length: 80 }).notNull(),
    enrollmentStatus: faceEnrollmentStatus("enrollment_status").default("ENROLLED").notNull(),
    enrolledByUserId: uuid("enrolled_by").references(() => users.id, { onDelete: "set null" }),
    enrolledAt: timestamp("enrolled_at", { withTimezone: true }).notNull(),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    isActive: boolean("is_active").default(true).notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("employee_face_profile_org_employee_idx").on(t.organisationId, t.employeeId, t.isActive),
    uniqueIndex("employee_face_profile_one_active_uq").on(t.employeeId).where(sql`${t.isActive} = true`),
    check("employee_face_profile_dimension_check", sql`vector_dims(${t.faceVector}) BETWEEN 1 AND 2000`),
  ],
);
export const biometricVerificationChallenges = pgTable(
  "biometric_verification_challenges",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id").notNull().references(() => employeeProfiles.id, { onDelete: "cascade" }),
    shiftAssignmentId: uuid("shift_assignment_id").notNull().references(() => assignShifts.id, { onDelete: "cascade" }),
    verificationType: verificationType("verification_type").notNull(),
    nonceHash: varchar("nonce_hash", { length: 128 }).notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("biometric_challenge_employee_expiry_idx").on(t.organisationId, t.employeeId, t.expiresAt)],
);
export const premisesShifts = pgTable(
  "premises_shifts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    premisesId: uuid("premises_id")
      .notNull()
      .references(() => premises.id, { onDelete: "cascade" }),
    shiftName: varchar("shift_name", { length: 100 }).notNull(),
    dayName: varchar("day_name", { length: 9 }).notNull(),
    startTime: time("start_time").notNull(),
    endTime: time("end_time").notNull(),
    fullShiftThresholdMinutes: integer("full_shift_threshold_minutes").notNull(),
    halfShiftThresholdMinutes: integer("half_shift_threshold_minutes").notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("premises_shifts_scope_idx").on(
      t.organisationId,
      t.premisesId,
      t.dayName,
      t.isActive
    ),
    check(
      "premises_shift_thresholds_nonnegative",
      sql`${t.fullShiftThresholdMinutes} >= 0 AND ${t.halfShiftThresholdMinutes} >= 0`
    ),
  ]
);
export const employeeShiftSchedules = pgTable(
  "employee_shift_schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employeeProfiles.id, { onDelete: "cascade" }),
    premisesShiftId: uuid("premises_shift_id")
      .notNull()
      .references(() => premisesShifts.id, { onDelete: "cascade" }),
    presentPay: integer("present_pay").notNull(),
    halfShiftPay: integer("half_shift_pay").notNull(),
    absentPay: integer("absent_pay").notNull(),
    leavePay: integer("leave_pay").notNull(),
    effectiveFrom: date("effective_from").notNull(),
    status: recordStatus("status").default("ACTIVE").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("employee_shift_schedule_uq").on(
      t.organisationId,
      t.employeeId,
      t.premisesShiftId
    ),
    index("employee_shift_schedule_employee_idx").on(
      t.organisationId,
      t.employeeId,
      t.status
    ),
    check(
      "employee_shift_schedule_pay_nonnegative",
      sql`${t.presentPay} >= 0 AND ${t.halfShiftPay} >= 0 AND ${t.absentPay} >= 0 AND ${t.leavePay} >= 0`
    ),
  ]
);
export const holidays = pgTable(
  "holidays",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
    holidayDate: date("holiday_date").notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("holiday_organisation_date_uq").on(t.organisationId, t.holidayDate),
    index("holiday_organisation_date_idx").on(t.organisationId, t.holidayDate),
  ],
);
export const assignShifts = pgTable(
  "assign_shifts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employeeProfiles.id),
    premisesShiftId: uuid("premises_shift_id")
      .notNull()
      .references(() => premisesShifts.id),
    employeeShiftScheduleId: uuid("employee_shift_schedule_id").references(
      () => employeeShiftSchedules.id,
      { onDelete: "set null" }
    ),
    workDate: date("work_date").notNull(),
    scheduledStart: timestamp("scheduled_start", {
      withTimezone: true,
    }).notNull(),
    scheduledEnd: timestamp("scheduled_end", { withTimezone: true }).notNull(),
    presentPay: integer("present_pay").notNull(),
    halfShiftPay: integer("half_shift_pay").notNull(),
    absentPay: integer("absent_pay").notNull(),
    leavePay: integer("leave_pay").notNull(),
    status: recordStatus("status").default("ACTIVE").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("assign_shifts_org_date_idx").on(t.organisationId, t.workDate),
    index("assign_shifts_employee_date_idx").on(t.employeeId, t.workDate),
    check(
      "assign_shift_pay_nonnegative",
      sql`${t.presentPay} >= 0 AND ${t.halfShiftPay} >= 0 AND ${t.absentPay} >= 0 AND ${t.leavePay} >= 0`
    ),
    check(
      "assign_shift_interval_positive",
      sql`${t.scheduledEnd} > ${t.scheduledStart}`
    ),
  ]
);
export const overtimeAssignments = pgTable(
  "overtime_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id").notNull().references(() => employeeProfiles.id),
    workDate: date("work_date").notNull(),
    scheduledStart: timestamp("scheduled_start", { withTimezone: true }).notNull(),
    scheduledEnd: timestamp("scheduled_end", { withTimezone: true }).notNull(),
    actualStart: timestamp("actual_start", { withTimezone: true }),
    actualEnd: timestamp("actual_end", { withTimezone: true }),
    overtimePay: integer("overtime_pay").notNull(),
    status: overtimeAssignmentStatus("status").default("SCHEDULED").notNull(),
    notes: varchar("notes", { length: 500 }),
    cancellationReason: varchar("cancellation_reason", { length: 240 }),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    completedByUserId: uuid("completed_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("overtime_assignment_organisation_date_idx").on(t.organisationId, t.workDate),
    index("overtime_assignment_employee_date_idx").on(t.employeeId, t.workDate),
    check("overtime_assignment_pay_nonnegative", sql`${t.overtimePay} >= 0`),
    check("overtime_assignment_interval_positive", sql`${t.scheduledEnd} > ${t.scheduledStart}`),
    check("overtime_actual_interval_positive", sql`${t.actualStart} IS NULL OR ${t.actualEnd} IS NULL OR ${t.actualEnd} > ${t.actualStart}`),
  ],
);
export const employeeDayRecords = pgTable(
  "employee_day_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id").notNull().references(() => employeeProfiles.id),
    recordDate: date("record_date").notNull(),
    dayType: employeeDayType("day_type").notNull(),
    reason: varchar("reason", { length: 32 }),
    shiftAssignmentId: uuid("shift_assignment_id").references(
      () => assignShifts.id
    ),
    holidayId: uuid("holiday_id").references(() => holidays.id, { onDelete: "set null" }),
    paymentRuleId: uuid("payment_rule_id").references(() => employeeGeneralPaymentRules.id),
    amountInr: integer("amount_inr").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // Holiday/off-day pay is one record per employee per date.
    uniqueIndex("employee_day_record_full_day_uq")
      .on(t.organisationId, t.employeeId, t.recordDate)
      .where(sql`${t.shiftAssignmentId} IS NULL`),
    // Leave/absent pay follows the shift assignment, so one day may hold many.
    uniqueIndex("employee_day_record_shift_uq")
      .on(t.organisationId, t.employeeId, t.recordDate, t.shiftAssignmentId)
      .where(sql`${t.shiftAssignmentId} IS NOT NULL`),
    index("employee_day_record_organisation_date_idx").on(t.organisationId, t.recordDate),
    index("employee_day_record_shift_idx").on(t.shiftAssignmentId),
    check("employee_day_record_amount_nonnegative", sql`${t.amountInr} >= 0`),
  ],
);
export const employeeAttendance = pgTable(
  "employee_attendance",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    shiftAssignmentId: uuid("shift_assignment_id")
      .notNull()
      .references(() => assignShifts.id),
    status: attendanceStatus("status").default("PENDING").notNull(),
    clockInAt: timestamp("clock_in_at", { withTimezone: true }),
    clockOutAt: timestamp("clock_out_at", { withTimezone: true }),
    scheduledEndAt: timestamp("scheduled_end_at", { withTimezone: true }),
    departureLocationStatus: varchar("departure_location_status", { length: 24 }),
    reviewStatus: varchar("review_status", { length: 24 }).default("NOT_STARTED").notNull(),
    arrivalLatitude: numeric("arrival_latitude", { precision: 10, scale: 7 }),
    arrivalLongitude: numeric("arrival_longitude", { precision: 10, scale: 7 }),
    arrivalAccuracyMeters: integer("arrival_accuracy_meters"),
    arrivalDistanceMeters: integer("arrival_distance_meters"),
    departureLatitude: numeric("departure_latitude", { precision: 10, scale: 7 }),
    departureLongitude: numeric("departure_longitude", { precision: 10, scale: 7 }),
    departureAccuracyMeters: integer("departure_accuracy_meters"),
    departureDistanceMeters: integer("departure_distance_meters"),
    workedMinutes: integer("worked_minutes"),
    lateMinutes: integer("late_minutes"),
    earlyDepartureMinutes: integer("early_departure_minutes"),
    earningAmountInr: integer("earning_amount_inr"),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("attendance_assignment_uq").on(t.shiftAssignmentId),
    index("attendance_org_status_idx").on(t.organisationId, t.status),
  ]
);
export const leaveRequests = pgTable(
  "leave_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    premisesId: uuid("premises_id")
      .notNull()
      .references(() => premises.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employeeProfiles.id, { onDelete: "cascade" }),
    shiftAssignmentId: uuid("shift_assignment_id")
      .notNull()
      .references(() => assignShifts.id),
    workDate: date("work_date").notNull(),
    status: leaveStatus("status").default("PENDING").notNull(),
    reason: varchar("reason", { length: 1000 }).notNull(),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => users.id),
    reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewRemarks: varchar("review_remarks", { length: 1000 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("leave_request_active_assignment_workdate_uq")
      .on(t.shiftAssignmentId, t.workDate)
      .where(sql`${t.status} IN ('PENDING', 'APPROVED')`),
    index("leave_request_org_premises_idx").on(t.organisationId, t.premisesId),
    index("leave_request_employee_workdate_idx").on(t.employeeId, t.workDate),
    index("leave_request_org_status_idx").on(t.organisationId, t.status),
  ],
);
export const employeeEarningLedger = pgTable(
  "employee_earning_ledger",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employeeProfiles.id),
    entryType: ledgerEntryType("entry_type").notNull(),
    amountInr: integer("amount_inr").notNull(),
    earningDate: date("earning_date").notNull(),
    sourceType: varchar("source_type", { length: 40 }).notNull(),
    sourceId: uuid("source_id").notNull(),
    reversalOfId: uuid("reversal_of_id"),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    description: text("description"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("earning_idempotency_uq").on(
      t.organisationId,
      t.idempotencyKey
    ),
    index("earning_employee_created_idx").on(
      t.organisationId,
      t.employeeId,
      t.createdAt
    ),
  ]
);

// Salary payouts are deliberately separate from earnings. The ledger records
// what an employee earned; this table records what the owner paid out.
export const employeePayments = pgTable(
  "employee_payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employeeProfiles.id),
    amountInr: integer("amount_inr").notNull(),
    paymentDate: date("payment_date").notNull(),
    method: varchar("method", { length: 24 }).notNull(),
    note: text("note"),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("payment_idempotency_uq").on(
      t.organisationId,
      t.idempotencyKey
    ),
    index("payment_employee_date_idx").on(
      t.organisationId,
      t.employeeId,
      t.paymentDate
    ),
    check("payment_amount_positive", sql`${t.amountInr} > 0`),
    check(
      "payment_method_allowed",
      sql`${t.method} IN ('CASH', 'BANK_TRANSFER', 'UPI', 'OTHER')`
    ),
  ]
);
