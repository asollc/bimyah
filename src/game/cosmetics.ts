/**
 * Client-side helpers for reading the player's "active card slots" — the
 * 6 card backs the player has equipped on the Cards tab of their profile.
 * Slots are persisted in localStorage by `CardsTab` under the key
 * `bimyah:activeCardSlots:${userId}` as a length-6 array of card IDs.
 * A sibling key `bimyah:cardImagesById:${userId}` holds an id→image-url map
 * written by `CardsTab` so we can resolve custom / purchased card backs
 * (whose images do not live in this module).
 */
import standardBimyahImg from "@/assets/card-standard-bimyah.webp";
import foundingCarderImg from "@/assets/card-founding-carder.webp";

export const ACTIVE_SLOT_COUNT = 6;

const BUILTIN_URL_BY_ID: Record<string, string> = {
  "standard-bimyah": standardBimyahImg,
  "founding-carder": foundingCarderImg,
};

function slotsKey(userId: string) {
  return `bimyah:activeCardSlots:${userId}`;
}

function imagesKey(userId: string) {
  return `bimyah:cardImagesById:${userId}`;
}

function decorKey(userId: string) {
  return `bimyah:equippedDecorUrls:${userId}`;
}

/** Persist the id→image-url map used by `getActiveCardSlotImages`. */
export function persistCardImageMap(
  userId: string | null | undefined,
  map: Record<string, string>,
) {
  if (!userId) return;
  try {
    localStorage.setItem(imagesKey(userId), JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

export type DecorKindKey =
  | "title"
  | "badge"
  | "badge2"
  | "emblem"
  | "emblem2"
  | "victory"
  | "background"
  | "tabletop"
  | "table_art";

export type EquippedDecorUrls = Partial<Record<DecorKindKey, string | null>>;


/** Cache the URL for each equipped decor kind so the game can resolve the
 *  active item locally even when the server lookup hasn't refreshed. */
export function persistEquippedDecorUrls(
  userId: string | null | undefined,
  urls: EquippedDecorUrls,
) {
  if (!userId) return;
  try {
    localStorage.setItem(decorKey(userId), JSON.stringify(urls));
  } catch {
    /* ignore */
  }
}

export function readEquippedDecorUrls(
  userId: string | null | undefined,
): EquippedDecorUrls {
  if (!userId) return {};
  try {
    const raw = localStorage.getItem(decorKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed as EquippedDecorUrls;
  } catch {
    /* ignore */
  }
  return {};
}

/** The server cosmetics payload is authoritative (audit 2026-12-25
 *  #79): a locally cached URL must never override it, because the
 *  cache survives revocation/refund and can be edited to copy another
 *  player's paid item. The cache is still written by DecorTab for
 *  display purposes, but it no longer feeds game payloads. Kept as a
 *  pass-through so callers do not change. */
export function applyDecorOverrides<
  T extends {
    titleUrl: string | null;
    badgeUrl: string | null;
    badgeUrl2?: string | null;
    emblemUrl?: string | null;
    emblemUrl2?: string | null;
    victoryUrl: string | null;
    victoryEffectType?: string | null;
    backgroundUrl: string | null;
    tabletopUrl: string | null;
    tableArtUrl: string | null;
    specialBadgeUrl?: string | null;
  },
>(_userId: string | null | undefined, cosmetics: T): T {
  return {
    ...cosmetics,
    badgeUrl2: cosmetics.badgeUrl2 ?? null,
    emblemUrl: cosmetics.emblemUrl ?? null,
    emblemUrl2: cosmetics.emblemUrl2 ?? null,
    victoryEffectType: cosmetics.victoryEffectType ?? null,
    specialBadgeUrl: cosmetics.specialBadgeUrl ?? null,
  };
}



/**
 * Read the user's active card slot selections and resolve each to an image
 * URL (or `null` for empty slots / unknown ids). Returns a length-6 array.
 * Safe to call without a userId — returns all nulls in that case.
 */
export function getActiveCardSlotImages(
  userId: string | null | undefined,
  customCardBackUrl: string | null,
  owned?: { urls: string[]; foundingCarder: boolean } | null,
): (string | null)[] {
  const out: (string | null)[] = Array(ACTIVE_SLOT_COUNT).fill(null);
  if (!userId) return out;
  let ids: (string | null)[] = [];
  let imgMap: Record<string, string> = {};
  try {
    const raw = localStorage.getItem(slotsKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) ids = parsed;
    }
  } catch {
    /* ignore */
  }
  try {
    const raw = localStorage.getItem(imagesKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") imgMap = parsed;
    }
  } catch {
    /* ignore */
  }
  // A "__random__" slot rolls a random owned card back on every call
  // (player payloads are built once per match, so this is per-match).
  // Server-owned set filters the local map (audit #79/#147):
  // without it (guest, or cosmetics not loaded) only the standard
  // back and the server-passed active custom back resolve.
  const ownedUrls = owned ? new Set(owned.urls) : null;
  const randomPool = Array.from(
    new Set([
      ...(ownedUrls ? Object.values(imgMap).filter((u) => ownedUrls.has(u)) : []),
      ...(customCardBackUrl ? [customCardBackUrl] : []),
    ]),
  );
  for (let i = 0; i < ACTIVE_SLOT_COUNT; i++) {
    const id = ids[i];
    if (!id) continue;
    if (id === "__random__") {
      out[i] = randomPool.length
        ? randomPool[Math.floor(Math.random() * randomPool.length)]
        : BUILTIN_URL_BY_ID["standard-bimyah"];
    } else if (id === "custom-back") {
      out[i] = customCardBackUrl ?? null;
    } else if (id === "founding-carder") {
      out[i] = owned?.foundingCarder ? BUILTIN_URL_BY_ID[id] : null;
    } else if (imgMap[id] && ownedUrls?.has(imgMap[id])) {
      out[i] = imgMap[id];
    } else if (id === "standard-bimyah") {
      out[i] = BUILTIN_URL_BY_ID[id];
    }
  }
  return out;
}
