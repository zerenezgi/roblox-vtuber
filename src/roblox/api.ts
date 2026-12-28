import type {
  Avatar3DManifest,
  Avatar3DResponse,
  AvatarFetchPayload,
  AvatarMeta,
  RobloxUser,
} from './types';

const PROXY_BASE = '/api/roblox';
const MAX_POLL_ATTEMPTS = 10;
const POLL_DELAY_MS = 600;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function sanitizeErrorMessage(message: string, status: number): string {
  const trimmed = message.trim();
  if (/^<\?xml/i.test(trimmed) || /<Error[\s>]/i.test(trimmed)) {
    return `Roblox CDN blocked or expired this avatar's 3D files (${status}).`;
  }
  return trimmed;
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = (await response.json()) as {
      error?: string;
      errors?: Array<{ message?: string }>;
    };
    if (data.error) return sanitizeErrorMessage(data.error, response.status);
    const robloxMessage = data.errors?.[0]?.message;
    if (robloxMessage) {
      return sanitizeErrorMessage(
        `${fallback} (${response.status}): ${robloxMessage}`,
        response.status
      );
    }
  } catch {
    // Ignore JSON parse errors and fall back to status text
  }
  return `${fallback} (${response.status})`;
}

async function resolveUser(username: string): Promise<RobloxUser> {
  const res = await fetch(`${PROXY_BASE}/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  });

  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Failed to resolve username'));
  }

  return (await res.json()) as RobloxUser;
}

async function pollAvatar3D(
  userId: number,
  onStatus?: (msg: string) => void
): Promise<Avatar3DResponse> {
  let tempUnavailableRetries = 0;

  for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
    const res = await fetch(`${PROXY_BASE}/avatar-3d?userId=${userId}`);
    if (!res.ok) {
      throw new Error(await readErrorMessage(res, 'Failed to fetch 3D avatar status'));
    }

    const data = (await res.json()) as Avatar3DResponse;
    if (data.state === 'Completed' && data.imageUrl) {
      return data;
    }

    if (data.state === 'Pending') {
      onStatus?.(`Roblox is generating 3D render (${attempt}/${MAX_POLL_ATTEMPTS})...`);
      await sleep(POLL_DELAY_MS);
      continue;
    }

    if (data.state === 'TemporarilyUnavailable' && tempUnavailableRetries < 3) {
      tempUnavailableRetries++;
      onStatus?.(`Roblox 3D render temporarily unavailable, retrying (${tempUnavailableRetries}/3)...`);
      await sleep(POLL_DELAY_MS);
      continue;
    }

    throw new Error(`3D avatar is unavailable (state: ${data.state}).`);
  }

  throw new Error('Timed out waiting for Roblox 3D avatar render.');
}

async function fetchAvatarMeta(userId: number): Promise<AvatarMeta | null> {
  try {
    const res = await fetch(`${PROXY_BASE}/avatar-meta?userId=${userId}`);
    if (!res.ok) return null;
    return (await res.json()) as AvatarMeta;
  } catch {
    return null;
  }
}

export async function fetchRobloxAvatar3D(
  rawUsername: string,
  onStatus?: (msg: string) => void
): Promise<AvatarFetchPayload> {
  const username = rawUsername.trim().replace(/^@/, '');
  if (!username) {
    throw new Error('Please enter a Roblox username.');
  }

  onStatus?.(`Looking up @${username}...`);
  const user = await resolveUser(username);

  onStatus?.('Requesting 3D avatar manifest...');
  const thumbnail = await pollAvatar3D(user.id, onStatus);
  if (!thumbnail.imageUrl) {
    throw new Error('Roblox returned an empty manifest URL.');
  }

  onStatus?.('Fetching manifest and avatar metadata...');
  const [manifestRes, meta] = await Promise.all([
    fetch(`${PROXY_BASE}/manifest?url=${encodeURIComponent(thumbnail.imageUrl)}`),
    fetchAvatarMeta(user.id),
  ]);

  if (!manifestRes.ok) {
    console.warn(
      `[roblox-api] [manifest] failed for @${user.name} (${manifestRes.status}): ${thumbnail.imageUrl}`
    );
    throw new Error(await readErrorMessage(manifestRes, 'Failed to load 3D manifest'));
  }

  const manifest = (await manifestRes.json()) as Avatar3DManifest;

  onStatus?.('Downloading OBJ and MTL files...');
  const [objRes, mtlRes] = await Promise.all([
    fetch(`${PROXY_BASE}/hash/${encodeURIComponent(manifest.obj)}?step=obj`),
    fetch(`${PROXY_BASE}/hash/${encodeURIComponent(manifest.mtl)}?step=mtl`),
  ]);

  if (!objRes.ok) {
    console.warn(
      `[roblox-api] [obj] failed for @${user.name} (${objRes.status}): ${manifest.obj}`
    );
    throw new Error(await readErrorMessage(objRes, 'Failed to download avatar OBJ'));
  }
  if (!mtlRes.ok) {
    console.warn(
      `[roblox-api] [mtl] failed for @${user.name} (${mtlRes.status}): ${manifest.mtl}`
    );
    throw new Error(await readErrorMessage(mtlRes, 'Failed to download avatar MTL'));
  }

  const [objText, mtlText] = await Promise.all([objRes.text(), mtlRes.text()]);

  return { user, meta, manifest, objText, mtlText };
}
