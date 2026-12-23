import { z } from 'zod';

export const imageUploadKindSchema = z.enum(['organisation-logo', 'profile-photo']);
export const imageUploadMimeTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;
