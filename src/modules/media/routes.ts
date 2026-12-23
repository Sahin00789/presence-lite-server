import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { organisationMembers, organisations, users } from '../../db/schema.js';
import { requireAuth } from '../auth/service.js';
import { findOwnerMembership } from '../../core/tenant.js';
import { publishOrganisationUpdate } from '../../core/realtime.js';
import { imageUploadMimeTypes } from './schema.js';
import { cloudinaryImageUrl, getCloudinaryConfig, imagePublicId, signCloudinaryParameters } from './service.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set<string>(imageUploadMimeTypes);
type ImageKind = 'organisation-logo' | 'profile-photo';

async function publishProfileImageChange(userId: string, clientId?: string | string[]) {
  const memberships = await db.select({ organisationId: organisationMembers.organisationId })
    .from(organisationMembers)
    .where(and(eq(organisationMembers.userId, userId), eq(organisationMembers.status, 'ACTIVE')));
  for (const membership of memberships) publishOrganisationUpdate(membership.organisationId, ['employees', 'attendance', 'leave'], clientId);
}

async function removeCloudinaryImage(request: FastifyRequest, publicId: string, config: NonNullable<ReturnType<typeof getCloudinaryConfig>>) {
  const parameters = {
    invalidate: 'true',
    public_id: publicId,
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const form = new FormData();
  form.append('api_key', config.apiKey);
  form.append('signature', signCloudinaryParameters(parameters, config.apiSecret));
  for (const [key, value] of Object.entries(parameters)) form.append(key, value);

  let response: Response;
  try {
    response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/destroy`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    request.log.error({ err: error, publicId }, 'Cloudinary image deletion request failed');
    return false;
  }

  const result = await response.json().catch(() => null) as { result?: string; error?: { message?: string } } | null;
  if (!response.ok || (result?.result !== 'ok' && result?.result !== 'not found')) {
    request.log.warn({ status: response.status, publicId, message: result?.error?.message }, 'Cloudinary could not delete an image');
    return false;
  }
  return true;
}

async function uploadImage(request: FastifyRequest, reply: FastifyReply, kind: ImageKind) {
  const config = getCloudinaryConfig();
  if (!config) return reply.code(503).send({ error: 'IMAGE_UPLOAD_NOT_CONFIGURED', message: 'Image uploads are not configured. Contact your administrator.' });

  let organisationId: string | null = null;
  if (kind === 'organisation-logo') {
    const { membership } = await findOwnerMembership(request.authUserId!);
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required to change the organisation logo.' });
    organisationId = membership.organisationId;
  }

  const publicId = imagePublicId(kind, request.authUserId!, organisationId ?? undefined, randomUUID());
  const file = await request.file({ limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 0 } });
  if (!file) return reply.code(400).send({ error: 'INVALID_IMAGE', message: 'Choose an image to upload.' });
  if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
    file.file.resume();
    return reply.code(415).send({ error: 'UNSUPPORTED_IMAGE_TYPE', message: 'Choose a JPG, PNG, or WebP image.' });
  }

  let buffer: Buffer;
  try {
    buffer = await file.toBuffer();
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'FST_REQ_FILE_TOO_LARGE') {
      return reply.code(413).send({ error: 'IMAGE_TOO_LARGE', message: 'Images must be 5 MB or smaller.' });
    }
    throw error;
  }
  if (file.file.truncated || buffer.length > MAX_IMAGE_BYTES) {
    return reply.code(413).send({ error: 'IMAGE_TOO_LARGE', message: 'Images must be 5 MB or smaller.' });
  }

  const parameters = {
    invalidate: 'true',
    overwrite: 'true',
    public_id: publicId,
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const imageBytes = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(imageBytes).set(buffer);
  const form = new FormData();
  form.append('file', new Blob([imageBytes], { type: file.mimetype }), 'image');
  form.append('api_key', config.apiKey);
  form.append('signature', signCloudinaryParameters(parameters, config.apiSecret));
  for (const [key, value] of Object.entries(parameters)) form.append(key, value);

  let cloudinaryResponse: Response;
  try {
    cloudinaryResponse = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    request.log.error({ err: error }, 'Cloudinary image upload request failed');
    return reply.code(502).send({ error: 'IMAGE_UPLOAD_FAILED', message: 'The image service could not be reached. Please try again.' });
  }

  const uploaded = await cloudinaryResponse.json().catch(() => null) as {
    public_id?: string;
    version?: number;
    error?: { message?: string };
  } | null;
  if (!cloudinaryResponse.ok) {
    request.log.warn({ status: cloudinaryResponse.status, message: uploaded?.error?.message }, 'Cloudinary rejected an image upload');
    return reply.code(502).send({ error: 'IMAGE_UPLOAD_FAILED', message: 'Cloudinary could not store this image.' });
  }
  if (uploaded?.public_id !== publicId || !Number.isInteger(uploaded.version) || !uploaded.version) {
    request.log.error({ publicId: uploaded?.public_id, version: uploaded?.version }, 'Cloudinary returned an invalid image response');
    return reply.code(502).send({ error: 'INVALID_IMAGE_RESPONSE', message: 'The image service returned an invalid response.' });
  }

  const imageVersion = uploaded.version;
  const imageUrl = cloudinaryImageUrl(publicId, imageVersion, kind === 'profile-photo' ? 128 : 192);
  if (!imageUrl) return reply.code(503).send({ error: 'IMAGE_DELIVERY_NOT_CONFIGURED', message: 'Image delivery is not configured.' });

  let previousPublicId: string | null;
  if (kind === 'organisation-logo' && organisationId) {
    const { membership } = await findOwnerMembership(request.authUserId!);
    if (!membership || membership.organisationId !== organisationId) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required to change the organisation logo.' });
    const stored = await db.transaction(async tx => {
      const [current] = await tx.select({ logoPublicId: organisations.logoPublicId })
        .from(organisations)
        .where(and(eq(organisations.id, organisationId), eq(organisations.ownerUserId, request.authUserId!)))
        .for('update')
        .limit(1);
      if (!current) return null;
      await tx.update(organisations)
        .set({ logoUrl: imageUrl, logoPublicId: publicId, logoVersion: imageVersion, updatedAt: new Date() })
        .where(eq(organisations.id, organisationId));
      return { previousPublicId: current.logoPublicId };
    });
    if (!stored) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Organisation was not found.' });
    previousPublicId = stored.previousPublicId;
    publishOrganisationUpdate(organisationId, ['branding'], request.headers['x-presence-client-id']);
  } else {
    const stored = await db.transaction(async tx => {
      const [current] = await tx.select({ profileImagePublicId: users.profileImagePublicId })
        .from(users)
        .where(eq(users.id, request.authUserId!))
        .for('update')
        .limit(1);
      if (!current) return null;
      await tx.update(users)
        .set({ photoUrl: imageUrl, profileImagePublicId: publicId, profileImageVersion: imageVersion, updatedAt: new Date() })
        .where(eq(users.id, request.authUserId!));
      return { previousPublicId: current.profileImagePublicId };
    });
    if (!stored) return reply.code(404).send({ error: 'NOT_FOUND', message: 'User profile was not found.' });
    previousPublicId = stored.previousPublicId;
    await publishProfileImageChange(request.authUserId!, request.headers['x-presence-client-id']);
  }

  let cleanupPending = false;
  if (previousPublicId && previousPublicId !== publicId) {
    cleanupPending = !(await removeCloudinaryImage(request, previousPublicId, config));
  }
  return { imageUrl, cleanupPending };
}

async function deleteImage(request: FastifyRequest, reply: FastifyReply, kind: ImageKind) {
  const config = getCloudinaryConfig();
  if (!config) return reply.code(503).send({ error: 'IMAGE_UPLOAD_NOT_CONFIGURED', message: 'Image uploads are not configured. Contact your administrator.' });

  if (kind === 'organisation-logo') {
    const { membership } = await findOwnerMembership(request.authUserId!);
    if (!membership) return reply.code(403).send({ error: 'FORBIDDEN', message: 'Owner access is required to change the organisation logo.' });
    const [organisation] = await db.select({ logoPublicId: organisations.logoPublicId })
      .from(organisations).where(eq(organisations.id, membership.organisationId)).limit(1);
    if (!organisation) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Organisation was not found.' });
    if (organisation.logoPublicId && !(await removeCloudinaryImage(request, organisation.logoPublicId, config))) {
      return reply.code(502).send({ error: 'IMAGE_DELETE_FAILED', message: 'The image service could not remove this logo. Please try again.' });
    }
    await db.update(organisations).set({ logoUrl: null, logoPublicId: null, logoVersion: null, updatedAt: new Date() })
      .where(eq(organisations.id, membership.organisationId));
    publishOrganisationUpdate(membership.organisationId, ['branding'], request.headers['x-presence-client-id']);
    return { imageUrl: null };
  }

  const [user] = await db.select({ profileImagePublicId: users.profileImagePublicId })
    .from(users).where(eq(users.id, request.authUserId!)).limit(1);
  if (!user) return reply.code(404).send({ error: 'NOT_FOUND', message: 'User profile was not found.' });
  if (user.profileImagePublicId && !(await removeCloudinaryImage(request, user.profileImagePublicId, config))) {
    return reply.code(502).send({ error: 'IMAGE_DELETE_FAILED', message: 'The image service could not remove this photo. Please try again.' });
  }
  await db.update(users).set({ photoUrl: null, profileImagePublicId: null, profileImageVersion: null, updatedAt: new Date() })
    .where(eq(users.id, request.authUserId!));
  await publishProfileImageChange(request.authUserId!, request.headers['x-presence-client-id']);
  return { imageUrl: null };
}

export async function registerMediaRoutes(app: FastifyInstance) {
  app.post('/media/organisation-logo', {
    preHandler: requireAuth,
    bodyLimit: MAX_IMAGE_BYTES + 1024 * 1024,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (request, reply) => uploadImage(request, reply, 'organisation-logo'));

  app.post('/media/profile-photo', {
    preHandler: requireAuth,
    bodyLimit: MAX_IMAGE_BYTES + 1024 * 1024,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (request, reply) => uploadImage(request, reply, 'profile-photo'));

  app.delete('/media/organisation-logo', { preHandler: requireAuth }, async (request, reply) => deleteImage(request, reply, 'organisation-logo'));
  app.delete('/media/profile-photo', { preHandler: requireAuth }, async (request, reply) => deleteImage(request, reply, 'profile-photo'));
}
