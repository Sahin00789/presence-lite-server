import { createHash, randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import type { z } from 'zod';
import type { imageUploadKindSchema } from './schema.js';

export type ImageUploadKind = z.infer<typeof imageUploadKindSchema>;

type CloudinaryConfig = {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
};

export function getCloudinaryConfig(): CloudinaryConfig | null {
  const { CLOUDINARY_CLOUD_NAME: cloudName, CLOUDINARY_API_KEY: apiKey, CLOUDINARY_API_SECRET: apiSecret } = env;
  if (!cloudName || !apiKey || !apiSecret) return null;
  return { cloudName, apiKey, apiSecret };
}

export function imagePublicId(kind: ImageUploadKind, userId: string, organisationId?: string, imageId = randomUUID()) {
  const folder = env.CLOUDINARY_FOLDER;
  if (kind === 'profile-photo') return `${folder}/users/${userId}/${imageId}`;
  if (!organisationId) throw new Error('An organisation is required for organisation logos.');
  return `${folder}/organisations/${organisationId}/${imageId}`;
}

export function signCloudinaryParameters(parameters: Record<string, string>, apiSecret: string) {
  const canonical = Object.entries(parameters)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  return createHash('sha1').update(`${canonical}${apiSecret}`).digest('hex');
}

export function cloudinaryImageUrl(publicId: string | null, version: number | null, size: number) {
  const config = getCloudinaryConfig();
  if (!config || !publicId || !version) return null;
  const path = publicId.split('/').map(encodeURIComponent).join('/');
  return `https://res.cloudinary.com/${encodeURIComponent(config.cloudName)}/image/upload/c_fill,w_${size},h_${size},q_auto,f_auto/v${version}/${path}`;
}
