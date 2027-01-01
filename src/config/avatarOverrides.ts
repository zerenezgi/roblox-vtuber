import type * as THREE from 'three';
import type { AvatarRig } from '../roblox/rig';

export interface AvatarOverrideContext {
  userId: number;
  username: string;
  meshes: THREE.Mesh[];
  rig: AvatarRig;
  totalHeight: number;
}

export type AvatarOverrideHandler = (ctx: AvatarOverrideContext) => void;

/**
 * Registry of optional per-user avatar overrides keyed by Roblox userId.
 *
 * Note: Plax_PlayZ2 (5576513411) YouTube Valkyrie is now fixed universally via
 * closed inverted-hull outline detection (THREE.FrontSide culling) in avatarLoader.ts,
 * which restores the original white helmet, red YouTube plaque, 3D white play button,
 * and cartoon outlines natively without overriding its texture or geometry.
 *
 * Add entries here only when a specific avatar requires a custom one-off fix.
 */
export const CUSTOM_AVATAR_OVERRIDES: Record<number, AvatarOverrideHandler> = {};

export function applyAvatarOverrides(ctx: AvatarOverrideContext): void {
  const handler = CUSTOM_AVATAR_OVERRIDES[ctx.userId];
  if (!handler) return;
  try {
    handler(ctx);
  } catch (err) {
    console.warn(`[avatar-overrides] Failed override for ${ctx.username} (${ctx.userId}):`, err);
  }
}
