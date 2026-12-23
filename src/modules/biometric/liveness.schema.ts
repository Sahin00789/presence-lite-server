import { z } from 'zod';

/**
 * Client-side blink liveness attestation. The browser samples the live camera
 * video and only submits this after its blink detector passes. The server
 * requires the attestation and records it on attendance verification events,
 * but does not independently inspect the video stream.
 */
export const blinkLivenessSchema = z.object({
  blinkDetected: z.boolean(),
  method: z.literal('BLINK_v1'),
});

export type BlinkLivenessAttestation = z.infer<typeof blinkLivenessSchema>;
