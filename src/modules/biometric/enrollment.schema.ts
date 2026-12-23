import { z } from 'zod';
import { blinkLivenessSchema } from './liveness.schema.js';

export const faceEmbeddingSchema = z.array(z.number().finite().min(-1).max(1)).length(128, 'A face embedding must contain 128 values.');
export const enrollFaceSchema = z.object({
  embedding: faceEmbeddingSchema,
  modelVersion: z.string().trim().min(1).max(120),
  embeddingVersion: z.string().trim().min(1).max(80),
  consentVersion: z.string().trim().min(1).max(40).optional(),
  liveness: blinkLivenessSchema,
});
