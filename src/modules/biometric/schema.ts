import { z } from 'zod';

export const biometricAssetManifestSchema = z.object({
  version: z.string().min(1),
  status: z.enum(['ready', 'unconfigured', 'disabled']),
  assets: z.array(z.object({
    id: z.string().min(1),
    version: z.string().min(1),
    url: z.string().url().refine(value => {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname === 'huggingface.co' && /^\/[^/]+\/presence-assets\/resolve\/[a-f\d]{40}\//i.test(url.pathname);
    }, 'Asset URLs must use a pinned Hugging Face repository commit.'),
    sha256: z.string().regex(/^[a-f\d]{64}$/i),
    fileSize: z.number().int().positive(),
    required: z.boolean(),
    dependencies: z.array(z.string()),
  })),
}).superRefine((manifest, context) => {
  if (manifest.status === 'ready' && (!manifest.assets.length || !manifest.assets.some(asset => asset.required))) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'A ready asset manifest must contain required assets.' });
  }
});
