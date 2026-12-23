import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { organisationMembers, organisations } from '../db/schema.js';

export async function findOwnerMembership(userId: string) {
  const memberships = await db.select({
    organisationId: organisationMembers.organisationId,
    role: organisationMembers.role,
    organisationName: organisations.name,
  })
    .from(organisationMembers)
    .innerJoin(organisations, eq(organisations.id, organisationMembers.organisationId))
    .where(and(eq(organisationMembers.userId, userId), eq(organisationMembers.status, 'ACTIVE')));
  return { hasMembership: memberships.length > 0, membership: memberships.find(row => row.role === 'OWNER') };
}

export async function ownerOrganisation(userId: string) {
  const [membership] = await db.select({ organisationId: organisationMembers.organisationId })
    .from(organisationMembers)
    .where(and(eq(organisationMembers.userId, userId), eq(organisationMembers.role, 'OWNER'), eq(organisationMembers.status, 'ACTIVE')))
    .limit(1);
  return membership?.organisationId ?? null;
}
