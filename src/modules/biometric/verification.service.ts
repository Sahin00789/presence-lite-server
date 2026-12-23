import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { employeeFaceProfiles } from '../../db/schema.js';

/**
 * SFace embeddings are L2-normalised, so cosine similarity is a dot product.
 * OpenCV's reference threshold for SFace is 0.363; we use a slightly stricter
 * value so a weak match is rejected rather than silently accepted.
 */
export const FACE_MATCH_THRESHOLD = 0.4;
export const FACE_EMBEDDING_DIMENSION = 128;

export type FaceMatchResult =
  | { status: 'NOT_ENROLLED' }
  | { status: 'MODEL_MISMATCH' }
  | { status: 'MATCHED'; profileId: string; score: number }
  | { status: 'REJECTED'; profileId: string; score: number };

function vectorLiteral(embedding: number[]) {
  return `[${embedding.join(',')}]`;
}

/** Compare a fresh embedding with the employee's active profile without returning the stored vector. */
export async function matchEmployeeFace(
  organisationId: string,
  employeeId: string,
  embedding: number[],
  modelVersion: string,
  embeddingVersion: string,
): Promise<FaceMatchResult> {
  if (embedding.length !== FACE_EMBEDDING_DIMENSION) return { status: 'NOT_ENROLLED' };

  const [profile] = await db.select({
    id: employeeFaceProfiles.id,
    modelVersion: employeeFaceProfiles.modelVersion,
    embeddingVersion: employeeFaceProfiles.embeddingVersion,
    similarity: sql<number>`(1 - (${employeeFaceProfiles.faceVector} <=> ${vectorLiteral(embedding)}::vector))::float8`,
  })
    .from(employeeFaceProfiles)
    .where(and(
      eq(employeeFaceProfiles.organisationId, organisationId),
      eq(employeeFaceProfiles.employeeId, employeeId),
      eq(employeeFaceProfiles.isActive, true),
      eq(employeeFaceProfiles.enrollmentStatus, 'ENROLLED'),
    ))
    .limit(1);

  if (!profile) return { status: 'NOT_ENROLLED' };
  if (profile.modelVersion !== modelVersion || profile.embeddingVersion !== embeddingVersion) {
    return { status: 'MODEL_MISMATCH' };
  }

  const score = Number(profile.similarity);
  if (!Number.isFinite(score)) return { status: 'MODEL_MISMATCH' };
  return score >= FACE_MATCH_THRESHOLD
    ? { status: 'MATCHED', profileId: profile.id, score }
    : { status: 'REJECTED', profileId: profile.id, score };
}
