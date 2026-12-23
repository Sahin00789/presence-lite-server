import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)));
const gender = z.enum(['FEMALE', 'MALE', 'NON_BINARY', 'OTHER', 'PREFER_NOT_TO_SAY']).nullable().optional();

export const employeeIdParamsSchema = z.object({ id: z.string().uuid() });
export const createEmployeeSchema = z.object({
  employeeCode: z.string().trim().min(1).max(40),
  fullName: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(320),
  phone: z.string().trim().max(32).optional(),
  address: z.string().trim().max(500).optional(),
  gender,
  designation: z.string().trim().max(100).optional(),
  joiningDate: isoDate.optional(),
  holidayPay: z.number().int().min(0).optional(),
  offDayPay: z.number().int().min(0).optional(),
});
export const updateEmployeeSchema = createEmployeeSchema.pick({
  employeeCode: true,
  fullName: true,
  email: true,
  phone: true,
  address: true,
  gender: true,
  designation: true,
  joiningDate: true,
}).partial();
export const employeeStatusSchema = z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) });
export const employeeDashboardQuerySchema = z.object({ organisationId: z.string().uuid().optional() });
export const employeeSalaryQuerySchema = z.object({
  organisationId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
});
export const employeeAttendanceQuerySchema = z.object({
  organisationId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
});
export const employeeSelfProfileSchema = z.object({
  organisationId: z.string().uuid(),
  phone: z.string().trim().max(32).optional(),
  address: z.string().trim().max(500).optional(),
  gender,
}).refine(value => value.phone !== undefined || value.address !== undefined || value.gender !== undefined);
