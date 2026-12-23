import { readFile } from 'node:fs/promises';
import { biometricAssetManifestSchema } from './schema.js';

const manifestUrl = new URL('../../../assets/manifest.json', import.meta.url);

export async function readManifest() {
  const parsed = JSON.parse(await readFile(manifestUrl, 'utf8')) as unknown;
  return biometricAssetManifestSchema.parse(parsed);
}
