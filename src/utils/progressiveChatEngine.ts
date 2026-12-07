/**
 * Progressive quote chat — DB-backed matching with consultative sales-manager replies.
 * AI (optional) only helps parse intent; prices/services always come from DB.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * STRICT FUNNEL RULES (mandatory — do not weaken these without product sign-off)
 * ═══════════════════════════════════════════════════════════════════════════
 * 1. Order: Service → Type → City → Area → Direction → Quote
 *    (Type ALWAYS before City — never ask city first then type then city again)
 * 2. City UI: when 2+ cities/places → checkbox multi-select (allowMulti=true) + Confirm
 * 3. Exactly 1 city → sole-location Continue/Quit (req 2). Skip confirm only when
 *    the user already named that city in the same message (session.city already set).
 *    Never invent Chennai / force a metro when DB has one locality city.
 * 4. 0 / NA city → skip city step
 * 5. Multi-city / multi-area Confirm → then Direction/site checkboxes when 2+ sites
 *    under the selection (Area · direction chips); Confirm → ONE quote with those lines.
 *    Exactly 1 site total → quote. Each selected area has exactly 1 site → quote all.
 *    Mixed: auto-include 1-site areas; ask direction only for areas with 2+ sites
 *    (bot copy names those multi-site areas only).
 *    Exactly 1 site → finalize. Never orphan "Next"; never skip the site ask when 2+.
 * 6. detectCityInText = known metros OR catalog metadata.city labels (Tirupathi…).
 *    Never invent cities; never treat pure metadata.city labels as areas.
 *    City chips / locks = raw metadata.city from DB (OMR, Padur, Chennai, …);
 *    if city blank → area_name. Never invent Chennai when DB only has OMR/Padur.
 * 7. Service + locality in text (e.g. "near omr hoarding") → match rows where
 *    metadata.city OR area_name contains that place; set area/placeHint;
 *    City step confirms the DB city label(s) in that pool (e.g. OMR) — never force metro
 * 8. Locking mediumType (type chip) MUST preserve city / area / placeHint / candidates
 * 9. Place-first (OMR/ECR): new medium chip KEEPS place; city Confirm uses DB city labels
 *    in that pool; clear place on medium change only when no placeHint/area is locked
 * 10. City chip pool MUST use same medium (+ mediumType if locked) filters as matching
 * 11. Direction: ask when 2+ distinct direction_remarks
 * 12. Family tokens (bus/led/booth/metro): only when token is NOT an exact catalog medium.
 *     Exact medium locked → Type = distinct metadata.medium_type from DB only.
 *     Bare family token → ask which catalog medium; never remount family after exact lock.
 *     "led" clarify also lists Non LED siblings (Mobile Van Non LED)
 * 13. Chip / ask lists use ONLY DB field values:
 *     medium · medium_type · city · area_name · direction_remarks
 *     (skip blank / NA; no medium_type whitelist invent)
 * 14. City match = metadata.city / area_name / locations (serviceMatchesCityLabel) — show DB values
 * 15. Place/area filters NEVER use direction_remarks — "TOWARDS VADAPALANI" ≠ Vadapalani;
 *     direction_remarks only for Direction step + detectDirectionInText (multi-word sites)
 * 16. Batch multi-service: dedupe family duplicates (metro elevated keeps, bare metro drops);
 *     then sequential per service Type → City → Area → Direction (ask only if 2+).
 *     Shared city in text → city-lock path (still sequential, no mega city×service grid).
 *     Metro Type = Station Elevated/Underground + Train Inside + Train Wrap
 * ═══════════════════════════════════════════════════════════════════════════
 */

import {
  CLOUD_CITY_KEYS,
  ConfirmationRow,
  extractCityFromDbService,
  extractQueryWords,
  getMinQuantityFromDbService,
  geoNamesLooselyMatch,
  serviceCoversResolvedLocation,
  serviceMatchesQuery,
} from './cloudQuoteValidation';
import { canonicalizeServiceName, KNOWN_CITY_LIST } from './serviceNameUtils';
import { hasQuotablePricing, pickPreferredDbService } from './dbPricingUtils';
import {
  formatCinemaAreaChipLabel,
  formatSlabChipLabel,
  formatSlabPackageChipLabel,
  isNonTypeMediumType,
  isSlabPricingService,
  listRateSlabs,
} from './slabPricingUtils';
import {
  formatQtySlabChipLabel,
  hasMultipleQtySlabs,
  listQtySlabs,
} from './qtySlabPricing';
import type { DbService } from './serviceResolver';
import { formatServiceDisplayName } from './serviceResolver';
import { getServiceScopedUserMessage, parseDurationFromUserText, toCampaignDays, isOneTimeLineDescription } from './durationUtils';
import { resolveMediaAgainstCatalog } from '../services/chatIntentAiService';
import { resolveMediaUrl } from './resolveMediaUrl';
import {
  directionKeys,
  isStrongDirectionMatch,
  scoreDirectionMatch,
} from './directionMatcher';
import type { ResolvedLocation } from '../types/location';
import { USE_NEW_CHAT_ENGINE } from '../chat/config';
import { continueChatActionSync } from '../chat/continueChatAction';
import { handleChatTurnSync } from '../chat/handleChatTurn';

// Legacy vocabulary used only for typed metro aliases and service-id parsing.
// City chips, city locks, filtering, and quote generation must use DB metadata
// values from the active catalog instead of this static list.
const REAL_CITY_KEYS = [...new Set([...CLOUD_CITY_KEYS, ...KNOWN_CITY_LIST])]
  .map((c) => c.toLowerCase())
  .sort((a, b) => b.length - a.length);

/**
 * Product-approved Madurai misspellings only (not generic fuzzy cities).
 * Maps typed token → canonical metro key.
 */
const CITY_TYPO_ALIASES: Record<string, string> = {
  maddurai: 'madurai',
  maduari: 'madurai',
  madhurai: 'madurai',
  madaurai: 'madurai',
};

export type ProgressiveStep =
  | 'related_services'
  | 'did_you_mean'
  | 'pick_city'
  | 'pick_area'
  | 'pick_type'
  | 'pick_direction'
  | 'no_match'
  | 'min_qty_confirm'
  | 'min_duration_confirm'
  | 'single_location_confirm'
  | 'qty_or_duration_clarify'
  | 'pick_slab'
  | 'quote_ready'
  | 'small_talk';

export interface ProgressiveOption {
  id: string;
  label: string;
  serviceId?: string;
  city?: string;
  medium?: string;
  /** DB medium_type discriminator (elevated / underground / …). */
  mediumType?: string;
  /** Group header label for grouped checklist (batch multi-select). */
  group?: string;
  /** Optional reference thumbnail from DB (omit when missing). */
  imageUrl?: string;
}

export interface BatchSegment {
  raw: string;
  token: string;
  qty: number | null;
  city: string | null;
}

export interface ProgressiveSession {
  originalText: string;
  medium?: string;
  /**
   * Selected DB medium_type (elevated / underground / Nonlit …) after type chip.
   * Left unset when user Confirms 2+ types on the same medium (union via candidates).
   */
  mediumType?: string;
  /**
   * True after type step was answered (single lock or multi-type Confirm union).
   * Prevents re-asking Frontlit/Nonlit after multi Confirm when mediumType is unset.
   */
  typesResolved?: boolean;
  /** Browse token from user text (bus, shelter, led) — broader than one medium key. */
  browseToken?: string;
  city?: string;
  area?: string;
  /**
   * Site / direction phrase from free text (e.g. "Gemini Flyover").
   * Used to narrow pool before asking Service → Type → City → Area.
   */
  directionHint?: string;
  /** Confirmed place hint from Did-you-mean (e.g. Gandhi Nagar) for batch/area. */
  placeHint?: string;
  qty: number | null;
  durationText?: string | null;
  candidateServiceIds?: string[];
  bestGuessServiceId?: string;
  bestGuessLabel?: string;
  /** Did-you-mean target: place name or service medium. */
  bestGuessKind?: 'place' | 'service';
  pendingRows?: ConfirmationRow[];
  /** Remaining media types for multi-service (legacy sequential — prefer segments batch). */
  pendingMedia?: string[];
  collectedRows?: ConfirmationRow[];
  collectedServiceIds?: string[];
  aiReply?: string | null;
  /** Last bot opening phrase — avoid repeating the same opener twice in a row. */
  lastOpener?: string | null;
  /** Rotation index for deterministic opener variety. */
  openerIdx?: number;
  /** Last no-match / unavailable message key — avoid identical error loops. */
  lastErrorKey?: string | null;
  /** Multi-service batch: parsed qty+token segments from one message. */
  segments?: BatchSegment[];
  /** Per service_id quantity from segment parsing. */
  qtyByServiceId?: Record<string, number>;
  /**
   * Compact batch chip id → service ids (avoids megabyte `batch-group:uuid,uuid,...` strings).
   */
  batchGroupMap?: Record<string, string[]>;
  /**
   * Remaining cities to process sequentially after multi-city Confirm
   * (area → direction for each).
   */
  pendingCityQueue?: string[];
  /**
   * Remaining batch work items (service + city) after multi-select Confirm.
   */
  workQueue?: Array<{
    medium: string;
    browseToken?: string;
    qty: number | null;
    city?: string;
    area?: string;
    mediumType?: string;
    candidateServiceIds?: string[];
  }>;
  /**
   * Display names for multi-service batch (shown on chip cards as “Selected services”).
   */
  batchServiceLabels?: string[];
  /** Requested services not offered in the locked city (e.g. Cab in Madurai). */
  batchUnavailableLabels?: string[];
  /** One-shot note: "We currently don’t offer Cab in Madurai." */
  batchUnavailableNote?: string;
  /** True after the unavailable note was shown once in botText. */
  batchUnavailableSpoken?: boolean;
  /**
   * True after the multi-service “one by one” intro was shown once
   * (do not repeat on Now choosing… handoffs).
   */
  batchIntroSpoken?: boolean;
  /**
   * Place-only browse (e.g. "hosur"/"madurai") — block silent quote finalize
   * until the user picks a service chip or Continue.
   */
  needsContinueConfirm?: boolean;
  /**
   * User named a place/city/site that is not in catalogue for this service.
   * Force offering available cities/areas — never silent auto-lock → quote.
   */
  unresolvedPlaceOffer?: boolean;
  /** Nominatim hierarchy for statewide / state-labelled DB city coverage. */
  resolvedLocation?: import('../types/location').ResolvedLocation | null;
  /** Selected rate-slab keys per catalog service_id (Theatre). */
  slabKeysByServiceId?: Record<string, string[]>;
}

export interface ProgressiveTurnResult {
  step: ProgressiveStep;
  botText: string;
  options: ProgressiveOption[];
  allowMulti?: boolean;
  session: ProgressiveSession;
  /** When set, caller should generate quote immediately */
  quoteRows?: ConfirmationRow[];
  /** Service names auto-confirmed without city question (rendered as a badge list in UI). */
  autoConfirmedList?: string[];
  /** Min-qty details for each service below minimum (rendered as a structured card). */
  belowMinDetails?: Array<{
    service: string;
    requested: number;
    minimum: number;
    serviceId?: string;
  }>;
}

/** Five DB funnel fields for simple console REQ/RES logs. */
function sessionFiveFields(s?: ProgressiveSession | null) {
  return {
    medium: s?.medium || null,
    mediumType: s?.mediumType || null,
    city: s?.city || null,
    area: s?.area || s?.placeHint || null,
    direction: s?.directionHint || null,
  };
}

function logFunnelReq(
  kind: 'text' | 'action',
  payload: { text?: string; action?: string; selected?: string[]; session?: ProgressiveSession | null },
): void {
  console.log('[funnel] REQ', {
    kind,
    text: payload.text || null,
    action: payload.action || null,
    selected: payload.selected?.length ? payload.selected : null,
    session: sessionFiveFields(payload.session),
  });
}

function logFunnelRes(result: ProgressiveTurnResult): void {
  console.log('[funnel] RES', {
    step: result.step,
    botText: result.botText,
    chips: result.options.map((o) => o.label),
    session: sessionFiveFields(result.session),
  });
}

/** Temporary diagnostics for direction / media miss cases (filter console by this tag). */
function logFunnelDebug(label: string, payload: Record<string, unknown>): void {
  console.log(`[funnel-debug] ${label}`, payload);
}

const STOP_WORDS = new Set([
  'need', 'for', 'the', 'a', 'an', 'in', 'at', 'of', 'and', 'i', 'want', 'please',
  'generate', 'quote', 'quotation', 'create', 'price', 'cost', 'rates', 'rate',
  'services', 'service', 'ads', 'advertising', 'outdoor', 'some', 'any', 'get', 'give',
  'me', 'my', 'to', 'with', 'looking', 'show', 'list', 'available', 'all', 'options',
  'days', 'day', 'months', 'month', 'weeks', 'week',
]);

function titleCase(s: string): string {
  return s
    .split(/[\s_/]+/)
    .filter(Boolean)
    .map((w) => (w.length <= 3 && /^(led|lcd|fm|tv|ac)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join(' ');
}

/** Short family tokens that sound like vehicles/things — clarify we mean advertising. */
const FAMILY_NEEDS_ADS_WORD = new Set([
  'bus', 'auto', 'cab', 'taxi', 'car', 'van', 'metro', 'train', 'truck', 'bike',
]);

/**
 * Sales-facing product label.
 * "bus" → "bus advertising" (not vehicle type); "Police Booth" / "Bus Shelter" stay as-is.
 */
function salesAdLabel(token: string | undefined | null): string {
  const raw = String(token || '').trim();
  if (!raw || raw.toLowerCase() === 'this' || raw.toLowerCase() === 'that') {
    return 'this service';
  }
  const key = canonicalizeServiceName(raw);
  const label = titleCase(raw);
  if (FAMILY_NEEDS_ADS_WORD.has(key)) {
    return `${label.toLowerCase()} advertising`;
  }
  return label;
}

/**
 * Response style: availability + next ask only.
 * Max 2 lines. Type-ask copy is a bit longer by product request.
 */
const MAX_REPLY_LINES = 2;
const MAX_REPLY_WORDS = 22;

const OPENER_POOL = [
  '',
  "Let's continue.",
  'Good choice.',
  'Hello!',
] as const;

function countReplyWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function replyLines(text: string): string[] {
  return text
    .split(/\n+/)
    .map((s) => s.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

function isCompactReply(text: string | null | undefined): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  const lines = replyLines(t);
  if (lines.length > MAX_REPLY_LINES) return false;
  return countReplyWords(lines.join(' ')) <= MAX_REPLY_WORDS;
}

/** Availability + ask, max two lines. User-facing copy is DB templates only. */
function formatReply(avail?: string | null, ask?: string | null): string {
  const lines = [avail, ask]
    .map((s) => (s || '').trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .slice(0, MAX_REPLY_LINES);
  return lines.join('\n');
}

/** Join at most two lines. Keep full catalog names — never slice mid-word. */
function compactFunnelReply(avail?: string | null, ask?: string | null): string {
  return formatReply(avail, ask);
}

function clampReplyLines(text: string): string {
  return replyLines(text).slice(0, MAX_REPLY_LINES).join('\n');
}

function extractAskLine(text: string | null | undefined): string {
  const lines = replyLines(text || '');
  const ask = [...lines].reverse().find((l) =>
    /^(which|please choose|now choosing|starting|did you mean|i have the below options|i understand you)/i.test(l),
  );
  return ask || lines[lines.length - 1] || '';
}

function joinNoteAndAsk(note?: string | null, ask?: string | null): string {
  const n = replyLines(note || '')[0] || '';
  const a = extractAskLine(ask);
  if (n && a && canonicalizeServiceName(n) === canonicalizeServiceName(a)) {
    return n;
  }
  return compactFunnelReply(n || undefined, a && a !== n ? a : undefined);
}

/** Phase 1: botText is always DB-driven engine copy — never AI shortReply. */
function preferEngineCopy(_reply: string | null | undefined, engineText: string): string {
  return engineText;
}

function composeReply(
  _session: ProgressiveSession | null | undefined,
  parts: { avail?: string | null; ask?: string | null; preferredOpeners?: readonly string[] },
): { text: string; opener: string } {
  void parts.preferredOpeners;
  return { text: compactFunnelReply(parts.avail, parts.ask), opener: '' };
}

function stampReplyMeta(
  session: ProgressiveSession,
  opener: string,
  errorKey?: string | null,
): ProgressiveSession {
  return {
    ...session,
    lastOpener: opener,
    openerIdx: ((session.openerIdx || 0) + 1) % 48,
    lastErrorKey: errorKey === undefined ? session.lastErrorKey : errorKey,
  };
}

function withComposedReply(
  result: ProgressiveTurnResult,
  parts: { avail?: string | null; ask?: string | null; preferredOpeners?: readonly string[]; errorKey?: string | null },
): ProgressiveTurnResult {
  // Prefer fresh availability copy over a stale AI shortReply / wrong-step reply
  const { text, opener } = composeReply(result.session, parts);
  return {
    ...result,
    botText: text,
    session: stampReplyMeta(result.session, opener, parts.errorKey),
  };
}

function stampResultOpener(result: ProgressiveTurnResult): ProgressiveTurnResult {
  const botText = clampReplyLines(result.botText || '');
  const first = botText.split('\n')[0]?.trim() || '';
  const known = new Set<string>([
    ...OPENER_POOL,
    'Sure!',
    'Great!',
    'Perfect!',
    'Got it.',
    'Understood.',
    'I understand',
  ]);
  const opener =
    known.has(first)
    || /^(Sure!|Great!|Perfect!|Hello!|Let's continue\.|Good choice\.)$/i.test(first)
      ? first
      : (result.session.lastOpener || '');
  return {
    ...result,
    botText,
    session: stampReplyMeta(result.session, opener),
  };
}

/**
 * Service / type chip ask only (Bus Semi vs Shelter, LED vs Non LED, …).
 * City line only when a city is locked/named — never invent “any city”.
 */
function copyAskType(
  token?: string | null,
  session?: ProgressiveSession | null,
  cityOverride?: string | null,
): string {
  const label = titleCase(token || 'this');
  const city = (cityOverride ?? session?.city ?? '').trim();
  return compactFunnelReply(
    `I understand you're looking for advertising services in ${label}.`,
    city
      ? `I have the below options for you in ${city}.`
      : 'I have the below options for you.',
  );
}

function copyAskCities(
  medium?: string | null,
  session?: ProgressiveSession | null,
): string {
  const svc = titleCase(medium || 'This');
  if (session?.unresolvedPlaceOffer) {
    return composeReply(session, {
      avail: `${svc} in these places.`,
      ask: 'Which city do you need?',
    }).text;
  }
  return composeReply(session, {
    avail: `${svc} in more cities.`,
    ask: 'Which city do you need?',
  }).text;
}

function formatPlacePrep(place: string): string {
  const cleaned = place.replace(/^near\s+/i, '').trim();
  const parts = cleaned.split(/\s*·\s*/).map((p) => p.trim()).filter(Boolean);
  const landmark = parts.find((p) => /^(omr|ecr|airport)\b/i.test(p));
  if (landmark) return `near ${landmark}`;
  if (/^(omr|ecr|airport)\b/i.test(cleaned)) return `near ${cleaned}`;
  return `in ${cleaned}`;
}

function copyPlaceServices(
  place: string,
  session?: ProgressiveSession | null,
): string {
  return composeReply(session, {
    avail: `Services available ${formatPlacePrep(place)}.`,
    ask: 'Which service do you need?',
  }).text;
}

function copySingleServiceAtPlace(
  service: string,
  place: string,
  session?: ProgressiveSession | null,
): string {
  return composeReply(session, {
    avail: `${titleCase(service)} available ${formatPlacePrep(place)}.`,
  }).text;
}

/**
 * Type ask at a place — still only mention city when session has a city lock.
 * Place/corridor alone does not add “in OMR” on this template (product: city or nothing).
 */
function copyAskTypeAtPlace(
  medium: string | undefined | null,
  _place: string,
  session?: ProgressiveSession | null,
): string {
  return copyAskType(medium, session);
}

/** Type-step copy: never reuse place “which service?” reply after medium was auto-locked. */
function isCityAskCopy(text: string | null | undefined): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  return /\bwhich\b[\s\S]*\bcity\b/i.test(t);
}

function typeStepBotText(
  reply: string | null | undefined,
  medium: string | undefined,
  place?: string | null,
  session?: ProgressiveSession | null,
): string {
  const placeAsk =
    !!reply
    && (/which (advertising )?service/i.test(reply)
      || /following services/i.test(reply)
      || /here[’']s what we (offer|found)/i.test(reply)
      || /looking in /i.test(reply)
      || /^sure!/i.test(reply.trim())
      || /^great!/i.test(reply.trim()));
  if (place && medium && (!reply || placeAsk || isCityAskCopy(reply) || !isCompactReply(reply))) {
    return copyAskTypeAtPlace(medium, place, session);
  }
  // Place-first (avinasi): keep "Services available in … / Which service?"
  // — do not rewrite to "advertising services in This".
  if (placeAsk && reply && !medium) {
    return String(reply).trim();
  }
  if (isCompactReply(reply) && !placeAsk && !isCityAskCopy(reply)) {
    return String(reply).trim();
  }
  return copyAskType(medium, session);
}

function copyAskArea(
  city?: string | null,
  medium?: string | null,
  session?: ProgressiveSession | null,
): string {
  const svc = titleCase(medium || 'This');
  return composeReply(session, {
    avail: city ? `${svc} in more ${city} areas.` : `${svc} in more than one area.`,
    ask: 'Which area do you need?',
  }).text;
}

function copyAskDirection(
  locationLabel: string,
  mediumName: string,
  session?: ProgressiveSession | null,
): string {
  const loc = locationLabel || 'that area';
  const svc = titleCase(mediumName || 'This');
  return composeReply(session, {
    avail: `${svc} sites available in ${loc}.`,
    ask: 'Which location do you need?',
  }).text;
}

function copyQuoteReady(
  session?: ProgressiveSession | null,
  rows?: ConfirmationRow[],
): string {
  const labels = [
    ...new Set(
      (rows || [])
        .map((row) => row.service.trim())
        .filter(Boolean),
    ),
  ];
  const selectedLabel =
    labels.length === 1
      ? labels[0]
      : labels.length > 1
        ? `${labels.slice(0, 3).join(', ')}${labels.length > 3 ? ` +${labels.length - 3} more` : ''}`
        : [
          session?.medium ? titleCase(session.medium) : '',
          session?.mediumType ? titleCase(session.mediumType) : '',
        ].filter(Boolean).join(' — ');
  const cities = [
    ...new Set(
      (rows || [])
        .map((row) => row.city.trim())
        .filter(Boolean),
    ),
  ];
  const cityText =
    cities.length === 1
      ? ` is available only in ${cities[0]}`
      : cities.length > 1
        ? ` is available in ${cities.join(' and ')}`
        : '';
  const availability = selectedLabel
    ? `${selectedLabel}${cityText}.`
    : 'Your quotation is ready.';
  return compactFunnelReply(
    availability,
    'Your quotation is ready.\nOpening quotation preview.',
  );
}

function copyUnknownService(session?: ProgressiveSession | null): string {
  return composeReply(session, {
    avail: 'No matching advertising service.',
    ask: 'Please choose an option below.',
  }).text;
}

/**
 * Soft-clarify when the user's named service/place/city isn't offerable.
 * Names what they asked for, then points at the option chips.
 */
function copyUnavailableUserAsk(
  details: { service?: string | null; site?: string | null; city?: string | null },
  session?: ProgressiveSession | null,
): string {
  const svc = details.service ? titleCase(details.service.trim()) : '';
  const site = details.site ? titleCase(details.site.trim()) : '';
  const city = details.city ? titleCase(details.city.trim()) : '';

  let what = '';
  if (svc && site) what = `${svc} near ${site}`;
  else if (svc && city) what = `${svc} in ${city}`;
  else if (site) what = `services near ${site}`;
  else if (city) what = `services in ${city}`;
  else if (svc) what = svc;

  if (!what) return copyUnknownService(session);

  return composeReply(session, {
    avail: `Not providing ${what}.`,
    ask: 'Please choose an option below.',
  }).text;
}

/**
 * Pull service + site + city labels from the user message for unavailable copy.
 * Uses catalog when possible; otherwise keeps the user's own words (e.g. "booth").
 */
function extractUserAskDetails(
  text: string,
  services: DbService[],
  opts?: {
    media?: string[];
    directionHint?: string | null;
    city?: string | null;
    mediumHint?: string | null;
  },
): { service: string | null; site: string | null; city: string | null } {
  const media = (opts?.media || []).filter(Boolean);
  const city =
    opts?.city
    || detectCityInText(text, services)
    || null;

  let service =
    (opts?.mediumHint || '').trim()
    || (media[0] || '').trim()
    || null;

  if (!service) {
    const beforePlace = text.match(
      /^(.+?)\s+(?:near|around|nearby|close\s+to|beside|opp(?:osite)?\.?|at|in)\s+/i,
    );
    const focus = beforePlace ? beforePlace[1] : text;
    const words = extractQueryWords(stripQuoteFiller(normalizeSegmentPhrase(focus)))
      .filter((w) => !STOP_WORDS.has(w))
      .filter((w) => !/^\d+$/.test(w))
      .filter((w) => !SKIP_MEDIA_FUZZY.has(w));

    const catalogKeys = getCatalogTypeKeys(services).map((m) => canonicalizeServiceName(m));
    const catalogWords = words.filter((w) => {
      if (GENERIC_MEDIUM_TAILS.has(w)) return false;
      return catalogKeys.some((key) => {
        const parts = key.split(/\s+/);
        return parts.includes(w) || parts[0] === w || key === w;
      });
    });
    if (catalogWords.length) {
      service = catalogWords.join(' ');
    } else if (words.length) {
      // Keep user-named service token even when catalog has no match (booth, …)
      service = words.slice(0, 3).join(' ');
    }
  }

  const site = extractUnresolvedSitePhrase(
    text,
    services,
    service ? [service, ...media] : media,
    opts?.directionHint,
  );

  return {
    service: service ? canonicalizeServiceName(service) : null,
    site,
    city,
  };
}

function copyUnknownCity(city: string, session?: ProgressiveSession | null): string {
  const key = `city:${canonicalizeServiceName(city)}`;
  if (session?.lastErrorKey === key) {
    return composeReply(session, {
      avail: `Still no services in ${city}.`,
      ask: 'Please try another city.',
    }).text;
  }
  return composeReply(session, {
    avail: `Not providing services in ${city}.`,
    ask: 'Please choose another city.',
  }).text;
}

function copyUnknownArea(area: string, session?: ProgressiveSession | null): string {
  const key = `area:${canonicalizeServiceName(area)}`;
  if (session?.lastErrorKey === key) {
    return composeReply(session, {
      avail: `Still no match for ${area}.`,
      ask: 'Please pick another area.',
    }).text;
  }
  return composeReply(session, {
    avail: `Not providing this in ${area}.`,
    ask: 'Please choose another area.',
  }).text;
}

/** Place query failed (typo / unknown) — never keep a prior city session. */
function copyUnknownPlace(place: string, session?: ProgressiveSession | null): string {
  const label = titleCase(place.trim()) || 'that place';
  return composeReply(session, {
    avail: `Couldn't find a place matching “${label}”.`,
    ask: 'Please choose a service below.',
  }).text;
}

/**
 * Service matched, but the named place/city/site is not in the catalogue.
 * Plain note only — prefixed once onto the next funnel ask (no extra opener).
 */
function copyPlaceUnavailableContinue(
  service: string,
  place: string,
  prep: 'in' | 'near' = 'in',
  _session?: ProgressiveSession | null,
): string {
  const svc = titleCase(service || 'this service');
  const loc = titleCase(place.trim()) || 'that place';
  return `Not providing ${svc} ${prep} ${loc}.`;
}

/** @deprecated Use copyPlaceUnavailableContinue */
function copySiteUnavailableContinue(
  service: string,
  site: string,
  session?: ProgressiveSession | null,
): string {
  return copyPlaceUnavailableContinue(service, site, 'near', session);
}

/** User named a place via near/in/at/flyover (not bare service-only text). */
function hasNamedPlaceCue(text: string): boolean {
  return /\b(near|around|nearby|close\s+to|beside|opp(?:osite)?\.?|at|in|towards?|fly\s*overs?|flyovers?|junction|signal|bridge)\b/i.test(
    text,
  );
}

/** Prefer "in" when the user wrote "in …"; "near" only for landmark-style cues. */
function placeUnavailablePrep(text: string): 'in' | 'near' {
  if (/\bin\b/i.test(text)) return 'in';
  if (
    /\b(near|around|nearby|close\s+to|beside|opp(?:osite)?\.?|towards?|fly\s*overs?|flyovers?|junction|signal|bridge)\b/i.test(
      text,
    )
  ) {
    return 'near';
  }
  return 'in';
}

function formatAvailablePlaceList(labels: string[]): string {
  const unique = [...new Set(labels.map((l) => l.trim()).filter(Boolean))];
  if (!unique.length) return '';
  if (unique.length === 1) return unique[0];
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(', ')}, and ${unique[unique.length - 1]}`;
}

/**
 * After naming an unavailable place — say where we currently offer this service.
 */
function copyOfferWhereAvailable(
  service: string,
  placeLabels: string[],
  session?: ProgressiveSession | null,
): string {
  void service;
  if (placeLabels.length > 1) {
    return composeReply(session, {
      avail: 'Available in these cities.',
      ask: 'Which city do you need?',
    }).text;
  }
  const list = formatAvailablePlaceList(placeLabels);
  return composeReply(session, {
    avail: list ? `Available in ${list}.` : 'Available in other places.',
    ask: 'Which city do you need?',
  }).text;
}

/**
 * Place token from "in Guindy" / "near Gemini Fly Over" after stripping service words.
 * Prefer near/around/at site cues over a leading "in {city}" so
 * "hoarding in Chennai near Gemini Fly Over" → Gemini Fly Over (not "Chennai near …").
 */
function extractPlaceIntentToken(
  text: string,
  mediaTokens: string[],
  services: DbService[],
): string | null {
  const nearM = text.match(
    /\b(?:near|around|nearby|close\s+to|beside|opp(?:osite)?\.?)\s+(.+)$/i,
  );
  const inM = text.match(/\b(?:at|in)\s+(.+)$/i);
  const m = nearM || inM;
  if (!m) return null;
  let rest = stripQuoteFiller(normalizeSegmentPhrase(m[1])).trim();
  // When we fell back to "in …", drop a leading known/DB city so site words remain
  if (!nearM && inM) {
    const leadingCity =
      detectCityInText(rest, services)
      || detectDbCityInText(rest, services);
    if (leadingCity) {
      rest = rest
        .replace(
          new RegExp(
            `^${leadingCity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
            'i',
          ),
          ' ',
        )
        .trim();
      // "Chennai near Gemini…" after stripping city → still has near-clause
      const nestedNear = rest.match(
        /\b(?:near|around|nearby|close\s+to|beside|opp(?:osite)?\.?)\s+(.+)$/i,
      );
      if (nestedNear) rest = nestedNear[1].trim();
    }
  }
  for (const media of mediaTokens) {
    const key = canonicalizeServiceName(media);
    if (!key) continue;
    rest = rest.replace(
      new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'ig'),
      ' ',
    );
  }
  const words = extractQueryWords(rest)
    .filter((w) => !STOP_WORDS.has(w))
    .filter((w) => !isCatalogMediumToken(w, services))
    .filter((w) => !GENERIC_MEDIUM_TAILS.has(w));
  if (!words.length) return null;
  return words.join(' ');
}

/**
 * True when a direction hit really is the user's named place for these rows.
 * "Towards Guindy" is NOT "in Guindy"; area/city/site name Guindy is.
 */
function directionSatisfiesPlaceIntent(
  placeToken: string,
  hit: { phrase: string; area?: string },
  scopedServices: DbService[],
): boolean {
  let p = canonicalizeServiceName(placeToken);
  if (!p || p.length < 3) return true;

  // Strip city tokens from place intent ("chennai gemini fly over" → site words)
  for (const s of scopedServices) {
    const city = canonicalizeServiceName(funnelCityFromDb(s) || '');
    if (city && (p === city || p.startsWith(`${city} `) || p.endsWith(` ${city}`) || p.includes(` ${city} `))) {
      p = p
        .replace(new RegExp(`\\b${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }
  for (const metro of REAL_CITY_KEYS) {
    if (p === metro || p.startsWith(`${metro} `) || p.endsWith(` ${metro}`) || p.includes(` ${metro} `)) {
      p = p
        .replace(new RegExp(`\\b${metro.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }
  if (!p || p.length < 3) return true;

  const phrase = canonicalizeServiceName(hit.phrase || '');
  // Destination-style directions are not "in {place}" locks
  if (/^towards?\b/.test(phrase) && phrase !== p && !phrase.startsWith(`${p} `)) {
    const areaHit = scopedServices.some((s) => {
      const area = canonicalizeServiceName(
        getFunnelAreaLabel(s) || getAreaLabel(s) || '',
      );
      const city = canonicalizeServiceName(funnelCityFromDb(s) || '');
      return area === p || city === p;
    });
    if (!areaHit) return false;
  }

  return scopedServices.some((s) => {
    const area = canonicalizeServiceName(
      getFunnelAreaLabel(s) || getAreaLabel(s) || hit.area || '',
    );
    const city = canonicalizeServiceName(funnelCityFromDb(s) || '');
    const dir = canonicalizeServiceName(getDirectionLabel(s) || '');
    if (area === p || city === p) return true;
    if (dir === p) return true;
    // Multi-word site (Gemini Flyover) — all place words appear, not only "towards X"
    if (!/^towards?\b/.test(dir)) {
      const placeWords = p.split(/\s+/).filter((w) => w.length >= 3);
      if (
        placeWords.length
        && placeWords.every((w) => dir.includes(w) || area.includes(w))
      ) {
        return true;
      }
    }
    return false;
  });
}

/**
 * Leftover place/city/site phrase after stripping known service tokens.
 * Catalog-driven — never invents a place; only returns what the user typed.
 * Fires for "near Gemini", "in Guindy", "in Singapore", "in ghandipuram".
 */
function extractUnresolvedSitePhrase(
  text: string,
  services: DbService[],
  mediaTokens: string[],
  intentDirectionHint?: string | null,
): string | null {
  const hinted = (intentDirectionHint || '').trim();
  if (hinted.length >= 3) {
    if (detectLocalityInText(hinted, services)) return null;
    if (detectCityInText(hinted, services)) return null;
    const dirHit = detectDirectionInText(hinted, services);
    if (dirHit) {
      const matched = services.filter((s) => dirHit.serviceIds.includes(s.service_id));
      const scoped = mediaTokens.length
        ? [...new Map(
          mediaTokens
            .flatMap((m) => filterForBrowseOrFamily(matched, m))
            .map((s) => [s.service_id, s]),
        ).values()]
        : matched;
      if (
        directionSatisfiesPlaceIntent(
          hinted,
          dirHit,
          scoped.length ? scoped : matched,
        )
      ) {
        return null;
      }
    }
    return titleCase(hinted);
  }

  if (!hasNamedPlaceCue(text)) return null;

  let rest = stripQuoteFiller(normalizeSegmentPhrase(text)).trim();
  if (!rest) return null;
  rest = stripQtyCityDuration(rest, detectCityInText(text, services));

  // Drop place prepositions so "in Guindy" / "near Gemini Fly Over" → place words
  rest = rest.replace(
    /\b(near|around|nearby|close\s+to|beside|opp(?:osite)?\.?|at|in|for|towards?)\b/gi,
    ' ',
  );

  for (const m of mediaTokens) {
    const key = canonicalizeServiceName(m);
    if (!key) continue;
    rest = rest.replace(
      new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'ig'),
      ' ',
    );
    for (const w of key.split(/\s+/)) {
      if (w.length < 3) continue;
      if (isCatalogMediumToken(w, services) || GENERIC_MEDIUM_TAILS.has(w)) {
        rest = rest.replace(
          new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'ig'),
          ' ',
        );
      }
    }
  }

  // Strip known medium_type tokens for this media family (Frontlit / Nonlit / Semi…)
  const typeKeys = new Set<string>();
  for (const m of mediaTokens) {
    for (const s of filterForBrowseOrFamily(services, m)) {
      const t = getMediumTypeFromDb(s);
      if (t) typeKeys.add(canonicalizeServiceName(t));
    }
  }
  // Also strip common type words from the media token itself (bus semi → semi)
  for (const m of mediaTokens) {
    for (const w of canonicalizeServiceName(m).split(/\s+/)) {
      if (w.length >= 3) typeKeys.add(w);
    }
  }
  for (const t of typeKeys) {
    if (t.length < 3) continue;
    rest = rest.replace(
      new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'ig'),
      ' ',
    );
  }

  const cityHit = detectCityInText(text, services);
  if (cityHit) {
    rest = rest.replace(
      new RegExp(`\\b${cityHit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'ig'),
      ' ',
    );
  }

  const words = extractQueryWords(rest)
    .filter((w) => !STOP_WORDS.has(w))
    .filter((w) => !SKIP_MEDIA_FUZZY.has(w))
    .filter((w) => !isCatalogMediumToken(w, services))
    .filter((w) => !GENERIC_MEDIUM_TAILS.has(w))
    .filter((w) => !typeKeys.has(w));
  if (!words.length) return null;
  if (words.length === 1 && words[0].length < 4) return null;

  const phrase = words.join(' ');
  if (phrase.length < 4) return null;
  if (detectLocalityInText(phrase, services)) return null;
  if (detectCityInText(phrase, services)) return null;
  // Direction substring alone ("Towards Guindy") is NOT a resolved "in Guindy"
  const dirHit = detectDirectionInText(phrase, services);
  if (dirHit) {
    const matched = services.filter((s) => dirHit.serviceIds.includes(s.service_id));
    const scoped = mediaTokens.length
      ? [...new Map(
        mediaTokens
          .flatMap((m) => filterForBrowseOrFamily(matched, m))
          .map((s) => [s.service_id, s]),
      ).values()]
      : matched;
    if (
      directionSatisfiesPlaceIntent(
        phrase,
        dirHit,
        scoped.length ? scoped : matched,
      )
    ) {
      return null;
    }
  }
  return titleCase(phrase);
}

/**
 * Build a city/area offer turn when the named place is unavailable for this service.
 * Never jumps to quote_ready. Prefer showing where we currently offer (cities/areas).
 */
/** Statewide inventory labels like "Any City In Tamilnadu" — not a real metro chip. */
function isStatewideFunnelCityLabel(city: string): boolean {
  const k = canonicalizeServiceName(city || '');
  if (!k) return false;
  return (
    /^any\s+city\b/.test(k)
    || /\bin\s+tamil\s*nadu\b/.test(k)
    || /\bstatewide\b/.test(k)
  );
}

/**
 * Prefer DB rows whose city/area matches Nominatim town or district
 * (Avinashi → Coimbatore, Adyar → Chennai). Fall back to full covered set
 * (statewide TN) when no parent-city rows exist (Puliyangudi).
 */
function preferResolvedCoveragePool(
  covered: DbService[],
  resolved: ResolvedLocation,
): DbService[] {
  const town = resolved.town?.trim() || '';
  const district = resolved.district?.trim() || '';
  if (!town && !district) return covered;

  const specific = covered.filter((s) => {
    const city = funnelCityFromDb(s);
    if (!city || isStatewideFunnelCityLabel(city)) return false;
    if (town && geoNamesLooselyMatch(city, town)) return true;
    if (district && geoNamesLooselyMatch(city, district)) return true;
    const area = getMetaAreaRaw(s);
    if (town && area && geoNamesLooselyMatch(area, town)) return true;
    return false;
  });
  return specific.length > 0 ? specific : covered;
}

/** Unique funnel city labels from a pool (canonicalize-deduped). */
function uniqueFunnelCityLabels(pool: DbService[]): Map<string, string> {
  const cities = new Map<string, string>();
  for (const s of pool) {
    const city = funnelCityFromDb(s);
    if (!city) continue;
    const key = canonicalizeServiceName(city);
    if (key && !cities.has(key)) cities.set(key, city);
  }
  return cities;
}

function buildPlaceOfferTurn(
  medium: string,
  place: string,
  session: ProgressiveSession,
  services: DbService[],
  prep: 'in' | 'near' = 'in',
): ProgressiveTurnResult {
  const medKey = canonicalizeServiceName(medium);
  const pool = filterForBrowseOrFamily(services, medKey);

  // Library hierarchy: if Nominatim says this place is in a state that statewide
  // inventory covers, continue the funnel — do not say "Not providing".
  const resolved = session.resolvedLocation;
  if (resolved) {
    const covered = pool.filter(
      (s) => hasQuotablePricing(s) && serviceCoversResolvedLocation(s, resolved),
    );
    if (covered.length > 0) {
      // Prefer parent-city inventory (Avinashi→Coimbatore) over every statewide
      // TN city. Never lock city to the raw Nominatim town — that is not a DB city
      // and caused Chennai+Coimbatore re-ask with duplicates.
      const preferred = preferResolvedCoveragePool(covered, resolved);
      const coveredCities = uniqueFunnelCityLabels(preferred);
      const soleDbCity =
        coveredCities.size === 1 ? [...coveredCities.values()][0]! : null;
      return startMediumFlow(
        medKey,
        {
          ...session,
          medium: isExactCatalogMedium(medKey, services) ? medKey : undefined,
          browseToken: medKey,
          // Only lock a real DB city label (Adyar→Chennai). Multi-city → ask later.
          city: soleDbCity || undefined,
          resolvedLocation: resolved,
          // Do not force area=Adyar/Avinashi when DB rows live under parent city —
          // that empties the pool via filterByLocality.
          area: undefined,
          placeHint: undefined,
          directionHint: undefined,
          candidateServiceIds: preferred.map((s) => s.service_id),
          unresolvedPlaceOffer: false,
          batchUnavailableNote: undefined,
          batchUnavailableSpoken: false,
          needsContinueConfirm: false,
          pendingMedia: [],
        },
        services,
      );
    }
  }

  const note = copyPlaceUnavailableContinue(medKey, place, prep, session);
  const exact = isExactCatalogMedium(medKey, services);
  const sess: ProgressiveSession = {
    ...session,
    medium: exact ? medKey : undefined,
    browseToken: medKey,
    city: undefined,
    area: undefined,
    placeHint: undefined,
    directionHint: undefined,
    candidateServiceIds: pool.map((s) => s.service_id),
    unresolvedPlaceOffer: true,
    batchUnavailableNote: note,
    batchUnavailableSpoken: false,
    needsContinueConfirm: false,
    pendingMedia: [],
  };

  const label = sess.medium || medKey;
  let cityPool = pool;
  if (sess.medium) {
    const exactPool = filterByExactMedium(pool, sess.medium);
    if (exactPool.length) cityPool = exactPool;
  }
  const cities = uniqueCityOptionsFromPool(cityPool, label);
  // Sole DB city that covers the resolved geography → continue without "Not providing"
  if (
    cities.length === 1
    && resolved
    && cityPool.some((s) => hasQuotablePricing(s) && serviceCoversResolvedLocation(s, resolved))
  ) {
    const only = cities[0]!;
    return startMediumFlow(
      label,
      {
        ...sess,
        city: only.city || only.label,
        resolvedLocation: resolved,
        unresolvedPlaceOffer: false,
        batchUnavailableNote: undefined,
        batchUnavailableSpoken: false,
        candidateServiceIds: cityPool
          .filter((s) => serviceCoversResolvedLocation(s, resolved))
          .map((s) => s.service_id),
      },
      services,
    );
  }
  if (cities.length >= 1) {
    // Named place is NOT covered (Kudiri outside TN, library miss, etc.).
    // Never auto-lock the sole statewide city into a silent quote — offer where
    // we do provide and let the user Confirm.
    const placeLabels = cities.map((c) => c.city || c.label).filter(Boolean) as string[];
    const ask = copyOfferWhereAvailable(label, placeLabels, { ...sess, medium: label });
    const noted = withBatchUnavailableNote(ask, { ...sess, medium: label });
    return {
      step: 'pick_city',
      botText: noted.botText,
      options: cities,
      allowMulti: cities.length > 1,
      session: noted.session,
    };
  }

  const areas = uniqueAreaOptionsFromPool(pool, undefined, label);
  if (areas.length >= 1) {
    const placeLabels = areas.map((a) => a.label).filter(Boolean);
    const ask = copyOfferWhereAvailable(label, placeLabels, { ...sess, medium: label });
    const noted = withBatchUnavailableNote(ask, { ...sess, medium: label });
    return {
      step: 'pick_area',
      botText: noted.botText,
      options: areas,
      allowMulti: true,
      session: noted.session,
    };
  }

  // No city/area metadata — fall back to type chips, still keep the unavailable note
  if (!exact) {
    const mediums = uniqueMediumOnlyOptions(pool);
    if (mediums.length > 1) {
      const ask = copyAskType(medKey, sess);
      const noted = withBatchUnavailableNote(ask, sess);
      return {
        step: 'pick_type',
        botText: noted.botText,
        options: mediums,
        allowMulti: true,
        session: { ...noted.session, medium: undefined, browseToken: medKey },
      };
    }
  }

  return softClarifyNeed(services, { ...sess, medium: label }, note);
}

/**
 * "near vadaplani" / "around xyz" when locality/city didn't resolve.
 * Returns the attempted place phrase, or null if this isn't a place attempt.
 */
export function detectUnresolvedPlaceAttempt(
  text: string,
  services: DbService[],
): string | null {
  const cleaned = stripQuoteFiller(normalizeSegmentPhrase(text)).trim();
  if (!cleaned || cleaned.length < 4) return null;
  // Already resolved or clearly a service/batch ask — not a failed place
  if (detectCityInText(cleaned, services)) return null;
  if (detectLocalityInText(cleaned, services)) return null;
  if (detectMediaLocal(cleaned, services).length > 0) return null;
  if (parseServiceSegments(cleaned, services).length >= 2) return null;
  if (detectCatalogueBrowseQuery(cleaned)) return null;

  const m = cleaned.match(
    /^\s*(?:near|around|nearby|close\s+to|at)\s+(.+?)\s*$/i,
  );
  if (!m) return null;
  const phrase = m[1]
    .replace(/\b(please|area|location|place|side|road)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (phrase.length < 3) return null;
  // If the phrase alone resolves as a place, caller should have caught it
  if (detectLocalityInText(phrase, services) || detectCityInText(phrase, services)) {
    return null;
  }
  return phrase;
}

function replyUnresolvedPlace(
  place: string,
  services: DbService[],
  originalText: string,
  reply?: string | null,
): ProgressiveTurnResult {
  const options = uniqueMediumOnlyOptions(services).slice(0, 24);
  return {
    step: options.length ? 'pick_type' : 'no_match',
    botText: reply || copyUnknownPlace(place),
    options,
    allowMulti: options.length > 0,
    session: {
      originalText,
      qty: null,
      // Fresh session — do not keep prior Hoarding/Coimbatore locks
      pendingMedia: [],
      collectedRows: [],
      collectedServiceIds: [],
      medium: undefined,
      browseToken: undefined,
      mediumType: undefined,
      city: undefined,
      area: undefined,
      placeHint: undefined,
      directionHint: undefined,
      candidateServiceIds: undefined,
      workQueue: undefined,
      pendingCityQueue: undefined,
      segments: undefined,
    },
  };
}

function copyNotOfferedInCity(
  service: string,
  city: string,
  session?: ProgressiveSession | null,
): string {
  return composeReply(session, {
    avail: `Not providing ${titleCase(service)} in ${city}.`,
  }).text;
}

/** Service missing in named city → offer cities where it *is* available. */
function copyNotOfferedInCityAskCities(
  service: string,
  city: string,
  session?: ProgressiveSession | null,
): string {
  return composeReply(session, {
    avail: `Not providing ${titleCase(service)} in ${city}.`,
    ask: 'Which city do you need?',
  }).text;
}

function copyGreeting(userText?: string): string {
  const greeting = /^hello\b/i.test((userText || '').trim()) ? 'Hello' : 'Hi';
  return compactFunnelReply(
    `${greeting} 👋  Which service do you need?`,
    'E.g., bus branding, cab branding, or hoarding Services',
  );
}

function copyWhichService(session?: ProgressiveSession | null): string {
  return composeReply(session, {
    ask: 'Which service do you need?',
  }).text;
}

/** Catalogue Q&A: "what services/cities/areas/types are available?" */
export type CatalogueBrowseKind = 'services' | 'cities' | 'areas' | 'types';

/**
 * Detect listing / availability questions (not a plain quote request).
 * Examples: "what services are available?", "which cities?", "areas available in chennai"
 */
export function detectCatalogueBrowseQuery(text: string): CatalogueBrowseKind | null {
  const t = (text || '').trim();
  if (!t) return null;

  if (/^services?\??$/i.test(t)) return 'services';
  if (/^(cities|locations?)\??$/i.test(t)) return 'cities';
  if (/^areas?\??$/i.test(t)) return 'areas';
  if (/^(types?|options?)\??$/i.test(t)) return 'types';

  const lower = t.toLowerCase();
  const listing =
    /\b(what|which|list|show|tell\s+me)\b/.test(lower)
    || /\b(available|availability)\b/.test(lower)
    || /\bdo you (offer|have|provide)\b/.test(lower)
    || /\bwhat('?s| is) available\b/.test(lower);

  if (!listing) return null;

  // Standalone list requests are service-catalogue browse requests.
  if (/^\s*(?:list|show)\s+all(?:\s+(?:services?|products?))?\s*[?!.]*$/i.test(t)) {
    return 'services';
  }

  // Prefer specific axis (types before services — "service types")
  if (/\b(service\s+types?|types?|variants?)\b/.test(lower)) return 'types';
  if (/\b(areas?|localit(?:y|ies)|neighbourhoods?|neighborhoods?)\b/.test(lower)) {
    return 'areas';
  }
  if (/\b(cities|city|locations?|metros?)\b/.test(lower)) return 'cities';
  if (/\b(services?|products?|media)\b/.test(lower)) return 'services';
  if (
    /\bwhat('?s| is) available\b/.test(lower)
    || /\bdo you (offer|have|provide)\b/.test(lower)
  ) {
    return 'services';
  }
  return null;
}

/** Place-only catalogue browse, e.g. "near OMR services". */
function isPlaceServicesBrowseQuery(text: string, services: DbService[]): boolean {
  if (!/\b(?:services?|options?)\b/i.test(text)) return false;
  if (!/\b(?:in|at|near|around)\b/i.test(text)) return false;
  // A directly named service keeps its existing service-scoped behavior.
  return detectMediaLocal(text, services).length === 0;
}

/**
 * Answer catalogue questions with DB chips — picking a chip continues into the quote funnel.
 */
function startCatalogueBrowse(
  kind: CatalogueBrowseKind,
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  const scopedCity = session.city;
  const scopedMed = session.browseToken || session.medium;
  const resolved = session.resolvedLocation;
  let pool = [...services];
  if (scopedCity) {
    pool = pool.filter((s) => serviceMatchesCityLabel(s, scopedCity, resolved));
  } else if (resolved) {
    const covered = pool.filter(
      (s) => hasQuotablePricing(s) && serviceCoversResolvedLocation(s, resolved),
    );
    const preferred = preferResolvedCoveragePool(covered, resolved);
    pool = preferred.length ? preferred : covered;
  }
  // Scope chips when the user named a family/service (e.g. "list auto services").
  // Unscoped asks ("what services?", "list all") keep the full menu.
  let droppedStalePlace = false;
  if (scopedMed) {
    const by = filterForBrowseOrFamily(pool, scopedMed);
    if (by.length) {
      pool = by;
    } else {
      // Place filter (often stale) emptied the family — use family nationwide.
      // Never leave pool as the full catalogue when a family was requested.
      const familyNationwide = filterForBrowseOrFamily(services, scopedMed);
      if (familyNationwide.length) {
        pool = familyNationwide;
        droppedStalePlace = !!(scopedCity || resolved);
      } else {
        pool = [];
      }
    }
  }

  if (!pool.length) {
    if (scopedMed) {
      const familyHits = filterForBrowseOrFamily(services, scopedMed);
      const familyOpts = uniqueMediumOnlyOptions(familyHits).slice(0, 40);
      const placeLabel = droppedStalePlace
        ? null
        : (scopedCity || resolved?.town || resolved?.district || null);
      return {
        step: familyOpts.length ? 'pick_type' : 'no_match',
        botText: preferEngineCopy(
          reply,
          placeLabel
            ? `Not providing ${titleCase(scopedMed)} in ${placeLabel}.\nPlease choose an option below.`
            : `Not providing ${titleCase(scopedMed)} right now.\nPlease choose an option below.`,
        ),
        options: familyOpts.length
          ? familyOpts
          : uniqueMediumOnlyOptions(services).slice(0, 40),
        allowMulti: true,
        session: stampReplyMeta(
          {
            ...session,
            medium: scopedMed,
            browseToken: scopedMed,
            city: undefined,
            area: undefined,
            placeHint: undefined,
            resolvedLocation: undefined,
            candidateServiceIds: familyHits.map((s) => s.service_id),
          },
          '',
          `browse:${kind}:unavailable:${scopedMed}`,
        ),
      };
    }
    if (scopedCity || resolved) {
      const placeLabel =
        scopedCity
        || resolved?.town
        || resolved?.district
        || 'that place';
      return {
        step: 'no_match',
        botText: copyUnknownCity(placeLabel, session),
        options: [],
        session: stampReplyMeta(session, '', `browse:${kind}:${placeLabel}`),
      };
    }
    return softClarifyNeed(services, session, reply);
  }

  if (kind === 'services') {
    const options = uniqueMediumOnlyOptions(pool).slice(0, 40);
    if (!options.length) {
      return softClarifyNeed(services, session, reply);
    }
    const placeLabel = droppedStalePlace
      ? null
      : (
        scopedCity
        || resolved?.town
        || resolved?.district
        || null
      );
    const familyLabel = scopedMed ? titleCase(scopedMed) : null;
    const { text, opener } = composeReply(session, {
      avail: placeLabel && familyLabel
        ? `${familyLabel} options available in ${placeLabel}.`
        : placeLabel
          ? `Services available in ${placeLabel}.`
          : familyLabel
            ? `${familyLabel} advertising options available.`
            : 'Advertising services available.',
      ask: familyLabel ? 'Which option do you need?' : 'Which service do you need?',
    });
    return {
      step: 'pick_type',
      botText: preferEngineCopy(reply, text),
      options,
      allowMulti: true,
      session: stampReplyMeta(
        {
          ...session,
          medium: scopedMed || undefined,
          browseToken: scopedMed || undefined,
          mediumType: undefined,
          typesResolved: undefined,
          city: placeLabel
            ? (
              scopedCity
              || (
                resolved && uniqueFunnelCityLabels(pool).size === 1
                  ? [...uniqueFunnelCityLabels(pool).values()][0]
                  : session.city
              )
            )
            : undefined,
          area: placeLabel ? session.area : undefined,
          placeHint: placeLabel ? session.placeHint : undefined,
          resolvedLocation: placeLabel ? (resolved || undefined) : undefined,
          candidateServiceIds: pool.map((s) => s.service_id),
          needsContinueConfirm: false,
        },
        opener,
      ),
    };
  }

  if (kind === 'cities') {
    const options = uniqueCityOptionsFromPool(pool, scopedMed).slice(0, 40);
    if (!options.length) {
      return {
        step: 'no_match',
        botText: composeReply(session, {
          avail: scopedMed
            ? `No cities listed for ${titleCase(scopedMed)}.`
            : 'No cities listed.',
          ask: 'Please choose a service first.',
        }).text,
        options: uniqueMediumOnlyOptions(services).slice(0, 24),
        allowMulti: true,
        session: stampReplyMeta(
          { ...session, medium: undefined, browseToken: undefined },
          '',
          `browse:cities:empty`,
        ),
      };
    }
    if (options.length === 1) {
      return advanceFunnel(
        lockOneCity(
          {
            ...session,
            medium: scopedMed ? canonicalizeServiceName(scopedMed) : session.medium,
            browseToken: scopedMed ? canonicalizeServiceName(scopedMed) : session.browseToken,
            candidateServiceIds: pool.map((s) => s.service_id),
          },
          pool,
          options[0].city || options[0].label,
        ),
        services,
        reply
          || composeReply(session, {
            avail: `${scopedMed ? `${titleCase(scopedMed)} ` : ''}available in ${options[0].label}.`,
          }).text,
      );
    }
    const { text, opener } = composeReply(session, {
      avail: scopedMed
        ? `${titleCase(scopedMed)} available in these cities.`
        : 'Available in these cities.',
      ask: 'Which city do you need?',
    });
    return {
      step: 'pick_city',
      botText: preferEngineCopy(reply, text),
      options,
      allowMulti: true,
      session: stampReplyMeta(
        {
          ...session,
          candidateServiceIds: pool.map((s) => s.service_id),
          needsContinueConfirm: false,
        },
        opener,
      ),
    };
  }

  if (kind === 'areas') {
    const options = uniqueAreaOptionsFromPool(pool, scopedCity, scopedMed).slice(0, 40);
    if (!options.length) {
      return {
        step: 'no_match',
        botText: composeReply(session, {
          avail: scopedCity
            ? `No areas listed in ${scopedCity}.`
            : 'No areas listed for that selection.',
          ask: 'Please choose a city or service.',
        }).text,
        options: scopedCity
          ? uniqueMediumOnlyOptions(pool).slice(0, 24)
          : uniqueCityOptionsFromPool(services).slice(0, 24),
        allowMulti: true,
        session: stampReplyMeta(session, '', 'browse:areas:empty'),
      };
    }
    if (options.length === 1) {
      return advanceFunnel(
        {
          ...session,
          area: options[0].label,
          placeHint: options[0].label,
          candidateServiceIds: pool.map((s) => s.service_id),
        },
        services,
        reply
          || composeReply(session, {
            avail: `Services available in ${options[0].label}.`,
          }).text,
      );
    }
    const { text, opener } = composeReply(session, {
      avail: scopedCity
        ? `Areas available in ${scopedCity}.`
        : 'Areas available.',
      ask: 'Which area do you need?',
    });
    return {
      step: 'pick_area',
      botText: preferEngineCopy(reply, text),
      options,
      allowMulti: true,
      session: stampReplyMeta(
        {
          ...session,
          candidateServiceIds: pool.map((s) => s.service_id),
          needsContinueConfirm: false,
        },
        opener,
      ),
    };
  }

  // types
  const exact = scopedMed && isExactCatalogMedium(scopedMed, services);
  const options = (
    exact
      ? uniqueTypeOnlyOptions(pool, scopedMed)
      : uniqueMediumLabelsWithExamples(pool)
  ).slice(0, 40);
  if (!options.length) {
    return startCatalogueBrowse('services', session, services, reply);
  }
  if (options.length === 1) {
    return advanceFunnel(
      {
        ...session,
        medium: canonicalizeServiceName(options[0].medium || scopedMed || ''),
        mediumType: options[0].mediumType
          ? canonicalizeServiceName(options[0].mediumType)
          : session.mediumType,
        typesResolved: true,
        browseToken: canonicalizeServiceName(options[0].medium || scopedMed || ''),
        candidateServiceIds: pool.map((s) => s.service_id),
      },
      services,
      reply,
    );
  }
  const typeAsk = copyAskType(
    scopedMed || undefined,
    session,
    scopedCity || session.city || null,
  );
  return {
    step: 'pick_type',
    botText: preferEngineCopy(reply, typeAsk),
    options,
    allowMulti: true,
    session: stampReplyMeta(
      {
        ...session,
        candidateServiceIds: pool.map((s) => s.service_id),
        needsContinueConfirm: false,
      },
      '',
    ),
  };
}

/** Labels for every collected batch line (not just the last). */
function collectedServiceLabels(
  rows: ConfirmationRow[] | undefined,
): string | null {
  if (!rows?.length) return null;
  const names = [
    ...new Set(
      rows
        .map((r) => (r.service || '').split(/[·—–]/)[0].trim())
        .filter(Boolean),
    ),
  ];
  if (!names.length) return null;
  if (names.length <= 8) return names.join(', ');
  return `${names.slice(0, 6).join(', ')} +${names.length - 6} more`;
}

/** @deprecated Prefer collectedServiceLabels for batch "Added …" copy. */
function lastCollectedServiceLabel(
  rows: ConfirmationRow[] | undefined,
): string | null {
  return collectedServiceLabels(rows);
}

/**
 * Batch handoff: what we locked → what’s next (conversational).
 * Prefer "Now choosing …" — avoid "Next — Auto" (reads like "next auto").
 */
function formatBatchServiceList(labels: string[]): string {
  if (labels.length <= 1) return labels[0] || 'services';
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

function copyBatchMultiServiceIntro(labels: string[]): string {
  if (labels.length < 2) return '';
  const n = labels.length;
  const countWord =
    n === 2 ? 'two'
      : n === 3 ? 'three'
        : n === 4 ? 'four'
          : String(n);
  const first = labels[0];
  const rest = labels.slice(1);
  let followed: string;
  if (rest.length === 1) {
    followed = `the ${rest[0]} service`;
  } else if (rest.length === 2) {
    followed = `the ${rest[0]} service and the ${rest[1]} service`;
  } else {
    followed = `${rest
      .slice(0, -1)
      .map((l) => `the ${l} service`)
      .join(', ')}, and the ${rest[rest.length - 1]} service`;
  }
  return (
    `We found ${countWord} services for your request. `
    + `Let's check the ${first} service first, followed by ${followed}.`
  );
}

function copySoleLocationConfirm(location: string): string {
  const loc = (location || '').trim() || 'this location';
  return (
    `This service is available only at ${loc}. `
    + 'If this location is suitable, you can continue; otherwise, you can quit.'
  );
}

function copyBatchSkipCitiesContinue(
  serviceLabels: string[],
  deadCities: string[],
  continueCity: string,
): string {
  const svc = formatBatchServiceList(serviceLabels);
  const dead = formatBatchServiceList(deadCities);
  const verb = serviceLabels.length === 1 ? "isn't" : "aren't";
  return `${svc} ${verb} in ${dead}. Continuing in ${continueCity}.`;
}

function copyBatchStart(city: string, count: number, firstLabel: string, allLabels?: string[]): string {
  void count;
  const intro = allLabels && allLabels.length >= 2
    ? copyBatchMultiServiceIntro(allLabels)
    : '';
  const ask = copyAskType(firstLabel, null, city);
  return intro ? compactFunnelReply(intro, ask) : ask;
}

/**
 * Batch handoff: what we locked → what’s next (conversational).
 * Prefer "Now choosing …" — avoid "Next — Auto" (reads like "next auto").
 */
function copyBatchNextService(opts: {
  finishedLabel?: string | null;
  nextLabel: string;
  city?: string;
  remainingAfter: number;
}): string {
  void opts.finishedLabel;
  const where = opts.city ? ` in ${opts.city}` : '';
  return `Now choosing ${opts.nextLabel}${where}.`;
}

function copyBatchStepWhy(step: ProgressiveStep | string | undefined): string {
  switch (step) {
    case 'pick_type':
      return 'I have the below options for you.';
    case 'pick_area':
      return 'Which area do you need?';
    case 'pick_direction':
      return 'Which location do you need?';
    case 'pick_city':
      return 'Which city do you need?';
    default:
      return '';
  }
}

function withBatchStepPrompt(
  result: ProgressiveTurnResult,
  handoff: string,
): ProgressiveTurnResult {
  const trimmed = handoff.trim();
  if (!trimmed) return result;
  // Prefer short handoff + why (avoid stacking long paragraphs)
  if (result.step === 'min_qty_confirm' || result.step === 'quote_ready') {
    return result;
  }
  // Batch intro + sole-location Continue/Quit (req 1 + 2)
  if (result.step === 'single_location_confirm') {
    if (!trimmed) return result;
    if (/available only at/i.test(trimmed)) {
      return { ...result, botText: trimmed };
    }
    return { ...result, botText: compactFunnelReply(trimmed, result.botText) };
  }
  // Type chips → full understand + options copy (with city when locked)
  if (result.step === 'pick_type') {
    const med = result.session.browseToken || result.session.medium || '';
    const typeAsk = copyAskType(med, result.session);
    const choosing = replyLines(trimmed).find((line) => /^now choosing\b/i.test(line));
    if (choosing) {
      const city = (result.session.city || '').trim();
      const line2 = city
        ? `I have the below options for you in ${city}.`
        : 'I have the below options for you.';
      return { ...result, botText: compactFunnelReply(choosing, line2) };
    }
    // Handoff already is a full type ask / auto-added ask — keep if it matches template
    if (/i understand you'?re looking for advertising services/i.test(trimmed)) {
      return { ...result, botText: trimmed };
    }
    return { ...result, botText: typeAsk };
  }
  const why = copyBatchStepWhy(result.step);
  const choosing = replyLines(trimmed).find((line) => /^now choosing\b/i.test(line));
  // Keep the current service on line 1; put the step ask on line 2.
  if (choosing && why) {
    return { ...result, botText: compactFunnelReply(choosing, why) };
  }
  // Handoff already includes the ask ("which Bus option?")
  if (/\bwhich\b.+\boption\b/i.test(trimmed)) {
    return { ...result, botText: trimmed };
  }
  if (!why) return { ...result, botText: choosing || trimmed };
  return {
    ...result,
    botText: joinNoteAndAsk(choosing || trimmed, why),
  };
}

type BatchWorkItem = {
  medium: string;
  browseToken?: string;
  qty: number | null;
  city?: string;
  area?: string;
  mediumType?: string;
  candidateServiceIds?: string[];
};

function poolForBatchWork(services: DbService[], w: BatchWorkItem): DbService[] {
  let pool = w.candidateServiceIds?.length
    ? services.filter((s) => w.candidateServiceIds!.includes(s.service_id))
    : [...services];
  const token = w.browseToken || w.medium;
  if (w.medium && isExactCatalogMedium(w.medium, services)) {
    const exact = filterByExactMedium(pool, w.medium);
    if (exact.length) pool = exact;
  } else if (token) {
    const browse = filterForBrowseOrFamily(pool, token);
    if (browse.length) pool = browse;
  }
  if (w.city) {
    const scoped = pool.filter((s) => serviceMatchesCityLabel(s, w.city!));
    // City named on the work item → never fall back to other metros
    return scoped;
  }
  return pool;
}

/**
 * Auto-resolve a batch work item when every funnel step has 0/1 DB option.
 * Returns null if any step has 2+ choices (must ask the user).
 */
function tryAutoResolveBatchWork(
  w: BatchWorkItem,
  services: DbService[],
): { reps: DbService[]; label: string; city?: string } | null {
  let pool = poolForBatchWork(services, w);
  if (!pool.length) return null;

  let medium = canonicalizeServiceName(w.medium);
  let mediumType: string | undefined;

  if (!isExactCatalogMedium(medium, services)) {
    const familyTok = canonicalizeServiceName(w.browseToken || medium);
    if (isMetroSegmentToken(familyTok)) {
      pool = mergeMetroFamilyServices(services, pool);
    }
    const mediums = uniqueMediumOnlyOptions(pool);
    if (mediums.length > 1) return null;
    if (mediums.length === 1) {
      medium = canonicalizeServiceName(mediums[0].medium || medium);
      const exact = filterByExactMedium(pool, medium);
      if (exact.length) pool = exact;
    } else {
      const familyOpts = uniqueMediumLabelsWithExamples(pool);
      if (familyOpts.length > 1) return null;
      if (familyOpts.length === 1) {
        medium = canonicalizeServiceName(familyOpts[0].medium || medium);
        mediumType = familyOpts[0].mediumType
          ? canonicalizeServiceName(familyOpts[0].mediumType)
          : undefined;
      }
    }
  }

  const types = uniqueTypeOnlyOptions(pool, medium);
  if (types.length > 1) return null;
  if (types.length === 1) {
    mediumType = canonicalizeServiceName(types[0].mediumType || types[0].label);
    const typed = pool.filter((s) => {
      const got = getMediumTypeFromDb(s);
      return !!got && canonicalizeServiceName(got) === mediumType;
    });
    if (typed.length) pool = typed;
  }

  let city = w.city;
  const cities = uniqueCityOptionsFromPool(pool, medium);
  if (!city) {
    if (cities.length > 1) return null;
    if (cities.length === 1) city = cities[0].city || cities[0].label;
  }
  if (city) {
    const scoped = pool.filter((s) => serviceMatchesCityLabel(s, city!));
    // Locked city with zero inventory → do not auto-add from another city
    if (!scoped.length) return null;
    pool = scoped;
  }

  const areas = uniqueAreaOptionsFromPool(pool, city, medium);
  if (areas.length > 1) return null;
  if (areas.length === 1) {
    const aKey = canonicalizeServiceName(areas[0].label);
    const narrowed = pool.filter(
      (s) => canonicalizeServiceName(getFunnelAreaLabel(s) || '') === aKey,
    );
    if (narrowed.length) pool = narrowed;
  }

  const withDir = pool.filter(hasRealSiteDirection);
  const packageRows = pool.filter(isCityPackageRow);
  const dirKeys = [
    ...new Set(
      withDir
        .map((s) => canonicalizeServiceName(getDirectionLabel(s) || ''))
        .filter(Boolean),
    ),
  ];
  // Sites + city package still need a picker — not a silent single-rep collapse
  if (dirKeys.length > 1 || (dirKeys.length >= 1 && packageRows.length >= 1)) {
    return null;
  }

  const rep = (dirKeys.length === 1 ? withDir[0] : undefined)
    || (packageRows.length ? pickPreferredDbService(packageRows) || packageRows[0] : undefined)
    || pool[0];
  if (!rep) return null;

  const label = mediumType
    ? `${titleCase(medium)} — ${titleCase(mediumType)}`
    : titleCase(w.browseToken || medium);

  return { reps: [rep], label, city };
}

/**
 * Split batch work: auto-add skippable services, keep only items that need a choice.
 */
function partitionBatchWork(
  workItems: BatchWorkItem[],
  services: DbService[],
  session: ProgressiveSession,
  qtyByServiceId: Record<string, number>,
): {
  needAsk: BatchWorkItem[];
  seedRows: ConfirmationRow[];
  seedIds: string[];
  autoLabels: string[];
} {
  const needAsk: BatchWorkItem[] = [];
  const autoLabels: string[] = [];
  let seedRows: ConfirmationRow[] = [...(session.collectedRows || [])];
  let seedIds: string[] = [...(session.collectedServiceIds || [])];

  for (const w of workItems) {
    const resolved = tryAutoResolveBatchWork(w, services);
    if (!resolved) {
      needAsk.push(w);
      continue;
    }
    autoLabels.push(resolved.label);
    const built = buildRowsForServices(
      resolved.reps,
      w.qty,
      session.durationText,
      session.originalText,
      {
        ...qtyByServiceId,
        ...Object.fromEntries(
          resolved.reps.map((r) => [r.service_id, w.qty ?? qtyByServiceId[r.service_id]]),
        ),
      },
      w.city || session.city,
    );
    seedRows = [...seedRows, ...built.rows];
    seedIds = [...seedIds, ...resolved.reps.map((r) => r.service_id)];
  }

  return { needAsk, seedRows, seedIds, autoLabels };
}

/**
 * Start multi-service batch: first work item enters the funnel; rest stay on workQueue.
 * Never auto-seed later services into collectedRows — process one service at a time.
 */
function launchSequentialBatchWork(
  workItems: BatchWorkItem[],
  segments: BatchSegment[] | undefined,
  session: ProgressiveSession,
  services: DbService[],
  opts: {
    reply?: string | null;
    unavailableNote?: string;
    availLabels?: string[];
    missingLabels?: string[];
    qtyByServiceId?: Record<string, number>;
    batchUnavailableLabels?: string[];
    lockedCity?: string;
    autoLabels?: string[];
  },
): ProgressiveTurnResult {
  if (!workItems.length) {
    return {
      step: 'no_match',
      botText: opts.unavailableNote || copyUnknownService(),
      options: [],
      session,
    };
  }

  const [askFirst, ...askRest] = workItems;
  const qtyByServiceId = opts.qtyByServiceId || { ...(session.qtyByServiceId || {}) };
  const availLabels = opts.availLabels
    || workItems.map((w) => titleCase(w.browseToken || w.medium));
  const firstLabel = titleCase(askFirst.browseToken || askFirst.medium);
  const sessionCity = opts.lockedCity || askFirst.city;

  const askLine = opts.autoLabels?.length
    ? copyBatchAutoAddedThenAsk(opts.autoLabels, firstLabel, sessionCity, availLabels)
    : sessionCity
      ? copyBatchStart(sessionCity, workItems.length, firstLabel, availLabels)
      : copyBatchAutoAddedThenAsk([], firstLabel, undefined, availLabels);

  // Explicit Mobile Van variants go through the normal funnel (city auto-lock →
  // "Now choosing …"). Mid-turn auto-add left bot text on Mobile Van while
  // chips asked No Parking.

  let intro = '';
  if (opts.unavailableNote) {
    intro = joinNoteAndAsk(opts.unavailableNote, askLine);
  } else if (opts.missingLabels?.length) {
    intro = joinNoteAndAsk(`Couldn't match ${opts.missingLabels[0]}.`, askLine);
  } else {
    intro = askLine;
  }

  const exactKey = resolveExactMediumKey(askFirst.medium, services);
  const result = startMediumFlow(
    exactKey || askFirst.medium,
    {
      ...session,
      city: sessionCity,
      medium: exactKey || undefined,
      browseToken: askFirst.browseToken || askFirst.medium,
      mediumType: askFirst.mediumType,
      typesResolved: askFirst.mediumType ? true : undefined,
      qty: askFirst.qty,
      qtyByServiceId,
      segments,
      candidateServiceIds: askFirst.candidateServiceIds,
      workQueue: askRest,
      collectedRows: [...(session.collectedRows || [])],
      collectedServiceIds: [...(session.collectedServiceIds || [])],
      pendingMedia: [],
      pendingCityQueue: undefined,
      needsContinueConfirm: false,
      area: undefined,
      placeHint: undefined,
      directionHint: undefined,
      batchGroupMap: undefined,
      batchServiceLabels: availLabels,
      batchUnavailableLabels: opts.batchUnavailableLabels,
      batchUnavailableNote: opts.unavailableNote,
      batchUnavailableSpoken: false,
    },
    services,
    opts.reply || intro.trim(),
  );
  const noted = withBatchUnavailableNote(result.botText, {
    ...result.session,
    batchUnavailableNote: opts.unavailableNote || result.session.batchUnavailableNote,
    batchUnavailableSpoken: false,
  });
  // If startMediumFlow already advanced to the next batch service (e.g. Mobile Van
  // auto-locked city → Now choosing No Parking), do NOT overwrite chips' ask with
  // the stale "Starting Mobile Van…" intro.
  const resultToken = canonicalizeServiceName(
    result.session.browseToken || result.session.medium || '',
  );
  const askToken = canonicalizeServiceName(askFirst.browseToken || askFirst.medium);
  const advancedPastFirst =
    !!resultToken
    && !!askToken
    && resultToken !== askToken
    && !resultToken.startsWith(`${askToken} `)
    && !askToken.startsWith(`${resultToken} `);
  if (advancedPastFirst) {
    return {
      ...result,
      botText: noted.botText,
      session: {
        ...noted.session,
        batchServiceLabels: availLabels,
        batchUnavailableLabels: opts.batchUnavailableLabels,
        batchUnavailableNote: opts.unavailableNote,
      },
    };
  }
  const prompted = withBatchStepPrompt(
    { ...result, botText: noted.botText, session: noted.session },
    intro.trim(),
  );
  const spokenIntro = availLabels.length >= 2;
  return {
    ...prompted,
    session: {
      ...prompted.session,
      batchServiceLabels: availLabels,
      batchUnavailableLabels: opts.batchUnavailableLabels,
      batchUnavailableNote: opts.unavailableNote,
      batchIntroSpoken: spokenIntro || prompted.session.batchIntroSpoken,
    },
  };
}

function copyBatchAutoAddedThenAsk(
  autoLabels: string[],
  nextLabel: string,
  city?: string,
  allLabels?: string[],
): string {
  const intro = !autoLabels.length && allLabels && allLabels.length >= 2
    ? copyBatchMultiServiceIntro(allLabels)
    : '';
  if (autoLabels.length) {
    const where = city ? ` in ${city}` : '';
    const body = compactFunnelReply(
      `${formatBatchServiceList(autoLabels)} added${where}.`,
      copyAskType(nextLabel, null, city).split('\n').slice(-1)[0],
    );
    return intro ? compactFunnelReply(intro, body) : body;
  }
  const ask = copyAskType(nextLabel, null, city);
  return intro ? compactFunnelReply(intro, ask) : ask;
}

function matchKnownCityLabel(value: string): string | null {
  const lower = value.toLowerCase().trim();
  if (!lower) return null;
  const exact = REAL_CITY_KEYS.find((c) => lower === c);
  if (exact) return exact.charAt(0).toUpperCase() + exact.slice(1);
  // "Chennai North" ok — but not "PAN India (except Mumbai)" via substring
  const prefixed = REAL_CITY_KEYS.find(
    (c) =>
      lower.startsWith(`${c} `)
      || lower.startsWith(`${c},`)
      || lower.startsWith(`${c}-`)
      || lower.startsWith(`${c}/`),
  );
  if (prefixed) return prefixed.charAt(0).toUpperCase() + prefixed.slice(1);
  return null;
}

function isKnownCityKey(value: string): boolean {
  return !!matchKnownCityLabel(value);
}

function metaFieldClean(value: unknown): string | null {
  const s = String(value ?? '').trim();
  if (!s || s.toUpperCase() === 'NA') return null;
  return s;
}

/** Raw metadata.city (may be a metro OR a locality like Padur). */
function getMetaCityRaw(svc: DbService): string | null {
  return metaFieldClean((svc.metadata as { city?: string } | undefined)?.city);
}

/**
 * City for funnel chips / locks — what the DB actually stores.
 * 1) metadata.city as-is (OMR, Padur, Chennai, …)
 * 2) if blank → area_name / area
 * Never invent a metro (Chennai) when the row only has OMR/Padur.
 */
function funnelCityFromDb(svc: DbService): string | null {
  const raw = getMetaCityRaw(svc);
  if (raw && !isNumericOnlyLabel(raw) && !isDirectionLikeLabel(raw)) {
    return titleCase(raw);
  }
  const area = getMetaAreaRaw(svc);
  if (area && !isNumericOnlyLabel(area) && !isDirectionLikeLabel(area)) {
    return titleCase(area);
  }
  return null;
}

/**
 * Neighbourhood-level area from metadata.area / area_name.
 * Skips numeric-only values (size/rate codes like "1000", "400") — those are not places.
 * Does NOT include direction_remarks (street-level; used in direction step).
 */
function getMetaAreaRaw(svc: DbService): string | null {
  const meta = svc.metadata as {
    area?: string;
    area_name?: string;
    direction_remarks?: string;
  } | undefined;
  const raw = metaFieldClean(meta?.area) || metaFieldClean(meta?.area_name);
  if (!raw || isNumericOnlyLabel(raw)) return null;
  return raw;
}

/** True when the label is only digits / measurements — not a real place name. */
function isNumericOnlyLabel(value: string): boolean {
  const t = value.trim();
  if (!t) return true;
  // "1000", "400", "12x8", "20 x 10"
  if (/^\d+(\.\d+)?$/.test(t)) return true;
  if (/^\d+\s*[x×]\s*\d+$/i.test(t)) return true;
  if (/^\d+(\s*(ft|feet|m|meter|metres|sq|sqft|cm))?$/i.test(t)) return true;
  return false;
}

/**
 * Street/direction label for the final "which direction?" step.
 * Returns direction_remarks only when it is a real value.
 */
export function getDirectionLabel(svc: DbService): string | null {
  const meta = svc.metadata as { direction_remarks?: string } | undefined;
  return metaFieldClean(meta?.direction_remarks);
}

/**
 * True when direction_remarks is a real site line — not blank/NA and not a
 * city-name echo (`direction_remarks: "chennai"` while city is Chennai).
 * City-level package rows fail this check and are offered separately.
 */
export function hasRealSiteDirection(svc: DbService): boolean {
  const dir = getDirectionLabel(svc);
  if (!dir) return false;
  const d = canonicalizeServiceName(dir);
  if (!d) return false;
  const city = canonicalizeServiceName(
    getMetaCityRaw(svc) || funnelCityFromDb(svc) || '',
  );
  if (city && d === city) return false;
  const area = canonicalizeServiceName(getMetaAreaRaw(svc) || '');
  // area + direction both echo the metro city → still not a site
  if (city && area === city && d === city) return false;
  return true;
}

/** Quotable row with no real site direction — city / statewide package. */
function isCityPackageRow(svc: DbService): boolean {
  return hasQuotablePricing(svc) && !hasRealSiteDirection(svc);
}

/**
 * candidateServiceIds often lists only street sites. Pull matching city-package
 * rows back from the full catalog for the locked medium + city.
 */
function mergeSessionCityPackages(
  pool: DbService[],
  services: DbService[],
  session: ProgressiveSession,
): DbService[] {
  const med = session.medium || session.browseToken;
  if (!med || !session.city) return pool;

  const seen = new Set(pool.map((s) => s.service_id));
  const extras: DbService[] = [];
  const exact = isExactCatalogMedium(med, services);

  for (const s of services) {
    if (seen.has(s.service_id)) continue;
    if (!isCityPackageRow(s)) continue;
    if (!serviceMatchesSessionCity(s, session.city, session)) continue;
    if (exact) {
      if (!filterByExactMedium([s], med).length) continue;
    } else if (!filterForBrowseOrFamily([s], med).length) {
      continue;
    }
    extras.push(s);
    seen.add(s.service_id);
  }
  return extras.length ? [...pool, ...extras] : pool;
}

/** Chip label for a city-package row — DB medium + city only. */
function cityPackageChipLabel(svc: DbService): string {
  const medium = titleCase(
    getMediumKey(svc) || formatServiceDisplayName(svc) || svc.service_name || 'Service',
  );
  const city = funnelCityFromDb(svc) || extractRealCityFromDbService(svc);
  if (city && canonicalizeServiceName(city) !== canonicalizeServiceName(medium)) {
    return `${medium} · ${titleCase(city)}`;
  }
  return medium;
}

/** Stable key for duplicate DB chips; does not merge different words or labels. */
function dbChipValueKey(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Identity for DB field values: preserve case and wording exactly. */
function exactDbValueKey(value: string): string {
  return value.trim();
}

/** Long road / direction-style labels — not city or area chips. */
function isDirectionLikeLabel(value: string): boolean {
  const t = value.trim();
  if (!t) return true;
  if (/\b(towards|toward|opp\.?|opposite)\b/i.test(t)) return true;
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length >= 6) return true;
  if ((t.match(/,/g) || []).length >= 1 && words.length >= 4) return true;
  return false;
}

/**
 * City for funnel chips — metadata.city as stored (Pallavaram, Chennai, …).
 * Does not require KNOWN_CITY_LIST. Skips NA / direction-like junk.
 */
export function getDbCityLabel(svc: DbService): string | null {
  const raw = getMetaCityRaw(svc);
  if (!raw || isNumericOnlyLabel(raw) || isDirectionLikeLabel(raw)) return null;
  // Preserve the catalog value; do not collapse it into a hardcoded metro.
  return titleCase(raw);
}

/**
 * When vendor rows put a locality in metadata.city (Padur, Vadapalani…)
 * instead of a metro, return that locality.
 * @deprecated Prefer getDbCityLabel for city chips; kept for locality browse.
 */
function getLocalityFromMetaCity(svc: DbService): string | null {
  const raw = getMetaCityRaw(svc);
  if (!raw) return null;
  if (matchKnownCityLabel(raw)) return null;
  if (isDirectionLikeLabel(raw)) return null;
  return titleCase(raw);
}

/** service_id city token — ignore "...-except-mumbai" false hits. */
function serviceIdHasRealCityToken(sid: string, city: string): boolean {
  if (
    sid.endsWith(`-except-${city}`)
    || sid.includes(`-except-${city}-`)
    || sid.includes(`-except-${city}`)
  ) {
    return false;
  }
  return sid.endsWith(`-${city}`) || sid.includes(`-${city}-`);
}

/** Real city only (Chennai/Madurai…) — never area names like Anna Nagar / Padur. */
export function extractRealCityFromDbService(svc: DbService): string | null {
  const metaCity = getMetaCityRaw(svc);
  if (metaCity) {
    const known = matchKnownCityLabel(metaCity);
    if (known) return known;
  }

  const locs: string[] = svc.metadata?.locations || [];
  for (const loc of locs) {
    const known = matchKnownCityLabel(loc);
    if (known) return known;
  }

  const sid = (svc.service_id || '').toLowerCase();
  for (const city of REAL_CITY_KEYS) {
    if (serviceIdHasRealCityToken(sid, city)) {
      return city.charAt(0).toUpperCase() + city.slice(1);
    }
  }

  // Doc name: exact/prefix only — never includes() ("…except Mumbai" ≠ Mumbai)
  const docName = (svc.document_name || '').toLowerCase();
  const docKnown = matchKnownCityLabel(docName);
  if (docKnown) return docKnown;

  // Fall back to shared extractor, then drop if not a known city key
  const loose = extractCityFromDbService(svc);
  if (loose && REAL_CITY_KEYS.includes(loose.toLowerCase())) return loose;
  return null;
}

/** Distinct cities for funnel — raw DB city (else area_name), no metro invent. */
export function getCatalogCities(services: DbService[]): string[] {
  const set = new Set<string>();
  for (const s of services) {
    const c = funnelCityFromDb(s);
    if (c) set.add(c);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function titleCaseCityKey(key: string): string {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function parseQtyFromText(text: string): number | null {
  if (!hasExplicitQty(text)) return null;
  // Prefer leading qty: "50 bus" not "3 months" alone
  const leading = text.match(/^\s*(\d+)\b/);
  if (leading) {
    const n = parseInt(leading[1], 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  // "bus 50" style (number not part of a duration)
  const mid = text.match(/\b(\d+)\b(?!\s*(?:days?|months?|weeks?)\b)/i);
  if (mid) {
    const n = parseInt(mid[1], 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** True only when user typed a count (not only "3 months"). */
export function hasExplicitQty(text: string): boolean {
  const withoutDuration = text.replace(/\b\d+\s*(days?|months?|weeks?)\b/gi, ' ');
  return /\b\d+\b/.test(withoutDuration);
}

function isSmallTalk(text: string): ProgressiveTurnResult | null {
  const t = text.trim();
  if (!t) return null;

  const session: ProgressiveSession = { originalText: t, qty: null };

  if (/^(hi|hello|hey|hii|hai|hlo|helo|howdy|yo|hola)[\s!.]*$/i.test(t)
    || /^(good\s+(morning|afternoon|evening))[\s!.]*$/i.test(t)) {
    return {
      step: 'small_talk',
      botText: copyGreeting(t),
      options: [],
      session,
    };
  }

  if (/^(thanks|thank\s*you|thx|ty)[\s!.]*$/i.test(t)) {
    return {
      step: 'small_talk',
      botText: compactFunnelReply("You're welcome!", 'Which service do you need?'),
      options: [],
      session,
    };
  }

  if (/^(help|how\s+(does\s+this\s+work|to\s+use)|what\s+can\s+you\s+do)[\s?.!]*$/i.test(t)) {
    return {
      step: 'small_talk',
      botText: compactFunnelReply('Tell me the service or city you need.'),
      options: [],
      session,
    };
  }

  // Incomplete: "i need a", "i want", "looking for"
  if (/^(i\s+)?(need|want|looking\s+for)\s*(a|an|some)?\s*$/i.test(t)) {
    return {
      step: 'small_talk',
      botText: 'Which service do you need?',
      options: [],
      session,
    };
  }

  return null;
}

export function parseDurationFromText(text: string): string | null {
  const m = text.match(/\b(\d+)\s*(days?|months?|weeks?)\b/i);
  return m ? `${m[1]} ${m[2].toLowerCase()}` : null;
}

/**
 * Read an explicitly requested location without deciding whether it exists.
 * The value is validated against the DB by the caller; this only prevents an
 * unknown location from silently becoming "no location".
 */
function extractExplicitLocationPhrase(
  text: string,
  services: DbService[] = [],
): string | null {
  // Service-segment parsing has priority. If a multi-service request already
  // contains a DB-backed city (for example, both segments resolve to Chennai),
  // never reinterpret the service wording after "for" as a place.
  if (
    services.length > 0
    && parseServiceSegments(text, services).some((segment) => !!segment.city)
  ) {
    return null;
  }

  // A valid DB city later in the same quote phrase means `for` is introducing
  // services, e.g. "quote for no parking boards and hoarding in Chennai".
  // Do not reinterpret the service text before that city as a location.
  if (/\bfor\b/i.test(text) && detectCityInText(text, services)) {
    return null;
  }

  // `for` commonly introduces the requested service:
  // "quote for no parking boards and hoarding in Chennai".
  // Resolve the complete remainder before extracting a place, otherwise the
  // first service phrase can be incorrectly reported as a location.
  const stripped = stripQuoteFiller(normalizeSegmentPhrase(text));
  const forMatch = stripped.match(/\bfor\s+(.+?)\s*$/i);
  const forRemainder = forMatch?.[1]?.trim();
  if (forRemainder && services.length > 0) {
    const remainderCity = detectCityInText(forRemainder, services);
    if (
      matchSegmentHits(services, forRemainder, remainderCity)
        .length > 0
      || parseServiceSegments(forRemainder, services).length >= 1
      || isServiceLikeLocationValue(forRemainder, services)
    ) {
      return null;
    }
  }

  const match = stripped.match(
    // "for Kaniyakumari" is also a location form in quote requests
    // ("bus and auto for Kaniyakumari"). The boundary prevents duration
    // phrases such as "for 5 months" from being treated as locations.
    /\b(?:in|at|near|around|for)\s+([a-z][a-z\s.-]*?)(?=$|[,.!?]|\s+\d|\s+(?:for|with|and)\b)/i,
  );
  const value = match?.[1]?.trim().replace(/\s+/g, ' ');
  const valueKey = canonicalizeServiceName(value || '');
  const valueWords = valueKey.split(/\s+/).filter((word) => word.length >= 2);
  const isCatalogService = services.some((service) => {
    const serviceKey = canonicalizeServiceName(
      (service.service_name || '').split(/[·—–|]/)[0] || '',
    );
    if (serviceKey === valueKey) return true;
    const hay = canonicalizeServiceName(
      `${getMediumKey(service)} ${(service.service_name || '').split(/[·—–|]/)[0] || ''}`,
    ).split(/\s+/);
    return valueWords.length > 1 && valueWords.every((word) => hay.includes(word));
  });
  const isCatalogMediaPhrase =
    !!value && services.length > 0 && detectMediaLocal(value, services).length > 0;
  // "quote for Metro Station Branding" uses "for" before a service, not a
  // location. Only an unmatched phrase can continue as an explicit place.
  if (isCatalogService || isCatalogMediaPhrase) return null;
  return value && value.length >= 3 ? value : null;
}

/** A near/around phrase is an area/place request, not a city lock. */
function extractExplicitAreaPhrase(text: string): string | null {
  const match = text.match(
    /\b(?:near|around|nearby|close\s+to)\s+([a-z][a-z\s.-]*?)(?=$|[,.!?]|\s+\d|\s+(?:for|with|and)\b)/i,
  );
  const value = match?.[1]?.trim().replace(/\s+/g, ' ');
  return value && value.length >= 3 ? value : null;
}

export function detectCityInText(text: string, services?: DbService[]): string | null {
  const all = detectCitiesInText(text, services);
  if (all[0]) return all[0];
  return null;
}

/**
 * Place name to geocode via Nominatim when not already a catalog/metro city.
 * "bus semi in puliyangudi" → Puliyangudi. Skips multi-city lists and service phrases.
 * Also: "services in avinasi" / bare "avinasi" (no media words).
 */
export function extractGeocodePlaceHint(
  text: string,
  services: DbService[],
): string | null {
  const known = detectCityInText(text, services);
  if (known) return known;
  const cleaned = stripQuoteFiller(normalizeSegmentPhrase(text)).trim();
  if (!cleaned) return null;

  const takePlace = (raw: string): string | null => {
    const place = raw.replace(/[.!?]+$/g, '').replace(/\s+/g, ' ').trim();
    if (place.length < 3) return null;
    if (/\band\b|,|&|\+/.test(place)) return null;
    if (detectMediaLocal(place, services).length > 0) return null;
    if (detectCityInText(place, services)) return detectCityInText(place, services);
    return titleCase(place);
  };

  // "services in avinasi" / "options near avinashi"
  const svcIn = cleaned.match(
    /\b(?:services?|options?)\s+(?:in|at|near|around)\s+([a-z][a-z\s.'-]{2,40}?)\s*$/i,
  );
  if (svcIn) {
    const hit = takePlace(svcIn[1]!);
    if (hit) return hit;
  }

  const m = cleaned.match(/\b(?:in|at|near)\s+([a-z][a-z\s.'-]{2,40}?)\s*$/i);
  if (m) {
    const hit = takePlace(m[1]!);
    if (hit) return hit;
  }

  // Bare place token (avinasi) — no media, no qty, short phrase
  if (
    detectMediaLocal(cleaned, services).length === 0
    && !/\d/.test(cleaned)
    && !detectCatalogueBrowseQuery(cleaned)
    && cleaned.split(/\s+/).filter(Boolean).length <= 4
    && !/\b(and|,|&|\+|quote|generate|please|hello|hi|thanks|thank)\b/i.test(cleaned)
  ) {
    return takePlace(cleaned);
  }

  return null;
}


/**
 * Match a catalog metadata.city label in free text (DB-backed only).
 * Used so non-metro inventory cities still drive CITY CHANGE, not area change.
 */
export function detectDbCityInText(text: string, services: DbService[]): string | null {
  if (!text?.trim() || !services?.length) return null;
  const lower = text.toLowerCase();
  const labels = new Map<string, string>();
  for (const s of services) {
    // Build the location vocabulary from the same DB-backed fields used by
    // city filtering. This keeps typed locations such as Dubai discoverable
    // without requiring a hardcoded city list.
    const rawLabels = [
      getDbCityLabel(s),
      funnelCityFromDb(s),
      getMetaAreaRaw(s),
    ].filter(Boolean) as string[];
    for (const raw of rawLabels) {
      if (isNumericOnlyLabel(raw) || isDirectionLikeLabel(raw)) continue;
      const key = canonicalizeServiceName(raw);
      if (!key || key.length < 3) continue;
      labels.set(key, titleCase(raw));
    }
  }
  const keys = [...labels.keys()].sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const re = new RegExp(
      `\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
      'i',
    );
    if (re.test(lower)) return labels.get(key) || null;
  }
  return null;
}

/** Cities named in text, using the active DB catalog when available. */
export function detectCitiesInText(text: string, services?: DbService[]): string[] {
  const lower = text.toLowerCase();
  type Hit = { label: string; index: number };
  const hits: Hit[] = [];
  const seen = new Set<string>();

  const consider = (raw: string, label: string) => {
    const re = new RegExp(`\\b${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const m = re.exec(lower);
    if (!m) return;
    const k = canonicalizeServiceName(label);
    if (seen.has(k)) return;
    seen.add(k);
    hits.push({ label, index: m.index });
  };

  const keys = [...REAL_CITY_KEYS].sort((a, b) => b.length - a.length);
  for (const city of keys) {
    consider(city, titleCaseCityKey(city));
  }
  const typoKeys = Object.keys(CITY_TYPO_ALIASES).sort((a, b) => b.length - a.length);
  for (const typo of typoKeys) {
    const canonical = CITY_TYPO_ALIASES[typo]!;
    consider(typo, titleCaseCityKey(canonical));
  }

  // Catalog values are authoritative for non-metro cities such as Chittoor.
  // This supplements the legacy metro/typo vocabulary without inventing or
  // normalizing a DB city into another label.
  if (services?.length) {
    const dbLabels = new Map<string, string>();
    for (const service of services) {
      const label = funnelCityFromDb(service);
      if (!label) continue;
      const key = canonicalizeServiceName(label);
      if (key) dbLabels.set(key, label);
    }
    for (const [key, label] of dbLabels) {
      consider(key, label);
    }
  }

  return hits.sort((a, b) => a.index - b.index).map((h) => h.label);
}

/**
 * Shared multi-city list for the whole batch: "bus and auto in madurai and chennai".
 * Returns null for per-service cities: "cab madurai and auto in chennai".
 */
function extractExplicitSharedLocationValues(
  text: string,
  segments: BatchSegment[],
  services: DbService[],
): string[] | null {
  // Resolve the location clause before comma/and service splitting. This is
  // important for "auto and cab in madurai, dubai": Dubai is a location even
  // when it is not present in the DB and must never become a service segment.
  // Strip "quote for …" first — otherwise "give quote for bus and auto" treats
  // Bus/Auto as cities ("Not offering Bus or Auto in Bus or Auto").
  const normalized = stripQuoteFiller(normalizeSegmentPhrase(text));
  const match = normalized.match(/\b(in|at|for)\s+(.+?)\s*$/i);
  if (!match || segments.length < 2) return null;

  const preposition = (match[1] || '').toLowerCase();
  const prefix = match.index != null ? normalized.slice(0, match.index).trim() : '';
  // `for` introduces services unless a catalog service already precedes it
  // ("bus and auto for Chennai and Madurai").
  if (preposition === 'for' && detectMediaLocal(prefix, services).length === 0) {
    return null;
  }

  const clause = match[2]
    .replace(/[.!?]+$/g, '')
    .trim();
  if (!clause || /^\d+\s*(?:days?|weeks?|months?)$/i.test(clause)) return null;

  const values = clause
    .split(/\s*(?:,|\band\b|&|\+)\s*/i)
    .map((value) => value.trim())
    .filter((value) => /^[a-z][a-z\s.-]{2,}$/i.test(value));
  if (values.length < 2) return null;

  // A multi-value clause is a shared location list unless a value is a catalog
  // service / family token (bus, auto). Do not use broad browse matching for
  // unknown places such as Dubai — those must remain locations.
  if (values.some((value) => isServiceLikeLocationValue(value, services))) {
    return null;
  }

  return [...new Map(
    values.map((value) => [canonicalizeServiceName(value), titleCase(value)] as const),
  ).values()];
}

function isServiceLikeLocationValue(value: string, services: DbService[]): boolean {
  const key = canonicalizeServiceName(value);
  if (!key) return false;
  if (FAMILY_NEEDS_ADS_WORD.has(key)) return true;
  if (isExactCatalogMedium(value, services)) return true;
  return detectMediaLocal(value, services).length > 0;
}

function extractSharedBatchCities(
  text: string,
  segments: BatchSegment[],
  services?: DbService[],
): string[] | null {
  const explicitLocations = services
    ? extractExplicitSharedLocationValues(text, segments, services)
    : null;
  if (explicitLocations?.length) return explicitLocations;

  const cities = detectCitiesInText(text, services);
  if (cities.length < 2) return null;

  const segsWithCity = segments.filter((s) => !!s.city);
  const uniqueSegCities = [
    ...new Map(
      segsWithCity.map((s) => [canonicalizeServiceName(s.city!), s.city!] as const),
    ).values(),
  ];
  // Different services already tagged with different cities → per-segment
  // (e.g. "cab madurai and auto in chennai"), even if another segment has no city.
  if (uniqueSegCities.length >= 2) {
    return null;
  }
  return cities;
}

/** Cache localities per services array identity (avoids rebuild on every detect). */
let _localityCacheRef: DbService[] | null = null;
let _localityCache: string[] = [];

/** Distinct localities / areas from DB (Padur, Saidapet, … — not metro cities or service types). */
export function getCatalogLocalities(services: DbService[]): string[] {
  if (services === _localityCacheRef) return _localityCache;

  const mediumKeys = new Set<string>();
  for (const m of getCatalogTypeKeys(services)) {
    const key = canonicalizeServiceName(m);
    if (!key) continue;
    mediumKeys.add(key);
    const first = key.split(/\s+/)[0];
    if (first) mediumKeys.add(first);
  }

  // Labels that appear as metadata.city but never as area_name are cities
  // (Tirupathi / Chittoor), not localities — keep them out of area matching.
  const areaKeys = new Set<string>();
  for (const s of services) {
    const a = getMetaAreaRaw(s);
    if (a) areaKeys.add(canonicalizeServiceName(a));
  }
  const cityOnlyKeys = new Set<string>();
  for (const s of services) {
    const c = getMetaCityRaw(s);
    if (!c) continue;
    const ck = canonicalizeServiceName(c);
    if (ck && !areaKeys.has(ck) && !matchKnownCityLabel(c)) {
      cityOnlyKeys.add(ck);
    }
  }

  const set = new Set<string>();
  const addIfPlace = (raw: string | null | undefined) => {
    if (!raw || isNumericOnlyLabel(raw) || matchKnownCityLabel(raw)) return;
    const key = canonicalizeServiceName(raw);
    if (!key) return;
    if (cityOnlyKeys.has(key)) return;
    const first = key.split(/\s+/)[0] || '';
    // Cheap medium-token check only (no O(n) family filter per label)
    if (mediumKeys.has(key) || (first.length >= 3 && mediumKeys.has(first))) return;
    set.add(titleCase(raw));
  };

  for (const s of services) {
    addIfPlace(getMetaCityRaw(s));
    addIfPlace(getMetaAreaRaw(s));
    addIfPlace(getLocalityFromMetaCity(s));
    // NEVER index direction_remarks — "TOWARDS VADAPALANI" must not create a Vadapalani place.
  }

  _localityCacheRef = services;
  _localityCache = [...set].sort((a, b) => a.localeCompare(b));
  return _localityCache;
}

/** Place prepositions/cues — strip before locality prefix match ("near ecr" → ecr). */
const PLACE_CUE_WORDS = new Set([
  'near', 'around', 'nearby', 'beside', 'opposite', 'opp', 'at', 'in', 'for',
  'towards', 'toward', 'close', 'to',
]);

/** Detect a DB locality/area name in free text (e.g. "saidapet", "muttukadu", "near ecr"). */
export function detectLocalityInText(text: string, services: DbService[]): string | null {
  const words = extractQueryWords(text).filter((w) => !STOP_WORDS.has(w));
  // Fast path: if this is clearly a medium/type word, never treat as locality
  if (words.length === 1) {
    const w = words[0];
    if (filterByMediumFamily(services, w).length > 0) return null;
    const mediumKeys = getCatalogTypeKeys(services).map((m) => canonicalizeServiceName(m));
    if (mediumKeys.some((m) => m === w || m.startsWith(`${w} `) || m.split(/\s+/)[0] === w)) {
      return null;
    }
  }

  const lower = text.toLowerCase();
  const keys = getCatalogLocalities(services)
    .map((l) => l.toLowerCase())
    .filter((l) => l.length >= 3 && !isNumericOnlyLabel(l))
    .sort((a, b) => b.length - a.length);
  for (const loc of keys) {
    if (new RegExp(`\\b${loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) {
      return titleCase(loc);
    }
  }

  // Core place token after stripping "near" / "in" / … so "near ecr" → ecr → ECR Road
  const coreWords = words.filter((w) => !PLACE_CUE_WORDS.has(w));

  // Unique leading-token / prefix match against catalog localities (DB-driven only).
  // e.g. user "ecr" or "near ecr" → sole catalog area "ECR Road" when that is the only hit.
  if (coreWords.length === 1) {
    const w = coreWords[0];
    if (w.length >= 3) {
      const hits: string[] = [];
      for (const loc of keys) {
        const locKey = canonicalizeServiceName(loc);
        const first = locKey.split(/\s+/).filter(Boolean)[0] || locKey;
        if (first === w || locKey === w || locKey.startsWith(`${w} `)) {
          hits.push(titleCase(loc));
        }
      }
      const uniqKeys = [...new Set(hits.map((h) => canonicalizeServiceName(h)))];
      if (uniqKeys.length === 1) {
        return hits.find((h) => canonicalizeServiceName(h) === uniqKeys[0]) || hits[0];
      }
    }
  }

  // Fallback: single query word appears inside area / locality only (never direction_remarks).
  // Prefer the FULL place label (Gandhi Nagar), never return the partial word alone.
  if (coreWords.length === 1) {
    const w = coreWords[0];
    if (w.length < 4) return null;
    const re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const exact = new Set<string>();
    const partial = new Set<string>();
    for (const s of services) {
      const area = getMetaAreaRaw(s) || getLocalityFromMetaCity(s);
      if (area && re.test(area)) {
        if (canonicalizeServiceName(area) === w) exact.add(titleCase(area));
        else partial.add(titleCase(area));
      }
    }
    if (exact.size === 1) return [...exact][0];
    if (exact.size === 0 && partial.size === 1) return [...partial][0];
    return null;
  }
  return null;
}

function filterByLocality(services: DbService[], locality: string): DbService[] {
  const a = canonicalizeServiceName(locality);
  if (!a) return [];
  const aRe = new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  return services.filter((s) => {
    const label = canonicalizeServiceName(getAreaLabel(s) || '');
    const loc = canonicalizeServiceName(getLocalityFromMetaCity(s) || '');
    const meta = canonicalizeServiceName(getMetaCityRaw(s) || '');
    const area = canonicalizeServiceName(getMetaAreaRaw(s) || '');
    // Place match = area / locality / city only — NEVER direction_remarks
    // ("…TOWARDS VADAPALANI" ≠ service in Vadapalani)
    return label === a || loc === a || meta === a || area === a
      || aRe.test(label) || aRe.test(loc) || aRe.test(meta) || aRe.test(area);
  });
}

/** Medium (or full catalog) rows that match a place/locality label. */
function poolAtLocalityForMedium(
  services: DbService[],
  medium: string | undefined,
  locality: string,
): DbService[] {
  const pool = medium ? filterForBrowseOrFamily(services, medium) : services;
  return filterByLocality(pool, locality);
}

/** True when locked city still has inventory for this medium at the named place. */
function localityCompatibleWithCity(
  services: DbService[],
  medium: string | undefined,
  city: string,
  locality: string,
): boolean {
  const atPlace = poolAtLocalityForMedium(services, medium, locality);
  if (!atPlace.length) return false;
  return atPlace.some((s) => serviceMatchesCityLabel(s, city));
}

/**
 * When place changes to a locality outside the locked city, pick the sole DB city
 * under that place (or the city label that equals the locality, e.g. OMR).
 */
function inferCityForLocality(
  services: DbService[],
  medium: string | undefined,
  locality: string,
): string | undefined {
  const atPlace = poolAtLocalityForMedium(services, medium, locality);
  const seen = new Set<string>();
  const cities: string[] = [];
  for (const s of atPlace) {
    const c = funnelCityFromDb(s);
    if (!c) continue;
    const k = canonicalizeServiceName(c);
    if (seen.has(k)) continue;
    seen.add(k);
    cities.push(c);
  }
  if (cities.length === 1) return cities[0];
  const locKey = canonicalizeServiceName(locality);
  return cities.find((c) => canonicalizeServiceName(c) === locKey);
}

/**
 * Road-corridor / direction fallback REMOVED — place match = city or area_name only.
 * Discard type/area ask copy when the pool is empty (would show text with no chips).
 */
function isAskStepReplyWithoutOptions(reply?: string | null): boolean {
  if (!reply) return false;
  return (
    /which type should I quote/i.test(reply)
    || /has more than one option/i.test(reply)
    || /which of these types fits/i.test(reply)
    || /happy to quote/i.test(reply)
    || /fits your brief/i.test(reply)
    || /which (?:area|city|service)/i.test(reply)
    || /pick the site/i.test(reply)
    || /which site\(s\) fit/i.test(reply)
    || /which option would you like/i.test(reply)
    || /looking at .+\. happy to quote/i.test(reply)
  );
}

/** Locality-only (or metro-only) → funnel asks City (if many) → Service → Type → … */
function startPlaceTypeBrowse(
  place: string,
  isMetroCity: boolean,
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  // Place-first: always list services at this place. Never keep a prior medium
  // (that caused "not providing this service in Vadapalani/ECR" with empty chips).
  const sess: ProgressiveSession = {
    ...session,
    medium: undefined,
    browseToken: undefined,
    mediumType: undefined,
    typesResolved: undefined,
    directionHint: undefined,
    workQueue: undefined,
    pendingCityQueue: undefined,
    segments: undefined,
    candidateServiceIds: undefined,
    qty: null,
    qtyByServiceId: undefined,
  };

  const resolved = session.resolvedLocation;
  let hits: DbService[] = [];
  if (resolved) {
    // Library town/district (Avinashi): list services that cover that geography,
    // preferring parent-city inventory over every statewide TN row.
    const covered = services.filter(
      (s) => hasQuotablePricing(s) && serviceCoversResolvedLocation(s, resolved),
    );
    hits = preferResolvedCoveragePool(covered, resolved);
  }
  if (!hits.length) {
    hits = isMetroCity
      ? filterByCity(services, place, resolved)
      : filterByLocality(services, place);
  }
  if (!hits.length) {
    const errKey = `place:${canonicalizeServiceName(place)}`;
    // Place-only miss → do not dump the nationwide catalogue when library said
    // the place is outside coverage (Kudiri). Offer empty / soft ask only.
    const options = resolved
      ? []
      : uniqueMediumOnlyOptions(services).slice(0, 24);
    return {
      step: options.length ? 'pick_type' : 'no_match',
      botText:
        reply
        || composeReply(sess, {
          avail: `Not providing services near ${place}.`,
          ask: options.length
            ? 'Which service do you need?'
            : 'Please try another area.',
          preferredOpeners: [''],
        }).text,
      options,
      allowMulti: options.length > 0,
      session: stampReplyMeta(
        {
          ...sess,
          city: isMetroCity ? place : sess.city,
          area: isMetroCity ? sess.area : place,
          placeHint: isMetroCity ? sess.placeHint : place,
          resolvedLocation: resolved || undefined,
        },
        '',
        errKey,
      ),
    };
  }
  // Multi-city for this place → ask DB city values (OMR / Padur / Chennai as stored)
  // Library-resolved towns: never set area=Avinashi (not in DB) — lock/ask parent cities only.
  const libraryScoped = !!resolved;
  if (!isMetroCity || libraryScoped) {
    const cityMap = uniqueFunnelCityLabels(hits);
    const cities = [...cityMap.values()];
    if (cities.length > 1) {
      const cityOpts = uniqueCityOptionsFromPool(hits);
      const { text, opener } = composeReply(sess, {
        avail: `Services near ${place} in more locations.`,
        ask: 'Which city do you need?',
      });
      return {
        step: 'pick_city',
        botText: reply || text,
        options: cityOpts,
        allowMulti: true,
        session: stampReplyMeta(
          {
            ...sess,
            area: libraryScoped ? undefined : place,
            placeHint: libraryScoped ? undefined : place,
            resolvedLocation: resolved || undefined,
            needsContinueConfirm: false,
            candidateServiceIds: hits.map((h) => h.service_id),
          },
          opener,
        ),
      };
    }
    if (cities.length === 1) {
      return advanceFunnel(
        {
          ...sess,
          area: libraryScoped ? undefined : place,
          placeHint: libraryScoped ? undefined : place,
          city: cities[0],
          resolvedLocation: resolved || undefined,
          needsContinueConfirm: !libraryScoped,
          candidateServiceIds: hits.map((h) => h.service_id),
        },
        services,
        reply || copyPlaceServices(place, sess),
        { allowAutoFinalize: false },
      );
    }
  }

  const mediumOpts = uniqueMediumOnlyOptions(hits);
  const placeReply =
    reply
    || (mediumOpts.length === 1
      ? copySingleServiceAtPlace(
        mediumOpts[0].medium || mediumOpts[0].label,
        place,
        sess,
      )
      : copyPlaceServices(place, sess));

  const soleCity =
    libraryScoped && uniqueFunnelCityLabels(hits).size === 1
      ? [...uniqueFunnelCityLabels(hits).values()][0]
      : undefined;

  return advanceFunnel(
    {
      ...sess,
      // Metro typed as city; place names stay as area/placeHint — city chips use DB values later
      // Library towns: lock sole parent city; never glue area=town.
      city: isMetroCity ? place : (soleCity || sess.city),
      area: isMetroCity || libraryScoped ? sess.area : place,
      placeHint: isMetroCity || libraryScoped ? sess.placeHint : place,
      resolvedLocation: resolved || undefined,
      medium:
        mediumOpts.length === 1
          ? canonicalizeServiceName(mediumOpts[0].medium || '')
          : undefined,
      browseToken:
        mediumOpts.length === 1
          ? canonicalizeServiceName(mediumOpts[0].medium || '')
          : undefined,
      pendingMedia: [],
      candidateServiceIds: hits.map((s) => s.service_id),
      needsContinueConfirm: !libraryScoped,
      pendingCityQueue: undefined,
      workQueue: undefined,
      collectedRows: [],
      collectedServiceIds: [],
    },
    services,
    placeReply,
    { allowAutoFinalize: false },
  );
}

/**
 * Chip thumbnail URL from DB metadata — prefer reference image, else first images[].
 * Returns undefined when none (chip stays text-only).
 */
export function getChipImageUrl(svc: DbService | null | undefined): string | undefined {
  if (!svc) return undefined;
  const meta = svc.metadata;
  if (!meta) return undefined;
  const images = meta.images;
  if (Array.isArray(images) && images.length > 0) {
    const ref = images.find((i) => {
      const t = (i.type || '').toLowerCase();
      return t === 'reference' || t === 'reference_image' || t.includes('ref');
    });
    const url = resolveMediaUrl(ref?.url || images[0]?.url);
    if (url) return url;
  }
  const single = meta.reference_image;
  if (typeof single === 'string') return resolveMediaUrl(single);
  return undefined;
}

/** First available reference image in a row group. */
function firstChipImage(rows: DbService[]): string | undefined {
  for (const s of rows) {
    const url = getChipImageUrl(s);
    if (url) return url;
  }
  return undefined;
}

/**
 * Prefer the first reference image from THIS chip's own matching DB rows.
 * Area/direction/medium lists always show a thumb when that group has an image —
 * never borrow another area/direction's image, and never hide thumbs just because
 * the next funnel step still has 2+ options.
 *
 * `next` is retained for call-site clarity / future tightening; uniqueness is
 * no longer required for showing a thumbnail.
 */
function chipImageIfUniqueNext(
  rows: DbService[],
  _next: 'city' | 'area' | 'direction' | 'site',
): string | undefined {
  if (!rows.length) return undefined;
  return firstChipImage(rows);
}

export function getMediumKey(svc: DbService | null | undefined): string {
  if (!svc) return 'service';
  const meta = svc.metadata as { medium?: string; medium_type?: string } | undefined;
  const medium = String(meta?.medium || '').trim();
  if (medium && medium.toUpperCase() !== 'NA') {
    return canonicalizeServiceName(medium.split(/[·|]/)[0] || medium);
  }
  // When medium is absent, preserve the complete DB service label as the
  // catalog medium. Reducing it to the first word makes related products
  // indistinguishable and prevents exact full-name matching.
  const name = (svc.service_name || '').split(/[·|]/)[0] || '';
  const fullName = canonicalizeServiceName(name);
  if (fullName) return fullName;
  const sid = (svc.service_id || '').toLowerCase();
  return sid.split('-')[0] || 'service';
}

/**
 * DB medium_type for funnel Type step — metadata.medium_type only.
 * Skip blank / NA / direction-like junk; never invent from service_id or whitelist.
 */
export function getMediumTypeFromDb(svc: DbService | null | undefined): string | null {
  if (!svc) return null;
  const meta = svc.metadata as {
    medium_type?: string;
    mediumType?: string;
    type_of_medium?: string;
  } | undefined;
  const raw = String(
    meta?.medium_type || meta?.mediumType || meta?.type_of_medium || '',
  ).trim();
  if (!raw || raw.toUpperCase() === 'NA') return null;
  // Pricing-mode flags are not funnel Type chips
  if (isNonTypeMediumType(raw)) return null;
  const cleaned = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Direction text wrongly stored as medium_type — not a Type chip
  if (isDirectionLikeLabel(cleaned) || cleaned.split(/\s+/).length > 6) return null;
  return titleCase(cleaned);
}

/**
 * Detect catalog medium_type in free text (Frontlit / Nonlit / …).
 * Scoped to medium when provided; DB values only — never invent types.
 */
export function detectMediumTypeInText(
  text: string,
  services: DbService[],
  medium?: string | null,
): string | null {
  if (!text?.trim() || !services?.length) return null;
  const pool = medium
    ? filterForBrowseOrFamily(services, medium)
    : services;
  const scoped = pool.length ? pool : services;
  const labels = new Map<string, string>();
  for (const s of scoped) {
    const t = getMediumTypeFromDb(s);
    if (!t) continue;
    const key = canonicalizeServiceName(t);
    if (!key || key.length < 3) continue;
    labels.set(key, t);
  }
  if (!labels.size) return null;
  const lower = text.toLowerCase();
  const keys = [...labels.keys()].sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const re = new RegExp(
      `\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
      'i',
    );
    if (re.test(lower)) return labels.get(key) || null;
  }
  return null;
}

/**
 * Detect a complete catalog medium + DB type phrase in one user turn.
 *
 * This is intentionally DB-driven and conservative. It lets inputs such as
 * "Bus Semi Branding" and "Mobile Van Non LED" lock the service and type
 * together, while a bare "Bus" or "Mobile Van" continues through the normal
 * family funnel.
 */
function detectExactCatalogSelection(
  text: string,
  services: DbService[],
): { medium: string; mediumType?: string } | null {
  const query = canonicalizeServiceName(text);
  if (!query) return null;

  // Mobile Van LED and Non LED are sibling catalog services. Resolve the
  // explicit variant before broader medium/type matching can merge them.
  const mobileVanVariant = query.match(/\bmobile\s+van\s+(non\s+led|led)\b/i)?.[1];
  if (mobileVanVariant) {
    const wantsNonLed = canonicalizeServiceName(mobileVanVariant) === 'non led';
    const variantMatches = services.filter((service) => {
      const haystack = canonicalizeServiceName([
        service.service_name || '',
        getMediumKey(service),
        getMediumTypeFromDb(service) || '',
        service.service_id || '',
      ].join(' '));
      const isNonLed = /\bnon\s+led\b/i.test(haystack);
      const hasLed = /\bled\b/i.test(haystack);
      return /\bmobile\s+van\b/i.test(haystack)
        && (wantsNonLed ? isNonLed : hasLed && !isNonLed);
    });
    const selected = pickPreferredDbService(variantMatches);
    if (selected) {
      return {
        medium: getMediumKey(selected),
        mediumType: getMediumTypeFromDb(selected) || undefined,
      };
    }
  }

  const candidates = services
    .map((service) => {
      const medium = getMediumKey(service);
      const mediumType = getMediumTypeFromDb(service);
      const mediumKey = canonicalizeServiceName(medium);
      const typeKey = mediumType ? canonicalizeServiceName(mediumType) : '';
      const serviceName = canonicalizeServiceName(
        (service.service_name || '').split(/[·|]/)[0] || '',
      );
      // A bare medium must not inherit the type from whichever vendor row
      // happens to be encountered first. For example, "hoarding" must remain
      // untyped even when the first DB row is Nonlit; the funnel must still
      // ask for Frontlit/Nonlit. A type is locked only when it is explicit in
      // the matched service phrase.
      const phrases = [
        { phrase: mediumKey, explicitType: false },
        {
          phrase: serviceName,
          explicitType: !!typeKey && serviceName.includes(typeKey),
        },
        {
          phrase: [
            mediumKey,
            typeKey && !mediumKey.includes(typeKey) ? typeKey : '',
          ]
            .filter(Boolean)
            .join(' ')
            .trim(),
          explicitType: !!typeKey,
        },
      ].filter((candidate) => candidate.phrase.length > 0);
      return phrases.map(({ phrase, explicitType }) => ({
        medium,
        mediumType: explicitType ? mediumType || undefined : undefined,
        phrase,
      }));
    })
    .flat()
    .filter((candidate) => candidate.phrase.length > 0)
    .sort((a, b) => b.phrase.length - a.phrase.length);

  for (const candidate of candidates) {
    const escaped = candidate.phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (
      new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'i').test(query)
    ) {
      return {
        medium: candidate.medium,
        mediumType: candidate.mediumType,
      };
    }
  }

  return null;
}

/** Parse `medium:Foo` or `medium:Foo|elevated` chip ids. */
function parseMediumChipToken(token: string): { medium: string; mediumType?: string } {
  const raw = token.trim();
  const pipe = raw.indexOf('|');
  if (pipe >= 0) {
    const medium = raw.slice(0, pipe).trim();
    const mediumType = raw.slice(pipe + 1).trim();
    return { medium, mediumType: mediumType || undefined };
  }
  return { medium: raw };
}

function serviceMatchesMediumChip(
  svc: DbService,
  chip: { medium: string; mediumType?: string },
): boolean {
  const mk = canonicalizeServiceName(getMediumKey(svc));
  const want = canonicalizeServiceName(chip.medium);
  if (!want) return false;
  const mediumOk =
    mk === want
    || isSameMediumFamily(mk, want)
    || canonicalizeServiceName(formatServiceDisplayName(svc)).includes(want);
  if (!mediumOk) return false;
  if (!chip.mediumType) return true;
  const got = getMediumTypeFromDb(svc);
  if (!got) return false;
  return canonicalizeServiceName(got) === canonicalizeServiceName(chip.mediumType);
}

export function getAreaLabel(svc: DbService): string | null {
  // Prefer explicit area fields (including metadata.area from vendor_rate_chunks)
  const fromMeta = getMetaAreaRaw(svc);
  if (fromMeta) return fromMeta;

  // Locality wrongly stored in metadata.city (Padur, Vadapalani, …)
  const locality = getLocalityFromMetaCity(svc);
  if (locality) return locality;

  // Parse trailing location from service_id: medium-city-area_slug
  // e.g. appartment_demo-padur-happiness_to → Padur
  const sid = (svc.service_id || '').toLowerCase().replace(/_/g, '-');
  if (!sid) return null;
  const city = (extractRealCityFromDbService(svc) || '').toLowerCase();
  const medium = getMediumKey(svc).replace(/\s+/g, '-');
  let rest = sid;
  if (city && rest.includes(`-${city}-`)) {
    rest = rest.slice(rest.indexOf(`-${city}-`) + city.length + 2);
  } else if (city && rest.endsWith(`-${city}`)) {
    return null;
  } else if (medium && rest.startsWith(`${medium}-`)) {
    rest = rest.slice(medium.length + 1);
    if (city && rest.startsWith(`${city}-`)) rest = rest.slice(city.length + 1);
    else if (city && rest === city) return null;
  } else {
    const parts = sid.split('-').filter(Boolean);
    // Drop leading medium-ish tokens until we hit a locality candidate
    if (parts.length >= 2) {
      const candidate = parts.find(
        (p, idx) => idx >= 1 && p.length >= 3 && !REAL_CITY_KEYS.includes(p) && !CLOUD_CITY_KEYS.includes(p),
      );
      if (candidate) return titleCase(candidate.replace(/_/g, ' '));
    }
  }
  rest = rest.replace(/^-+|-+$/g, '');
  if (!rest || rest.length < 3) return null;
  const firstSeg = rest.split('-')[0] || rest;
  if (CLOUD_CITY_KEYS.includes(firstSeg) || REAL_CITY_KEYS.includes(firstSeg) || (city && firstSeg === city)) {
    return null;
  }
  return titleCase(firstSeg.replace(/_/g, ' '));
}

/**
 * Display place for chips: localities as-is; metro+area as "Chennai · Area".
 */
function resolveDisplayPlace(
  svc: DbService,
  token: string,
): ProgressiveOption | null {
  const realCity = extractRealCityFromDbService(svc);
  const locality = getLocalityFromMetaCity(svc);
  const areaFromMeta = getMetaAreaRaw(svc);
  const area = areaFromMeta || (!locality ? getAreaLabel(svc) : null);

  // Locality stored as city → chip "Padur"
  if (locality) {
    const key = canonicalizeServiceName(locality);
    return {
      id: `place:locality|${key}`,
      label: locality,
      city: realCity || undefined,
      medium: token,
      imageUrl: getChipImageUrl(svc),
    };
  }

  if (realCity && area) {
    const areaKey = canonicalizeServiceName(area);
    return {
      id: `place:${realCity.toLowerCase()}|${areaKey}`,
      label: `${realCity} · ${area}`,
      city: realCity,
      medium: token,
      imageUrl: getChipImageUrl(svc),
    };
  }

  // Numeric-only or missing area → city chip only (direction asked later)
  if (realCity) {
    return {
      id: `city:${realCity.toLowerCase()}`,
      label: realCity,
      city: realCity,
      medium: token,
      // No thumb on city chips — keeps chat light
    };
  }

  // Last resort: any area-like label (skip numeric codes)
  const fallbackArea = getAreaLabel(svc);
  if (fallbackArea && !isNumericOnlyLabel(fallbackArea)) {
    const key = canonicalizeServiceName(fallbackArea);
    return {
      id: `place:locality|${key}`,
      label: fallbackArea,
      medium: token,
      imageUrl: getChipImageUrl(svc),
    };
  }

  return null;
}

export function friendlyServiceLabel(svc: DbService): string {
  const area = getAreaLabel(svc);
  const base = (svc.service_name || svc.service_id || 'Service').split('·')[0].trim();
  if (area && !canonicalizeServiceName(base).includes(canonicalizeServiceName(area))) {
    // Prefer short medium + area when name is huge
    const medium = titleCase(getMediumKey(svc));
    return `${medium} · ${area}`;
  }
  return base.length > 80 ? base.slice(0, 77) + '…' : base;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

function similarity(a: string, b: string): number {
  const ca = canonicalizeServiceName(a);
  const cb = canonicalizeServiceName(b);
  if (!ca || !cb) return 0;
  if (ca === cb) return 1;
  if (ca.includes(cb) || cb.includes(ca)) return 0.92;
  const dist = levenshtein(ca, cb);
  const maxLen = Math.max(ca.length, cb.length);
  return maxLen === 0 ? 0 : 1 - dist / maxLen;
}

/** English / filler words — never fuzzy-correct into a catalog medium. */
const SKIP_MEDIA_FUZZY = new Set([
  ...STOP_WORDS,
  'both', 'with', 'this', 'that', 'then', 'when', 'from', 'have', 'been', 'will',
  'near', 'only', 'just', 'also', 'more', 'less', 'next', 'last', 'good', 'best',
  'full', 'semi', 'site', 'area', 'city', 'place', 'road', 'street', 'gate',
  'inside', 'outside', 'court', 'stand', 'stop', 'home', 'unit', 'units',
]);

/** Catalog tokens safe for silent typo fix (full keys + first words, len ≥ 3). */
function getCatalogMediaCorrectTokens(services: DbService[]): string[] {
  const set = new Set<string>();
  for (const m of getCatalogTypeKeys(services)) {
    const key = canonicalizeServiceName(m);
    if (!key || key.length < 3) continue;
    set.add(key);
    const first = key.split(/\s+/).filter(Boolean)[0];
    if (first && first.length >= 3) set.add(first);
  }
  return [...set];
}

/** Min length before a user token may expand to a longer catalog first-token (news → newspaper). */
const CATALOG_MEDIA_PREFIX_MIN = 4;

/**
 * Join adjacent user words when the compacted form is a catalog medium token.
 * Example: "news paper" → "newspaper" when catalog has "newspaper insertion …".
 */
function compactAdjacentMediaAgainstCatalog(query: string, catalogTokens: string[]): string {
  const words = canonicalizeServiceName(query).split(/\s+/).filter(Boolean);
  if (words.length < 2) return words.join(' ');
  const tokenSet = new Set(catalogTokens);
  const compactSet = new Set(catalogTokens.map((c) => c.replace(/\s+/g, '')));
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    let used = 1;
    let best = words[i];
    for (let j = words.length; j >= i + 2; j--) {
      const glued = words.slice(i, j).join('');
      const spaced = words.slice(i, j).join(' ');
      if (tokenSet.has(spaced) || tokenSet.has(glued) || compactSet.has(glued)) {
        best = tokenSet.has(spaced) ? spaced : glued;
        used = j - i;
        break;
      }
    }
    out.push(best);
    i += used;
  }
  return out.join(' ');
}

/**
 * Expand a short user token to a unique catalog first-token it prefixes.
 * Ambiguous prefixes (two different first tokens) are left unchanged.
 */
function expandMediaPrefixAgainstCatalog(token: string, catalogTokens: string[]): string {
  const t = canonicalizeServiceName(token);
  if (!t || t.length < CATALOG_MEDIA_PREFIX_MIN) return t;
  if (catalogTokens.includes(t)) return t;
  const firsts = [...new Set(
    catalogTokens
      .map((c) => c.split(/\s+/).filter(Boolean)[0] || c)
      .filter((first) => first.startsWith(t) && first.length >= t.length),
  )];
  return firsts.length === 1 ? firsts[0] : t;
}

/** Compact split words and unique-prefix-expand against DB medium tokens. */
function rewriteQueryMediaAgainstCatalog(text: string, services: DbService[]): string {
  const catalogTokens = getCatalogMediaCorrectTokens(services);
  if (!catalogTokens.length) return canonicalizeServiceName(text);
  const compacted = compactAdjacentMediaAgainstCatalog(text, catalogTokens);
  return compacted
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => expandMediaPrefixAgainstCatalog(word, catalogTokens))
    .join(' ');
}

/**
 * Silent typo fix against catalog media tokens only (not cities / places / directions).
 * Returns corrected token or null if already exact / ambiguous / unsafe.
 */
function correctMediaTokenSilent(token: string, catalogTokens: string[]): string | null {
  const t = canonicalizeServiceName(token);
  if (!t || t.length < 4) return null;
  if (SKIP_MEDIA_FUZZY.has(t)) return null;
  if (catalogTokens.includes(t)) return null; // already good — no rewrite needed

  const maxD = t.length >= 7 ? 2 : 1;
  let best: string | null = null;
  let bestDist = Infinity;
  let ties = 0;
  for (const c of catalogTokens) {
    if (c.length < 3) continue;
    if (Math.abs(c.length - t.length) > maxD) continue;
    if (SKIP_MEDIA_FUZZY.has(c)) continue;
    const d = levenshtein(t, c);
    if (d === 0) return null;
    if (d > maxD) continue;
    if (d < bestDist) {
      bestDist = d;
      best = c;
      ties = 1;
    } else if (d === bestDist) {
      ties += 1;
    }
  }
  if (ties !== 1 || !best) return null;
  return best;
}

/**
 * Rewrite user text: fix media-word typos / plurals against catalog (silent).
 * Never touches city / locality / direction tokens (those aren't in catalogTokens).
 */
function softCorrectMediaWordsInText(text: string, services: DbService[]): string {
  if (!text.trim() || !services.length) return text;
  // Skip on long multi-service lists — levenshtein × every word freezes the tab
  const andCount = (text.match(/\band\b/gi) || []).length;
  if (andCount >= 3 || text.length > 180) return text;
  const catalogTokens = getCatalogMediaCorrectTokens(services);
  if (!catalogTokens.length) return text;

  return text.replace(/[A-Za-z][A-Za-z']+/g, (raw) => {
    if (raw.length < 4) return raw;
    const lower = raw.toLowerCase();
    if (SKIP_MEDIA_FUZZY.has(canonicalizeServiceName(lower))) return raw;
    // Already matches catalog (with plural/synonym normalize)
    const canon = canonicalizeServiceName(lower);
    if (catalogTokens.includes(canon)) {
      // If canonicalize changed spelling (hording→hoarding), rewrite to catalog form
      if (canon !== lower && canon.indexOf(' ') < 0) {
        return raw[0] === raw[0].toUpperCase()
          ? canon.charAt(0).toUpperCase() + canon.slice(1)
          : canon;
      }
      return raw;
    }
    const fixed = correctMediaTokenSilent(lower, catalogTokens);
    if (!fixed || fixed === canon) return raw;
    // Keep simple lower/Title casing
    if (raw === raw.toUpperCase() && raw.length > 1) return fixed.toUpperCase();
    if (raw[0] === raw[0].toUpperCase()) {
      return fixed.charAt(0).toUpperCase() + fixed.slice(1);
    }
    return fixed;
  });
}

/** True when service belongs to the given city label (DB city or area_name). */
function serviceMatchesCityLabel(
  svc: DbService,
  city: string,
  resolvedLocation?: ResolvedLocation | null,
): boolean {
  const requested = canonicalizeServiceName(city);
  if (!requested) return false;

  // City matching is catalog-driven and exact after normalization. A blank
  // metadata.city may use area_name because that is the value exposed as the
  // city/place chip. Do not consult REAL_CITY_KEYS, locations, documents,
  // direction text, or substring/regex fallbacks here.
  const dbCity = getMetaCityRaw(svc);
  const dbArea = getMetaAreaRaw(svc);
  const dbValue = dbCity || dbArea;
  if (dbValue && canonicalizeServiceName(dbValue) === requested) return true;

  // Nominatim hierarchy: statewide DB rows (e.g. Any City In Tamilnadu) cover
  // a resolved TN town such as Puliyangudi / Chennai — no hardcoded place lists.
  if (resolvedLocation && serviceCoversResolvedLocation(svc, resolvedLocation)) {
    return true;
  }
  return false;
}

/** City match using session.resolvedLocation when present. */
function serviceMatchesSessionCity(
  svc: DbService,
  city: string,
  session?: ProgressiveSession | null,
): boolean {
  return serviceMatchesCityLabel(svc, city, session?.resolvedLocation);
}

/**
 * Strict area validation for an explicitly requested place.
 * Unlike the general location matcher, this intentionally does not use the
 * parent city or service_id/direction text as an area fallback.
 */
function serviceMatchesExplicitArea(svc: DbService, area: string): boolean {
  const wanted = area.trim();
  if (!wanted) return false;
  return [getMetaAreaRaw(svc), getLocalityFromMetaCity(svc)]
    .filter(Boolean)
    .some((value) => areaDisplayKey(value as string) === areaDisplayKey(wanted));
}

function filterByCity(
  services: DbService[],
  city: string | null,
  resolvedLocation?: ResolvedLocation | null,
): DbService[] {
  if (!city) return services;
  return services.filter((s) => serviceMatchesCityLabel(s, city, resolvedLocation));
}

function matchServices(services: DbService[], words: string[], city: string | null): DbService[] {
  const scoped = filterByCity(services, city);
  if (words.length === 0) return [];
  const matched = scoped.filter((s) => serviceMatchesQuery(s, words));
  return matched;
}

/**
 * Browse match for user tokens like "bus" / "shelter" / "apartment".
 * Matches word boundary in medium + product name (includes Bus Shelter when asking "bus").
 * Also tolerates spelling variants (apartment ↔ appartment).
 */
function browseTokenVariants(token: string, services?: DbService[]): string[] {
  const t = canonicalizeServiceName(token);
  if (!t) return [];
  const out = new Set<string>([t]);
  if (t === 'apartment') out.add('appartment');
  if (t === 'appartment') out.add('apartment');
  // Silent typo → catalog token (hoardin → hoarding, buss already synonym)
  if (services?.length) {
    const catalogTokens = getCatalogMediaCorrectTokens(services);
    const compacted = compactAdjacentMediaAgainstCatalog(t, catalogTokens) || t;
    if (compacted) out.add(compacted);
    // Multi-word products ("bus shelter") must NOT add bare family parts ("bus") —
    // that pulled Bus Semi into shelter-only asks.
    if (!t.includes(' ')) {
      for (const part of compacted.split(/\s+/).filter(Boolean)) {
        out.add(expandMediaPrefixAgainstCatalog(part, catalogTokens));
      }
    } else {
      out.add(expandMediaPrefixAgainstCatalog(compacted, catalogTokens));
    }
    const fixed = correctMediaTokenSilent(t, catalogTokens);
    if (fixed) out.add(fixed);
  }
  // Plural form of each variant for regex without relying only on s?
  for (const v of [...out]) {
    if (!v.endsWith('s')) out.add(`${v}s`);
  }
  return [...out];
}

/** Trailing words that appear on many mediums — never treat as a family token alone. */
const GENERIC_MEDIUM_TAILS = new Set([
  'branding', 'advertising', 'panel', 'sticker', 'demo', 'pack', 'board',
  'lit', 'nonlit', 'full', 'semi', 'inside', 'wrap', 'screen', 'lobby', 'lift',
  'station', 'train', 'insertion', 'printing', 'only',
]);

/** True when word is a catalog medium / family token (metro, bus, hoarding, booth…). */
function isCatalogMediumToken(word: string, services: DbService[]): boolean {
  const w = canonicalizeServiceName(word);
  if (!w || w.length < 2) return false;
  if (GENERIC_MEDIUM_TAILS.has(w)) return false;
  const compact = w.replace(/\s+/g, '');
  return getCatalogTypeKeys(services).some((m) => {
    const key = canonicalizeServiceName(m);
    const parts = key.split(/\s+/).filter(Boolean);
    const first = parts[0] || key;
    // "booth" → Police Booth; "hoarding" → LED Hoarding; first-token families stay
    // "news" / "news paper" → newspaper insertion mediums via prefix or compact
    return (
      key === w
      || key.startsWith(`${w} `)
      || first === w
      || first === compact
      || (w.length >= CATALOG_MEDIA_PREFIX_MIN && first.startsWith(w))
      || (compact.length >= CATALOG_MEDIA_PREFIX_MIN && first.startsWith(compact))
      || (w.length >= 4 && parts.includes(w))
    );
  });
}

function filterByBrowseToken(services: DbService[], token: string): DbService[] {
  const variants = browseTokenVariants(token, services);
  if (!variants.length) return [];
  const res = variants.map(
    (v) => new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'i'),
  );
  // Short family tokens (metro, bus) — ONLY match medium / id / short name head.
  // Never scan long service_name lines that embed "Metro Station" in a bus-shelter title.
  const tok = canonicalizeServiceName(token);
  const shortFamily = tok.split(/\s+/).length === 1 && tok.length <= 8;
  return services.filter((s) => {
    const med = canonicalizeServiceName(getMediumKey(s));
    if (res.some((re) => re.test(med))) return true;
    const sid = canonicalizeServiceName(s.service_id || '');
    if (res.some((re) => re.test(sid))) return true;
    const nameRaw = (s.service_name || '').split(/[·—–|]/)[0] || '';
    const name = canonicalizeServiceName(nameRaw);
    if (shortFamily) {
      // First 3 tokens only ("metro station elevated", not full direction-in-name)
      const head = name.split(/\s+/).slice(0, 3).join(' ');
      return res.some((re) => re.test(head));
    }
    return res.some((re) => re.test(name));
  });
}

/** Prefer browse hits; fall back to strict family for exact medium chips. */
function filterForBrowseOrFamily(services: DbService[], token: string): DbService[] {
  const browse = filterByBrowseToken(services, token);
  const family = filterByMediumFamily(services, token);
  let hits = browse.length ? browse : family;
  const t = canonicalizeServiceName(token);
  // Multi-word product prefix ("bus shelter", "no parking"): keep only mediums
  // that are that product (or longer), never siblings ("bus semi").
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const prefixed = hits.filter((s) =>
      getCatalogMediumAliases(s).some(
        (alias) => alias === t || alias.startsWith(`${t} `),
      ),
    );
    if (prefixed.length) hits = prefixed;
  }
  // "metro" also covers Train Inside / Train Wrap (may not contain the word metro)
  if (t === 'metro' || t.startsWith('metro ')) {
    hits = mergeMetroFamilyServices(services, hits);
  }
  return hits;
}

/** Train Inside / Train Wrap + Metro Station variants under the metro family. */
function isMetroFamilyHay(hay: string): boolean {
  const h = canonicalizeServiceName(hay);
  if (/\bmetro\b/.test(h)) return true;
  if (/\btrain\s+inside\b/.test(h) || /\btrain\s+wrap\b/.test(h)) return true;
  if (/\btrain\b/.test(h) && /\b(inside|wrap)\b/.test(h)) return true;
  return false;
}

function mergeMetroFamilyServices(services: DbService[], base: DbService[]): DbService[] {
  const map = new Map(base.map((s) => [s.service_id, s]));
  for (const s of services) {
    if (map.has(s.service_id)) continue;
    const hay = `${getMediumKey(s)} ${(s.service_name || '').split(/[·—–|/]/)[0] || ''} ${s.service_id || ''}`;
    if (isMetroFamilyHay(hay)) map.set(s.service_id, s);
  }
  return [...map.values()];
}

function isMetroSegmentToken(token: string): boolean {
  const t = canonicalizeServiceName(token);
  return t === 'metro' || t.startsWith('metro ') || t === 'train' || t.startsWith('train ');
}

/** Soft ceiling — kept high enough for real multi-service quotes; chip caps prevent freezes. */
const MAX_BATCH_SEGMENTS = 20;

function normalizeSegmentPhrase(text: string): string {
  return text
    .replace(/mobile\s*vans?/gi, 'mobile van')
    .replace(/mobilevan/gi, 'mobile van')
    .replace(/awarness/gi, 'awareness')
    .replace(/elevetaed/gi, 'elevated')
    .replace(/app?art+ment/gi, 'apartment')
    // Product alias: "apartment screen" means the lobby-screen service,
    // not the separate apartment-lift service.
    .replace(/\bapartment\s+screen\b/gi, 'apartment lobby screen')
    // Glue fixes: "2and" / "100and" / "poster2 and" → proper spaces for qty+and splits
    .replace(/(\d)\s*(and|&|\+)\s*/gi, '$1 $2 ')
    .replace(/(\d)(and|&|\+)/gi, '$1 $2 ')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-zA-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalize joined spellings only for service-list parsing. */
function normalizeSegmentServiceWords(text: string): string {
  return text
    .replace(/\blamp[\s-]?post\b/gi, 'lamp post')
    .replace(/\blampost\b/gi, 'lamp post');
}

/** Match DB rows for a multi-word segment token (e.g. "bus semi", "apartment lift"). */
function matchSegmentHits(
  services: DbService[],
  token: string,
  city: string | null,
  resolvedLocation?: ResolvedLocation | null,
): DbService[] {
  const words = canonicalizeServiceName(normalizeSegmentPhrase(token))
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  if (!words.length) return [];

  // Narrow pool first (avoid O(all services × regex) on mega multi-service messages)
  let pool = services;
  const family = words[0];
  if (family.length >= 3) {
    const familyHits = filterForBrowseOrFamily(services, family);
    if (familyHits.length > 0 && familyHits.length < services.length) {
      pool = familyHits;
    }
  }

  const variantsByWord = words.map((w) => browseTokenVariants(w, services));
  let hits = pool.filter((s) => {
    const hay = canonicalizeServiceName(
      `${getMediumKey(s)} ${(s.service_name || '').split(/[·—–|]/)[0] || ''} ${s.service_id || ''}`,
    );
    return variantsByWord.every((variants) =>
      variants.some((v) => hay.includes(v)),
    );
  });

  if (!hits.length) {
    hits = filterByBrowseToken(services, words.join(' '));
  }
  // Do not fall back from a qualified phrase to its first family word.
  // "apartment screen" must not broaden into every Apartment service,
  // while a bare "apartment" query is handled by the family browse path.

  // Safe service-phrase fallback: when the user supplies the vehicle plus a
  // catalog qualifier ("auto sticker"), match every meaningful word against
  // the exact DB service row. This is deliberately before the city filter and
  // never invents a missing service; multiple matching rows remain multiple
  // choices for the normal funnel.
  if (words.length > 1) {
    const qualifiedHits = pool.filter((s) => {
      const hay = canonicalizeServiceName(
        `${getMediumKey(s)} ${(s.service_name || '').split(/[·—–|]/)[0] || ''}`,
      );
      return words.every((word) => hay.split(/\s+/).includes(word));
    });
    if (qualifiedHits.length > 0) {
      hits = qualifiedHits;
    } else if (words.length >= 3) {
      // User named a longer product ("bus semi wrap") that no row fully covers —
      // do not keep looser bus+semi siblings (Bus Semi Branding).
      hits = hits.filter((s) => {
        const hay = canonicalizeServiceName(
          `${getMediumKey(s)} ${(s.service_name || '').split(/[·—–|]/)[0] || ''}`,
        );
        return words.every((word) => hay.includes(word));
      });
    }
  }

  // Strict city lock: empty = not offered in this city (do not fall back to all cities).
  // Pass Nominatim hierarchy so statewide TN rows cover Chennai / Madurai / etc.
  if (city) {
    hits = hits.filter((s) => serviceMatchesCityLabel(s, city, resolvedLocation));
  }

  // "metro" segment → include Train Inside / Train Wrap even without the word "metro"
  if (isMetroSegmentToken(words.join(' ')) || isMetroSegmentToken(token)) {
    hits = mergeMetroFamilyServices(services, hits);
    if (city) {
      hits = hits.filter((s) => serviceMatchesCityLabel(s, city, resolvedLocation));
    }
  }
  return hits;
}

/** Drop "need a quote for / i want / please" filler so segments become "bus", not "need a quote for bus". */
function stripQuoteFiller(text: string): string {
  return text
    .replace(/\baquotes?\b/gi, 'quote')
    .replace(
      /\b((i\s+)?(need|want|looking\s+for|give(\s+me)?|get(\s+me)?|please)\s+)?(a\s+)?(quote|quotation|price|rates?)\s+(for|of)\b/gi,
      ' ',
    )
    .replace(/\b(i\s+)?(need|want|looking\s+for)\b/gi, ' ')
    .replace(/\b(please|kindly)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Compact segment token to catalog media (bus / auto) — never keep filler phrases. */
function refineSegmentToken(raw: string, services: DbService[]): string {
  const cleaned = stripQuoteFiller(raw)
    // Qty prefixes ("200 lamp post…") must not block catalog phrase match
    .replace(/^\d+\s*/u, '')
    .replace(/\b\d+\s*(days?|months?|weeks?)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanedKey = canonicalizeServiceName(cleaned);
  if (!cleanedKey) return cleanedKey;

  // Exact catalog medium key match
  const exactCatalogMedium = getCatalogTypeKeys(services).find(
    (medium) => canonicalizeServiceName(medium) === cleanedKey,
  );
  if (exactCatalogMedium) return exactCatalogMedium;

  // Longest unambiguous catalog medium covered by this phrase.
  // "lamp post sun pack with reeper" → Lamp Post Boards (Sun Pack) - With Reeper
  // "bus semi wrap" → Bus Semi Wrap (not Bus Semi Branding)
  // Ambiguous short families ("lamp post", "bus semi") stay unresolved → ask.
  const phraseHit = bestCatalogMediumForPhrase(cleanedKey, services);
  if (phraseHit) return phraseHit;

  const media = detectMediaLocal(cleaned, services);
  if (media.length >= 1) {
    const mediaKey = canonicalizeServiceName(media[0]);
    // Keep catalog qualifiers such as "sticker", "semi", or "back".
    // Previously "auto stickers" became only "auto" here, so the exact
    // catalog service "Auto Back Sticker" could never be selected.
    if (cleanedKey === mediaKey) return media[0];
  }
  const words = canonicalizeServiceName(cleaned)
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  if (words.length) {
    const joined = words.join(' ');
    const again = detectMediaLocal(joined, services);
    if (again.length >= 1) return again[0];
    return joined;
  }
  return cleanedKey;
}

/**
 * Resolve a multi-word user phrase to one catalog medium when the match is unique.
 * Requires 2+ query words so bare family tokens (bus / lamp) still ask.
 */
function bestCatalogMediumForPhrase(
  phraseKey: string,
  services: DbService[],
): string | null {
  const qWords = phraseKey.split(/\s+/).filter(Boolean);
  if (qWords.length < 2) return null;

  type Hit = { raw: string; key: string; score: number; qInC: boolean; cInQ: boolean };
  const hits: Hit[] = [];
  for (const raw of getCatalogTypeKeys(services)) {
    const key = canonicalizeServiceName(raw);
    if (!key || key.length < 4) continue;
    const cWords = key.split(/\s+/).filter(Boolean);
    if (cWords.length < 2) continue;
    const qInC = qWords.every((w) => cWords.includes(w));
    const cInQ = cWords.every((w) => qWords.includes(w));
    if (!qInC && !cInQ) continue;
    const score =
      (phraseKey === key ? 10000 : 0)
      + (qInC && cInQ ? 5000 : 0)
      + (cInQ ? 2000 : 0)
      + (qInC ? 1000 : 0)
      + key.length;
    hits.push({ raw, key, score, qInC, cInQ });
  }
  if (!hits.length) return null;

  // Bare family tokens ("mobile van", "no parking board") cover 2+ catalog
  // mediums via qInC. Prefer length alone would wrongly lock Non LED / Printing.
  // Only lock when the query uniquely identifies one medium (exact or cInQ),
  // or when exactly one medium covers all query words.
  const covering = hits.filter((h) => h.qInC);
  const coveringKeys = [...new Set(covering.map((h) => h.key))];
  if (coveringKeys.length > 1) {
    const precise = covering.filter((h) => h.cInQ || phraseKey === h.key);
    const preciseKeys = [...new Set(precise.map((h) => h.key))];
    if (preciseKeys.length === 1) return precise[0]!.raw;
    return null;
  }

  hits.sort((a, b) => b.score - a.score || b.key.length - a.key.length);
  const best = hits[0]!;
  if (hits.some((h, i) => i > 0 && h.score === best.score && h.key !== best.key)) {
    return null;
  }
  return best.raw;
}

/**
 * Preserve an explicit per-segment location even when it is not in the DB.
 * Example: "police in Dubai" must retain Dubai so it cannot be smeared with
 * the later valid city in "bus semi in Madurai".
 */
function extractUnknownExplicitSegmentCity(
  part: string,
  services: DbService[],
): string | null {
  const match = part.match(/\b(?:in|at|near|for)\s+([a-z][a-z\s.-]*?)\s*$/i);
  const value = match?.[1]?.trim().replace(/\s+/g, ' ');
  if (!value || value.length < 3 || /^\d+\s*(?:days?|weeks?|months?)$/i.test(value)) {
    return null;
  }
  if (detectCityInText(value, services) || detectLocalityInText(value, services)) {
    return null;
  }
  if (detectMediaLocal(value, services).length > 0) return null;
  return titleCase(value);
}

/**
 * Split "50 bus semi and 10 bus shelter and auto 100" into qty+token segments.
 * Returns [] when the message is not a multi-service list.
 * Shared city ("bus and auto in chennai") applies only when exactly one metro
 * is named across parts. Mixed ("cab madurai and auto in chennai") keeps per-part cities.
 * Unknown short tokens (e.g. trailing "gandhi") are omitted from segments
 * and returned via extractBatchPlaceHint().
 */
export function parseServiceSegments(text: string, services: DbService[]): BatchSegment[] {
  const normalized = normalizeSegmentServiceWords(
    stripQuoteFiller(normalizeSegmentPhrase(text)),
  );
  // For a shared location list, remove the location suffix before splitting
  // service clauses. Otherwise "Dubai" in "... Chennai, Madurai, and Dubai"
  // becomes a fake service segment.
  const sharedLocationMatch = normalized.match(/\b(in|at|for)\s+(.+?)\s*$/i);
  const sharedLocationPrefix = sharedLocationMatch?.index != null
    ? normalized.slice(0, sharedLocationMatch.index).trim()
    : '';
  const sharedLocationPreposition = sharedLocationMatch?.[1]?.toLowerCase();
  const sharedLocationValues = sharedLocationMatch?.[1]
    ?.replace(/[.!?]+$/g, '')
    .split(/\s*(?:,|\band\b|&|\+)\s*/i)
    .map((value) => value.trim())
    .filter((value) => /^[a-z][a-z\s.-]{2,}$/i.test(value)) || [];
  const hasSharedLocationSuffix =
    sharedLocationValues.length >= 2
    && !sharedLocationValues.some((value) => isServiceLikeLocationValue(value, services))
    // "quote for service A and service B in Chennai" is a service phrase,
    // not a shared location suffix. `for` is a location cue only when the
    // preceding text already contains a catalog service.
    && (
      sharedLocationPreposition !== 'for'
      || detectMediaLocal(sharedLocationPrefix, services).length > 0
    );
  const serviceText = hasSharedLocationSuffix && sharedLocationMatch?.index != null
    ? normalized.slice(0, sharedLocationMatch.index).trim()
    : normalized;
  const parts = serviceText
    .split(/\s*(?:\band\b|,|&|\+)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 1);
  if (parts.length < 2) {
    logFunnelDebug('parseServiceSegments', {
      text,
      normalized,
      sharedLocationPreposition,
      sharedLocationPrefix,
      sharedLocationValues,
      hasSharedLocationSuffix,
      parts,
      partsJson: JSON.stringify(parts),
      segmentsJson: '[]',
      segments: [],
    });
    return [];
  }

  // City per part only. Shared city applies when exactly ONE metro is named across parts
  // ("bus and auto in chennai"). Mixed ("cab madurai and auto in chennai") → no smear.
  const partCities = parts.map(
    (p) => detectCityInText(p, services) || extractUnknownExplicitSegmentCity(p, services),
  );
  // A city clause applies to the service terms immediately before it:
  // "apartment and police in Dubai" means both services are for Dubai.
  // Fill only backwards to the previous explicit city boundary, preserving
  // mixed requests such as "police in Dubai and bus in Madurai".
  for (let i = 0; i < parts.length; i++) {
    if (!partCities[i]) continue;
    let j = i - 1;
    while (j >= 0 && !partCities[j]) {
      partCities[j] = partCities[i];
      j -= 1;
    }
  }
  const uniquePartCityKeys = [
    ...new Set(
      partCities
        .filter((c): c is string => !!c)
        .map((c) => canonicalizeServiceName(c)),
    ),
  ];
  const sharedCity =
    uniquePartCityKeys.length === 1
      ? partCities.find((c): c is string => !!c) || null
      : null;

  const segments: BatchSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const partCity = partCities[i] || sharedCity;
    const qty = parseQtyFromText(part);
    const stripped = stripQtyCityDuration(stripQuoteFiller(part), partCity);
    const token = refineSegmentToken(stripped, services);
    if (!token || token.length < 2) continue;
    // Skip pure city / filler leftovers
    if (partCity && canonicalizeServiceName(token) === canonicalizeServiceName(partCity)) {
      continue;
    }

    const hits = matchSegmentHits(services, token, partCity);
    if (hits.length > 0) {
      segments.push({ raw: part, token, qty, city: partCity });
      continue;
    }
    const media = detectMediaLocal(stripped, services);
    if (media.length) {
      segments.push({ raw: part, token: media[0], qty, city: partCity });
      continue;
    }
    const tokenKey = canonicalizeServiceName(token);
    // Keep known family tokens even with zero inventory (so batch can say "not providing")
    if (FAMILY_NEEDS_ADS_WORD.has(tokenKey) || tokenKey.length >= 4) {
      segments.push({ raw: part, token, qty, city: partCity });
      continue;
    }
    // Unmatched short place-like token (gandhi) — skip as service segment
    if (isShortAmbiguousQuery(stripped) && !qty) continue;
    // Keep phrase so batch UI can still try fuzzy browse
    segments.push({ raw: part, token, qty, city: partCity });
  }

  const result = segments.length >= 2 ? segments : [];
  logFunnelDebug('parseServiceSegments', {
    text,
    normalized,
    serviceText,
    sharedLocationPreposition,
    sharedLocationPrefix,
    sharedLocationValues,
    hasSharedLocationSuffix,
    parts,
    partsJson: JSON.stringify(parts),
    segmentsJson: JSON.stringify(result),
    segments: result.map((segment) => ({
      raw: segment.raw,
      token: segment.token,
      qty: segment.qty,
      city: segment.city,
    })),
  });
  return result;
}

/** Trailing / unmatched short place hint from a multi-service message (e.g. "… and gandhi"). */
export function extractBatchPlaceHint(text: string, services: DbService[]): string | null {
  const normalized = stripQuoteFiller(normalizeSegmentPhrase(text));
  const parts = normalized
    .split(/\s*(?:\band\b|,|&|\+)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 1);
  for (const part of parts) {
    const city = detectCityInText(part, services);
    const qty = parseQtyFromText(part);
    const stripped = stripQtyCityDuration(stripQuoteFiller(part), city);
    if (qty || !isShortAmbiguousQuery(stripped)) continue;
    if (matchSegmentHits(services, refineSegmentToken(stripped, services), city).length > 0) continue;
    if (detectMediaLocal(stripped, services).length > 0) continue;
    const place = suggestPartialPlace(stripped, services) || detectLocalityInText(stripped, services);
    if (place) return place;
    if (suggestPartialService(stripped, services)) continue;
  }
  return null;
}

/**
 * Group key for deduplication: medium family + city/locality.
 * All bus shelter sites in Anna Nagar share the same key → one chip.
 */
function batchGroupKey(svc: DbService): string {
  const medium = canonicalizeServiceName(getMediumKey(svc));
  const city = (getLocalityFromMetaCity(svc) || extractRealCityFromDbService(svc) || '').toLowerCase();
  return `${medium}|${city}`;
}

/**
 * Prefer longer / more-specific segments; drop family duplicates.
 * e.g. "metro station elevated" keeps, bare "metro" drops;
 * "bus semi" kept alongside "bus shelter" (shelter is not a style token).
 */
function dedupeBatchSegments(segments: BatchSegment[]): BatchSegment[] {
  if (segments.length <= 1) return segments;

  type Scored = { seg: BatchSegment; index: number; key: string };
  const scored: Scored[] = segments
    .map((seg, index) => ({
      seg: { ...seg },
      index,
      key: canonicalizeServiceName(seg.token),
    }))
    .filter((x) => x.key.length >= 2);

  const covers = (longer: string, shorter: string): boolean => {
    if (!longer || !shorter) return false;
    if (longer === shorter) return true;
    if (longer.startsWith(`${shorter} `)) return true;
    if (
      isMetroSegmentToken(shorter)
      && isMetroSegmentToken(longer)
      && longer.length >= shorter.length
    ) {
      return true;
    }
    // "bus semi" covers bare "bus"; "bus shelter" does not
    if (longer !== shorter && isSameMediumFamily(longer, shorter)) return true;
    return false;
  };

  const bySpecificity = [...scored].sort(
    (a, b) => b.key.length - a.key.length || a.index - b.index,
  );
  const kept: Scored[] = [];

  for (const item of bySpecificity) {
    const exact = kept.find((k) => k.key === item.key);
    if (exact) {
      if (
        (item.seg.qty ?? 0) > 0
        && !(exact.seg.qty != null && exact.seg.qty > 0)
      ) {
        exact.seg = { ...exact.seg, qty: item.seg.qty };
      }
      continue;
    }
    if (kept.some((k) => k.key !== item.key && covers(k.key, item.key))) {
      continue;
    }
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i].key !== item.key && covers(item.key, kept[i].key)) {
        if (
          (kept[i].seg.qty ?? 0) > 0
          && !(item.seg.qty != null && item.seg.qty > 0)
        ) {
          item.seg = { ...item.seg, qty: kept[i].seg.qty };
        }
        kept.splice(i, 1);
      }
    }
    kept.push(item);
  }

  kept.sort((a, b) => a.index - b.index);
  return kept.map((k) => k.seg);
}

/** Multi-service batch entry.
 *  - All segments share one city → startBatchWithCityLock
 *  - Mixed / no cities → sequential Type → City → Area → Direction per service (ask only if 2+)
 *  - Dedupes metro / family duplicates before starting
 */
function startBatchMultiSelect(
  segments: BatchSegment[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  if (segments.length > MAX_BATCH_SEGMENTS) {
    const preview = segments
      .slice(0, 6)
      .map((s) => titleCase(s.token))
      .join(', ');
    return {
      step: 'small_talk',
      botText:
        reply
        || compactFunnelReply(
          `That's ${segments.length} services — max ${MAX_BATCH_SEGMENTS}.`,
          `Try starting with ${preview}.`,
        ),
      options: [],
      session: {
        ...session,
        segments: undefined,
        pendingMedia: [],
        qty: null,
      },
    };
  }

  // Shared multi-city list: "bus and auto in madurai and chennai"
  // (not per-service "cab madurai and auto in chennai")
  const originalText = session.originalText || '';
  const sharedMultiCities = extractSharedBatchCities(originalText, segments, services);
  if (sharedMultiCities?.length) {
    const clearSegs = dedupeBatchSegments(
      segments.map((s) => ({ ...s, city: null })),
    );
    return startBatchWithCityCandidates(
      clearSegs,
      sharedMultiCities,
      session,
      services,
      reply,
    );
  }

  // Shared city lock only when every named segment agrees on ONE city
  // (e.g. "bus, auto in chennai"). Mixed Madurai+Chennai per service → sequential.
  const namedCities = segments
    .map((s) => s.city)
    .filter((c): c is string => !!c);
  const uniqueNamed = [
    ...new Map(
      namedCities.map((c) => [canonicalizeServiceName(c), c] as const),
    ).values(),
  ];

  let sharedCity: string | null = null;
  if (uniqueNamed.length === 1) {
    sharedCity = uniqueNamed[0]!;
  } else if (uniqueNamed.length === 0 && session.city) {
    sharedCity = session.city;
  }

  const rawSegs = sharedCity
    ? segments.map((s) => ({ ...s, city: s.city || sharedCity! }))
    : segments;
  const segs = dedupeBatchSegments(rawSegs);

  // City already named ("bus, auto in chennai") → never re-ask city list upfront
  if (sharedCity && uniqueNamed.length <= 1) {
    return startBatchWithCityLock(segs, sharedCity, session, services, reply);
  }

  return startBatchSequentialFunnel(segs, session, services, reply);
}

/**
 * Multi-service, no shared city: one service at a time through the full funnel
 * (Type → City → Area → Direction). Skip 0/1; ask only when 2+.
 * Services that exist in exactly one DB city label are auto-locked —
 * no OK Continue one-by-one. 2+ DB city labels → leave city unlocked.
 */
function startBatchSequentialFunnel(
  segments: BatchSegment[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  const qtyByServiceId: Record<string, number> = { ...(session.qtyByServiceId || {}) };
  type WorkItem = {
    medium: string;
    browseToken?: string;
    qty: number | null;
    city?: string;
    mediumType?: string;
    candidateServiceIds?: string[];
  };
  const workItems: WorkItem[] = [];
  const missingLabels: string[] = [];
  /** Service named with a city that has no inventory there — do not add from elsewhere */
  const cityUnavailable: Array<{ label: string; city: string }> = [];
  const seenTok = new Set<string>();

  /**
   * Auto-lock only when priced (else all) hits share exactly one funnel city.
   * Uses DB metadata.city / area_name — never known-metro-only matching that
   * invents Chennai/Madurai when other DB cities also exist.
   * Note: inventory-only sole cities no longer pre-lock work items (req 2
   * Continue/Quit happens in advanceFunnel). User-named seg.city still locks.
   */

  for (const seg of segments) {
    // Prefer the already qty/city-stripped segment token from parseServiceSegments.
    // Refining raw ("200 lamp post…") used to keep the digits and miss the catalog phrase.
    const token =
      refineSegmentToken(seg.token, services)
      || refineSegmentToken(seg.raw, services)
      || seg.token;
    const key = canonicalizeServiceName(token);
    if (!key || seenTok.has(key)) continue;
    if (
      [...seenTok].some(
        (k) =>
          k.startsWith(`${key} `)
          || (isMetroSegmentToken(key) && isMetroSegmentToken(k) && k.length > key.length)
          || (k !== key && isSameMediumFamily(k, key)),
      )
    ) {
      continue;
    }
    seenTok.add(key);

    let hits = matchSegmentHits(services, token, seg.city, session.resolvedLocation);
    if (!hits.length) {
      if (seg.city) {
        // City was explicit — never widen to other cities; skip this service
        const elsewhere = filterForBrowseOrFamily(services, token);
        if (elsewhere.length) {
          cityUnavailable.push({ label: titleCase(token), city: seg.city });
        } else {
          missingLabels.push(titleCase(token));
        }
        continue;
      }
      hits = filterForBrowseOrFamily(services, token);
    }
    if (!hits.length) {
      missingLabels.push(titleCase(token));
      continue;
    }
    if (seg.qty != null && seg.qty > 0) {
      for (const h of hits) qtyByServiceId[h.service_id] = seg.qty;
    }

    // Prefer priced inventory when checking sole city — but only lock when the
    // user named the city (seg.city). Inventory-only sole city uses Continue/Quit (req 2).
    const pricedHits = hits.filter(hasQuotablePricing);
    const soleCity = seg.city || undefined;

    const exactSel = detectExactCatalogSelection(seg.raw, services);
    const exactKey = resolveExactMediumKey(token, services);
    let medium = exactKey || key;
    let mediumType: string | undefined;
    if (exactSel?.medium) {
      const selKey = canonicalizeServiceName(exactSel.medium);
      if (
        selKey === key
        || selKey === exactKey
        || selKey.startsWith(`${key} `)
        || key.startsWith(`${selKey} `)
        || isSameMediumFamily(selKey, key)
        || isSameMediumFamily(key, selKey)
      ) {
        medium = selKey;
        mediumType = exactSel.mediumType
          ? canonicalizeServiceName(exactSel.mediumType)
          : undefined;
      }
    }

    workItems.push({
      medium,
      browseToken: medium,
      qty: seg.qty ?? null,
      city: soleCity,
      mediumType,
      candidateServiceIds: (pricedHits.length ? pricedHits : hits)
        .filter((h) => {
          if (!exactKey && !exactSel?.medium) return true;
          const aliases = getCatalogMediumAliases(h);
          return aliases.includes(canonicalizeServiceName(medium));
        })
        .map((h) => h.service_id),
    });
  }

  if (!workItems.length) {
    const cityNote = cityUnavailable.length
      ? cityUnavailable
          .map((u) => `Not providing ${u.label} in ${u.city}.`)
          .join('\n')
      : '';
    return {
      step: 'no_match',
      botText:
        reply
        || cityNote
        || (missingLabels.length
          ? compactFunnelReply(
            `Couldn't find ${missingLabels.join(', ')}.`,
            'Please choose an available service.',
          )
          : copyUnknownService()),
      options: [],
      session: { ...session, segments, pendingMedia: [], qty: null },
    };
  }

  const [first, ...rest] = workItems;
  const availLabels = workItems.map((w) => titleCase(w.browseToken || w.medium));

  // Build unavailable note for session (prefix min_qty / later turns via withBatchUnavailableNote)
  let unavailableNote: string | undefined;
  if (cityUnavailable.length) {
    const byCity = new Map<string, string[]>();
    for (const u of cityUnavailable) {
      const list = byCity.get(u.city) || [];
      list.push(u.label);
      byCity.set(u.city, list);
    }
    unavailableNote = [...byCity.entries()]
      .map(([city, labels]) => formatBatchUnavailableNote(city, labels, availLabels))
      .join('\n');
  }

  void first;
  void rest;
  return launchSequentialBatchWork(workItems, segments, session, services, {
    reply,
    unavailableNote,
    availLabels,
    missingLabels,
    qtyByServiceId,
    batchUnavailableLabels: cityUnavailable.length
      ? cityUnavailable.map((u) => u.label)
      : undefined,
  });
}

/**
 * Theatre / multi_rate_slabs only — separate from beginMultiCityMediumFlow.
 * Cinemas differ by area_name (not direction_remarks). Multi-city Confirm must
 * list ALL cinemas across the selected cities, never one hits[0] per city.
 */
function mediumPoolHasSlabPricing(
  mediumToken: string,
  services: DbService[],
  cities?: string[],
): boolean {
  const token = canonicalizeServiceName(mediumToken);
  if (!token) return false;
  let hits = isExactCatalogMedium(token, services)
    ? filterByExactMedium(services, token)
    : filterForBrowseOrFamily(services, token);
  if (cities?.length) {
    hits = hits.filter((s) =>
      cities.some((c) => serviceMatchesCityLabel(s, c)),
    );
  }
  return hits.some((s) => isSlabPricingService(s) && hasQuotablePricing(s));
}

function beginMultiCityTheatreFlow(
  mediumToken: string,
  cities: string[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  const token = canonicalizeServiceName(mediumToken);
  let hits = isExactCatalogMedium(token, services)
    ? filterByExactMedium(services, token)
    : filterForBrowseOrFamily(services, token);
  if (session.mediumType) {
    const mt = canonicalizeServiceName(session.mediumType);
    const typed = hits.filter((s) => {
      const got = getMediumTypeFromDb(s);
      return !!got && canonicalizeServiceName(got) === mt;
    });
    if (typed.length) hits = typed;
  }
  hits = hits.filter(
    (s) =>
      cities.some((c) => serviceMatchesCityLabel(s, c))
      && isSlabPricingService(s)
      && hasQuotablePricing(s),
  );
  if (!hits.length) {
    return {
      step: 'no_match',
      botText: reply || copyUnknownCity('those cities'),
      options: [],
      session,
    };
  }

  // Distinct cinemas by area_name (one chip per cinema)
  const groups = new Map<string, { opt: ProgressiveOption; svc: DbService }>();
  for (const s of hits) {
    const area = getFunnelAreaLabel(s) || getAreaLabel(s);
    if (!area) continue;
    const key = areaDisplayKey(area);
    if (groups.has(key)) continue;
    const priced = formatCinemaAreaChipLabel(s);
    groups.set(key, {
      svc: s,
      opt: {
        id: `area:${key}`,
        label: priced || area,
        city: getDbCityLabel(s) || undefined,
        medium: token,
        serviceId: s.service_id,
      },
    });
  }
  const options = [...groups.values()]
    .map((g) => g.opt)
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));

  if (!options.length) {
    // No area_name — fall through to finalize all hits (rare)
    return finalizeSelection(hits, {
      ...session,
      medium: token,
      browseToken: token,
      city: undefined,
      area: undefined,
      placeHint: undefined,
      needsContinueConfirm: false,
      pendingCityQueue: undefined,
      candidateServiceIds: hits.map((s) => s.service_id),
    }, services);
  }

  if (options.length === 1) {
    const only = groups.values().next().value as { svc: DbService };
    return finalizeSelection([only.svc], {
      ...session,
      medium: token,
      browseToken: token,
      city: getDbCityLabel(only.svc) || undefined,
      area: getFunnelAreaLabel(only.svc) || undefined,
      placeHint: undefined,
      needsContinueConfirm: false,
      pendingCityQueue: undefined,
      candidateServiceIds: [only.svc.service_id],
    }, services);
  }

  const cityList =
    cities.length <= 3
      ? cities.map((c) => titleCase(c)).join(' and ')
      : `${cities.slice(0, 2).map((c) => titleCase(c)).join(', ')} +${cities.length - 2} more`;
  const mediumName = titleCase(token || session.medium || 'Theatre');

  return {
    step: 'pick_area',
    botText: compactFunnelReply(
      reply || `${mediumName} in ${cityList}.`,
      'Which cinemas do you need?',
    ),
    options,
    allowMulti: true,
    session: {
      ...session,
      medium: token,
      browseToken: token,
      // Leave city unlocked so multi-area Confirm can match across selected cities
      city: undefined,
      area: undefined,
      placeHint: undefined,
      directionHint: undefined,
      needsContinueConfirm: false,
      pendingCityQueue: undefined,
      candidateServiceIds: hits.map((s) => s.service_id),
      workQueue: session.workQueue,
    },
  };
}

/** Route slab/theatre multi-city to its own path; all other media unchanged. */
function beginMultiCityMediumFlowOrTheatre(
  mediumToken: string,
  cities: string[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  if (mediumPoolHasSlabPricing(mediumToken, services, cities)) {
    return beginMultiCityTheatreFlow(
      mediumToken,
      cities,
      session,
      services,
      reply,
    );
  }
  return beginMultiCityMediumFlow(
    mediumToken,
    cities,
    session,
    services,
    reply,
  );
}

/**
 * User already named cities in text ("police booth in chennai and madurai").
 * Do NOT re-ask city chips — start Type/Area/Direction per city (DB-driven, no hardcoding).
 * Single-site cities seed into the quote; multi-site cities go on workQueue.
 */
function beginMultiCityMediumFlow(
  mediumToken: string,
  cities: string[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  const token = canonicalizeServiceName(mediumToken);
  const medium = token;
  type WorkItem = {
    medium: string;
    browseToken?: string;
    qty: number | null;
    city?: string;
    area?: string;
    candidateServiceIds?: string[];
  };
  const readyReps: DbService[] = [];
  const needFunnel: WorkItem[] = [];

  for (const cityLabel of cities) {
    let hits = isExactCatalogMedium(medium, services)
      ? filterByExactMedium(services, medium)
      : filterForBrowseOrFamily(services, token);
    if (session.mediumType) {
      const mt = canonicalizeServiceName(session.mediumType);
      hits = hits.filter((s) => {
        const got = getMediumTypeFromDb(s);
        return !!got && canonicalizeServiceName(got) === mt;
      });
    }
    hits = hits.filter((s) => serviceMatchesCityLabel(s, cityLabel));
    if (!hits.length) continue;

    const withDir = hits.filter((s) => !!getDirectionLabel(s));
    const dirKeys = [
      ...new Set(
        withDir
          .map((s) => canonicalizeServiceName(getDirectionLabel(s) || ''))
          .filter(Boolean),
      ),
    ];

    if (dirKeys.length <= 1 || hits.length === 1) {
      const rep = (dirKeys.length === 1 && withDir[0]) || hits[0];
      if (rep) readyReps.push(rep);
    } else {
      needFunnel.push({
        medium: medium || token,
        browseToken: medium || token,
        qty: session.qty,
        city: cityLabel,
        candidateServiceIds: hits.map((s) => s.service_id),
      });
    }
  }

  if (readyReps.length > 0 && needFunnel.length === 0) {
    return finalizeSelection(readyReps, {
      ...session,
      medium: canonicalizeServiceName(medium),
      browseToken: canonicalizeServiceName(token),
      needsContinueConfirm: false,
      // Keep any distinct batch services that were already queued while
      // resolving this medium's city/site selection.
      workQueue: session.workQueue,
      pendingCityQueue: undefined,
      area: undefined,
      placeHint: undefined,
      segments: undefined,
    }, services);
  }

  let seedRows: ConfirmationRow[] = [...(session.collectedRows || [])];
  let seedIds: string[] = [...(session.collectedServiceIds || [])];
  if (readyReps.length > 0) {
    const built = buildRowsForServices(
      readyReps,
      session.qty,
      session.durationText,
      session.originalText,
      session.qtyByServiceId,
      session.city,
    );
    seedRows = [...seedRows, ...built.rows];
    seedIds = [...seedIds, ...readyReps.map((s) => s.service_id)];
  }

  if (!needFunnel.length) {
    if (seedRows.length) {
      return finalizeSelection([], {
        ...session,
        medium: canonicalizeServiceName(medium),
        browseToken: canonicalizeServiceName(token),
        collectedRows: seedRows,
        collectedServiceIds: seedIds,
        needsContinueConfirm: false,
        pendingCityQueue: undefined,
        workQueue: session.workQueue,
        segments: undefined,
      }, services);
    }
    return {
      step: 'no_match',
      botText: reply || copyUnknownCity('those cities'),
      options: [],
      session,
    };
  }

  const [first, ...rest] = needFunnel;
  return advanceFunnel(
    {
      ...session,
      medium: canonicalizeServiceName(first.medium),
      browseToken: canonicalizeServiceName(first.browseToken || first.medium),
      mediumType: session.mediumType,
      city: first.city,
      area: undefined,
      placeHint: undefined,
      qty: first.qty,
      candidateServiceIds: first.candidateServiceIds,
      workQueue: [...rest, ...(session.workQueue || [])],
      pendingCityQueue: undefined,
      collectedRows: seedRows,
      collectedServiceIds: seedIds,
      needsContinueConfirm: false,
      segments: undefined,
    },
    services,
    reply
      || (rest.length
        ? `Starting ${first.city}.`
        : undefined),
  );
}

/**
 * Batch named several cities together ("in madurai and chennai"):
 * - Cities with no inventory for the asked services → note + skip
 * - Exactly one usable city → city-lock there
 * - 2+ usable cities already named in text → use them all (never re-ask city chips)
 */
function startBatchWithCityCandidates(
  segments: BatchSegment[],
  cities: string[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  const deduped = dedupeBatchSegments(segments);
  const tokens: string[] = [];
  const seenTok = new Set<string>();
  for (const seg of deduped) {
    const token = refineSegmentToken(seg.token, services) || seg.token;
    const key = canonicalizeServiceName(token);
    if (!key || seenTok.has(key)) continue;
    seenTok.add(key);
    tokens.push(token);
  }
  const serviceLabels = tokens.map((t) => titleCase(t));

  const cityHasAny = (city: string): boolean => {
    for (const token of tokens) {
      let hits = matchSegmentHits(services, token, city, session.resolvedLocation);
      if (!hits.length) {
        hits = filterForBrowseOrFamily(services, token).filter((s) =>
          serviceMatchesCityLabel(s, city, session.resolvedLocation),
        );
      }
      if (hits.length) return true;
    }
    return false;
  };

  const usable = cities.filter((c) => cityHasAny(c));
  const dead = cities.filter((c) => !cityHasAny(c));

  const svcList =
    serviceLabels.length <= 1
      ? serviceLabels[0] || 'those services'
      : serviceLabels.length === 2
        ? `${serviceLabels[0]} or ${serviceLabels[1]}`
        : `${serviceLabels.slice(0, -1).join(', ')}, or ${serviceLabels[serviceLabels.length - 1]}`;

  let unavailableNote: string | undefined;
  if (dead.length && usable.length === 1) {
    unavailableNote = copyBatchSkipCitiesContinue(
      serviceLabels,
      dead,
      usable[0]!,
    );
  } else if (dead.length && usable.length > 1) {
    unavailableNote = copyBatchSkipCitiesContinue(
      serviceLabels,
      dead,
      formatBatchServiceList(usable),
    );
  }

  if (!usable.length) {
    const cityList =
      cities.length === 2
        ? `${cities[0]} or ${cities[1]}`
        : cities.join(', ');
    return {
      step: 'no_match',
      botText:
        reply
        || compactFunnelReply(
          `Not offering ${svcList} in ${cityList}.`,
          'Please choose another city or service.',
        ),
      options: [],
      session: {
        ...session,
        segments: deduped,
        pendingMedia: [],
        needsContinueConfirm: false,
      },
    };
  }

  if (usable.length === 1) {
    return startBatchWithCityLock(
      deduped,
      usable[0]!,
      {
        ...session,
        city: usable[0],
        batchUnavailableNote: unavailableNote,
        batchUnavailableSpoken: false,
      },
      services,
      reply,
    );
  }

  // 2+ usable cities already named in the user message → use all (no city re-ask).
  // Keep service token(s) — never clear medium/browseToken (that caused "not in those cities").
  const primaryToken = tokens[0] || session.medium || session.browseToken || '';
  const baseSession: ProgressiveSession = {
    ...session,
    medium: canonicalizeServiceName(
      tokens.length === 1
        ? (isExactCatalogMedium(primaryToken, services) ? primaryToken : session.medium || primaryToken)
        : session.medium || primaryToken,
    ),
    browseToken: canonicalizeServiceName(primaryToken),
    city: undefined,
    area: undefined,
    placeHint: undefined,
    directionHint: undefined,
    pendingMedia: tokens.length > 1 ? tokens.slice(1) : [],
    segments: tokens.length > 1 ? deduped.map((s) => ({ ...s, city: null })) : undefined,
    batchServiceLabels: serviceLabels,
    batchUnavailableNote: unavailableNote,
    batchUnavailableSpoken: false,
    needsContinueConfirm: false,
  };

  // Single service × many cities
  if (tokens.length === 1) {
    const result = beginMultiCityMediumFlowOrTheatre(
      primaryToken,
      usable,
      baseSession,
      services,
      reply,
    );
    if (unavailableNote && !/not providing|aren't|isn't|continuing/i.test(result.botText || '')) {
      return {
        ...result,
        botText: joinNoteAndAsk(unavailableNote, result.botText),
        session: {
          ...result.session,
          batchUnavailableNote: unavailableNote,
          batchUnavailableSpoken: true,
        },
      };
    }
    return result;
  }

  // Multi-service × named cities: queue each service×city that has inventory
  type WorkItem = {
    medium: string;
    browseToken?: string;
    qty: number | null;
    city?: string;
    candidateServiceIds?: string[];
  };
  const workItems: WorkItem[] = [];
  const seen = new Set<string>();
  for (const seg of deduped) {
    const token = refineSegmentToken(seg.token, services) || seg.token;
    const med = canonicalizeServiceName(token);
    if (!med) continue;
    for (const city of usable) {
      let hits = matchSegmentHits(services, token, city, session.resolvedLocation);
      if (!hits.length) {
        hits = filterForBrowseOrFamily(services, token).filter((s) =>
          serviceMatchesCityLabel(s, city, session.resolvedLocation),
        );
      }
      if (!hits.length) continue;
      const key = `${med}|${canonicalizeServiceName(city)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      workItems.push({
        medium: med,
        browseToken: med,
        qty: seg.qty ?? session.qty,
        city,
        candidateServiceIds: hits.map((s) => s.service_id),
      });
    }
  }

  if (!workItems.length) {
    return {
      step: 'no_match',
      botText:
        reply
        || unavailableNote
        || `Not offering ${svcList} in those cities.`,
      options: [],
      session: baseSession,
    };
  }

  const [first, ...rest] = workItems;
  const handoff = unavailableNote
    ? joinNoteAndAsk(
      unavailableNote,
      `Starting ${titleCase(first.medium)} in ${first.city}.`,
    )
    : (rest.length
      ? `Starting ${titleCase(first.medium)} in ${first.city}.`
      : undefined);
  return advanceFunnel(
    {
      ...baseSession,
      medium: canonicalizeServiceName(
        isExactCatalogMedium(first.medium, services) ? first.medium : first.medium,
      ),
      browseToken: canonicalizeServiceName(first.browseToken || first.medium),
      city: first.city,
      qty: first.qty,
      candidateServiceIds: first.candidateServiceIds,
      workQueue: rest,
      segments: deduped,
      batchUnavailableSpoken: !!unavailableNote,
    },
    services,
    reply || handoff,
  );
}

/**
 * Multi-service + city already known (e.g. "bus, auto in chennai"):
 * - Scope to that city only (no city chip list)
 * - Ask types for services that exist there
 * - Clearly say which requested services are NOT offered in that city
 */
function startBatchWithCityLock(
  segments: BatchSegment[],
  city: string,
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  type Avail = {
    token: string;
    qty: number | null;
    hits: DbService[];
  };
  const available: Avail[] = [];
  const missingLabels: string[] = [];
  const qtyByServiceId: Record<string, number> = { ...(session.qtyByServiceId || {}) };
  const resolved = session.resolvedLocation || null;

  // Dedupe by token (bus, bus → one) + metro family specifics
  const deduped = dedupeBatchSegments(segments);
  const seenTok = new Set<string>();
  for (const seg of deduped) {
    const token = refineSegmentToken(seg.token, services) || seg.token;
    const key = canonicalizeServiceName(token);
    if (!key || seenTok.has(key)) continue;
    seenTok.add(key);

    let hits = matchSegmentHits(services, token, city, resolved);
    const strictHitIds = hits.map((hit) => hit.service_id);
    if (!hits.length) {
      hits = filterForBrowseOrFamily(services, token).filter((s) =>
        serviceMatchesCityLabel(s, city, resolved),
      );
    }
    if (!hits.length) {
      // Final DB-only fallback for service rows whose catalog medium key is
      // broader than the displayed service name (for example, "Auto" rows
      // named "Auto Back Sticker"). Keep the city filter strict.
      const tokenWords = canonicalizeServiceName(token)
        .split(/\s+/)
        .filter((word) => word.length >= 2 && !STOP_WORDS.has(word));
      hits = services.filter((service) => {
        if (!serviceMatchesCityLabel(service, city, resolved)) return false;
        const hay = canonicalizeServiceName(
          `${getMediumKey(service)} ${(service.service_name || '').split(/[·—–|]/)[0] || ''}`,
        ).split(/\s+/);
        return tokenWords.length > 0 && tokenWords.every((word) => hay.includes(word));
      });
    }
    logFunnelDebug('batchCityServiceMatch', {
      city,
      raw: seg.raw,
      inputToken: seg.token,
      refinedToken: token,
      normalizedKey: key,
      hasResolved: !!resolved,
      resolvedState: resolved?.state || null,
      strictHitIds,
      finalHitIds: hits.map((hit) => hit.service_id),
      finalHitNames: hits.map((hit) => hit.service_name),
      cityRows: services
        .filter((service) => serviceMatchesCityLabel(service, city, resolved))
        .filter((service) => canonicalizeServiceName(
          `${getMediumKey(service)} ${(service.service_name || '').split(/[·—–|]/)[0] || ''}`,
        ).includes(key))
        .slice(0, 10)
        .map((service) => ({
          id: service.service_id,
          name: service.service_name,
          metadataCity: getMetaCityRaw(service),
          dbCity: getDbCityLabel(service),
          area: getMetaAreaRaw(service),
        })),
    });
    if (!hits.length) {
      missingLabels.push(titleCase(token));
      continue;
    }
    if (seg.qty != null && seg.qty > 0) {
      for (const h of hits) qtyByServiceId[h.service_id] = seg.qty;
    }
    available.push({ token, qty: seg.qty ?? null, hits });
  }

  const availLabels = available.map((a) => titleCase(a.token));

  if (!available.length) {
    const asked = [...seenTok].map((t) => titleCase(t));
    const list =
      asked.length <= 1
        ? asked[0] || 'those services'
        : asked.length === 2
          ? `${asked[0]} or ${asked[1]}`
          : `${asked.slice(0, -1).join(', ')}, or ${asked[asked.length - 1]}`;
    return {
      step: 'no_match',
      botText:
        reply
        || compactFunnelReply(
          `Not offering ${list} in ${city}.`,
          'Please choose another city or service.',
        ),
      options: [],
      session: {
        ...session,
        city,
        segments,
        pendingMedia: [],
        needsContinueConfirm: false,
      },
    };
  }

  const workItems = available.map((a) => ({
    medium: canonicalizeServiceName(a.token),
    browseToken: canonicalizeServiceName(a.token),
    qty: a.qty,
    city,
    candidateServiceIds: a.hits.map((h) => h.service_id),
  }));

  let unavailableNote: string | undefined = session.batchUnavailableNote?.trim() || undefined;
  if (missingLabels.length && availLabels.length) {
    const perCity = formatBatchUnavailableNote(city, missingLabels, availLabels);
    unavailableNote = unavailableNote ? joinNoteAndAsk(unavailableNote, perCity) : perCity;
  }

  return launchSequentialBatchWork(workItems, segments, { ...session, city, qtyByServiceId }, services, {
    reply,
    unavailableNote,
    availLabels,
    missingLabels,
    qtyByServiceId,
    batchUnavailableLabels: missingLabels.length ? missingLabels : undefined,
    lockedCity: city,
  });
}

/** Family match: "bus" → bus full/semi; not bus stand. Name fallback uses same rule. */
function filterByMediumFamily(services: DbService[], medium: string): DbService[] {
  const m = canonicalizeServiceName(medium);
  if (!m) return [];
  const byMedium = filterByExactMedium(services, m);
  if (byMedium.length) return byMedium;
  return services.filter((s) => {
    return getCatalogMediumAliases(s).some((alias) => isSameMediumFamily(alias, m));
  });
}

function uniqueMediumLabels(services: DbService[]): ProgressiveOption[] {
  return uniqueMediumLabelsWithExamples(services);
}

/**
 * Medium options for an unresolved/partial service request.
 * Keep the DB medium label intact here. medium_type is resolved only after
 * the user selects an exact medium in the funnel.
 */
function uniqueMediumLabelsWithExamples(services: DbService[]): ProgressiveOption[] {
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of services.filter(hasQuotablePricing)) {
    const raw = String((s.metadata as { medium?: string } | undefined)?.medium || '').trim();
    const medium = raw && raw.toUpperCase() !== 'NA'
      ? raw
      : getMediumKey(s);
    if (!medium) continue;
    // Same canonicalize dedupe as uniqueMediumOnlyOptions (dash/case variants)
    const key = canonicalizeServiceName(medium);
    if (!key) continue;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      if (/[–—]/.test(existing.opt.label) && !/[–—]/.test(medium)) {
        existing.opt = { ...existing.opt, label: medium, medium };
      }
      continue;
    }
    groups.set(key, {
      rows: [s],
      opt: {
        id: `medium:${medium}`,
        label: medium,
        medium,
      },
    });
  }
  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'city'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Catalog type keys only — never a hardcoded bus/hoarding list. */
export function getCatalogTypeKeys(services: DbService[]): string[] {
  const set = new Set<string>();
  for (const s of services) {
    const m = getMediumKey(s);
    if (m) set.add(m);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * Local multi-type detect using ONLY DB catalog mediums (fallback when AI offline).
 * Matches catalog keys OR their first token ("bus" matches "bus semi branding").
 * Does not treat "bus stand" as Bus (see isAmbiguousPlaceQuery).
 */
export function detectMediaLocal(text: string, services: DbService[]): string[] {
  if (isAmbiguousPlaceQuery(text)) return [];
  // Feature words that span multiple mediums (led, …) → clarify, not one family
  if (detectFeatureClarifyHint(text, services, detectCityInText(text, services))) {
    return [];
  }
  const lower = rewriteQueryMediaAgainstCatalog(
    text.toLowerCase().replace(/&/g, ' and ').replace(/\+/g, ' and '),
    services,
  );
  const catalog = getCatalogTypeKeys(services)
    .map((m) => ({ raw: m, key: canonicalizeServiceName(m) }))
    .filter((m) => m.key.length >= 2)
    .sort((a, b) => b.key.length - a.key.length);

  const found = new Set<string>();
  for (const m of catalog) {
    const words = m.key.split(/\s+/).filter(Boolean);
    const first = words[0] || m.key;
    const fullRe = new RegExp(
      `\\b${m.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`,
      'i',
    );
    const firstRe = new RegExp(
      `\\b${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`,
      'i',
    );

    if (fullRe.test(lower)) {
      // Full catalog key matches → use it directly
      found.add(m.key);
    } else if (firstRe.test(lower)) {
      // First word matches → find longest prefix (2+ words) that also matches in text
      let longestMatch = first;
      for (let i = words.length; i >= 2; i--) {
        const prefix = words.slice(0, i).join(' ');
        const prefRe = new RegExp(
          `\\b${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`,
          'i',
        );
        if (prefRe.test(lower)) {
          longestMatch = prefix;
          break;
        }
      }
      // Prefer longest prefix that appears in the user text (e.g. "no parking"
      // → "no parking", not catalog sibling "no parking printing only").
      // Only fall back to full catalog key when nothing longer matched.
      if (longestMatch !== first || first.length >= 3) {
        found.add(longestMatch);
      } else if (fullRe.test(lower)) {
        found.add(m.key);
      }
    }
  }

  // Prefer specific mediums ("bus shelter") over short family ("bus") when both matched
  const ranked = [...found].sort((a, b) => b.length - a.length || a.localeCompare(b));
  const pruned: string[] = [];
  for (const f of ranked) {
    if (pruned.some((p) => p.startsWith(`${f} `))) continue;
    for (let i = pruned.length - 1; i >= 0; i--) {
      if (f.startsWith(`${pruned[i]} `)) pruned.splice(i, 1);
    }
    pruned.push(f);
  }
  return pruned;
}

/** Ambiguous place/context — prefer AI; local fallback for common multi-type feature phrases. */
export function isAmbiguousPlaceQuery(text: string): boolean {
  const t = text.toLowerCase();
  if (/\bbus\s*stands?\b/.test(t)) return true;
  return false;
}

/**
 * Local: single feature word (led) that hits multiple mediums via name/medium → clarify.
 * Does not trigger for clear families like "bus" when all hits share that family.
 */
export function detectFeatureClarifyHint(
  text: string,
  services: DbService[],
  city: string | null,
): string | null {
  if (/\b(and|&|\+)\b/i.test(text)) return null;
  if (isAmbiguousPlaceQuery(text)) {
    if (/\bbus\s*stands?\b/i.test(text)) return 'bus stand';
    return 'that';
  }
  const cityDetected = city || detectCityInText(text, services);
  const stripped = stripQtyCityDuration(text, cityDetected);
  const words = extractQueryWords(stripped).filter((w) => !STOP_WORDS.has(w));
  if (words.length !== 1) return null;
  const hint = words[0];
  // Locality name (saidapet, padur) — not a feature; place-browse handles it
  if (detectLocalityInText(hint, services) || detectLocalityInText(text, services)) {
    return null;
  }
  const familyRows = filterByMediumFamily(services, hint);
  const familyScoped = cityDetected ? filterByCity(familyRows, cityDetected) : familyRows;
  // Clear product family in DB ("bus", "auto") → let medium flow ask city / areas
  if (familyScoped.length > 0) return null;

  // Browse family from catalog medium names ("apartment" → Lift / Lobby) is NOT a
  // feature/LED clarify — startMediumFlow must own it so browseToken stays locked.
  const browseFamily = filterForBrowseOrFamily(services, hint);
  const browseScoped = cityDetected ? filterByCity(browseFamily, cityDetected) : browseFamily;
  if (browseScoped.length > 0) return null;

  const featureTypes = typesForClarify(services, cityDetected, hint);
  // Feature/feature word only (e.g. led) spanning multiple catalog types
  if (featureTypes.length > 1) return hint;
  return null;
}

/** Types related to a feature/hint — search medium + product name only (not area text). */
function typesForClarify(
  services: DbService[],
  city: string | null,
  hint: string | null,
): ProgressiveOption[] {
  const scoped = city ? filterByCity(services, city) : services;
  if (!hint || !hint.trim()) {
    return uniqueMediumLabelsWithExamples(scoped);
  }
  const h = canonicalizeServiceName(hint);
  const words = h.split(/\s+/).filter((w) => w.length >= 2);

  const nameHeadOf = (s: DbService): string => {
    const name = canonicalizeServiceName((s.service_name || '').split(/[·—–|/]/)[0] || '');
    return name.split(/\s+/).slice(0, 4).join(' ');
  };

  /** Strip led / non led so "mobile van led" and "mobile van non led" share a base. */
  const ledProductBase = (medium: string): string =>
    canonicalizeServiceName(medium)
      .replace(/\bnon\s*led\b/g, ' ')
      .replace(/\bled\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  let matchedSvcs = scoped.filter((s) => {
    const med = canonicalizeServiceName(getMediumKey(s));
    const nameHead = nameHeadOf(s);
    const hay = `${med} ${nameHead}`;
    if (words.length > 1) {
      return words.every((w) => hay.includes(w));
    }
    // Primary pass: "led" must not match "non led"
    if (h === 'led' && /\bnon\s*led\b/.test(hay)) return false;
    const mType = canonicalizeServiceName(getMediumTypeFromDb(s) || '');
    const hayFull = `${hay} ${mType}`;
    return new RegExp(`\\b${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hayFull);
  });

  // "led" clarify: also offer Non LED siblings of the same product (Mobile Van Non LED)
  if (h === 'led' && matchedSvcs.length > 0) {
    const bases = new Set(
      matchedSvcs
        .map((s) =>
          ledProductBase(
            `${getMediumKey(s)} ${getMediumTypeFromDb(s) || ''}`,
          ),
        )
        .filter((b) => b.length >= 3),
    );
    const seen = new Set(matchedSvcs.map((s) => s.service_id));
    for (const s of scoped) {
      if (seen.has(s.service_id)) continue;
      const med = canonicalizeServiceName(getMediumKey(s));
      const mType = canonicalizeServiceName(getMediumTypeFromDb(s) || '');
      const hay = `${med} ${nameHeadOf(s)} ${mType}`;
      if (!/\bnon\s*led\b/.test(hay)) continue;
      const base = ledProductBase(`${getMediumKey(s)} ${mType}`);
      if (!base) continue;
      const ok =
        bases.has(base)
        || [...bases].some(
          (b) =>
            base === b
            || base.startsWith(`${b} `)
            || b.startsWith(`${base} `)
            || isSameMediumFamily(base, b)
            || isSameMediumFamily(b, base),
        );
      if (!ok) continue;
      seen.add(s.service_id);
      matchedSvcs = [...matchedSvcs, s];
    }
  }

  const fromHint = uniqueMediumLabelsWithExamples(matchedSvcs);
  // Never fall back to the full catalog — empty means "not a feature clarify"
  return fromHint;
}


function isCityOnlyQuery(text: string, services: DbService[]): string | null {
  // "give me a quote for chennai" → strip filler first so leftover "give" never blocks
  const cleaned = stripQuoteFiller(text);
  const city = detectCityInText(cleaned, services) || detectCityInText(text, services);
  if (!city) return null;
  if (isAmbiguousPlaceQuery(cleaned) || isAmbiguousPlaceQuery(text)) return null;
  if (detectMediaLocal(cleaned, services).length > 0) return null;
  if (detectMediaLocal(text, services).length > 0) return null;
  const stripped = stripQtyCityDuration(cleaned || text, city);
  const words = extractQueryWords(stripped).filter((w) => !STOP_WORDS.has(w));
  const cityTokens = new Set(city.toLowerCase().split(/\s+/));
  const rest = words.filter((w) => !cityTokens.has(w));
  if (rest.length === 0) return city;
  if (rest.every((w) => [
    'service', 'services', 'available', 'list', 'show', 'all', 'options',
    'advertising', 'ads', 'media', 'btl', 'outdoor',
  ].includes(w))) {
    return city;
  }
  return null;
}

/** Locality-only query e.g. "saidapet" / "padur" → browse types at that place. */
function isLocalityOnlyQuery(text: string, services: DbService[]): string | null {
  if (isCityOnlyQuery(text, services)) return null;
  // Service/medium words (apartment, bus, hoarding…) are never localities
  if (detectMediaLocal(text, services).length > 0) return null;
  if (filterByMediumFamily(services, text.trim()).length > 0) return null;

  const locality = detectLocalityInText(text, services);
  if (!locality) return null;
  if (isAmbiguousPlaceQuery(text)) return null;

  // If the detected "locality" is itself a known medium/type token, ignore
  const locKey = canonicalizeServiceName(locality);
  if (filterByMediumFamily(services, locKey).length > 0) return null;
  if (detectMediaLocal(locKey, services).length > 0) return null;

  // Don't treat as locality-only if user also named a clear ad medium (bus, auto, …)
  const stripped = text.replace(
    new RegExp(`\\b${locality.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'ig'),
    ' ',
  );
  const media = detectMediaLocal(stripped, services);
  if (media.length > 0) return null;
  const words = extractQueryWords(stripped).filter((w) => !STOP_WORDS.has(w));
  const locTokens = new Set(locality.toLowerCase().split(/\s+/));
  const rest = words.filter((w) => !locTokens.has(w));
  if (rest.length === 0) return locality;
  if (rest.every((w) => ['service', 'services', 'available', 'list', 'show', 'all', 'options', 'near', 'in', 'at'].includes(w))) {
    return locality;
  }
  return null;
}

function mediumLabelsForCity(services: DbService[], city: string): ProgressiveOption[] {
  return uniqueMediumOnlyOptions(filterByCity(services, city));
}

/** Size/finish style tokens — same family as "bus full", not different products like "bus stand". */
const MEDIUM_STYLE_TOKENS = new Set([
  'full', 'semi', 'branding', 'wrap', 'wrapping', 'panel', 'back', 'front',
  'interior', 'exterior', 'non', 'led', 'lcd', 'digital', 'static', 'premium',
  'standard', 'basic', 'partial', 'complete', 'side', 'rear', 'top', 'outside',
  'elevated', 'underground', 'train', 'inside', 'platform',
]);

function isSameMediumFamily(mediumKey: string, familyToken: string): boolean {
  const mk = canonicalizeServiceName(mediumKey);
  const m = canonicalizeServiceName(familyToken);
  if (!m || !mk) return false;
  if (mk === m) return true;
  // Catalog mediums can be multi-word families (for example, a base medium
  // followed by a DB-defined variant). Treat either complete key as the
  // family prefix without relying on a service-specific name list.
  if (mk.startsWith(`${m} `) || m.startsWith(`${mk} `)) return true;
  const parts = mk.split(/\s+/).filter(Boolean);
  if (parts[0] !== m) return false;
  if (parts.length === 1) return true;
  // Remaining tokens must all be style words (not "stand", "booth", "shelter", …)
  return parts.slice(1).every((p) => MEDIUM_STYLE_TOKENS.has(p));
}

/** Search aliases from both DB identity fields without creating duplicate options. */
function getCatalogMediumAliases(svc: DbService): string[] {
  const aliases = new Set<string>();
  const medium = canonicalizeServiceName(getMediumKey(svc));
  const serviceName = canonicalizeServiceName(
    (svc.service_name || '').split(/[·|]/)[0] || '',
  );
  if (medium) aliases.add(medium);
  if (serviceName) aliases.add(serviceName);
  return [...aliases];
}

/** Strict family filter: "auto" → auto full / auto semi. Not "bus stand" when asking "bus". */
function filterByExactMedium(services: DbService[], medium: string): DbService[] {
  const m = canonicalizeServiceName(medium);
  if (!m) return [];
  const exact = services.filter((s) => getCatalogMediumAliases(s).includes(m));
  if (exact.length) return exact;
  // Resolve unique catalog phrases ("bus semi wrap", "lamp post … reeper")
  // before any family widening — never let wrap fall through to branding.
  const phrase = bestCatalogMediumForPhrase(m, services);
  if (phrase) {
    const pk = canonicalizeServiceName(phrase);
    return services.filter((s) => getCatalogMediumAliases(s).includes(pk));
  }
  // Qualified multi-word miss → empty (do not widen to siblings)
  if (m.split(/\s+/).filter(Boolean).length >= 3) return [];
  return services.filter((s) =>
    getCatalogMediumAliases(s).some((alias) => isSameMediumFamily(alias, m)),
  );
}

function uniqueServiceOptions(services: DbService[], limit = Number.POSITIVE_INFINITY): ProgressiveOption[] {
  const seen = new Set<string>();
  const out: ProgressiveOption[] = [];
  for (const s of services.filter(hasQuotablePricing)) {
    const id = s.service_id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: friendlyServiceLabel(s),
      serviceId: id,
      city: getDbCityLabel(s) || extractRealCityFromDbService(s) || undefined,
      medium: getMediumKey(s),
      imageUrl: getChipImageUrl(s),
    });
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

function uniqueProductOptions(services: DbService[]): ProgressiveOption[] {
  // Group vendor/rate rows by the catalog medium. medium_type is resolved by
  // the funnel before this product stage; merging it here creates duplicate
  // products when one row has a qualifier and sibling rows have NA.
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of services.filter(hasQuotablePricing)) {
    const medium = getMediumKey(s);
    const label = titleCase(
      medium
      || formatServiceDisplayName(s)
      || (s.service_name || '').split('·')[0]
      || friendlyServiceLabel(s),
    ).trim();
    const key = canonicalizeServiceName(medium || label);
    if (!key) continue;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    groups.set(key, {
      rows: [s],
      opt: {
        id: `product:${key}`,
        label: label.length > 60 ? label.slice(0, 57) + '…' : label,
        medium: medium || getMediumKey(s),
        serviceId: getAreaLabel(s) ? undefined : s.service_id,
        city: extractRealCityFromDbService(s) || undefined,
      },
    });
  }
  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'city'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
    .slice(0, 40);
}

function citiesForMedium(services: DbService[], medium: string): ProgressiveOption[] {
  const scoped = filterForBrowseOrFamily(services, medium);
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of scoped) {
    const c = funnelCityFromDb(s);
    if (!c) continue;
    const key = canonicalizeServiceName(c);
    if (!key) continue;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    groups.set(key, {
      rows: [s],
      opt: {
        id: `city:${key}`,
        label: c,
        city: c,
        medium,
      },
    });
  }
  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'area'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function areasForMediumCity(services: DbService[], medium: string, city: string): DbService[] {
  return filterForBrowseOrFamily(services, medium).filter((s) =>
    serviceMatchesCityLabel(s, city),
  );
}

/** Unique place chips: localities as-is; metro+area as "City · Area". */
function uniquePlaceOptions(services: DbService[], token: string): ProgressiveOption[] {
  const hits = filterForBrowseOrFamily(services, token).filter(hasQuotablePricing);
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();

  for (const s of hits) {
    const place = resolveDisplayPlace(s, token);
    if (!place) continue;
    const existing = groups.get(place.id);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    // Strip any pre-set image; unique-next applied below
    const { imageUrl: _drop, ...base } = place;
    groups.set(place.id, { opt: base, rows: [s] });
  }

  if (groups.size === 0) {
    return citiesForMedium(services, token);
  }

  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      // Place → next is area sites' directions (1 direction = unique site image)
      imageUrl: chipImageIfUniqueNext(rows, 'direction'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Distinct area chips within a city for a browse token.
 *
 * Deduplication is intentionally limited to area_name values. An identical
 * direction_remarks value is still allowed to appear later in the Direction
 * step because the two chips represent separate DB fields.
 */
function uniqueAreaOptions(services: DbService[], token: string, city: string): ProgressiveOption[] {
  const hits = areasForMediumCity(services, token, city).filter(hasQuotablePricing);
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of hits) {
    const area = getFunnelAreaLabel(s);
    if (!area) continue;
    const key = areaDisplayKey(area);
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    // Theatre slabs: show cinema + primary selling rate on the chip
    const pricedLabel = formatCinemaAreaChipLabel(s);
    groups.set(key, {
      rows: [s],
      opt: {
        id: `area:${key}`,
        label: pricedLabel || area,
        city,
        medium: token,
        serviceId: undefined,
      },
    });
  }
  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'direction'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** After location narrowed: continue strict funnel Service → Type → City → Area → Direction. */
function afterLocationResolved(
  hits: DbService[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  return advanceFunnel(
    {
      ...session,
      candidateServiceIds: hits.length
        ? hits.map((s) => s.service_id)
        : session.candidateServiceIds,
    },
    services,
    reply,
  );
}

/**
 * Build direction picker options from direction_remarks.
 *
 * Direction values are deduplicated only within this step. They must not be
 * removed just because the same text was also stored in area_name.
 */
/**
 * True when workQueue still has another city to process (same-medium multi-city Confirm).
 * Distinguishes multi-city continuation from same-medium type leftovers (Frontlit → Nonlit).
 */
function workQueueHasOtherCities(session: ProgressiveSession): boolean {
  const cur = canonicalizeServiceName(session.city || '');
  return (session.workQueue || []).some((w) => {
    const wc = canonicalizeServiceName(w.city || '');
    return !!wc && (!cur || wc !== cur);
  });
}

/**
 * True when the queue still has a different requested service (Hoarding → No Parking)
 * even if both share the same city. Type leftovers on the same medium return false.
 */
function workQueueHasOtherServices(session: ProgressiveSession): boolean {
  const cur = canonicalizeServiceName(session.medium || session.browseToken || '');
  return (session.workQueue || []).some((w) => {
    const wm = canonicalizeServiceName(w.medium || w.browseToken || '');
    if (!wm) return false;
    if (!cur) return true;
    return wm !== cur;
  });
}

/**
 * Remaining batch work that must run before quote_ready.
 * Same-medium type leftovers (Frontlit → Nonlit, same city) return false so we
 * never say “Now choosing Hoarding” after a type union.
 */
function workQueueMustContinue(session: ProgressiveSession): boolean {
  if ((session.pendingCityQueue || []).length > 0) return true;
  if (workQueueHasOtherCities(session)) return true;
  if (workQueueHasOtherServices(session)) return true;
  return false;
}

/**
 * Pool has no real site directions — finalize preferred row(s).
 * Never invent "Which location?" chips from product / medium labels
 * (Bus Semi Branding vs Design Only / Display Only after city lock).
 */
function finalizeNoRealSiteDirections(
  finalPool: DbService[],
  sess: ProgressiveSession,
  services: DbService[],
): ProgressiveTurnResult {
  let collapse = finalPool.filter(hasQuotablePricing);
  if (!collapse.length) collapse = [...finalPool];

  // Exact catalog medium locked → drop sibling products (Design Only / Display Only)
  if (sess.medium && isExactCatalogMedium(sess.medium, services)) {
    const exact = filterByExactMedium(collapse, sess.medium);
    if (exact.length) collapse = exact;
  }

  if (sess.typesResolved) {
    const byType = new Map<string, DbService>();
    for (const s of collapse) {
      const t = canonicalizeServiceName(getMediumTypeFromDb(s) || '_none');
      const prev = byType.get(t);
      if (!prev) {
        byType.set(t, s);
        continue;
      }
      const preferred = pickPreferredDbService([prev, s]);
      if (preferred) byType.set(t, preferred);
    }
    if (byType.size >= 1) {
      return finalizeSelection([...byType.values()], {
        ...sess,
        candidateServiceIds: collapse.map((s) => s.service_id),
      }, services);
    }
  }

  // Multiple distinct mediums without an exact medium lock → product ask (never "location").
  const products = uniqueProductOptions(collapse);
  if (
    products.length > 1
    && !(sess.medium && isExactCatalogMedium(sess.medium, services))
  ) {
    return {
      step: 'related_services',
      botText: copyAskType(sess.browseToken || sess.medium || 'service', sess),
      options: products,
      allowMulti: true,
      session: {
        ...sess,
        candidateServiceIds: collapse.map((s) => s.service_id),
      },
    };
  }

  const preferred = pickPreferredDbService(collapse) || collapse[0];
  return finalizeSelection(preferred ? [preferred] : [], {
    ...sess,
    candidateServiceIds: collapse.map((s) => s.service_id),
  }, services);
}

function buildDirectionPicker(
  hits: DbService[],
  session: ProgressiveSession,
  locationLabel: string,
): ProgressiveTurnResult {
  const priced = hits.filter(hasQuotablePricing);
  const siteHits = priced.filter(hasRealSiteDirection);
  const packageHits = priced.filter(isCityPackageRow);

  const typeKeys = [
    ...new Set(
      siteHits
        .map((s) => {
          const t = getMediumTypeFromDb(s);
          return t ? canonicalizeServiceName(t) : '';
        })
        .filter(Boolean),
    ),
  ];
  const annotateType = typeKeys.length > 1;

  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of siteHits) {
    const dir = getDirectionLabel(s);
    if (!dir) continue;
    const mType = getMediumTypeFromDb(s);
    const typeKey = mType ? canonicalizeServiceName(mType) : '';
    // Multi-type union (Frontlit + Nonlit): keep both lines even if direction text matches
    const key = annotateType && typeKey
      ? `${exactDbValueKey(dir)}|${typeKey}`
      : exactDbValueKey(dir);
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    const label =
      annotateType && mType
        ? `${dir} (${titleCase(mType)})`
        : dir;
    groups.set(key, {
      rows: [s],
      opt: {
        id: `direction:${s.service_id}`,
        label,
        serviceId: s.service_id,
        city: extractRealCityFromDbService(s) || undefined,
        medium: getMediumKey(s),
        mediumType: mType || undefined,
      },
    });
  }
  const siteOptions = [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      id: `direction:${rows.map((row) => row.service_id).join(',')}`,
      // Direction chip → show image only for a single site
      imageUrl: chipImageIfUniqueNext(rows, 'site'),
      serviceId: rows.length === 1 ? rows[0].service_id : opt.serviceId,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  // City-level package (no real site direction) alongside site inventory —
  // e.g. LED HOARDINGS · Chennai common rate + 29 street sites.
  const options: ProgressiveOption[] = [...siteOptions];
  let packageChipAdded: string | null = null;
  let packageChipSkipped: string | null = null;
  if (packageHits.length > 0 && siteOptions.length > 0) {
    const preferred = pickPreferredDbService(packageHits) || packageHits[0]!;
    const pkgLabel = cityPackageChipLabel(preferred);
    const already = options.some(
      (o) => canonicalizeServiceName(o.label) === canonicalizeServiceName(pkgLabel),
    );
    if (!already) {
      options.unshift({
        id: `direction:${preferred.service_id}`,
        label: pkgLabel,
        serviceId: preferred.service_id,
        city: extractRealCityFromDbService(preferred) || undefined,
        medium: getMediumKey(preferred) || undefined,
        imageUrl: getChipImageUrl(preferred),
      });
      packageChipAdded = pkgLabel;
    } else {
      packageChipSkipped = `label already exists: ${pkgLabel}`;
    }
  } else if (packageHits.length > 0 && siteOptions.length === 0) {
    // Only packages (should usually finalize earlier) — one chip per preferred row
    const preferred = pickPreferredDbService(packageHits) || packageHits[0]!;
    const pkgLabel = cityPackageChipLabel(preferred);
    options.push({
      id: `direction:${preferred.service_id}`,
      label: pkgLabel,
      serviceId: preferred.service_id,
      city: extractRealCityFromDbService(preferred) || undefined,
      medium: getMediumKey(preferred) || undefined,
      imageUrl: getChipImageUrl(preferred),
    });
    packageChipAdded = pkgLabel;
  } else if (packageHits.length === 0) {
    packageChipSkipped = 'no packageHits in picker pool';
  }

  // TEMP debug — city package chip in direction picker
  console.log('[LED package debug] buildDirectionPicker', {
    hits: hits.length,
    priced: priced.length,
    siteHits: siteHits.length,
    packageHits: packageHits.length,
    siteOptions: siteOptions.length,
    pickerOptions: options.length,
    packageChipAdded,
    packageChipSkipped,
    firstLabels: options.slice(0, 5).map((o) => o.label),
    packageIds: packageHits.map((s) => s.service_id),
    packageDirs: packageHits.map((s) => {
      const m = (s.metadata || {}) as Record<string, unknown>;
      return {
        id: s.service_id,
        city: m.city,
        area: m.area,
        area_name: m.area_name,
        direction: m.direction_remarks,
      };
    }),
  });

  const mediumName = titleCase(
    getMediumKey(siteHits[0] || packageHits[0] || hits[0]) || session.medium || 'service',
  );
  const ask = copyAskDirection(locationLabel || 'that area', mediumName, session);
  const noted = withBatchUnavailableNote(ask, {
    ...session,
    medium: getMediumKey(siteHits[0] || packageHits[0] || hits[0]) || session.medium,
    candidateServiceIds: priced.map((s) => s.service_id),
  });
  const keepQueue = workQueueMustContinue(session);
  // Keep remaining batch services (Hoarding → No Parking, same city) and
  // remaining cities (Police Booth Chennai → Madurai). Clear only same-medium
  // type leftovers so we never "Now choosing Hoarding" after Frontlit+Nonlit.
  return {
    step: 'pick_direction',
    botText: noted.botText,
    options,
    allowMulti: true,
    session: {
      ...noted.session,
      workQueue: keepQueue ? session.workQueue : undefined,
      pendingCityQueue: keepQueue ? session.pendingCityQueue : undefined,
      batchServiceLabels: keepQueue ? session.batchServiceLabels : undefined,
      area: session.area || session.placeHint || noted.session.area,
      placeHint: session.placeHint || session.area || noted.session.placeHint,
    },
  };
}

/**
 * After multi-area Confirm: checkbox list of every site (Area · direction).
 * Includes sites with no direction_remarks (label = area / service name).
 */
function buildMultiAreaSitePicker(
  hits: DbService[],
  session: ProgressiveSession,
  areaLabels: string[],
): ProgressiveTurnResult {
  hits = hits.filter(hasQuotablePricing);
  const groups = new Map<string, { first: DbService; rows: DbService[] }>();
  for (const s of hits) {
    const area = getFunnelAreaLabel(s) || getAreaLabel(s) || '';
    const dir = getDirectionLabel(s);
    const siteKey = `${areaDisplayKey(area)}|${exactDbValueKey(dir || '')}`;
    const existing = groups.get(siteKey);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    groups.set(siteKey, { first: s, rows: [s] });
  }

  const options: ProgressiveOption[] = [];
  for (const { first: s, rows } of groups.values()) {
    const area = getFunnelAreaLabel(s) || getAreaLabel(s) || '';
    const dir = getDirectionLabel(s);
    let label: string;
    if (area && dir) {
      label = `${area} · ${dir}`;
    } else {
      label = dir || area || friendlyServiceLabel(s);
    }
    options.push({
      id: `direction:${rows.map((row) => row.service_id).join(',')}`,
      label,
      serviceId: s.service_id,
      city: extractRealCityFromDbService(s) || undefined,
      medium: getMediumKey(s),
      imageUrl: getChipImageUrl(s),
      group: area || undefined,
    });
  }
  options.sort((a, b) => {
    const byGroup = (a.group || '').localeCompare(b.group || '', undefined, {
      sensitivity: 'base',
    });
    if (byGroup !== 0) return byGroup;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
  const loc =
    areaLabels.length === 0
      ? session.city || 'those areas'
      : areaLabels.length <= 3
        ? areaLabels.join(', ')
        : `${areaLabels.slice(0, 2).join(', ')} +${areaLabels.length - 2} more`;
  const mediumName = titleCase(getMediumKey(hits[0]) || session.medium || 'service');
  return {
    step: 'pick_direction',
    botText: copyAskDirection(loc, mediumName, session),
    options,
    allowMulti: true,
    session: {
      ...session,
      medium: getMediumKey(hits[0]) || session.medium,
      area: undefined,
      needsContinueConfirm: false,
      candidateServiceIds: hits.map((s) => s.service_id),
      // Preserve every pending batch item. The current service may have
      // multiple areas while another requested service is still waiting.
      workQueue: session.workQueue,
      pendingCityQueue: session.pendingCityQueue,
    },
  };
}

/** Service chips only (medium) — Type is a separate funnel step. */
function uniqueMediumOnlyOptions(services: DbService[]): ProgressiveOption[] {
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of services.filter(hasQuotablePricing)) {
    const raw = String((s.metadata as { medium?: string } | undefined)?.medium || '').trim();
    const medium = raw && raw.toUpperCase() !== 'NA'
      ? raw
      : getMediumKey(s);
    if (!medium) continue;
    // Collapse dash/case variants ("Mobile Van - LED" vs "Mobile Van – LED")
    const key = canonicalizeServiceName(medium);
    if (!key) continue;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      // Prefer ASCII hyphen label when merging en-dash catalog duplicates
      if (/[–—]/.test(existing.opt.label) && !/[–—]/.test(medium)) {
        existing.opt = { ...existing.opt, label: medium, medium };
      }
      continue;
    }
    groups.set(key, {
      rows: [s],
      opt: {
        id: `medium:${medium}`,
        label: medium,
        medium,
      },
    });
  }
  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'city'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** medium_type chips for a selected service (Nonlit / Lit / Elevated …). */
function uniqueTypeOnlyOptions(services: DbService[], medium: string): ProgressiveOption[] {
  const want = canonicalizeServiceName(medium);
  const family = want.split(/\s+/).filter(Boolean)[0] || want;
  // Bare family token ("metro") may include Station / Train Inside / Wrap types.
  // Exact medium ("metro station") must only show that medium's medium_type values.
  const bareFamily = want === family;
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of services.filter(hasQuotablePricing)) {
    const mk = canonicalizeServiceName(getMediumKey(s));
    if (!mk) continue;
    const mediumOk =
      mk === want
      || isSameMediumFamily(mk, want)
      || (
        bareFamily
        && family.length >= 3
        && (isSameMediumFamily(mk, family) || mk.startsWith(`${family} `))
      );
    if (!mediumOk) continue;
    const mType = getMediumTypeFromDb(s);
    if (!mType) continue;
    const key = canonicalizeServiceName(mType);
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    groups.set(key, {
      rows: [s],
      opt: {
        id: `medium:${medium}|${key}`,
        label: titleCase(mType),
        medium,
        mediumType: mType,
      },
    });
  }
  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'city'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function uniqueCityOptionsFromPool(services: DbService[], medium?: string): ProgressiveOption[] {
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of services) {
    // Raw DB city; if blank → area_name. Never invent Chennai / metro preference.
    const city = funnelCityFromDb(s);
    if (!city) continue;
    const key = canonicalizeServiceName(city);
    if (!key) continue;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    groups.set(key, {
      rows: [s],
      opt: {
        id: `city:${key}`,
        label: city,
        city,
        medium,
      },
    });
  }
  return [...groups.values()]
    .filter(({ rows }) => rows.some((row) => hasQuotablePricing(row)))
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'area'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Area chips — raw area_name from DB (long site lines OK; duplicates with direction OK). */
function getFunnelAreaLabel(svc: DbService): string | null {
  const raw = getMetaAreaRaw(svc);
  if (!raw || isNumericOnlyLabel(raw)) return null;
  // `area: "chennai"` while city is Chennai is not a neighbourhood — skip
  // so we never show “Chennai · Chennai” or a fake area step.
  const city = getMetaCityRaw(svc);
  if (city && canonicalizeServiceName(raw) === canonicalizeServiceName(city)) {
    return null;
  }
  return raw;
}

/** Merge only exact area names ignoring case/spacing; do not merge by words. */
function areaDisplayKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function uniqueAreaOptionsFromPool(
  services: DbService[],
  city: string | undefined,
  medium?: string,
): ProgressiveOption[] {
  const scoped = city
    ? services.filter((s) => serviceMatchesCityLabel(s, city))
    : services;
  const groups = new Map<string, { opt: ProgressiveOption; rows: DbService[] }>();
  for (const s of scoped) {
    const area = getFunnelAreaLabel(s);
    if (!area) continue;
    const key = areaDisplayKey(area);
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(s);
      continue;
    }
    const pricedLabel = formatCinemaAreaChipLabel(s);
    groups.set(key, {
      rows: [s],
      opt: {
        id: `area:${key}`,
        label: pricedLabel || area,
        city,
        medium,
      },
    });
  }
  return [...groups.values()]
    .map(({ opt, rows }) => ({
      ...opt,
      imageUrl: chipImageIfUniqueNext(rows, 'direction'),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Match free text against direction_remarks (multi-word sites like "Gemini Flyover").
 * Prefers longest / strongest phrase match.
 */
export function detectDirectionInText(
  text: string,
  services: DbService[],
): { phrase: string; serviceIds: string[]; city?: string; area?: string } | null {
  const lower = text.toLowerCase().trim();
  if (lower.length < 4) return null;
  // A city name can be a substring of direction_remarks ("towards Chennai").
  // Without an explicit site/direction cue, treat it as a city request rather
  // than selecting whichever direction happens to contain that city word.
  const hasDirectionCue =
    /\b(near|around|at|towards?|opposite|signal|road|street|junction|flyover)\b/i.test(lower);
  if (detectCityInText(lower, services) && !hasDirectionCue) {
    return null;
  }

  // "metro" / "bus" / "led" → service flow, never steal a direction that mentions the word
  const bareWords = extractQueryWords(lower).filter((w) => !STOP_WORDS.has(w));
  if (bareWords.length === 1 && isCatalogMediumToken(bareWords[0], services)) {
    logFunnelDebug('detectDirectionInText.skip', {
      text,
      reason: 'single_catalog_medium_token',
      bareWords,
    });
    return null;
  }
  // Strip catalog service/family tokens from direction scoring even when
  // detectMediaLocal misses (e.g. bare "hoarding" while catalog has "LED Hoarding").
  // Otherwise query compact becomes "hoardinggeminiflyover" and never matches DB.
  const directionIgnoredWords = new Set<string>();
  for (const media of detectMediaLocal(text, services)) {
    for (const w of directionKeys(canonicalizeServiceName(media)).words) {
      directionIgnoredWords.add(w);
    }
  }
  for (const w of bareWords) {
    if (isCatalogMediumToken(w, services)) directionIgnoredWords.add(w);
  }

  type Cand = { phrase: string; score: number; svc: DbService };
  const cands: Cand[] = [];
  const nearMisses: Array<{
    phrase: string;
    score: number;
    medium: string | null;
    area: string | null;
  }> = [];

  for (const s of services) {
    const dir = getDirectionLabel(s);
    const area = getAreaLabel(s) || getLocalityFromMetaCity(s);
    if (dir && dir.length >= 4) {
      const score = scoreDirectionMatch(text, dir, directionIgnoredWords);
      if (isStrongDirectionMatch(score)) {
        cands.push({ phrase: dir, score, svc: s });
      } else if (score > 0) {
        nearMisses.push({
          phrase: dir,
          score,
          medium: getMediumKey(s) || null,
          area: area || null,
        });
      }
    }
    // Landmark often lives in area_name (Gemini Flyover) while direction_remarks
    // are road-level. Match area too — still DB-only, never invent places.
    if (area && area.length >= 4 && !isDirectionLikeLabel(area)) {
      const areaScore = scoreDirectionMatch(text, area, directionIgnoredWords);
      if (isStrongDirectionMatch(areaScore)) {
        cands.push({ phrase: area, score: areaScore, svc: s });
      } else if (areaScore > 0) {
        nearMisses.push({
          phrase: `area:${area}`,
          score: areaScore,
          medium: getMediumKey(s) || null,
          area,
        });
      }
    }
  }

  if (!cands.length) {
    nearMisses.sort((a, b) => b.score - a.score || b.phrase.length - a.phrase.length);
    // Also sample area_name hits that mention query tokens (direction_remarks-only miss)
    const areaSamples = services
      .map((s) => {
        const area = getAreaLabel(s) || getLocalityFromMetaCity(s);
        if (!area) return null;
        const score = scoreDirectionMatch(text, area, directionIgnoredWords);
        if (score <= 0) return null;
        return {
          area,
          score,
          medium: getMediumKey(s) || null,
          direction: getDirectionLabel(s),
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b!.score - a!.score))
      .slice(0, 5);
    logFunnelDebug('detectDirectionInText.miss', {
      text,
      ignoredWords: [...directionIgnoredWords],
      bareWords,
      topNearMisses: nearMisses.slice(0, 8),
      areaNameSamples: areaSamples,
      directionRowsScanned: services.filter((s) => !!getDirectionLabel(s)).length,
    });
    return null;
  }
  cands.sort((a, b) => b.score - a.score || b.phrase.length - a.phrase.length);
  const topScore = cands[0].score;
  // Keep near-tied catalog directions so an ambiguous request can still be
  // presented as DB-backed choices instead of guessing one direction.
  const selected = cands.filter((c) => c.score >= topScore - 0.03);
  const bestPhrase = cands[0].phrase;
  const selectedKeys = new Set(selected.map((c) => directionKeys(c.phrase).spaced));
  const byDir = services.filter((s) => {
    const d = getDirectionLabel(s);
    return !!d && selectedKeys.has(directionKeys(d).spaced);
  });
  const byArea = services.filter((s) => {
    const a = getAreaLabel(s) || getLocalityFromMetaCity(s);
    return !!a && selectedKeys.has(directionKeys(a).spaced);
  });
  const matched = selected.map((c) => c.svc);
  const all = [...(byDir.length || byArea.length ? [...byDir, ...byArea] : matched)];
  const uniq = [...new Map(all.map((s) => [s.service_id, s])).values()];
  const areas = [
    ...new Set(
      uniq.map((s) => getAreaLabel(s) || getLocalityFromMetaCity(s)).filter(Boolean) as string[],
    ),
  ];
  const hit = {
    phrase: bestPhrase,
    serviceIds: uniq.map((s) => s.service_id),
    // Never silent-set city — funnel confirms when exactly one remains
    city: undefined as string | undefined,
    area: areas.length === 1 ? areas[0] : undefined,
  };
  logFunnelDebug('detectDirectionInText.hit', {
    text,
    ignoredWords: [...directionIgnoredWords],
    phrase: hit.phrase,
    score: topScore,
    serviceCount: hit.serviceIds.length,
    areas,
    mediums: [...new Set(uniq.map((s) => getMediumKey(s)).filter(Boolean))],
  });
  return hit;
}

/** Resolve token to a single catalog medium key, or null if ambiguous/family. */
function resolveExactMediumKey(token: string, services: DbService[]): string | null {
  const t = canonicalizeServiceName(token);
  if (!t) return null;
  if (services.some((s) => canonicalizeServiceName(getMediumKey(s)) === t)) return t;
  if (!t.includes(' ')) return null;
  const hit = bestCatalogMediumForPhrase(t, services);
  return hit ? canonicalizeServiceName(hit) : null;
}

/** True when `token` locks exactly one catalog medium (or equals that medium key). */
function isExactCatalogMedium(token: string, services: DbService[]): boolean {
  return !!resolveExactMediumKey(token, services);
}

/** Pool used for the City step — same medium/type scope as the funnel pool. */
function poolForCityOptions(
  services: DbService[],
  session: ProgressiveSession,
  scopedPool: DbService[],
): DbService[] {
  // Place/area already locked → stay scoped
  if (session.area || session.placeHint) return scopedPool;

  const token = session.medium || session.browseToken || '';
  if (!token) return scopedPool;

  let hits: DbService[] = [];
  if (session.medium && isExactCatalogMedium(session.medium, services)) {
    // Preserve candidateServiceIds (for example, a direction/site match).
    // Rebuilding from the full catalogue would reintroduce unrelated cities.
    hits = filterByExactMedium(scopedPool, session.medium);
  }
  if (!hits.length) {
    hits = filterForBrowseOrFamily(scopedPool, token);
  }
  if (!hits.length) return scopedPool;

  // MUST apply mediumType so chips match what filterPoolBySession will keep.
  // Never fall back to an untyped pool — that showed Tirupathi/Chittoor cities for
  // Frontlit, then same-service echo auto-locked the only real Frontlit city (Chennai).
  if (session.mediumType) {
    const mt = canonicalizeServiceName(session.mediumType);
    hits = hits.filter((s) => {
      const got = getMediumTypeFromDb(s);
      return !!got && canonicalizeServiceName(got) === mt;
    });
    return hits;
  }
  return hits.length ? hits : scopedPool;
}

/**
 * Prefix bot text once with batch "not offered in city" note (Cab in Madurai, etc.).
 */
function withBatchUnavailableNote(
  botText: string,
  session: ProgressiveSession,
): { botText: string; session: ProgressiveSession } {
  const note = (session.batchUnavailableNote || '').trim();
  if (!note || session.batchUnavailableSpoken) {
    return { botText, session };
  }
  // Avoid double-prefix if caller already included the note
  if (
    botText.includes(note)
    || /isn['’]t available in|not providing|currently not (offering|providing)/i.test(botText)
  ) {
    return {
      botText,
      session: { ...session, batchUnavailableSpoken: true },
    };
  }
  return {
    botText: joinNoteAndAsk(note, botText),
    session: { ...session, batchUnavailableSpoken: true },
  };
}

function formatBatchUnavailableNote(city: string, missing: string[], available: string[]): string {
  const miss =
    missing.length === 1
      ? missing[0]
      : missing.length === 2
        ? `${missing[0]} and ${missing[1]}`
        : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
  const have =
    available.length === 0
      ? ''
      : available.length === 1
        ? available[0]
        : available.length === 2
          ? `${available[0]} and ${available[1]}`
          : `${available.slice(0, -1).join(', ')} and ${available[available.length - 1]}`;
  if (have) {
    return compactFunnelReply(
      `Not providing ${miss} in ${city}.`,
      have ? `Continuing with ${have}.` : undefined,
    );
  }
  return `Not providing ${miss} in ${city}.`;
}

/** Rank-1 medium exists but vendor_rate_chunks has no usable rate. */
function copyNoCurrentPricing(labels: string[], nextLabel?: string): string {
  const miss = formatBatchServiceList(labels);
  const noun = labels.length === 1 ? 'this service' : 'these services';
  if (nextLabel) {
    return compactFunnelReply(
      `Currently no pricing for ${miss}. We can't generate a quote for ${noun} right now.`,
      `Now choosing ${nextLabel}.`,
    );
  }
  return compactFunnelReply(
    `Currently no pricing for ${miss}.`,
    `We can't generate a quote for ${noun} right now.`,
  );
}

function chipDisplayLabel(chip: { medium: string; mediumType?: string }): string {
  const medium = String(chip.medium || '').trim();
  if (chip.mediumType) return `${medium} — ${chip.mediumType}`;
  return medium;
}

/** Lock the only city and continue the funnel after Continue (req 2). */
function lockOneCity(
  sess: ProgressiveSession,
  pool: DbService[],
  onlyCity: string,
): ProgressiveSession {
  return {
    ...sess,
    city: onlyCity,
    needsContinueConfirm: false,
    unresolvedPlaceOffer: false,
    candidateServiceIds: pool.map((s) => s.service_id),
    pendingRows: undefined,
  };
}

/** Pool for sole-location Continue — prefer candidate ids already on session. */
function sessPoolForSoleContinue(
  session: ProgressiveSession,
  services: DbService[],
): DbService[] {
  if (session.candidateServiceIds?.length) {
    const fromIds = services.filter((s) => session.candidateServiceIds!.includes(s.service_id));
    if (fromIds.length) return fromIds;
  }
  return filterPoolBySession(services, { ...session, city: undefined });
}

export function filterPoolBySession(services: DbService[], session: ProgressiveSession): DbService[] {
  let pool = session.candidateServiceIds?.length
    ? services.filter((s) => session.candidateServiceIds!.includes(s.service_id))
    : [...services];

  if (session.medium || session.browseToken) {
    const token = session.browseToken || session.medium || '';
    // Exact catalog medium ("bus semi", "apartment demo") → exact filter
    // Family token ("bus") → browse so bus shelter / other cities are included
    if (session.medium && isExactCatalogMedium(session.medium, services)) {
      const exactMed = filterByExactMedium(pool, session.medium);
      if (exactMed.length) pool = exactMed;
      else {
        const byBrowse = filterForBrowseOrFamily(pool, token);
        if (byBrowse.length) pool = byBrowse;
      }
    } else {
      const byBrowse = filterForBrowseOrFamily(pool, token);
      if (byBrowse.length) {
        pool = byBrowse;
      } else if (session.medium) {
        const exactMed = filterByExactMedium(pool, session.medium);
        if (exactMed.length) pool = exactMed;
      }
    }
  }

  if (session.mediumType) {
    const mt = canonicalizeServiceName(session.mediumType);
    pool = pool.filter((s) => {
      const got = getMediumTypeFromDb(s);
      return !!got && canonicalizeServiceName(got) === mt;
    });
  }

  if (session.directionHint) {
    const dirHits = pool.filter((s) => {
      const dir = getDirectionLabel(s);
      if (!dir) return false;
      return isStrongDirectionMatch(scoreDirectionMatch(session.directionHint!, dir));
    });
    if (dirHits.length) pool = dirHits;
  }

  return filterHitsBySessionLocation(pool, session);
}

/**
 * Strict funnel: Service → Type → City → Area → Direction → Quote.
 * Skip empty/NA steps; auto-select when only one option; ask when many.
 *
 * @param opts.allowAutoFinalize When false (same-service name echo), never jump to
 *   quote_ready / min_qty — re-ask location/direction instead.
 */
export function advanceFunnel(
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
  opts?: { allowAutoFinalize?: boolean },
): ProgressiveTurnResult {
  const allowAutoFinalize = opts?.allowAutoFinalize !== false;
  // Re-apply an exact service/type lock whenever the funnel is re-entered.
  // This protects typed requests and chip-confirm paths from reopening the
  // family list after another state transition.
  const exactSelection =
    (session.originalText || '').trim() && !session.typesResolved
      ? detectExactCatalogSelection(session.originalText || '', services)
      : null;
  const currentMedium = canonicalizeServiceName(
    session.medium || session.browseToken || '',
  );
  const exactMedium = canonicalizeServiceName(exactSelection?.medium || '');
  const exactCompatible =
    !!exactSelection
    && (
      !currentMedium
      || currentMedium === exactMedium
      || isSameMediumFamily(currentMedium, exactMedium)
      || isSameMediumFamily(exactMedium, currentMedium)
    );
  // browseToken alone = family browse (e.g. "bus") — do NOT promote to locked medium
  let sess: ProgressiveSession = {
    ...session,
    medium: session.medium,
    browseToken: session.browseToken || session.medium,
    // Confirmed place hint acts as area when area not set
    area: session.area || session.placeHint,
  };
  if (exactCompatible) {
    sess = {
      ...sess,
      medium: exactSelection!.medium,
      browseToken: exactSelection!.medium,
      mediumType: exactSelection!.mediumType
        ? canonicalizeServiceName(exactSelection!.mediumType)
        : sess.mediumType,
      typesResolved: exactSelection!.mediumType ? true : sess.typesResolved,
    };
  }

  for (let guard = 0; guard < 10; guard++) {
    const pool = filterPoolBySession(services, sess);
    if (!pool.length) {
      const where = [sess.city, sess.area].filter(Boolean).join(' · ');
      const svcLabel = sess.medium || sess.browseToken;
      const fallback = sess.city && svcLabel
        ? copyNotOfferedInCity(svcLabel, sess.city, sess)
        : sess.area && svcLabel
          ? copyUnknownArea(sess.area, sess)
          : sess.city
            ? copyUnknownCity(sess.city, sess)
            : copyUnknownService(sess);
      return {
        step: 'no_match',
        // Never keep "which type?" when options are empty — that looks like a freeze
        botText:
          reply && !isAskStepReplyWithoutOptions(reply) ? reply : fallback,
        options: [],
        session: sess,
      };
    }

    if (
      sess.medium
      && isExactCatalogMedium(sess.medium, services)
      && !pool.some((row) => hasQuotablePricing(row))
    ) {
      const raw = uniqueMediumOnlyOptions(pool)[0]?.label
        || String(sess.medium).trim();
      return continueAfterNoPricing(sess, services, [raw]);
    }

    sess = {
      ...sess,
      candidateServiceIds: pool.map((s) => s.service_id),
    };

    // 1) Service (medium)
    if (!sess.medium) {
      const mediums = uniqueMediumOnlyOptions(pool);
      if (mediums.length > 1) {
        const where = [sess.city, sess.area].filter(Boolean).join(' · ');
        const typeAsk = sess.directionHint
          ? compactFunnelReply(
            `Sites matching “${sess.directionHint}”.`,
            'Which service do you need?',
          )
          : where
            ? copyPlaceServices(where, sess)
            : sess.browseToken
              ? copyAskType(sess.browseToken, sess)
              : copyWhichService(sess);
        return {
          step: 'pick_type',
          botText: typeStepBotText(
            reply && !sess.directionHint ? reply : typeAsk,
            sess.browseToken || sess.medium,
            sess.area || sess.placeHint || sess.city,
            sess,
          ) || typeAsk,
          options: mediums,
          allowMulti: true,
          session: sess,
        };
      }
      if (mediums.length === 1) {
        sess = {
          ...sess,
          medium: mediums[0].medium,
          browseToken: mediums[0].medium,
        };
        continue;
      }
    }

    // 2) Type — ALWAYS before City (RULE 1)
    // Family browse (token is NOT an exact catalog medium) → distinct mediums from DB.
    // Exact medium locked (e.g. Metro Station) → only that medium's medium_type from DB.
    // Never remount the family medium list once an exact medium is locked.
    if (sess.medium && !sess.mediumType && !sess.typesResolved) {
      const exactMedium = isExactCatalogMedium(sess.medium, services);
      if (!exactMedium) {
        const familyTok = canonicalizeServiceName(sess.browseToken || sess.medium);
        // Bare family tokens (metro / bus): merge sibling catalog rows from DB only
        const typePool = isMetroSegmentToken(familyTok)
          ? mergeMetroFamilyServices(services, pool)
          : pool;
        const familyOpts = uniqueMediumLabelsWithExamples(typePool);
        if (familyOpts.length > 1) {
          const place = sess.area || sess.placeHint || sess.city;
          return {
            step: 'pick_type',
            botText: typeStepBotText(reply, sess.browseToken || sess.medium, place, sess),
            // Thumbs via unique-next only (1 city, ≤1 type, ≤1 direction)
            options: familyOpts,
            allowMulti: true,
            session: {
              ...sess,
              candidateServiceIds: typePool.map((s) => s.service_id),
            },
          };
        }
        if (familyOpts.length === 1) {
          sess = {
            ...sess,
            medium: canonicalizeServiceName(familyOpts[0].medium || sess.medium),
            mediumType: familyOpts[0].mediumType
              ? canonicalizeServiceName(familyOpts[0].mediumType)
              : sess.mediumType,
            browseToken: familyOpts[0].medium || sess.browseToken,
            typesResolved: true,
          };
          continue;
        }
      }

      const types = uniqueTypeOnlyOptions(pool, sess.medium);
      if (types.length > 1) {
        const place = sess.area || sess.placeHint || sess.city;
        return {
          step: 'pick_type',
          botText: typeStepBotText(reply, sess.medium, place, sess),
          // Elevated/Underground etc. — thumb when that type is unique-next
          options: types,
          allowMulti: true, // Same as city/service chips — multi type → one quote / workQueue
          session: sess,
        };
      }
      if (types.length === 1) {
        // Don't auto-lock the single type when the pool also contains untyped services
        // for the same medium (e.g. plain "Police Booth" alongside "Police Booth Inside").
        // Auto-locking would silently narrow city options to only the typed variant's cities.
        const wantedMedium = canonicalizeServiceName(sess.medium || '');
        const hasUntypedSiblings = pool.some(
          (s) =>
            canonicalizeServiceName(getMediumKey(s)) === wantedMedium
            && !getMediumTypeFromDb(s),
        );
        if (!hasUntypedSiblings) {
          sess = {
            ...sess,
            mediumType: canonicalizeServiceName(types[0].mediumType || types[0].label),
            typesResolved: true,
          };
          continue;
        }
        // Untyped siblings exist — skip type auto-lock; city step will include all variants
      }
      // 0 types — skip
    }

    // 3) City — raw DB city values (OMR/Padur/Chennai as stored). No metro invent.
    if (!sess.city) {
      const cityPool = poolForCityOptions(services, sess, pool);
      const cities = uniqueCityOptionsFromPool(cityPool, sess.medium);
      if (cities.length > 1) {
        // Place locked (near OMR): confirm with DB city labels in this pool — never invent Chennai
        if (sess.area || sess.placeHint) {
          const place = sess.area || sess.placeHint || '';
          const placeKey = canonicalizeServiceName(place);
          const placeAsCity = cities.find(
            (c) => canonicalizeServiceName(c.city || c.label) === placeKey,
          );
          if (placeAsCity) {
            sess = lockOneCity(
              sess,
              cityPool,
              placeAsCity.city || placeAsCity.label,
            );
            continue;
          }
          // Multiple distinct DB cities under this place scope → ask those labels
          return {
            step: 'pick_city',
            botText: reply || copyAskCities(sess.medium, sess),
            options: cities,
            allowMulti: true,
            session: {
              ...sess,
              candidateServiceIds: cityPool.map((s) => s.service_id),
              needsContinueConfirm: false,
            },
          };
        }
        return {
          step: 'pick_city',
          botText:
            reply
            || copyAskCities(sess.medium, sess),
          options: cities,
          allowMulti: true, // RULE 2: city/place chips = checkboxes
          session: {
            ...sess,
            candidateServiceIds: cityPool.map((s) => s.service_id),
            needsContinueConfirm: false,
          },
        };
      }
      if (cities.length === 1) {
        // User named an unavailable place — show where we offer instead of silent lock→quote
        if (sess.unresolvedPlaceOffer) {
          return {
            step: 'pick_city',
            botText: reply || copyAskCities(sess.medium, sess),
            options: cities,
            allowMulti: true,
            session: {
              ...sess,
              candidateServiceIds: cityPool.map((s) => s.service_id),
              needsContinueConfirm: false,
            },
          };
        }
        const onlyCity = cities[0].city || cities[0].label;
        // Req 2: sole inventory city → Continue / Quit (do not silent auto-lock).
        // Skip when user already named this city (sess.city set) — we never enter this block then.
        return {
          step: 'single_location_confirm',
          botText: preferEngineCopy(reply, copySoleLocationConfirm(onlyCity)),
          options: [
            { id: 'continue_single_location', label: 'Continue' },
            { id: 'quit_flow', label: 'Quit' },
          ],
          session: {
            ...sess,
            city: onlyCity,
            candidateServiceIds: cityPool.map((s) => s.service_id),
            needsContinueConfirm: true,
            unresolvedPlaceOffer: false,
          },
        };
      }
      // 0 cities (all NA) — if place locked, lock place label and continue
      if ((sess.area || sess.placeHint) && cityPool.length > 0) {
        sess = lockOneCity(
          sess,
          cityPool,
          sess.area || sess.placeHint || 'this place',
        );
        continue;
      }
      // 0 cities (all NA) — skip city step
    }

    // 4) Area — actual area_name values. A typed direction already narrowed
    // the pool to direction_remarks rows, so do not route it back through the
    // Area step (for example, "vadapalani" must not ask for Arumbakkam or
    // Koyambedu before showing the matching full directions).
    if (!sess.area && !sess.directionHint) {
      const areas = uniqueAreaOptionsFromPool(pool, sess.city, sess.medium);
      if (areas.length > 1) {
        return {
          step: 'pick_area',
          botText:
            reply
            || copyAskArea(sess.city, sess.medium, sess),
          options: areas,
          allowMulti: true,
          session: sess,
        };
      }
      if (areas.length === 1) {
        sess = { ...sess, area: areas[0].label };
        continue;
      }
    }

    let finalPool = filterPoolBySession(services, sess);
    // candidateServiceIds is often built from site rows only (e.g. 58 LED
    // directions). Re-attach same medium+city package rows from the full
    // catalog so “LED Hoarding · Chennai” is not dropped before the picker.
    finalPool = mergeSessionCityPackages(finalPool, services, sess);
    if (!finalPool.length) {
      return {
        step: 'no_match',
        botText: preferEngineCopy(reply, compactFunnelReply(
          "Couldn't find a match for that selection.",
          'Please choose another option.',
        )),
        options: [],
        session: sess,
      };
    }

    // 5) Direction — ask when 2+ real sites before any finalize.
    // City-package rows (no real direction / city-name echo) stay in the pool
    // so they appear as a chip beside street sites (LED common + sites).
    const withDir = finalPool.filter(hasRealSiteDirection);
    const packageRows = finalPool.filter(isCityPackageRow);
    const dirKeys = [
      ...new Set(
        withDir
          .map((s) => canonicalizeServiceName(getDirectionLabel(s) || ''))
          .filter(Boolean),
      ),
    ];
    const where = [sess.city, sess.area].filter(Boolean).join(' · ') || sess.directionHint || '';
    const pickerPool = finalPool.filter(hasQuotablePricing);
    // TEMP debug — why city-package chip missing (e.g. LED Hoarding · Chennai)
    const medTok = canonicalizeServiceName(sess.medium || sess.browseToken || '');
    const catalogLed = services.filter((s) => {
      const m = canonicalizeServiceName(getMediumKey(s) || s.service_name || '');
      return m.includes('led') && m.includes('hoarding');
    });
    const catalogLedChennai = catalogLed.filter((s) =>
      serviceMatchesCityLabel(s, sess.city || 'Chennai', sess.resolvedLocation),
    );
    const catalogPackages = catalogLedChennai.filter(isCityPackageRow);
    const catalogNoRealDir = catalogLedChennai.filter((s) => !hasRealSiteDirection(s));
    const candIds = new Set(sess.candidateServiceIds || []);
    console.log('[LED package debug] advanceFunnel direction step', {
      medium: sess.medium || sess.browseToken,
      city: sess.city,
      area: sess.area,
      candidateIdsCount: sess.candidateServiceIds?.length ?? 0,
      finalPool: finalPool.length,
      withDir: withDir.length,
      packageRows: packageRows.length,
      dirKeys: dirKeys.length,
      pickerPool: pickerPool.length,
      packageIds: packageRows.map((s) => s.service_id),
      packageDirs: packageRows.map((s) => {
        const m = (s.metadata || {}) as Record<string, unknown>;
        return {
          id: s.service_id,
          city: m.city,
          area: m.area,
          area_name: m.area_name,
          direction: m.direction_remarks,
          hasRealSite: hasRealSiteDirection(s),
          quotable: hasQuotablePricing(s),
        };
      }),
      noRealDirSample: finalPool
        .filter((s) => !hasRealSiteDirection(s))
        .slice(0, 8)
        .map((s) => {
          const m = (s.metadata || {}) as Record<string, unknown>;
          return {
            id: s.service_id,
            city: m.city,
            area: m.area,
            area_name: m.area_name,
            direction: m.direction_remarks,
            quotable: hasQuotablePricing(s),
          };
        }),
      // Full catalog scan (before filterPoolBySession)
      catalogLed: catalogLed.length,
      catalogLedChennai: catalogLedChennai.length,
      catalogPackages: catalogPackages.length,
      catalogNoRealDir: catalogNoRealDir.length,
      catalogPackageSample: catalogNoRealDir.slice(0, 5).map((s) => {
        const m = (s.metadata || {}) as Record<string, unknown>;
        return {
          id: s.service_id,
          city: m.city,
          area: m.area,
          area_name: m.area_name,
          direction: m.direction_remarks,
          quotable: hasQuotablePricing(s),
          inCandidates: candIds.size ? candIds.has(s.service_id) : 'no-cand-filter',
          inFinalPool: finalPool.some((f) => f.service_id === s.service_id),
        };
      }),
      medTok,
    });

    // Place/area path with no city in metadata — auto-lock place and continue
    if (sess.needsContinueConfirm && !sess.city) {
      sess = lockOneCity(
        { ...sess, medium: sess.medium || getMediumKey(finalPool[0]) },
        finalPool,
        sess.area || where || 'this city',
      );
      continue;
    }

    // 2+ sites, OR 1+ sites plus a city package → show picker (include package)
    if (dirKeys.length > 1 || (dirKeys.length >= 1 && packageRows.length >= 1)) {
      return buildDirectionPicker(pickerPool, {
        ...sess,
        needsContinueConfirm: false,
        candidateServiceIds: finalPool.map((s) => s.service_id),
      }, where);
    }

    // Place-only collapse — auto-clear continue flag (no OK tap)
    if (sess.needsContinueConfirm) {
      sess = { ...sess, needsContinueConfirm: false };
      if (!sess.city) {
        const onlyCity =
          uniqueCityOptionsFromPool(finalPool, sess.medium)[0]?.city
          || sess.area
          || where
          || 'this city';
        sess = lockOneCity(
          { ...sess, medium: sess.medium || getMediumKey(finalPool[0]) },
          finalPool,
          onlyCity,
        );
      }
      continue;
    }

    if (dirKeys.length === 1 && withDir.length >= 1) {
      // Same-service echo must not auto-quote — show the site for confirm
      if (!allowAutoFinalize) {
        return buildDirectionPicker(pickerPool.length ? pickerPool : withDir, {
          ...sess,
          directionHint: undefined,
          needsContinueConfirm: false,
          candidateServiceIds: finalPool.map((s) => s.service_id),
        }, where);
      }
      const reps = new Map<string, DbService>();
      for (const s of withDir) {
        const key = canonicalizeServiceName(getDirectionLabel(s) || s.service_id);
        if (!reps.has(key)) reps.set(key, s);
      }
      return finalizeSelection([...reps.values()], {
        ...sess,
        candidateServiceIds: finalPool.map((s) => s.service_id),
      }, services);
    }

    // No real site directions — never invent location chips from product names
    // (e.g. Bus Semi Branding / Design Only / Display Only after Chennai lock).
    if (dirKeys.length === 0 && withDir.length === 0) {
      if (finalPool.length === 1) {
        const one = finalPool[0]!;
        // Same-service echo: confirm only when there is a real site/direction to pick.
        if (!allowAutoFinalize && getDirectionLabel(one) && hasRealSiteDirection(one)) {
          return buildDirectionPicker([one], {
            ...sess,
            directionHint: undefined,
            needsContinueConfirm: false,
            candidateServiceIds: [one.service_id],
          }, where);
        }
        return finalizeSelection(finalPool, sess, services);
      }
      return finalizeNoRealSiteDirections(finalPool, sess, services);
    }

    if (finalPool.length === 1) {
      const one = finalPool[0]!;
      // Same-service echo: confirm only when there is a real site/direction to pick.
      // Sole catalog row with no direction_remarks (e.g. Bus Semi · Chennai) must
      // quote — never a fake "few sites" ask with a medium-name chip.
      if (!allowAutoFinalize && getDirectionLabel(one)) {
        return buildDirectionPicker([one], {
          ...sess,
          directionHint: undefined,
          needsContinueConfirm: false,
          candidateServiceIds: [one.service_id],
        }, where);
      }
      return finalizeSelection(finalPool, sess, services);
    }

    // Type already confirmed (Elevated / Underground / multi Confirm) — do not re-ask the
    // same split as "Metro Station — Elevated" product chips. One rep per medium_type.
    if (sess.typesResolved && dirKeys.length <= 1) {
      if (!allowAutoFinalize) {
        if (withDir.length >= 1 || packageRows.length >= 1) {
          return buildDirectionPicker(pickerPool.length ? pickerPool : withDir, {
            ...sess,
            directionHint: undefined,
            needsContinueConfirm: false,
            candidateServiceIds: finalPool.map((s) => s.service_id),
          }, where);
        }
        // No real sites left — quote (do not invent medium-name location chips).
        return finalizeNoRealSiteDirections(finalPool, sess, services);
      }
      const byType = new Map<string, DbService>();
      for (const s of finalPool) {
        const t = canonicalizeServiceName(getMediumTypeFromDb(s) || '_none');
        const prev = byType.get(t);
        if (!prev) {
          byType.set(t, s);
          continue;
        }
        // Prefer the stronger-priced vendor when several rows share a type.
        const preferred = pickPreferredDbService([prev, s]);
        if (preferred) byType.set(t, preferred);
      }
      if (byType.size >= 1) {
        return finalizeSelection([...byType.values()], {
          ...sess,
          candidateServiceIds: finalPool.map((s) => s.service_id),
        }, services);
      }
    }

    // Still have site/package rows but products also diverge — prefer site picker
    // when any real direction exists; otherwise finalize (never product-as-location).
    if (withDir.length >= 1 || packageRows.length >= 1) {
      return buildDirectionPicker(pickerPool.length ? pickerPool : finalPool, {
        ...sess,
        needsContinueConfirm: false,
        candidateServiceIds: finalPool.map((s) => s.service_id),
      }, where);
    }

    return finalizeNoRealSiteDirections(finalPool, sess, services);
  }

  return {
    step: 'no_match',
    botText: copyWhichService(),
    options: [],
    session: sess,
  };
}

/** Short / unclear free text → candidate for Did you mean? */
function isShortAmbiguousQuery(text: string): boolean {
  const words = extractQueryWords(text).filter((w) => !STOP_WORDS.has(w) && !/^\d+$/.test(w));
  const t = text.trim();
  return words.length >= 1 && words.length <= 2 && t.length <= 28 && !/\band\b/i.test(t);
}

/** Exact catalog medium match (full key), not a partial "booth"→"police booth". */
function isExactMediaQuery(text: string, services: DbService[]): boolean {
  const q = canonicalizeServiceName(text);
  if (!q) return false;
  return getCatalogTypeKeys(services).some((m) => canonicalizeServiceName(m) === q);
}

/** Exact full locality/area name in DB. */
function isExactLocalityQuery(text: string, services: DbService[]): boolean {
  const q = canonicalizeServiceName(text);
  if (!q) return false;
  return getCatalogLocalities(services).some((l) => canonicalizeServiceName(l) === q);
}

function suggestPartialPlace(text: string, services: DbService[]): string | null {
  const q = canonicalizeServiceName(text);
  if (q.length < 3) return null;
  if (isExactLocalityQuery(text, services)) return null;

  // Prefer short area_name values for place hints (unused for DYM — kept for batch hint)
  const areaSet = new Set<string>();
  for (const s of services) {
    const area = getFunnelAreaLabel(s);
    if (area && area.split(/\s+/).length <= 4) areaSet.add(area);
    const loc = getLocalityFromMetaCity(s);
    if (loc && !isDirectionLikeLabel(loc)) areaSet.add(loc);
  }
  const places = [...areaSet]
    .map((p) => ({ raw: p, key: canonicalizeServiceName(p) }))
    .filter((p) => {
      if (p.key.length <= q.length) return false;
      if (isDirectionLikeLabel(p.raw)) return false;
      if (p.raw.split(/\s+/).length > 4) return false;
      return (
        p.key.startsWith(q)
        || p.key.includes(` ${q}`)
        || new RegExp(`\\b${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(p.key)
      );
    })
    .sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));
  if (!places.length) return null;
  const starts = places.filter(
    (p) => p.key.startsWith(q) || p.key.includes(` ${q}`),
  );
  return (starts.length ? starts : places)[0].raw;
}

function suggestPartialService(text: string, services: DbService[]): string | null {
  const beforePlace = text.match(
    /^(.+?)\s+(?:near|around|nearby|close\s+to|beside|at|in)\s+/i,
  );
  const focus = beforePlace ? beforePlace[1] : text;
  const candidates = [
    canonicalizeServiceName(focus),
    ...extractQueryWords(focus).filter((w) => !STOP_WORDS.has(w) && w.length >= 3),
  ].filter(Boolean);
  // Prefer longer / more specific candidates first
  const ordered = [...new Set(candidates)].sort((a, b) => b.length - a.length || a.localeCompare(b));

  for (const q of ordered) {
    if (q.length < 3) continue;
    if (GENERIC_MEDIUM_TAILS.has(q)) continue;
    if (isExactMediaQuery(q, services)) return q;
    const catalog = getCatalogTypeKeys(services)
      .map((m) => ({ raw: m, key: canonicalizeServiceName(m) }))
      .filter((m) => m.key.length > q.length && (m.key.includes(q) || m.key.split(/\s+/).includes(q)))
      .sort((a, b) => a.key.length - b.key.length);
    if (catalog.length) return catalog[0].raw;
    // browse: booth → Police Booth via name
    const browse = filterByBrowseToken(services, q);
    const mediums = uniqueMediumOnlyOptions(browse);
    if (mediums.length === 1) {
      const m = mediums[0].medium || '';
      if (canonicalizeServiceName(m) !== q) return m;
    }
  }
  return null;
}

function buildDidYouMeanTurn(
  label: string,
  kind: 'place' | 'service',
  session: ProgressiveSession,
  serviceId?: string,
): ProgressiveTurnResult {
  return {
    step: 'did_you_mean',
    botText: `Did you mean ${titleCase(label)}?`,
    options: [
      {
        id: 'yes',
        label: 'Yes',
        serviceId,
        medium: kind === 'service' ? label : undefined,
        city: kind === 'place' ? undefined : undefined,
      },
      { id: 'no', label: 'No' },
    ],
    session: {
      ...session,
      bestGuessKind: kind,
      bestGuessLabel: titleCase(label),
      bestGuessServiceId: serviceId,
      medium: kind === 'service' ? canonicalizeServiceName(label) : session.medium,
      placeHint: kind === 'place' ? titleCase(label) : session.placeHint,
    },
  };
}

/**
 * After one city/service finishes, continue pending city queue or batch work queue.
 */
function continuePendingWork(
  session: ProgressiveSession,
  collectedRows: ConfirmationRow[],
  collectedServiceIds: string[],
  services: DbService[],
): ProgressiveTurnResult | null {
  const cityQueue = [...(session.pendingCityQueue || [])];
  if (cityQueue.length > 0) {
    const nextCity = cityQueue.shift()!;
    return advanceFunnel(
      {
        ...session,
        city: nextCity,
        area: session.placeHint || undefined,
        directionHint: undefined,
        mediumType: session.mediumType,
        pendingCityQueue: cityQueue,
        collectedRows,
        collectedServiceIds,
        candidateServiceIds: undefined,
        pendingRows: undefined,
      },
      services,
      compactFunnelReply(
        `Now choosing ${titleCase(session.medium || 'service')} in ${nextCity}.`,
      ),
    );
  }

  const workQueue = [...(session.workQueue || [])];
  if (workQueue.length > 0) {
    const next = workQueue.shift()!;
    const browse = canonicalizeServiceName(next.browseToken || next.medium);
    const med = resolveExactMediumKey(next.medium, services)
      || canonicalizeServiceName(next.medium);
    const exact = isExactCatalogMedium(med, services);
    const nextLabel = titleCase(browse || med);
    const sameMediumAsCurrent =
      !!session.medium
      && canonicalizeServiceName(session.medium) === med;
    const handoff = copyBatchNextService({
      finishedLabel: collectedServiceLabels(collectedRows),
      nextLabel,
      city: next.city || next.area,
      remainingAfter: workQueue.length,
    });
    const result = startMediumFlow(
      med,
      {
        ...session,
        medium: exact ? med : undefined,
        browseToken: browse,
        // Same medium, next city — keep type (Frontlit); new service clears type
        mediumType: sameMediumAsCurrent ? session.mediumType : undefined,
        typesResolved: sameMediumAsCurrent ? session.typesResolved : undefined,
        city: next.city,
        area: next.area || undefined,
        placeHint: undefined,
        qty: next.qty,
        directionHint: undefined,
        pendingCityQueue: undefined,
        workQueue,
        collectedRows,
        collectedServiceIds,
        candidateServiceIds: next.candidateServiceIds,
        pendingRows: undefined,
        needsContinueConfirm: false,
        batchServiceLabels: session.batchServiceLabels,
      },
      services,
      handoff,
    );
    return withBatchStepPrompt(result, handoff);
  }
  return null;
}

function continueAfterNoPricing(
  session: ProgressiveSession,
  services: DbService[],
  unpricedLabels: string[],
): ProgressiveTurnResult {
  const labels = unpricedLabels.filter(Boolean);
  const note = copyNoCurrentPricing(labels);
  return {
    step: 'no_match',
    botText: note,
    options: [],
    session: {
      ...session,
      needsContinueConfirm: false,
      pendingRows: undefined,
      candidateServiceIds: undefined,
      medium: undefined,
      browseToken: undefined,
      mediumType: undefined,
      typesResolved: undefined,
      workQueue: undefined,
      pendingCityQueue: undefined,
      area: undefined,
      placeHint: undefined,
      directionHint: undefined,
    },
  };
}

function filterHitsBySessionLocation(hits: DbService[], session: ProgressiveSession): DbService[] {
  let out = hits;
  if (session.area) {
      const areaWanted = areaDisplayKey(session.area);
    out = hits.filter((s) => {
      const label = areaDisplayKey(getAreaLabel(s) || '');
      const locality = areaDisplayKey(getLocalityFromMetaCity(s) || '');
      const metaCity = areaDisplayKey(getMetaCityRaw(s) || '');
      const metaArea = areaDisplayKey(getMetaAreaRaw(s) || '');
      // Area/place selection is an exact normalized DB-field match. Do not
      // widen "Anna Nagar" to "Anna Nagar Chintamani" or other child labels.
      // Place = city metadata OR area_name only — NEVER direction_remarks.
      return label === areaWanted
        || locality === areaWanted
        || metaCity === areaWanted
        || metaArea === areaWanted;
    });
    if (session.city && out.length > 0) {
      const narrowed = out.filter((s) =>
        serviceMatchesSessionCity(s, session.city!, session),
      );
      // Incompatible city+area (e.g. Chittoor + OMR): keep place hits only — never
      // glue foreign city inventory under the wrong city (merge should clear city).
      if (narrowed.length > 0) out = narrowed;
    }
    return out;
  }
  if (session.city) {
    out = out.filter((s) => serviceMatchesSessionCity(s, session.city!, session));
  }
  return out;
}

function bestFuzzyGuess(
  services: DbService[],
  query: string,
  city: string | null,
): { svc: DbService; score: number } | null {
  const scoped = filterByCity(services, city);
  const q = canonicalizeServiceName(query);
  if (!q || q.length < 3) return null;

  let best: { svc: DbService; score: number } | null = null;
  const seen = new Set<string>();

  for (const s of scoped) {
    const labels = [
      s.service_name || '',
      (s.service_name || '').split('·')[0],
      getMediumKey(s),
      friendlyServiceLabel(s),
    ];
    for (const label of labels) {
      const score = similarity(q, label);
      if (score < 0.72) continue;
      const id = s.service_id;
      if (seen.has(id) && best && best.svc.service_id === id) continue;
      if (!best || score > best.score) {
        best = { svc: s, score };
        seen.add(id);
      }
    }
  }
  return best && best.score < 0.98 ? best : null;
}

function buildRowsForServices(
  selected: DbService[],
  qty: number | null,
  durationText: string | null | undefined,
  originalText: string,
  qtyByServiceId?: Record<string, number>,
  /** Funnel-locked city (e.g. Pan India) when DB label must be kept on Review. */
  sessionCity?: string | null,
): { rows: ConfirmationRow[]; belowMin: Array<{ svc: DbService; requested: number; minimum: number }> } {
  const belowMin: Array<{ svc: DbService; requested: number; minimum: number }> = [];
  const rows: ConfirmationRow[] = [];
  const lockedCity =
    sessionCity && String(sessionCity).trim() && String(sessionCity).trim() !== '—'
      ? String(sessionCity).trim()
      : null;

  for (const svc of selected) {
    if (!svc?.service_id && !svc?.service_name) continue;
    const minQty = getMinQuantityFromDbService(svc);
    // Prefer raw DB city (incl. coverage labels like "PAN India (except Mumbai)"),
    // then funnel lock, then known-metro extractors. Never invent Chennai.
    const city =
      getDbCityLabel(svc)
      || lockedCity
      || extractRealCityFromDbService(svc)
      || getLocalityFromMetaCity(svc)
      || extractCityFromDbService(svc)
      || '—';
    const cinemaName = isSlabPricingService(svc)
      ? String(
          (svc.metadata as { area_name?: string; area?: string } | undefined)?.area_name
          || (svc.metadata as { area?: string } | undefined)?.area
          || '',
        ).trim()
      : '';
    const baseServiceName =
      (svc.service_name || '').split('·')[0].trim() || friendlyServiceLabel(svc);
    // Review list: one card per cinema (not generic "Multi Rate Slabs")
    const serviceName = cinemaName
      ? `${baseServiceName} · ${cinemaName}`
      : baseServiceName;
    const scopedDurationText = getServiceScopedUserMessage(originalText, serviceName);
    const parsedDuration = parseDurationFromUserText(scopedDurationText);
    const parsedDurationDays = parsedDuration
      ? toCampaignDays(parsedDuration.value, parsedDuration.unit)
      : null;
    // One-time lines (printing / fixing / mounting) never carry campaign days —
    // otherwise "15 days" / "30 days" from another service in the batch leaks here.
    const durationDays =
      isOneTimeLineDescription(serviceName)
        ? undefined
        : (parsedDurationDays != null ? parsedDurationDays : undefined);
    const perSvcQty =
      qtyByServiceId && qtyByServiceId[svc.service_id] != null
        ? qtyByServiceId[svc.service_id]
        : qty;
    let useQty: number;
    if (perSvcQty == null) {
      useQty = minQty && minQty > 1 ? minQty : 1;
    } else if (minQty && minQty > 1 && perSvcQty < minQty) {
      belowMin.push({ svc, requested: perSvcQty, minimum: minQty });
      useQty = perSvcQty; // pending until user confirms
    } else {
      useQty = perSvcQty;
    }
    rows.push({
      service: serviceName,
      qty: useQty,
      city,
      serviceId: svc.service_id,
      durationDays,
    });
  }

  void durationText;
  return { rows, belowMin };
}

function stripQtyCityDuration(text: string, city: string | null): string {
  let t = text;
  if (city) {
    t = t.replace(new RegExp(`\\b${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'ig'), ' ');
  }
  t = t.replace(/\b\d+\s*(days?|months?|weeks?)\b/gi, ' ');
  t = t.replace(/\b\d+\b/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

export interface IntentOverlay {
  kind?: string | null;
  media?: string[] | null;
  medium?: string | null;
  city?: string | null;
  areaHint?: string | null;
  directionHint?: string | null;
  ambiguous?: boolean;
  clarifyHint?: string | null;
  qty?: number | null;
  duration?: string | null;
  shortReply?: string | null;
  /** Nominatim hierarchy when ChatInterface resolved a city geography. */
  resolvedLocation?: import('../types/location').ResolvedLocation | null;
}

function softPickTypes(
  services: DbService[],
  session: ProgressiveSession,
  city: string | undefined,
  botText: string,
): ProgressiveTurnResult {
  const types = city
    ? mediumLabelsForCity(services, city)
    : uniqueMediumOnlyOptions(services);
  return {
    step: 'pick_type',
    botText,
    options: types,
    allowMulti: types.length > 1,
    session: { ...session, city, pendingMedia: [] },
  };
}

/** Prefer common BTL media for help examples when present in catalog. */
function pickExampleServiceLabels(services: DbService[], n = 3): string[] {
  const all = uniqueMediumLabelsWithExamples(services);
  if (!all.length) return ['Bus Semi', 'Metro Station', 'Apartment Lift'];
  const prefer = [
    'bus semi',
    'metro station',
    'apartment lift',
    'auto semi',
    'cab',
    'hoarding',
    'lamp post',
    'bus shelter',
  ];
  const picked: string[] = [];
  const used = new Set<string>();
  for (const p of prefer) {
    const hit = all.find((o) => {
      const hay = canonicalizeServiceName(`${o.label} ${o.medium || ''}`);
      return hay.includes(p) || hay.startsWith(p.split(/\s+/)[0] || p);
    });
    if (hit && !used.has(hit.id)) {
      used.add(hit.id);
      picked.push(hit.label);
      if (picked.length >= n) return picked;
    }
  }
  for (const o of all) {
    if (used.has(o.id)) continue;
    picked.push(o.label);
    if (picked.length >= n) break;
  }
  return picked;
}

function pickExamplePlaces(services: DbService[], n = 3): string[] {
  const cities: string[] = [];
  const seen = new Set<string>();
  for (const s of services) {
    const c = extractRealCityFromDbService(s);
    if (!c) continue;
    const key = canonicalizeServiceName(c);
    if (seen.has(key)) continue;
    seen.add(key);
    cities.push(c);
    if (cities.length >= n) return cities;
  }
  for (const loc of getCatalogLocalities(services)) {
    const key = canonicalizeServiceName(loc);
    if (seen.has(key)) continue;
    seen.add(key);
    cities.push(titleCase(loc));
    if (cities.length >= n) break;
  }
  return cities.length ? cities : ['Chennai', 'Madurai', 'Coimbatore'];
}

/**
 * Wrong / unreadable input — no wall of chips; ask again with DB examples.
 */
/**
 * True when prior turn already locked funnel fields — free text should refine, not restart.
 */
function priorHasFunnelLocks(prior?: ProgressiveSession | null): boolean {
  if (!prior) return false;
  return !!(
    prior.medium
    || prior.browseToken
    || prior.city
    || prior.area
    || prior.placeHint
    || prior.mediumType
    || prior.candidateServiceIds?.length
    || prior.workQueue?.length
    || prior.collectedRows?.length
    || prior.pendingRows?.length
  );
}

/**
 * Same catalog product for batch-echo compare.
 * Allows family refine (bus ↔ bus semi, bus shelter ↔ bus shelter double panel).
 * Never treats different products as the same (bus ↛ bus shelter).
 */
function sameBatchServiceToken(a: string, b: string): boolean {
  const left = canonicalizeServiceName(a);
  const right = canonicalizeServiceName(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (isSameMediumFamily(left, right) || isSameMediumFamily(right, left)) return true;

  const lw = left.split(/\s+/).filter(Boolean);
  const rw = right.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < lw.length && i < rw.length && lw[i] === rw[i]) i += 1;
  if (i === 0) return false;
  const isStyleWord = (w: string) =>
    MEDIUM_STYLE_TOKENS.has(w) || w === 'double' || w === 'single';
  return lw.slice(i).every(isStyleWord) && rw.slice(i).every(isStyleWord);
}

/** Ordered service tokens from the active batch (prefer original segments). */
function priorBatchServiceTokens(prior: ProgressiveSession): string[] {
  const fromSegs = (prior.segments || [])
    .map((s) => canonicalizeServiceName(s.token))
    .filter(Boolean);
  if (fromSegs.length >= 2) return fromSegs;

  const out: string[] = [];
  const cur = canonicalizeServiceName(prior.browseToken || prior.medium || '');
  if (cur) out.push(cur);
  for (const w of prior.workQueue || []) {
    const t = canonicalizeServiceName(w.browseToken || w.medium || '');
    if (t) out.push(t);
  }
  if (out.length >= 2) return out;

  return (prior.batchServiceLabels || [])
    .map((label) => canonicalizeServiceName(label))
    .filter(Boolean);
}

/**
 * Same multi-service list as the active batch (e.g. "bus and auto" after "bus and auto in chennai").
 * Service-name change (bus shelter → bus) is NOT an echo — restart that batch.
 */
function isSameBatchEcho(
  prior: ProgressiveSession | null | undefined,
  segs: Array<{ token: string }>,
): boolean {
  if (!prior || segs.length < 2) return false;
  const incoming = segs
    .map((s) => canonicalizeServiceName(s.token))
    .filter(Boolean);
  if (incoming.length < 2) return false;
  const priorToks = priorBatchServiceTokens(prior);
  if (priorToks.length < 2) return false;
  // Added / removed a service → new list
  if (priorToks.length !== incoming.length) return false;
  // Pair by order: same products only (not first-word family glue)
  return priorToks.every((token, index) =>
    sameBatchServiceToken(token, incoming[index] || ''),
  );
}

/** True when media names a *different* catalog service than the active funnel. */
export function isNewServiceSwitch(
  prior: ProgressiveSession | null | undefined,
  media: string[],
): boolean {
  if (!media.length) return false;
  const newMedia = canonicalizeServiceName(media[0] || '');
  if (!newMedia) return false;
  const priorMed = canonicalizeServiceName(
    prior?.medium || prior?.browseToken || '',
  );
  // No active service → any named service starts fresh
  if (!priorMed) return true;
  // Family → more specific ("bus" → "bus semi") counts as a switch / upgrade
  if (newMedia !== priorMed && newMedia.startsWith(`${priorMed} `)) {
    return true;
  }
  // Same service (or same family token) → continue, do not treat as switch
  if (
    priorMed === newMedia
    || isSameMediumFamily(priorMed, newMedia)
    || isSameMediumFamily(newMedia, priorMed)
  ) {
    return false;
  }
  return true;
}

/**
 * Stateful funnel merge (typed messages):
 * - DIFFERENT catalog SERVICE → full funnel reset; keep only entities in this message
 * - SAME service name echo → continue; keep type/city/area/direction; overlay new entities
 * - Service named again (same or different) → refresh qty:
 *     number in this message → user qty; no number → null (DB min when rows build)
 * - No service → refine current funnel (city / area / direction); keep prior qty
 * - AREA change → clear direction + site candidates (dependents)
 * - Same area again → keep direction
 * - DIRECTION change → update direction only
 */
function mergePriorWithDetected(
  prior: ProgressiveSession,
  detected: {
    originalText: string;
    qty: number | null;
    durationText: string | null;
    city: string | null;
    localityHint: string | null;
    directionHint: string | null;
    media: string[];
    shortReply: string | null;
    mediumType?: string | null;
  },
  services: DbService[],
): ProgressiveSession {
  const newMedia = detected.media[0]
    ? canonicalizeServiceName(detected.media[0])
    : null;
  const priorMed = canonicalizeServiceName(
    prior.medium || prior.browseToken || '',
  );
  // Family token → more specific medium in text ("bus" → "bus semi"): upgrade lock
  const familyUpgrade =
    !!newMedia
    && !!priorMed
    && newMedia !== priorMed
    && newMedia.startsWith(`${priorMed} `);
  const sameService =
    !!newMedia
    && !!priorMed
    && !familyUpgrade
    && (
      priorMed === newMedia
      || isSameMediumFamily(priorMed, newMedia)
      || isSameMediumFamily(newMedia, priorMed)
    );
  const cityFromText = detected.city || null;
  // Never treat the same label as both city and area
  const areaFromText =
    detected.localityHint
    && !(
      cityFromText
      && canonicalizeServiceName(detected.localityHint)
        === canonicalizeServiceName(cityFromText)
    )
      ? detected.localityHint
      : null;
  const dirFromText = detected.directionHint?.trim() || null;
  const typeFromText = detected.mediumType
    ? canonicalizeServiceName(detected.mediumType)
    : null;

  // Same multi-service list ("bus and auto" after "bus and auto in chennai")
  // is not a switch to media[0] (Auto / a longer Bus catalog name).
  const echoSegs = parseServiceSegments(detected.originalText, services);
  const batchEcho = isSameBatchEcho(
    prior,
    echoSegs.length >= 2
      ? echoSegs
      : detected.media.map((token) => ({ token })),
  );

  // ── Different service name OR family→exact upgrade = fresh / upgraded funnel ──
  // Never reuse prior mediumType / city / area / direction from the old turn
  // unless this message supplies them (upgrade may keep city when still in text).
  if (!batchEcho && ((newMedia && !sameService) || familyUpgrade)) {
    return {
      originalText: detected.originalText,
      qty: detected.qty,
      durationText: detected.durationText || undefined,
      medium: newMedia,
      browseToken: newMedia,
      city: cityFromText || (familyUpgrade ? prior.city : undefined),
      area: areaFromText || undefined,
      placeHint: areaFromText || undefined,
      directionHint: dirFromText || undefined,
      mediumType: typeFromText || undefined,
      typesResolved: typeFromText ? true : undefined,
      candidateServiceIds: undefined,
      pendingRows: undefined,
      pendingMedia: detected.media.length > 1 ? detected.media.slice(1) : [],
      collectedRows: [],
      collectedServiceIds: [],
      segments: undefined,
      workQueue: undefined,
      pendingCityQueue: undefined,
      qtyByServiceId: undefined,
      needsContinueConfirm: false,
      batchUnavailableNote: undefined,
      batchUnavailableSpoken: undefined,
      batchUnavailableLabels: undefined,
      batchServiceLabels: undefined,
      lastOpener: prior.lastOpener,
      openerIdx: prior.openerIdx,
    };
  }

  // ── Same service echo OR no service in text: refine current funnel ──
  const cityChanged =
    !!cityFromText
    && canonicalizeServiceName(cityFromText)
      !== canonicalizeServiceName(prior.city || '');
  const priorAreaKey = canonicalizeServiceName(prior.area || prior.placeHint || '');
  const areaChanged =
    !!areaFromText
    && canonicalizeServiceName(areaFromText) !== priorAreaKey;
  const areaSameAgain =
    !!areaFromText
    && canonicalizeServiceName(areaFromText) === priorAreaKey
    && !!priorAreaKey;

  let nextCity = cityFromText || (cityChanged ? undefined : prior.city);
  // City change clears area unless this message also names an area
  const nextArea = areaFromText
    || (cityChanged ? undefined : prior.area);
  const nextPlace = areaFromText
    || (cityChanged ? undefined : prior.placeHint);

  // Place change outside locked city (e.g. Hoarding·Chittoor + "omr") → never keep
  // Chittoor · Omr. Clear / re-lock city from place inventory.
  const mediumForPlace = prior.medium || prior.browseToken || newMedia || undefined;
  let placeRescopedCity = false;
  if (
    areaFromText
    && nextCity
    && !cityFromText
    && !localityCompatibleWithCity(services, mediumForPlace, nextCity, areaFromText)
  ) {
    nextCity = inferCityForLocality(services, mediumForPlace, areaFromText);
    placeRescopedCity = true;
  }

  // Area change → clear direction; same area again → keep direction; else overlay dir
  let nextDirection = prior.directionHint;
  if (areaChanged || cityChanged || placeRescopedCity) {
    nextDirection = dirFromText || undefined;
  } else if (dirFromText) {
    nextDirection = dirFromText;
  } else if (areaSameAgain) {
    nextDirection = prior.directionHint;
  }

  const clearSitePool = cityChanged || areaChanged || placeRescopedCity;

  // Type from this message overrides; city change keeps prior type (final rule)
  const nextType = typeFromText || prior.mediumType;
  const typeChanged =
    !!typeFromText
    && canonicalizeServiceName(typeFromText)
      !== canonicalizeServiceName(prior.mediumType || '');
  if (typeChanged) {
    nextDirection = dirFromText || undefined;
  }

  const lockedMedium = prior.medium || prior.browseToken || newMedia || undefined;

  // Naming a service again (same family OR multi-service list) refreshes qty.
  // City / area / type-only answers keep prior qty so mid-funnel edits stay intact.
  const serviceNamedInMessage = !!newMedia || echoSegs.length >= 2;
  const nextQty = serviceNamedInMessage
    ? detected.qty
    : (detected.qty ?? prior.qty);
  const nextQtyByServiceId = serviceNamedInMessage
    ? undefined
    : prior.qtyByServiceId;

  return {
    ...prior,
    originalText: detected.originalText,
    qty: nextQty,
    qtyByServiceId: nextQtyByServiceId,
    durationText: detected.durationText ?? prior.durationText,
    city: nextCity || undefined,
    area: nextArea,
    placeHint: nextPlace,
    medium: lockedMedium,
    browseToken: prior.browseToken || prior.medium || newMedia || undefined,
    mediumType: nextType,
    typesResolved: typeFromText
      ? true
      : prior.typesResolved,
    candidateServiceIds: clearSitePool || typeChanged ? undefined : prior.candidateServiceIds,
    directionHint: nextDirection,
    pendingRows: clearSitePool || typeChanged ? undefined : prior.pendingRows,
    // New typed place = new quote basket (never keep Chennai 81 lines + Chittoor queue).
    collectedRows: clearSitePool ? [] : prior.collectedRows,
    collectedServiceIds: clearSitePool ? [] : prior.collectedServiceIds,
    workQueue: clearSitePool ? undefined : prior.workQueue,
    pendingCityQueue: clearSitePool ? undefined : prior.pendingCityQueue,
    needsContinueConfirm:
      cityChanged || areaChanged || typeChanged || placeRescopedCity
        ? false
        : prior.needsContinueConfirm,
  };
}

/**
 * Match typed text to an open chip / confirm option (same as tapping).
 * Uses DB-backed option labels/ids only — no hardcoded service lists.
 */
export function matchFreeTextToProgressiveOption(
  text: string,
  options: ProgressiveOption[],
): ProgressiveOption | null {
  const raw = (text || '').trim();
  if (!raw || !options?.length) return null;
  const key = canonicalizeServiceName(raw);
  if (!key) return null;

  // Affirmative for min-qty / yes-continue style chips
  if (/^(yes|y|ok|okay|sure)([\s,.-]*(use\s+)?minimums?)?$/i.test(raw)) {
    const yes = options.find((o) =>
      /^(yes_min|yes_generate|yes)$/i.test(o.id)
      || /yes.*minimum/i.test(o.label),
    );
    if (yes) return yes;
  }
  if (/^(no|nope|adjust|i'?ll\s+adjust)$/i.test(raw)) {
    const no = options.find((o) =>
      /^(quit_min|quit_min_duration|no_min|no)$/i.test(o.id) || /adjust|quit/i.test(o.label),
    );
    if (no) return no;
  }

  // Exact label match
  const byLabel = options.find(
    (o) => canonicalizeServiceName(o.label) === key,
  );
  if (byLabel) return byLabel;

  // Short chips (city / area / type / medium): allow prefix match.
  // Direction/site options (serviceId / svc:*) must NOT match a short area token
  // ("omr" must not select "OMR towards Sholinganallur").
  const byPartial = options.find((o) => {
    const lab = canonicalizeServiceName(o.label);
    if (key.startsWith(lab) && lab.length >= 3) return true;
    if (lab === key) return true;
    // Site/direction picks — exact label only (handled above)
    if (o.serviceId || /^svc:/i.test(o.id)) return false;
    if (!(lab.startsWith(`${key} `) || lab.startsWith(key))) return false;
    return (
      /^(city|area|medium):/i.test(o.id)
      || !!o.city
      || !!o.mediumType
      || lab.split(/\s+/).filter(Boolean).length <= 2
    );
  });
  if (byPartial) return byPartial;

  // id payloads: city:chennai, medium:bus, area:omr
  const byId = options.find((o) => {
    const idKey = canonicalizeServiceName(o.id.replace(/^[^:]+:/, ''));
    return idKey === key;
  });
  if (byId) return byId;

  // Only match city/medium metadata on real city:/medium: chips —
  // area chips also carry medium=hoarding; typing "hoarding" must NOT pick Arumbakkam.
  if (options.some((o) => o.city && /^city:/i.test(o.id))) {
    const byCity = options.find(
      (o) =>
        /^city:/i.test(o.id)
        && o.city
        && canonicalizeServiceName(o.city) === key,
    );
    if (byCity) return byCity;
  }
  if (options.some((o) => o.medium && /^medium:/i.test(o.id))) {
    const byMed = options.find(
      (o) =>
        /^medium:/i.test(o.id)
        && o.medium
        && canonicalizeServiceName(o.medium) === key,
    );
    if (byMed) return byMed;
  }
  if (options.some((o) => o.mediumType)) {
    const byType = options.find(
      (o) => o.mediumType && canonicalizeServiceName(o.mediumType) === key,
    );
    if (byType) return byType;
  }

  return null;
}

function softClarifyNeed(
  services: DbService[],
  session: ProgressiveSession,
  reply?: string | null,
): ProgressiveTurnResult {
  const options = uniqueMediumOnlyOptions(services).slice(0, 24);
  const details = extractUserAskDetails(session.originalText || '', services, {
    media: [
      ...(session.medium ? [session.medium] : []),
      ...(session.browseToken ? [session.browseToken] : []),
      ...(session.pendingMedia || []),
    ],
    directionHint: session.directionHint,
    city: session.city,
  });
  const hasUserDetails = !!(details.service || details.site || details.city);
  const detailReply = hasUserDetails
    ? copyUnavailableUserAsk(details, session)
    : null;
  // Prefer naming what the user asked over a generic "couldn't match" / empty AI reply.
  // Keep an explicit city-only "not providing in X" reply when no service/site was named.
  const replyTrim = (reply || '').trim();
  const cityOnlyCallerReply =
    !!replyTrim
    && !details.service
    && !details.site
    && /not providing|not offering|still no services/i.test(replyTrim);
  const botText = cityOnlyCallerReply
    ? replyTrim
    : (detailReply || replyTrim || copyUnknownService(session));

  logFunnelDebug('softClarifyNeed', {
    originalText: session.originalText,
    optionCount: options.length,
    sampleOptions: options.slice(0, 12).map((o) => o.label),
    hasHoardingChip: options.some((o) => /hoarding/i.test(o.label)),
    details,
    usedDetailReply: !!detailReply && botText === detailReply,
  });
  return {
    step: options.length ? 'pick_type' : 'no_match',
    botText,
    options,
    allowMulti: options.length > 0,
    session: stampReplyMeta({ ...session, pendingMedia: [] }, ''),
  };
}

function startMediumFlow(
  medium: string,
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
  opts?: { allowAutoFinalize?: boolean },
): ProgressiveTurnResult {
  const medKey = canonicalizeServiceName(medium);
  const browseToken = canonicalizeServiceName(session.browseToken || medium);
  const place = session.area || session.placeHint;

  // Family token ("bus") covering Bus Semi + Bus Shelter + … → ask which service first
  // Exact catalog medium ("bus semi", "apartment demo") → lock and continue funnel
  if (!isExactCatalogMedium(medKey, services)) {
    let browseHits = filterForBrowseOrFamily(services, browseToken);
    // Honor city lock / batch candidates so type chips are only what's offered there
    if (session.candidateServiceIds?.length) {
      const set = new Set(session.candidateServiceIds);
      browseHits = browseHits.filter((s) => set.has(s.service_id));
    } else if (session.city) {
      browseHits = browseHits.filter((s) =>
        serviceMatchesSessionCity(s, session.city!, session),
      );
    }
    // Place/corridor must scope BEFORE counting types — else we ask "which type?"
    // with a reply, then empty the pool → text and no chips (looks frozen).
    if (place) {
      browseHits = filterByLocality(browseHits, place);
      if (!browseHits.length) {
        // Named place exists in catalog elsewhere, but not for this service
        return buildPlaceOfferTurn(
          browseToken,
          place,
          { ...session, area: undefined, placeHint: undefined },
          services,
          'in',
        );
      }
    }
    const mediums = uniqueMediumOnlyOptions(browseHits);
    // Keep candidates when city/area already scoped (batch city lock)
    const clearCands = !(session.area || session.placeHint || session.city);
    if (mediums.length > 1) {
      return advanceFunnel(
        {
          ...session,
          medium: undefined,
          browseToken,
          area: place || session.area,
          placeHint: session.placeHint || place,
          needsContinueConfirm: !!(place && !session.city),
          candidateServiceIds: clearCands
            ? undefined
            : (session.candidateServiceIds?.length
              ? session.candidateServiceIds
              : browseHits.map((s) => s.service_id)),
        },
        services,
        reply || (place
          ? copyAskTypeAtPlace(browseToken, place, session)
          : session.city
            ? copyAskTypeAtPlace(browseToken, session.city, session)
            : copyAskType(browseToken, session)),
        opts,
      );
    }
    if (mediums.length === 1) {
      return advanceFunnel(
        {
          ...session,
          medium: canonicalizeServiceName(mediums[0].medium || medKey),
          browseToken: canonicalizeServiceName(mediums[0].medium || browseToken),
          area: place || session.area,
          placeHint: session.placeHint || place,
          needsContinueConfirm: !!(place && !session.city),
          candidateServiceIds: clearCands
            ? undefined
            : (session.candidateServiceIds?.length
              ? session.candidateServiceIds
              : browseHits.map((s) => s.service_id)),
        },
        services,
        reply,
        opts,
      );
    }
    // No hits in this city for this family
    if (session.city && !browseHits.length) {
      // User named multiple cities ("bus semi madurai and chennai") but first city
      // had no inventory — skip dead cities and continue usable ones (never Madurai-only list).
      const namedCities = detectCitiesInText(session.originalText || '', services);
      if (namedCities.length >= 2) {
        return startBatchWithCityCandidates(
          [{
            raw: session.originalText || browseToken,
            token: browseToken,
            qty: session.qty ?? null,
            city: null,
          }],
          namedCities,
          {
            ...session,
            city: undefined,
            area: undefined,
            placeHint: undefined,
            directionHint: undefined,
            medium: canonicalizeServiceName(browseToken),
            browseToken: canonicalizeServiceName(browseToken),
          },
          services,
          reply,
        );
      }
      const deadCityKey = canonicalizeServiceName(session.city!);
      const cityOpts = citiesForMedium(services, browseToken).filter(
        (o) => canonicalizeServiceName(o.city || o.label) !== deadCityKey,
      );
      // Named city has no inventory — never silently quote another city.
      if (cityOpts.length >= 1) {
        return {
          step: 'pick_city',
          botText:
            reply && !isAskStepReplyWithoutOptions(reply)
              ? reply
              : copyNotOfferedInCityAskCities(browseToken, session.city!, session),
          options: cityOpts,
          allowMulti: true,
          session: {
            ...session,
            city: undefined,
            area: undefined,
            placeHint: undefined,
            directionHint: undefined,
            medium: isExactCatalogMedium(browseToken, services)
              ? canonicalizeServiceName(browseToken)
              : session.medium,
            browseToken: canonicalizeServiceName(browseToken),
            pendingMedia: [],
            needsContinueConfirm: false,
            candidateServiceIds: undefined,
          },
        };
      }
      return {
        step: 'no_match',
        botText:
          reply && !isAskStepReplyWithoutOptions(reply)
            ? reply
            : copyNotOfferedInCity(browseToken, session.city!, session),
        options: [],
        session: {
          ...session,
          pendingMedia: [],
          city: undefined,
          // Keep the service context so a follow-up such as
          // "where is this available?" remains scoped to the requested
          // service. Only the unavailable city is cleared.
          medium: session.medium || canonicalizeServiceName(browseToken),
          browseToken: canonicalizeServiceName(browseToken),
          area: undefined,
          placeHint: undefined,
          directionHint: undefined,
        },
      };
    }
  }

  const nextSession: ProgressiveSession = {
    ...session,
    medium: medKey,
    browseToken,
    // Keep city/batch-scoped candidates; clear only on a fresh unscoped browse
    candidateServiceIds:
      session.area || session.placeHint || session.city
        ? session.candidateServiceIds
        : undefined,
  };

  // Pull locality from text if not already on session
  if (!nextSession.city && !nextSession.area) {
    const locFromText = detectLocalityInText(session.originalText || '', services);
    if (locFromText) {
      nextSession.area = locFromText;
      nextSession.placeHint = nextSession.placeHint || locFromText;
    }
  }
  if (!nextSession.city && nextSession.area) {
    const pool = filterForBrowseOrFamily(services, browseToken);
    const atPlace = filterByLocality(pool, nextSession.area);
    if (atPlace.length > 0) {
      // Keep city unset so funnel confirms city; require Continue before quote
      return advanceFunnel(
        {
          ...nextSession,
          city: undefined,
          candidateServiceIds: atPlace.map((s) => s.service_id),
          needsContinueConfirm: true,
          pendingCityQueue: nextSession.pendingCityQueue,
          workQueue: nextSession.workQueue,
        },
        services,
        reply,
        opts,
      );
    }
    return buildPlaceOfferTurn(
      browseToken,
      nextSession.area!,
      { ...nextSession, area: undefined, placeHint: undefined },
      services,
      'in',
    );
  }

  return advanceFunnel(nextSession, services, reply, opts);
}

/**
 * True when local heuristics are enough — skip Gemini intent (faster send).
 * Keep AI for ambiguous free text / feature words (led, outdoor alone).
 */
export function canSkipChatIntentAi(userText: string, services: DbService[]): boolean {
  const t = (userText || '').trim();
  if (!t) return true;
  if (/^(hi|hello|hey|hii|hai|hlo|helo|howdy|yo|hola)[\s!.]*$/i.test(t)) return true;
  if (/^(thanks|thank\s*you|thx|ok|okay|bye)[\s!.]*$/i.test(t)) return true;
  if (detectCatalogueBrowseQuery(t)) return true;
  if (isCityOnlyQuery(t, services)) return true;
  if (isLocalityOnlyQuery(t, services)) return true;
  if (parseServiceSegments(t, services).length >= 2) return true;
  const mediaLocal = detectMediaLocal(t, services);
  if (mediaLocal.length >= 1) {
    // Keep Gemini in the loop for service + possible site/direction wording.
    // Plain service requests still use the fast local path.
    const regexDirectionContext =
      /\b(near|around|at|towards?|opposite|signal|road|street|junction|flyover)\b/i.test(t);
    // A city mention can be found inside a direction remark ("towards
    // Chennai"). It is not a site request, so it must not force the slower AI
    // intent path or let direction matching override the city funnel.
    const requestedCity = detectCityInText(t, services);
    const localDirectionHit = requestedCity ? null : detectDirectionInText(t, services);
    const hasDirectionContext = regexDirectionContext || !!localDirectionHit;
    const skip = !hasDirectionContext;
    logFunnelDebug('canSkipChatIntentAi', {
      text: t,
      mediaLocal,
      regexDirectionContext,
      localDirectionHit: localDirectionHit
        ? {
            phrase: localDirectionHit.phrase,
            serviceIds: localDirectionHit.serviceIds.slice(0, 8),
            area: localDirectionHit.area || null,
          }
        : null,
      skipAi: skip,
    });
    return skip;
  }
  logFunnelDebug('canSkipChatIntentAi', {
    text: t,
    mediaLocal: [],
    skipAi: false,
    reason: 'no_local_media_or_special_case',
  });
  return false;
}

/**
 * Resolve one user free-text turn into the next progressive step.
 */
export function resolveProgressiveText(
  userText: string,
  services: DbService[],
  prior?: ProgressiveSession | null,
  intent?: IntentOverlay | null,
): ProgressiveTurnResult {
  logFunnelReq('text', { text: userText, session: prior });
  // Drop holes / corrupt cloud rows so getMediumKey(undefined) never fires mid-batch
  const safeServices = (services || []).filter(
    (s): s is DbService => !!s && !!(s.service_id || s.service_name),
  );
  const useNewEngine =
    USE_NEW_CHAT_ENGINE
    && parseServiceSegments(userText, safeServices).length < 2;
  const inner = useNewEngine
    ? handleChatTurnSync(userText, safeServices, prior, intent)
    : resolveProgressiveTextLegacy(userText, safeServices, prior, intent);
  const result = stampResultOpener(inner);
  logFunnelRes(result);
  return result;
}

export function resolveProgressiveTextLegacy(
  userText: string,
  services: DbService[],
  prior?: ProgressiveSession | null,
  intent?: IntentOverlay | null,
): ProgressiveTurnResult {
  // Silent media plural/synonym + light typo fix (service words only — not cities/places)
  const originalText = softCorrectMediaWordsInText(
    normalizeSegmentPhrase(userText.trim()),
    services,
  );

  // Carry Nominatim hierarchy from ChatInterface (or prior turn)
  const resolvedLocation =
    intent?.resolvedLocation
    ?? prior?.resolvedLocation
    ?? null;
  if (resolvedLocation) {
    prior = prior
      ? { ...prior, resolvedLocation }
      : { originalText, qty: null, resolvedLocation };
  }

  // AI greeting / help shortcuts
  if (intent?.kind === 'greeting') {
    return {
      step: 'small_talk',
      botText: copyGreeting(originalText),
      options: [],
      session: { originalText, qty: null },
    };
  }
  if (intent?.kind === 'help') {
    return {
      step: 'small_talk',
      botText: compactFunnelReply('Tell me the service or city you need.'),
      options: [],
      session: { originalText, qty: null },
    };
  }
  if (intent?.kind === 'services_browse') {
    // Do not spread prior session: stale city / Nominatim place / medium caused
    // "list bus services" → "Not providing Bus in Bourg-Saint-Maurice" + all 39 chips.
    const browseMedia = detectMediaLocal(originalText, services);
    const browseCity = detectCityInText(originalText, services) || undefined;
    const browseArea = detectLocalityInText(originalText, services) || undefined;
    const placeInThisMessage = !!(browseCity || browseArea
      || isPlaceServicesBrowseQuery(originalText, services));
    const namedFamily = browseMedia[0]
      ? canonicalizeServiceName(browseMedia[0])
      : (
        intent.media?.[0]
          ? canonicalizeServiceName(String(intent.media[0]))
          : undefined
      );
    return startCatalogueBrowse(
      'services',
      {
        originalText,
        qty: null,
        aiReply: intent.shortReply,
        medium: namedFamily,
        browseToken: namedFamily,
        city: browseCity,
        area: browseArea,
        placeHint: browseArea,
        // Only keep Nominatim when this message actually names a place
        resolvedLocation: placeInThisMessage
          ? (intent.resolvedLocation || undefined)
          : undefined,
      },
      services,
      null,
    );
  }

  const talk = isSmallTalk(originalText);
  if (talk) return talk;

  const qty = hasExplicitQty(originalText)
    ? (parseQtyFromText(originalText)
      ?? (intent?.qty != null ? Number(intent.qty) : null))
    : null;
  const durationText = intent?.duration ?? parseDurationFromText(originalText);

  // City only from user text (or AI when that city literally appears in the message).
  // Prevents AI inventing Thoraipakkam/etc. and collapsing the apartment city list.
  const explicitAreaPhrase = extractExplicitAreaPhrase(originalText);
  const cityFromText = detectCityInText(originalText, services);
  const cityFromAi = intent?.city ? titleCase(String(intent.city)) : null;
  const city =
    explicitAreaPhrase
      ? null
      : (
        cityFromText
        || (cityFromAi
          && new RegExp(
            `\\b${cityFromAi.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
            'i',
          ).test(originalText)
          ? cityFromAi
          : null)
      )
    || null;

  const catalogTypes = getCatalogTypeKeys(services);
  const mediaFromAi = (intent?.media || [])
    .map((m) => String(m).trim())
    .filter(Boolean);
  // Prefer AI media (already catalog-resolved by caller); else local catalog-only detect
  const mediaLocal = detectMediaLocal(originalText, services);
  let media =
    mediaFromAi.length > 0
      ? mediaFromAi
      : intent?.medium
        ? [String(intent.medium)]
        : mediaLocal;

  // Map free labels onto catalog keys when needed
  if (media.length && catalogTypes.length) {
    const resolved = resolveMediaAgainstCatalog(media, catalogTypes);
    if (resolved.length) media = resolved;
  }
  const batchSegmentsBeforeLocation = parseServiceSegments(originalText, services);

  // An explicit location must never be silently discarded. If it is not
  // present in the DB-backed city/area vocabulary, stop before any generic
  // service match can reach quote_ready.
  // Multi-service requests must be handled by the batch resolver; a single
  // global "for ..." extraction can never safely represent all services.
  const explicitLocation =
    media.length >= 2
      ? null
      : extractExplicitLocationPhrase(originalText, services);
  const explicitDirection = explicitLocation
    ? detectDirectionInText(explicitLocation, services)
      || detectDirectionInText(originalText, services)
    : null;
  // When a request contains both a place clause and an explicit city clause
  // (for example, "bus shelter near Gemini Flyover and auto in Chennai"),
  // keep the city evidence even though `city` is intentionally cleared for
  // the area-first funnel.
  const explicitCityInText = detectCityInText(originalText, services);
  const knownLocation =
    city
    || explicitCityInText
    || batchSegmentsBeforeLocation.find((segment) => !!segment.city)?.city
    || detectLocalityInText(originalText, services)
    || detectDbCityInText(originalText, services)
    || explicitDirection;
  if (
    media.length > 0
    && explicitLocation
    && !knownLocation
    // A multi-service request must go through the batch resolver, which keeps
    // each service/city/area scope separate. The global location rejection is
    // only safe for a single-service request.
    && media.length < 2
    && batchSegmentsBeforeLocation.length < 2
  ) {
    const serviceLabel = media
      .map((value) => String(value).trim())
      .filter(Boolean)
      .join(' and ');
    return buildPlaceOfferTurn(
      serviceLabel || media[0],
      explicitLocation,
      {
        originalText,
        qty,
        durationText,
        medium: serviceLabel || undefined,
        resolvedLocation: resolvedLocation || prior?.resolvedLocation || null,
      },
      services,
      placeUnavailablePrep(originalText),
    );
  }

  // Prefer exact full-phrase catalog medium when user typed it (apartment demo)
  if (mediaLocal.length === 1 && isExactMediaQuery(originalText, services)) {
    media = mediaLocal;
  }

  // Prefer longer / more specific text media over short AI family tokens
  // ("bus semi chennai" + intent.media=["bus"] → keep "bus semi").
  if (mediaLocal.length && mediaFromAi.length) {
    const localBest = [...mediaLocal].sort((a, b) => b.length - a.length)[0] || '';
    const aiBest = [...mediaFromAi].sort((a, b) => b.length - a.length)[0] || '';
    const localKey = canonicalizeServiceName(localBest);
    const aiKey = canonicalizeServiceName(aiBest);
    if (
      localKey
      && (
        localKey.length > aiKey.length
        || (isExactCatalogMedium(localKey, services) && !isExactCatalogMedium(aiKey, services))
        || (localKey.startsWith(`${aiKey} `) && localKey !== aiKey)
      )
    ) {
      media = mediaLocal;
    }
  }

  // A complete service + DB type phrase wins over a broader AI/family match.
  // Example: "Mobile Van Non LED branding - 30 days" must lock Mobile Van
  // + Non LED before the normal family/type branch runs.
  const exactCatalogSelection =
    batchSegmentsBeforeLocation.length < 2
      ? detectExactCatalogSelection(originalText, services)
      : null;
  if (exactCatalogSelection) {
    media = [canonicalizeServiceName(exactCatalogSelection.medium)];
  }

  // Bare family token (hoarding) when catalog only has "LED Hoarding" etc.
  // Keep DB-driven: only tokens that appear in catalog medium keys and have browse hits.
  if (!media.length) {
    const familyTokens = extractQueryWords(originalText)
      .filter((w) => !STOP_WORDS.has(w))
      .filter((w) => isCatalogMediumToken(w, services))
      .filter((w) => filterForBrowseOrFamily(services, w).length > 0);
    if (familyTokens.length) {
      media = [...new Set(familyTokens.map((w) => canonicalizeServiceName(w)))];
    }
  }

  logFunnelDebug('mediaResolve', {
    originalText,
    mediaFromAi,
    mediaLocal,
    mediaFinal: media,
    catalogHasHoarding: catalogTypes.some((t) => /hoarding/i.test(t)),
    catalogHoardingLike: catalogTypes.filter((t) => /hoarding|board|flight/i.test(t)).slice(0, 12),
    intentDirectionHint: intent?.directionHint || null,
    localityHintPreview: detectLocalityInText(originalText, services),
  });

  // Phase 1: AI shortReply is parse-only — never surface in botText or reply args.
  const shortReply = null;

  // Area only from exact locality in user text — ignore invented AI areaHint
  const localityHintRaw = detectLocalityInText(originalText, services);
  const localityHint =
    localityHintRaw
    && city
    && canonicalizeServiceName(localityHintRaw) === canonicalizeServiceName(city)
      ? null
      : localityHintRaw;
  // Resolve multi-service clauses before applying a single global area
  // constraint. For example, "bus shelter near Gemini Flyover and auto in
  // Chennai" has two independent scopes and must not be rejected as one
  // request near Gemini Flyover.
  // Explicit place requests are stricter than city requests. Do not let a
  // parent city (for example Chennai) make a service appear available near a
  // place (for example OMR) when the DB has no matching area/locality row.
  if (localityHint && media.length > 0 && batchSegmentsBeforeLocation.length < 2) {
    const areaPool = [
      ...new Map(
        media.flatMap((medium) => filterForBrowseOrFamily(services, medium))
          .map((service) => [service.service_id, service] as const),
      ).values(),
    ];
    const areaHits = areaPool.filter((service) =>
      serviceMatchesExplicitArea(service, localityHint),
    );
    if (areaHits.length === 0) {
      const serviceLabel = media.map((value) => String(value).trim()).filter(Boolean).join(' and ');
      return {
        step: 'no_match',
        botText: copyPlaceUnavailableContinue(
          serviceLabel || 'these services',
          localityHint,
          'near',
          { originalText, qty, durationText, medium: serviceLabel || undefined },
        ),
        options: [],
        session: {
          originalText,
          qty,
          durationText,
          medium: serviceLabel || undefined,
          browseToken: serviceLabel || undefined,
          city: undefined,
          area: undefined,
          placeHint: undefined,
          pendingMedia: [],
        },
      };
    }
  }

  const typeFromText =
    exactCatalogSelection?.mediumType
    || detectMediumTypeInText(
      originalText,
      services,
      media[0] || null,
    );

  const earlySegmentsCheck = batchSegmentsBeforeLocation;

  // "near vadaplani" typo / unknown place — NEVER continue prior Coimbatore/Hoarding session
  const unresolvedPlace = detectUnresolvedPlaceAttempt(originalText, services);
  if (
    unresolvedPlace
    && !localityHint
    && !city
    && media.length === 0
    && earlySegmentsCheck.length < 2
  ) {
    return replyUnresolvedPlace(
      unresolvedPlace,
      services,
      originalText,
      // Do not reuse Gemini's generic city-browse reply here. An unresolved
      // "near ..." place must explicitly say that the place was not found.
      undefined,
    );
  }

  const preservePrior =
    priorHasFunnelLocks(prior)
    && (
      earlySegmentsCheck.length < 2
      || isSameBatchEcho(prior, earlySegmentsCheck)
    );

  // Direction from this message (for refine / new-service keep-if-provided)
  let directionFromText: string | null = null;
  if (!isCityOnlyQuery(originalText, services) && !isLocalityOnlyQuery(originalText, services)) {
    // Remove request filler before matching a typed site name
    // ("give me a quote for navalur" → "navalur").
    const dirQuery = intent?.directionHint?.trim()
      || stripQuoteFiller(normalizeSegmentPhrase(originalText));
    // When a direction is being chosen inside an active place/city funnel,
    // search only that funnel's inventory. Otherwise a same-named landmark
    // from another city can win and empty the current OMR pool.
    const directionServices = preservePrior
      && prior
      && !isNewServiceSwitch(prior, media)
      ? filterPoolBySession(services, { ...prior, directionHint: undefined })
      : services;
    const dirHit = detectDirectionInText(dirQuery, directionServices);
    if (dirHit?.phrase) {
      const textKey = canonicalizeServiceName(originalText);
      const isPureArea =
        !!localityHint && textKey === canonicalizeServiceName(localityHint);
      const isPureCity = !!city && textKey === canonicalizeServiceName(city);
      const directionMatchesRequestedCity =
        !city
        || directionServices
          .filter((service) => dirHit.serviceIds.includes(service.service_id))
          .some((service) => serviceMatchesCityLabel(service, city));
      // Don't treat a pure area/city answer as a direction lock
      if (!isPureArea && !isPureCity && directionMatchesRequestedCity) {
        directionFromText = dirHit.phrase;
      }
    }
  }

  // Change selection: keep prior locks; free text overlays only what changed
  // NEW SERVICE → reset old locks; keep only entities in this message
  const baseSessionFields: ProgressiveSession = preservePrior
    ? mergePriorWithDetected(prior!, {
      originalText,
      qty,
      durationText,
      city,
      localityHint,
      directionHint: directionFromText,
      media,
      shortReply,
      mediumType: typeFromText,
    }, services)
    : {
      originalText,
      qty,
      durationText,
      pendingMedia: [],
      collectedRows: [],
      collectedServiceIds: [],
      city: city || undefined,
      area: localityHint || undefined,
      placeHint: localityHint || undefined,
      directionHint: directionFromText || undefined,
      mediumType: typeFromText
        ? canonicalizeServiceName(typeFromText)
        : undefined,
      typesResolved: typeFromText ? true : undefined,
      resolvedLocation: resolvedLocation || undefined,
    };

  // Always keep Nominatim hierarchy on the active session
  if (resolvedLocation && !baseSessionFields.resolvedLocation) {
    baseSessionFields.resolvedLocation = resolvedLocation;
  }

  // When refining mid-funnel with city/area only, restore media from prior for downstream
  // Catalogue list asks ("list all" / "list services") must NOT inherit the prior medium —
  // that made "list all" show the previous Bus/Auto chip set.
  if (
    preservePrior
    && media.length === 0
    && !detectCatalogueBrowseQuery(originalText)
    && !isPlaceServicesBrowseQuery(originalText, services)
  ) {
    const locked = baseSessionFields.browseToken || baseSessionFields.medium;
    if (locked) media = [locked];
  }
  if (preservePrior && !city && baseSessionFields.city) {
    // city variable used below — allow prior city to remain via baseSessionFields only
  }

  // Catalogue Q&A: "what services/cities/areas/types are available?" → chips → quote funnel
  const placeServicesBrowse = isPlaceServicesBrowseQuery(originalText, services);
  const detectedBrowseKind =
    detectCatalogueBrowseQuery(originalText)
    || (placeServicesBrowse ? 'services' : null);
  const requestedAvailabilityCities =
    /\b(?:where|which\s+cities?|what\s+cities?)\b.*\bavailable\b|\bavailable\b.*\b(?:where|which\s+cities?|what\s+cities?)\b/i
      .test(originalText)
    && !mediaLocal.length
    && !!(baseSessionFields.medium || baseSessionFields.browseToken);
  const browseKind =
    requestedAvailabilityCities && detectedBrowseKind === 'services'
      ? 'cities'
      : detectedBrowseKind;
  if (browseKind && earlySegmentsCheck.length < 2) {
    // Named family in a list request ("list auto services") scopes the menu.
    // Bare "list all" / "what services?" keeps the full catalogue (no media → no scope).
    const namedFamily = media[0] ? canonicalizeServiceName(media[0]) : undefined;
    const scopedMedium =
      browseKind === 'services'
        ? namedFamily
        : (namedFamily || baseSessionFields.medium);
    const scopedBrowse =
      browseKind === 'services'
        ? namedFamily
        : (namedFamily || baseSessionFields.browseToken);
    // Geography only from THIS message for catalogue browse — never a stale prior place.
    const placeInThisMessage = !!(
      city
      || localityHint
      || placeServicesBrowse
    );
    return startCatalogueBrowse(
      browseKind,
      {
        ...baseSessionFields,
        city: placeInThisMessage ? (city || undefined) : undefined,
        area: placeInThisMessage ? (localityHint || undefined) : undefined,
        placeHint: placeInThisMessage ? (localityHint || undefined) : undefined,
        resolvedLocation: placeInThisMessage
          ? (baseSessionFields.resolvedLocation || resolvedLocation || undefined)
          : undefined,
        medium: scopedMedium,
        browseToken: scopedBrowse,
        // Fresh list request — no leftover requested qty from prior turns
        qty: null,
        qtyByServiceId: undefined,
        // Fresh list request — drop prior candidates so chips match this query only
        candidateServiceIds: undefined,
        directionHint: undefined,
      },
      services,
      shortReply,
    );
  }

  // Partial service name (e.g. "bus semi") → enter funnel directly (no Did you mean)
  // Skip when "led"/feature words span multiple catalog types
  const earlyFeatureHint = detectFeatureClarifyHint(originalText, services, city);
  if (
    media.length === 0
    && earlySegmentsCheck.length < 2
    && !isCityOnlyQuery(originalText, services)
    && !isLocalityOnlyQuery(originalText, services)
    && mediaFromAi.length === 0
    && !earlyFeatureHint
    && !preservePrior
  ) {
    const svcSug = suggestPartialService(originalText, services);
    if (svcSug) {
      return startMediumFlow(
        svcSug,
        {
          ...baseSessionFields,
          medium: canonicalizeServiceName(svcSug),
          browseToken: canonicalizeServiceName(svcSug),
        },
        services,
        shortReply,
      );
    }
  }

  // City + Area (no service) → ask Service → Type → Direction
  if (
    city
    && localityHint
    && canonicalizeServiceName(city) !== canonicalizeServiceName(localityHint)
    && media.length === 0
  ) {
    return advanceFunnel(
      {
        ...baseSessionFields,
        city,
        area: localityHint,
        placeHint: localityHint,
        medium: undefined,
        browseToken: undefined,
        mediumType: undefined,
        typesResolved: undefined,
        directionHint: undefined,
        candidateServiceIds: undefined,
      },
      services,
      preferEngineCopy(
        shortReply,
        compactFunnelReply(
          `Services in ${city} · ${localityHint}.`,
          'Which service do you need?',
        ),
      ),
    );
  }

  // Site / direction first (e.g. "Gemini Flyover") → Service → Type → City → Area
  const cityOnlyEarly = isCityOnlyQuery(originalText, services);
  const localityOnlyEarly = isLocalityOnlyQuery(originalText, services);
  if (!cityOnlyEarly && !localityOnlyEarly) {
    // Gemini extracts only the user's raw site phrase; DB-backed matching
    // below remains authoritative and rejects invented directions.
    const directionQuery = intent?.directionHint?.trim() || originalText;
    const directionHit = detectDirectionInText(directionQuery, services);
    logFunnelDebug('directionRoute', {
      originalText,
      directionQuery,
      intentDirectionHint: intent?.directionHint || null,
      media,
      city,
      localityHint: localityHint || null,
      directionHit: directionHit
        ? {
            phrase: directionHit.phrase,
            serviceIds: directionHit.serviceIds.slice(0, 8),
            area: directionHit.area || null,
          }
        : null,
    });
    if (directionHit) {
      const textKey = canonicalizeServiceName(originalText);
      const isPureArea =
        !!localityHint && textKey === canonicalizeServiceName(localityHint);
      const isPureCity = !!city && textKey === canonicalizeServiceName(city);
      if (!isPureArea && !isPureCity) {
        const matchedDirectionServices = services.filter((s) =>
          directionHit.serviceIds.includes(s.service_id),
        );
        // If a service is also named, keep only direction rows belonging to
        // that service. A conflicting service must not broaden the direction
        // back to the full catalogue.
        let directionServiceHits = media.length
          ? [...new Map(
            media
              .flatMap((m) => filterForBrowseOrFamily(matchedDirectionServices, m))
              .map((s) => [s.service_id, s]),
          ).values()]
          : matchedDirectionServices;
        // A city word can occur inside direction_remarks ("towards Chennai").
        // Once the request names a city, direction candidates must belong to
        // that row's actual DB city before they can enter the direction route.
        if (city) {
          directionServiceHits = directionServiceHits.filter((s) =>
            serviceMatchesCityLabel(s, city),
          );
        }
        logFunnelDebug('directionRoute.filterByMedia', {
          media,
          matchedDirectionCount: matchedDirectionServices.length,
          directionServiceHits: directionServiceHits.length,
          matchedMediums: [
            ...new Set(
              matchedDirectionServices.map((s) => getMediumKey(s)).filter(Boolean),
            ),
          ],
        });

        // "bus in Guindy" must not lock a direction that only says "Towards Guindy"
        // unless area/city/site truly is that place for the matched service.
        const placeIntent = extractPlaceIntentToken(originalText, media, services);
        const placeOk =
          !placeIntent
          || directionSatisfiesPlaceIntent(
            placeIntent,
            directionHit,
            directionServiceHits.length ? directionServiceHits : matchedDirectionServices,
          );

        if (media.length > 0 && directionServiceHits.length === 0) {
          // The text contains a direction, but not for the detected service.
          // Continue with the normal service flow below.
          logFunnelDebug('directionRoute.bypass', {
            reason: 'media_filter_emptied_direction_hits',
            media,
          });
        } else if (!placeOk) {
          logFunnelDebug('directionRoute.bypass', {
            reason: 'place_intent_not_satisfied',
            placeIntent,
            directionPhrase: directionHit.phrase,
          });
        } else {
          const dirServices = directionServiceHits;
          const mediums = uniqueMediumOnlyOptions(dirServices);
          const onlyMedium =
            mediums.length === 1 ? mediums[0].medium : undefined;
          const place =
            localityHint
            || directionHit.area
            || undefined;
          return advanceFunnel(
            {
              ...baseSessionFields,
              directionHint: directionHit.phrase,
              medium: onlyMedium
                ? canonicalizeServiceName(onlyMedium)
                : (media[0]
                  ? canonicalizeServiceName(media[0])
                  : baseSessionFields.medium),
              browseToken: onlyMedium
                ? canonicalizeServiceName(onlyMedium)
                : (media[0]
                  ? canonicalizeServiceName(media[0])
                  : baseSessionFields.browseToken),
              mediumType: typeFromText
                ? canonicalizeServiceName(typeFromText)
                : baseSessionFields.mediumType,
              typesResolved: typeFromText || baseSessionFields.typesResolved
                ? true
                : undefined,
              city: city || directionHit.city || baseSessionFields.city,
              area: place,
              placeHint: place,
              candidateServiceIds: dirServices.map((s) => s.service_id),
              needsContinueConfirm: true,
            },
            services,
            onlyMedium || media[0]
              ? undefined
              : compactFunnelReply(
                `Sites matching “${titleCase(originalText.trim())}”.`,
                'Which service do you need?',
              ),
          );
        }
      } else {
        logFunnelDebug('directionRoute.bypass', {
          reason: isPureArea ? 'pure_area' : 'pure_city',
          localityHint,
          city,
        });
      }
    }
  }

  // Locality-only ("saidapet" / "near ecr" / "OMR"):
  // - No active service → place-first browse (list services at that place).
  // - Active service funnel → area change only: keep medium / mediumType / city,
  //   clear area-dependent location/direction, continue that service's funnel.
  const earlyLocality = localityOnlyEarly;
  if (earlyLocality) {
    const lockedMed =
      preservePrior
        ? (
          baseSessionFields.medium
          || baseSessionFields.browseToken
          || prior?.medium
          || prior?.browseToken
        )
        : undefined;
    if (lockedMed) {
      // DB city label typed while funnel is active → CITY CHANGE (not area under prior city)
      const dbCityHit =
        detectDbCityInText(earlyLocality, services)
        || (
          canonicalizeServiceName(earlyLocality)
            === canonicalizeServiceName(detectDbCityInText(originalText, services) || '')
            ? earlyLocality
            : null
        );
      const cityLabel = dbCityHit || detectCityInText(earlyLocality, services);
      const isCityRelabel =
        !!cityLabel
        && canonicalizeServiceName(cityLabel)
          !== canonicalizeServiceName(baseSessionFields.city || '');
      // Only treat as city when this label is a catalog city for the locked medium
      // and not an area_name under the current city.
      const medPool = filterForBrowseOrFamily(services, lockedMed);
      const appearsAsCity = medPool.some(
        (s) =>
          canonicalizeServiceName(getMetaCityRaw(s) || '')
          === canonicalizeServiceName(cityLabel || earlyLocality),
      );
      const appearsAsAreaUnderCurrent = medPool.some((s) => {
        const areaKey = canonicalizeServiceName(getMetaAreaRaw(s) || '');
        const cityKey = canonicalizeServiceName(funnelCityFromDb(s) || '');
        return (
          areaKey === canonicalizeServiceName(earlyLocality)
          && (
            !baseSessionFields.city
            || cityKey === canonicalizeServiceName(baseSessionFields.city)
          )
        );
      });
      if (appearsAsCity && isCityRelabel && !appearsAsAreaUnderCurrent) {
        logFunnelDebug('cityChangeInActiveFunnel', {
          earlyLocality,
          cityLabel,
          lockedMed,
          priorCity: baseSessionFields.city || null,
        });
        return advanceFunnel(
          {
            ...baseSessionFields,
            medium:
              baseSessionFields.medium || canonicalizeServiceName(lockedMed),
            browseToken:
              baseSessionFields.browseToken || canonicalizeServiceName(lockedMed),
            city: cityLabel || earlyLocality,
            area: undefined,
            placeHint: undefined,
            directionHint: undefined,
            candidateServiceIds: undefined,
            needsContinueConfirm: false,
            collectedRows: [],
            collectedServiceIds: [],
            pendingCityQueue: undefined,
            workQueue: undefined,
          },
          services,
          shortReply,
          { allowAutoFinalize: false },
        );
      }
      logFunnelDebug('areaChangeInActiveFunnel', {
        earlyLocality,
        lockedMed,
        mediumType: baseSessionFields.mediumType || null,
        city: baseSessionFields.city || null,
        clearedDirection: !baseSessionFields.directionHint,
      });
      return advanceFunnel(
        {
          ...baseSessionFields,
          medium:
            baseSessionFields.medium || canonicalizeServiceName(lockedMed),
          browseToken:
            baseSessionFields.browseToken || canonicalizeServiceName(lockedMed),
          area: earlyLocality,
          placeHint: earlyLocality,
          // mergePriorWithDetected already cleared direction on area change
          directionHint: baseSessionFields.directionHint,
          candidateServiceIds: undefined,
          needsContinueConfirm: false,
          collectedRows: [],
          collectedServiceIds: [],
          pendingCityQueue: undefined,
          workQueue: undefined,
        },
        services,
        shortReply,
        { allowAutoFinalize: false },
      );
    }
    return startPlaceTypeBrowse(
      earlyLocality,
      false,
      {
        ...baseSessionFields,
        medium: undefined,
        browseToken: undefined,
        mediumType: undefined,
        typesResolved: undefined,
        directionHint: undefined,
        candidateServiceIds: undefined,
      },
      services,
      shortReply,
    );
  }

  // Multi-service "X and Y and Z" → batch multi-select (before clarify / single-medium flows)
  const earlySegments = parseServiceSegments(originalText, services);
  if (earlySegments.length >= 2) {
    const sameEcho = isSameBatchEcho(prior, earlySegments);
    // Same list, no new city → keep the active service step (Bus types in Chennai).
    // Restarting the batch would drop the city lock and can skip Bus into Auto.
    if (
      sameEcho
      && prior
      && !city
      && (prior.medium || prior.browseToken || (prior.workQueue && prior.workQueue.length))
    ) {
      return advanceFunnel(
        {
          ...prior,
          originalText,
          // Retyped multi-service list: refresh qty (null → DB min). Don't keep leftover 5.
          qty,
          qtyByServiceId: undefined,
          durationText: durationText || prior.durationText,
        },
        services,
        shortReply,
      );
    }
    const placeHint = extractBatchPlaceHint(originalText, services) || undefined;
    const lockedCity = city
      || baseSessionFields.city
      || (sameEcho ? prior?.city : undefined);
    return startBatchMultiSelect(
      earlySegments,
      {
        ...baseSessionFields,
        city: lockedCity || undefined,
        placeHint: placeHint || baseSessionFields.placeHint,
        area: placeHint || baseSessionFields.area,
        qty: null,
      },
      services,
      null,
    );
  }

  const featureHint =
    (intent?.kind === 'clarify_type' || intent?.ambiguous
      ? (intent?.clarifyHint || detectFeatureClarifyHint(originalText, services, city))
      : null)
    || detectFeatureClarifyHint(originalText, services, city);

  // Ambiguous place (bus stand) / feature (led) → ask type chips, do not collapse to one medium
  if (featureHint && mediaFromAi.length < 2) {
    const hint = intent?.clarifyHint || featureHint;
    const types = typesForClarify(services, city, hint === 'that' ? null : hint);
    if (types.length > 1) {
      return {
        step: 'pick_type',
          botText: preferEngineCopy(
            shortReply,
            hint === 'that'
            ? copyAskType('this', { originalText, qty: null, city: city || undefined })
            : copyAskType(hint, { originalText, qty: null, city: city || undefined }, city),
          ),
        options: types,
        allowMulti: true,
        session: {
          originalText,
          // Keep hint so a follow-up place ("near omr") stays scoped to this family
          browseToken:
            hint && hint !== 'that'
              ? canonicalizeServiceName(hint)
              : undefined,
          city: city || undefined,
          qty,
          durationText,
          pendingMedia: [],
          candidateServiceIds: types
            .map((t) => t.serviceId)
            .filter((id): id is string => !!id),
        },
      };
    }
    // Single browse hit for feature → start that medium
    const browseHits =
      hint && hint !== 'that' ? filterByBrowseToken(services, hint) : [];
    if (browseHits.length > 0 && !isAmbiguousPlaceQuery(originalText)) {
      const mediums = uniqueMediumOnlyOptions(browseHits);
      if (mediums.length === 1) {
        return startMediumFlow(
          mediums[0].medium || hint,
          {
            originalText,
            medium: canonicalizeServiceName(mediums[0].medium || hint),
            browseToken: canonicalizeServiceName(mediums[0].medium || hint),
            city: city || undefined,
            qty,
            durationText,
            pendingMedia: [],
            collectedRows: [],
            collectedServiceIds: [],
          },
          services,
          shortReply,
        );
      }
      if (mediums.length > 1) {
        return {
          step: 'pick_type',
          botText: preferEngineCopy(shortReply, copyAskType(hint, {
            originalText,
            qty: null,
            city: city || undefined,
          }, city)),
          options: mediums,
          allowMulti: true,
          session: {
            originalText,
            browseToken: canonicalizeServiceName(hint),
            city: city || undefined,
            qty,
            durationText,
            pendingMedia: [],
          },
        };
      }
    }
    return {
      step: 'pick_type',
      botText: preferEngineCopy(
        shortReply,
        copyAskType(
          hint === 'that' ? 'this' : hint,
          { originalText, qty: null, city: city || undefined },
          city,
        ),
      ),
      options: types.length ? types : uniqueMediumOnlyOptions(services),
      allowMulti: true,
      session: {
        originalText,
        browseToken:
          hint && hint !== 'that'
            ? canonicalizeServiceName(hint)
            : undefined,
        city: city || undefined,
        qty,
        durationText,
        pendingMedia: [],
      },
    };
  }

  // AI city browse, metro-only, or locality-only → list DB types at that place.
  // Never city-browse when the user (or local detect) already named a service —
  // e.g. intent.kind=city_browse + "bus semi chennai" must lock Bus Semi.
  const cityOnly = isCityOnlyQuery(originalText, services);
  const localityOnly = isLocalityOnlyQuery(originalText, services);
  const textNamesService =
    mediaLocal.length > 0
    || media.length > 0
    || detectMediaLocal(originalText, services).length > 0;
  // City named + no media (even if AI kind=quote) → browse services in that city
  const cityBrowseFallback =
    !cityOnly
    && !localityOnly
    && !!city
    && media.length === 0
    && detectMediaLocal(originalText, services).length === 0;
  const lockedMedForCity =
    preservePrior
      ? (baseSessionFields.medium || baseSessionFields.browseToken)
      : null;
  if (
    (intent?.kind === 'city_browse' || cityOnly || localityOnly || cityBrowseFallback)
    && !lockedMedForCity
    && !textNamesService
  ) {
    if (localityOnly) {
      return startPlaceTypeBrowse(
        localityOnly,
        false,
        {
          originalText,
          qty,
          durationText,
          pendingMedia: [],
          collectedRows: [],
          collectedServiceIds: [],
          resolvedLocation: resolvedLocation || undefined,
        },
        services,
        shortReply,
      );
    }
    const browseCity = cityOnly || city;
    if (browseCity) {
      // Known metros (Madurai/Chennai…) → city filter; locality-as-city (Hosur/Padur) → area filter
      const isKnownMetro = REAL_CITY_KEYS.includes(browseCity.toLowerCase());
      return startPlaceTypeBrowse(
        browseCity,
        isKnownMetro,
        {
          originalText,
          city: isKnownMetro ? browseCity : undefined,
          qty,
          durationText,
          pendingMedia: [],
          collectedRows: [],
          collectedServiceIds: [],
          resolvedLocation: resolvedLocation || undefined,
        },
        services,
        shortReply,
      );
    }
  }

  // Library-resolved town (avinasi / services in avinasi) with no service → list covering services
  if (
    resolvedLocation
    && !lockedMedForCity
    && !textNamesService
    && media.length === 0
    && !cityOnly
    && !localityOnly
  ) {
    const placeLabel =
      extractGeocodePlaceHint(originalText, services)
      || resolvedLocation.town
      || resolvedLocation.district
      || null;
    if (placeLabel && !REAL_CITY_KEYS.includes(placeLabel.toLowerCase())) {
      return startPlaceTypeBrowse(
        placeLabel,
        false,
        {
          originalText,
          qty,
          durationText,
          pendingMedia: [],
          collectedRows: [],
          collectedServiceIds: [],
          resolvedLocation,
        },
        services,
        shortReply,
      );
    }
  }

  // Mid-funnel city/area/direction refine with service already locked → continue funnel
  if (lockedMedForCity && (cityOnly || localityOnly || city || localityHint || directionFromText)) {
    const multiCitiesRefine = detectCitiesInText(originalText, services);
    // "bus semi in madurai and chennai" must NOT lock the first city and dump a
    // city-wide browse — skip dead cities / ask among usable ones.
    if (multiCitiesRefine.length >= 2 && !localityOnly && !localityHint) {
      const refineToken =
        (media[0] && canonicalizeServiceName(media[0]))
        || lockedMedForCity;
      return startBatchWithCityCandidates(
        [{
          raw: originalText,
          token: refineToken,
          qty,
          city: null,
        }],
        multiCitiesRefine,
        {
          ...baseSessionFields,
          medium: isExactCatalogMedium(refineToken, services)
            ? canonicalizeServiceName(refineToken)
            : baseSessionFields.medium,
          browseToken: canonicalizeServiceName(
            isExactCatalogMedium(refineToken, services)
              ? refineToken
              : (baseSessionFields.browseToken || lockedMedForCity),
          ),
          city: undefined,
          area: undefined,
          placeHint: undefined,
          directionHint: undefined,
          originalText,
          qty,
          durationText,
          pendingMedia: [],
        },
        services,
        shortReply,
      );
    }

    const lockedKey = canonicalizeServiceName(lockedMedForCity);
    const exactLocked = isExactCatalogMedium(lockedKey, services);
    // User typed a more specific medium than the locked family ("bus" → "bus semi")
    // with a city → start that exact medium; do not stay on family Shelter chips.
    const textMediaKey = media[0] ? canonicalizeServiceName(media[0]) : '';
    const upgradeToExact =
      !!textMediaKey
      && textMediaKey !== lockedKey
      && isExactCatalogMedium(textMediaKey, services)
      && (
        isSameMediumFamily(lockedKey, textMediaKey)
        || isSameMediumFamily(textMediaKey, lockedKey)
        || textMediaKey.startsWith(`${lockedKey} `)
      );
    if (upgradeToExact) {
      return startMediumFlow(
        textMediaKey,
        {
          ...baseSessionFields,
          medium: textMediaKey,
          browseToken: textMediaKey,
          city: cityOnly || city || baseSessionFields.city || undefined,
          area: localityOnly || localityHint || undefined,
          placeHint: localityOnly || localityHint || undefined,
          directionHint: directionFromText || undefined,
          originalText,
          // Exact medium upgrade still names a service → this message qty only
          qty,
          qtyByServiceId: undefined,
          durationText: durationText ?? baseSessionFields.durationText,
          candidateServiceIds: undefined,
          needsContinueConfirm: false,
          pendingMedia: [],
        },
        services,
        shortReply,
      );
    }

    // Family browseToken (auto / bus) must stay browse-only — never promote to medium
    // or a sole city row (e.g. Auto Semi Bangalore) auto-quotes past the type ask.
    return advanceFunnel(
      {
        ...baseSessionFields,
        medium: exactLocked
          ? (baseSessionFields.medium || lockedKey)
          : (baseSessionFields.medium && isExactCatalogMedium(baseSessionFields.medium, services)
            ? baseSessionFields.medium
            : undefined),
        browseToken:
          baseSessionFields.browseToken || lockedKey,
        city: cityOnly || city || baseSessionFields.city || undefined,
        area:
          localityOnly
          || localityHint
          || (cityOnly || (city && !baseSessionFields.city)
            ? undefined
            : baseSessionFields.area)
          || undefined,
        placeHint:
          localityOnly
          || localityHint
          || (cityOnly || (city && !baseSessionFields.city)
            ? undefined
            : baseSessionFields.placeHint || baseSessionFields.area)
          || undefined,
        directionHint: (cityOnly || localityOnly)
          ? undefined
          : (baseSessionFields.directionHint || directionFromText || undefined),
      },
      services,
      shortReply,
      localityOnly || cityOnly
        ? { allowAutoFinalize: false }
        : undefined,
    );
  }

  const stripped = stripQtyCityDuration(originalText, city);
  let words = extractQueryWords(stripped).filter((w) => !STOP_WORDS.has(w));
  if (intent?.areaHint) {
    const aWords = extractQueryWords(String(intent.areaHint));
    if (aWords.length) words = [...new Set([...words, ...aWords])];
  }

  if (words.length === 0 && !city && media.length === 0) {
    return {
      step: 'small_talk',
      botText: preferEngineCopy(shortReply, copyWhichService()),
      options: [],
      session: { originalText, qty: null },
    };
  }

  const sessionBase: ProgressiveSession = preservePrior
    ? {
      ...baseSessionFields,
      medium: media[0]
        ? canonicalizeServiceName(media[0])
        : baseSessionFields.medium,
      browseToken: media[0]
        ? canonicalizeServiceName(media[0])
        : baseSessionFields.browseToken,
      city: city || baseSessionFields.city,
      area: localityHint || baseSessionFields.area,
      placeHint: localityHint || baseSessionFields.placeHint,
      mediumType: typeFromText
        ? canonicalizeServiceName(typeFromText)
        : baseSessionFields.mediumType,
      typesResolved: typeFromText
        ? true
        : baseSessionFields.typesResolved,
      // Service named in text → refresh qty; city/area-only uses base (keeps prior)
      qty: media[0] ? qty : (qty ?? baseSessionFields.qty),
      qtyByServiceId: media[0] ? undefined : baseSessionFields.qtyByServiceId,
      durationText: durationText ?? baseSessionFields.durationText,
      pendingMedia: media.length > 1 ? media.slice(1) : [],
    }
    : {
      originalText,
      medium: media[0] ? canonicalizeServiceName(media[0]) : undefined,
      browseToken: media[0] ? canonicalizeServiceName(media[0]) : undefined,
      city: city || undefined,
      area: localityHint || undefined,
      placeHint: localityHint || undefined,
      directionHint: directionFromText || undefined,
      mediumType: typeFromText
        ? canonicalizeServiceName(typeFromText)
        : undefined,
      typesResolved: typeFromText ? true : undefined,
      qty,
      durationText,
      pendingMedia: media.length > 1 ? media.slice(1) : media.length === 1 ? [] : [],
      collectedRows: [],
      collectedServiceIds: [],
      resolvedLocation: resolvedLocation || baseSessionFields.resolvedLocation || undefined,
    };

  if (!services.length) {
    return {
      step: 'no_match',
      botText: compactFunnelReply('No rate cards loaded yet.', 'Please upload proposals first.'),
      options: [],
      session: sessionBase,
    };
  }

  // Multi-service list ("50 bus and 10 shelter and …") → one multi-select chip list
  const segments = parseServiceSegments(originalText, services);
  if (segments.length >= 2) {
    return startBatchMultiSelect(segments, sessionBase, services, null);
  }

  // AI returned multiple media without "and"-parsed segments → same batch UI
  if (media.length >= 2) {
    const fromMedia: BatchSegment[] = media.map((m) => ({
      raw: m,
      token: canonicalizeServiceName(m),
      qty,
      city,
    }));
    return startBatchMultiSelect(fromMedia, sessionBase, services, null);
  }

  // Single media → resolve locality in same text (apartment in adyar) inside startMediumFlow
  if (media.length === 1) {
    const first = media[0];
    const priorMed = canonicalizeServiceName(
      baseSessionFields.medium || baseSessionFields.browseToken || '',
    );
    const newMed = canonicalizeServiceName(first);
    const sameServiceEcho =
      preservePrior
      && !!priorMed
      && !!newMed
      && (
        priorMed === newMed
        || isSameMediumFamily(priorMed, newMed)
        || isSameMediumFamily(newMed, priorMed)
      );
    // Bare same-service echo (only the service word): continue funnel with prior locks.
    // Do NOT restart via startMediumFlow (that cleared candidates and skipped city).
    const bareEcho =
      sameServiceEcho
      && !city
      && !localityHint
      && !directionFromText
      && !typeFromText;
    if (bareEcho) {
      logFunnelDebug('sameServiceEchoContinue', {
        originalText,
        priorMed,
        mediumType: baseSessionFields.mediumType || null,
        city: baseSessionFields.city || null,
        area: baseSessionFields.area || baseSessionFields.placeHint || null,
      });
      return advanceFunnel(
        {
          ...baseSessionFields,
          medium: baseSessionFields.medium || newMed,
          browseToken: baseSessionFields.browseToken || baseSessionFields.medium || newMed,
          originalText,
          // Service retyped: this message's qty only (null → DB min). Never keep leftover 5.
          qty,
          qtyByServiceId: undefined,
          durationText: durationText ?? baseSessionFields.durationText,
          // Keep type/city/area; clear site lock so we re-show previous step (not auto-quote)
          directionHint: undefined,
          candidateServiceIds: undefined,
          needsContinueConfirm: false,
          pendingRows: undefined,
        },
        services,
        shortReply,
        // Never auto-quote on bare service echo — re-ask missing / confirm site
        { allowAutoFinalize: false },
      );
    }

    const locInText = detectLocalityInText(originalText, services);
    // If detectCityInText mis-tagged a locality, clear it (metros-only now, belt-and-suspenders)
    const cityForSession =
      city
      && locInText
      && canonicalizeServiceName(city) === canonicalizeServiceName(locInText)
        ? null
        : city;
    // Locality-only message that is NOT also a catalog medium → place type browse
    const mediaInText = detectMediaLocal(
      stripQtyCityDuration(originalText, cityForSession),
      services,
    );
    if (locInText && mediaInText.length === 0) {
      return startPlaceTypeBrowse(locInText, false, {
        ...sessionBase,
        city: undefined,
      }, services, shortReply);
    }

    // Service found, but named place/city/site is not in catalogue
    // (Guindy, Singapore, ghandipuram, Gemini Fly Over, …).
    // Say so, then offer where we currently provide this service — never silent quote.
    const unresolvedPlace = extractUnresolvedSitePhrase(
      originalText,
      services,
      media,
      intent?.directionHint,
    );
    const prep = placeUnavailablePrep(originalText);

    if (unresolvedPlace && !locInText && !cityForSession) {
      logFunnelDebug('placeUnavailableOffer', {
        unresolvedPlace,
        media: first,
        prep,
        hasResolved: !!sessionBase.resolvedLocation,
        resolvedState: sessionBase.resolvedLocation?.state || null,
      });
      return buildPlaceOfferTurn(
        first,
        unresolvedPlace,
        {
          ...sessionBase,
          pendingMedia: [],
          qty,
          durationText,
          originalText,
          resolvedLocation:
            sessionBase.resolvedLocation
            || resolvedLocation
            || intent?.resolvedLocation
            || null,
        },
        services,
        prep,
      );
    }

    // Known metro locked but leftover site still unresolved (rare) — note + continue
    const placeMissNote =
      unresolvedPlace && !locInText
        ? copyPlaceUnavailableContinue(first, unresolvedPlace, prep, sessionBase)
        : null;

    // Single service + multiple metros in one message
    // ("bus semi in madurai and chennai") → skip cities with no inventory; continue usable ones.
    // parseServiceSegments returns [] when only one service is named, so handle here.
    const multiCities = detectCitiesInText(originalText, services);
    if (multiCities.length >= 2 && !locInText) {
      logFunnelDebug('singleServiceMultiCity', {
        media: first,
        cities: multiCities,
      });
      return startBatchWithCityCandidates(
        [{
          raw: originalText,
          token: first,
          qty,
          city: null,
        }],
        multiCities,
        {
          ...sessionBase,
          medium: canonicalizeServiceName(first),
          browseToken: canonicalizeServiceName(first),
          city: undefined,
          area: undefined,
          placeHint: undefined,
          directionHint: undefined,
          originalText,
          qty,
          durationText,
          pendingMedia: [],
        },
        services,
        shortReply,
      );
    }

    // Service named in text → startMediumFlow (different service already reset in merge;
    // same-service with extra entities overlays city/area/type above).
    // Hoarding has several city choices. Even when the initial sentence names a
    // city, keep the normal Type → City funnel so the city chip is confirmed
    // before any site can be finalized. Do not repeat this on a later turn after
    // the user has already selected a city.
    const hoardingCityNeedsConfirmation =
      !preservePrior
      && !!cityForSession
      && /^hoardings?$/.test(canonicalizeServiceName(first));
    const mediumResult = startMediumFlow(
      first,
      {
        ...sessionBase,
        pendingMedia: sessionBase.pendingMedia || [],
        medium: canonicalizeServiceName(first),
        browseToken: canonicalizeServiceName(first),
        city: hoardingCityNeedsConfirmation
          ? undefined
          : (cityForSession || sessionBase.city || undefined),
        area: locInText || sessionBase.area,
        placeHint: locInText || sessionBase.placeHint || sessionBase.area,
        needsContinueConfirm: !!locInText && !sessionBase.city,
        workQueue: sessionBase.workQueue,
        pendingCityQueue: sessionBase.pendingCityQueue,
        unresolvedPlaceOffer: !!placeMissNote,
        batchUnavailableNote: placeMissNote || sessionBase.batchUnavailableNote,
        batchUnavailableSpoken: placeMissNote ? false : sessionBase.batchUnavailableSpoken,
      },
      services,
      shortReply,
    );

    if (
      placeMissNote
      && unresolvedPlace
      && (mediumResult.step === 'quote_ready' || mediumResult.step === 'min_qty_confirm')
    ) {
      return buildPlaceOfferTurn(
        first,
        unresolvedPlace,
        { ...sessionBase, pendingMedia: [], qty, durationText, originalText },
        services,
        prep,
      );
    }

    if (placeMissNote) {
      const noted = withBatchUnavailableNote(mediumResult.botText, {
        ...mediumResult.session,
        batchUnavailableNote: placeMissNote,
        batchUnavailableSpoken: false,
        unresolvedPlaceOffer: true,
      });
      return { ...mediumResult, botText: noted.botText, session: noted.session };
    }
    return mediumResult;
  }

  // Single word that is a locality → types at that place (not "city for Saidapet")
  if (words.length === 1) {
    const token = words[0];
    const asLocality = detectLocalityInText(token, services);
    if (asLocality) {
      return startPlaceTypeBrowse(asLocality, false, sessionBase, services, shortReply);
    }
    if (filterByBrowseToken(services, token).length > 0) {
      return startMediumFlow(
        token,
        {
          ...sessionBase,
          medium: canonicalizeServiceName(token),
          browseToken: canonicalizeServiceName(token),
          pendingMedia: [],
        },
        services,
        shortReply,
      );
    }
  }

  // If first word is a catalog family, use medium flow
  if (words.length >= 1) {
    const familyTry = detectMediaLocal(words.join(' '), services);
    if (familyTry.length >= 2) {
      return startBatchMultiSelect(
        familyTry.map((m) => ({
          raw: m,
          token: m,
          qty,
          city,
        })),
        sessionBase,
        services,
        shortReply,
      );
    }
    if (familyTry.length === 1) {
      return startMediumFlow(
        familyTry[0],
        {
          ...sessionBase,
          medium: familyTry[0],
          browseToken: familyTry[0],
          pendingMedia: [],
        },
        services,
        shortReply,
      );
    }
  }

  // Fallback: word match against catalog
  const mediumHint = words[0] || prior?.medium;
  const matched = matchServices(
    services,
    words.length ? words : mediumHint ? [mediumHint] : [],
    city,
  );

  if (matched.length === 0) {
    const guess = bestFuzzyGuess(services, stripped || originalText, city);
    if (guess && guess.score >= 0.72) {
      const label = friendlyServiceLabel(guess.svc);
      return {
        step: 'did_you_mean',
        botText: preferEngineCopy(shortReply, `Did you mean ${label}?`),
        options: [
          {
            id: 'yes',
            label: 'Yes',
            serviceId: guess.svc.service_id,
            city: extractRealCityFromDbService(guess.svc) || undefined,
            imageUrl: getChipImageUrl(guess.svc),
          },
          { id: 'no', label: 'No' },
        ],
        session: {
          ...sessionBase,
          bestGuessServiceId: guess.svc.service_id,
          bestGuessLabel: label,
          medium: getMediumKey(guess.svc),
        },
      };
    }

    // City known but no media words matched → show services in that city (never dead-end)
    if (city && detectMediaLocal(originalText, services).length === 0) {
      const isKnownMetro = REAL_CITY_KEYS.includes(city.toLowerCase());
      return startPlaceTypeBrowse(
        city,
        isKnownMetro,
        {
          ...sessionBase,
          city: isKnownMetro ? city : undefined,
          area: isKnownMetro ? sessionBase.area : city,
          placeHint: isKnownMetro ? sessionBase.placeHint : city,
        },
        services,
        preferEngineCopy(shortReply, copyPlaceServices(city)),
      );
    }

    return softClarifyNeed(
      services,
      sessionBase,
      city ? copyUnknownCity(city) : undefined,
    );
  }

  if (matched.length === 1) {
    return finalizeSelection([matched[0]], sessionBase, services);
  }

  const mediums = new Set(matched.map(getMediumKey).map(canonicalizeServiceName));
  if (!city && mediums.size === 1) {
    const medium = getMediumKey(matched[0]);
    return startMediumFlow(medium, { ...sessionBase, medium }, services, shortReply);
  }

  if (city) {
    const medium =
      (getMediumKey(matched[0]) || '').split(/\s+/)[0]
      || words[0]
      || sessionBase.medium
      || '';
    return startMediumFlow(
      medium,
      { ...sessionBase, medium },
      services,
      shortReply,
    );
  }

  return softClarifyNeed(services, sessionBase, shortReply);
}

function minQtyConfirmBotText(
  details: Array<{ service: string; requested: number; minimum: number }>,
  stillBelow = false,
): string {
  // The warning card already shows each service, requested quantity, and
  // minimum quantity. Keep the chat response area empty to avoid duplicating
  // the same warning in a separate assistant bubble.
  return '';
  /*
  const tip = 'Or tap the pencil to edit the qty yourself.';
  if (details.length === 1) {
    const d = details[0];
    if (stillBelow) {
      return (
        `That's still below the minimum for ${d.service} `
        + `(minimum ${d.minimum.toLocaleString()}, you entered ${d.requested.toLocaleString()}).\n\n`
        + `Shall we use ${d.minimum.toLocaleString()}, or edit again?`
      );
    }
    return (
      `You asked for ${d.requested.toLocaleString()} on ${d.service}, `
      + `but the minimum is ${d.minimum.toLocaleString()}.\n\n`
      + `Shall we use the minimum so I can continue? ${tip}`
    );
  }
  if (stillBelow) {
    return `Some quantities are still below minimums.\n\nShall we use the minimums, or edit again?`;
  }
  const names = details
    .slice(0, 3)
    .map((d) => d.service)
    .join(', ');
  const extra = details.length > 3 ? ` +${details.length - 3} more` : '';
  return (
    `A few lines are below minimums (${names}${extra}).\n\n`
    + `Shall we use the minimums so I can finish your quote? ${tip}`
  );
  */
}

function minQtyConfirmOptions(): ProgressiveOption[] {
  return [
    { id: 'yes_min', label: 'Yes, use minimums' },
    { id: 'quit_min', label: 'Quit' },
  ];
}

/**
 * Apply pencil-edited qtys on a min-qty card.
 * Still below min → same-card re-ask. All OK → quote_ready with edited qtys.
 */
export function resolveMinQtyEdits(
  session: ProgressiveSession,
  edits: Record<string, number>,
  currentDetails: Array<{ service: string; requested: number; minimum: number; serviceId?: string }>,
): ProgressiveTurnResult {
  const pending = [...(session.pendingRows || [])];
  const stillBelow: Array<{ service: string; requested: number; minimum: number; serviceId?: string }> = [];

  for (const d of currentDetails) {
    const key = d.serviceId || d.service;
    const edited = edits[key];
    const requested = edited != null && Number.isFinite(edited) && edited > 0
      ? Math.floor(edited)
      : d.requested;

    if (requested < d.minimum) {
      stillBelow.push({
        service: d.service,
        requested,
        minimum: d.minimum,
        serviceId: d.serviceId,
      });
      continue;
    }

    // Valid qty (≥ min) — write onto matching pending row
    const idx = pending.findIndex((r) =>
      (d.serviceId && r.serviceId === d.serviceId)
      || (!d.serviceId && r.service === d.service),
    );
    if (idx >= 0) {
      pending[idx] = { ...pending[idx], qty: requested };
    }
  }

  if (stillBelow.length > 0) {
    return {
      step: 'min_qty_confirm',
      botText: minQtyConfirmBotText(stillBelow, true),
      belowMinDetails: stillBelow,
      options: minQtyConfirmOptions(),
      session: {
        ...session,
        pendingRows: pending,
        collectedRows: pending,
      },
    };
  }

  return {
    step: 'quote_ready',
    botText: copyQuoteReady({ ...session, pendingRows: pending }, pending),
    options: [],
    session: {
      ...session,
      pendingRows: pending,
      collectedRows: pending,
      pendingMedia: [],
      segments: undefined,
    },
    quoteRows: pending,
  };
}

/** Attach selected / single auto slab keys; qty=1 for theatre package billing. */
function attachSlabKeysToRows(
  rows: ConfirmationRow[],
  services: DbService[],
  session: ProgressiveSession,
): ConfirmationRow[] {
  return rows.map((row) => {
    if (!row.serviceId) return row;
    const svc = services.find((s) => s.service_id === row.serviceId);
    if (!svc) return row;

    const fromRow = row.slabKeys?.filter(Boolean);
    const fromSession = session.slabKeysByServiceId?.[row.serviceId];
    let keys = fromRow?.length
      ? fromRow
      : fromSession?.length
        ? fromSession
        : undefined;

    if (isSlabPricingService(svc)) {
      const slabs = listRateSlabs(svc);
      if (!keys?.length && slabs.length === 1) keys = [slabs[0].key];
      if (!keys?.length) return row;
      return { ...row, qty: 1, slabKeys: keys.map((k) => k.toLowerCase()) };
    }

    // RMS qty_slabs (Bus Semi etc.) — auto only when exactly one package
    const qtySlabs = listQtySlabs((svc.metadata || {}) as Record<string, unknown>);
    if (!qtySlabs.length) return row;
    if (!keys?.length && qtySlabs.length === 1) keys = [qtySlabs[0].key];
    if (!keys?.length) return row;
    const allowed = new Set(qtySlabs.map((s) => s.key));
    const clean = keys
      .map((k) => k.trim().toLowerCase())
      .filter((k) => allowed.has(k));
    if (!clean.length) return row;
    return { ...row, slabKeys: clean };
  });
}

function rowsFromSlabKeysByServiceId(
  keysByService: Record<string, string[]>,
  services: DbService[],
  session: ProgressiveSession,
): ConfirmationRow[] {
  const rows: ConfirmationRow[] = [];
  for (const [serviceId, keys] of Object.entries(keysByService)) {
    const cleanKeys = [...new Set((keys || []).map((k) => k.trim().toLowerCase()).filter(Boolean))];
    if (!cleanKeys.length) continue;
    const svc = services.find((s) => s.service_id === serviceId);
    if (!svc || !isSlabPricingService(svc)) continue;
    const city =
      getDbCityLabel(svc)
      || session.city
      || extractCityFromDbService(svc)
      || '—';
    const cinemaName = String(
      (svc.metadata as { area_name?: string; area?: string } | undefined)?.area_name
      || (svc.metadata as { area?: string } | undefined)?.area
      || '',
    ).trim();
    const baseName =
      (svc.service_name || '').split('·')[0].trim() || friendlyServiceLabel(svc);
    const serviceName = cinemaName ? `${baseName} · ${cinemaName}` : baseName;
    rows.push({
      service: serviceName,
      qty: 1,
      city,
      serviceId: svc.service_id,
      slabKeys: cleanKeys,
    });
  }
  return rows;
}

function mergeRowsWithSlabPicks(
  baseRows: ConfirmationRow[],
  keysByService: Record<string, string[]>,
  services: DbService[],
  session: ProgressiveSession,
): ConfirmationRow[] {
  const nextSession: ProgressiveSession = {
    ...session,
    slabKeysByServiceId: keysByService,
  };
  const attached = attachSlabKeysToRows(baseRows, services, nextSession);
  const fromPicks = rowsFromSlabKeysByServiceId(keysByService, services, nextSession);
  if (!fromPicks.length) return attached;

  const byId = new Map<string, ConfirmationRow>();
  for (const row of attached) {
    if (row.serviceId) byId.set(row.serviceId, row);
  }
  for (const row of fromPicks) {
    if (!row.serviceId) continue;
    const prev = byId.get(row.serviceId);
    byId.set(row.serviceId, {
      ...(prev || row),
      ...row,
      qty: 1,
      slabKeys: row.slabKeys,
    });
  }
  const pickedIds = new Set(Object.keys(keysByService).filter((id) => keysByService[id]?.length));
  const ordered = fromPicks.map((r) => byId.get(r.serviceId!)!).filter(Boolean);
  const extras = [...byId.values()].filter(
    (r) => !r.serviceId || !pickedIds.has(r.serviceId),
  ).filter((r) => {
    if (!r.serviceId) return true;
    const svc = services.find((s) => s.service_id === r.serviceId);
    if (svc && isSlabPricingService(svc) && !r.slabKeys?.length && pickedIds.size > 0) {
      return false;
    }
    return true;
  });
  return [...ordered, ...extras.filter((e) => !ordered.some((o) => o.serviceId === e.serviceId))];
}

function buildQtySlabAskResult(
  rows: ConfirmationRow[],
  services: DbService[],
  session: ProgressiveSession,
  collectedServiceIds: string[],
): ProgressiveTurnResult | null {
  const attached = attachSlabKeysToRows(rows, services, session);
  const needing: Array<{ svc: DbService; row: ConfirmationRow }> = [];
  for (const row of attached) {
    if (!row.serviceId || row.slabKeys?.length) continue;
    const svc = services.find((s) => s.service_id === row.serviceId);
    if (!svc || isSlabPricingService(svc)) continue;
    if (!hasMultipleQtySlabs((svc.metadata || {}) as Record<string, unknown>)) continue;
    needing.push({ svc, row });
  }
  if (!needing.length) return null;

  // Ask one service at a time (same as type/city funnel)
  const { svc } = needing[0];
  const options: ProgressiveOption[] = listQtySlabs(
    (svc.metadata || {}) as Record<string, unknown>,
  ).map((slab) => ({
    id: `slab:${svc.service_id}|${slab.key}`,
    label: formatQtySlabChipLabel(slab.key, slab.slab),
    serviceId: svc.service_id,
  }));
  if (options.length < 2) return null;

  const name =
    (svc.service_name || '').split('·')[0].trim()
    || friendlyServiceLabel(svc);

  return {
    step: 'pick_slab',
    botText: compactFunnelReply(
      `Rate packages available for ${name}.`,
      'Which package(s) do you need?',
    ),
    options,
    allowMulti: true,
    session: {
      ...session,
      pendingRows: attached,
      collectedRows: attached,
      collectedServiceIds,
      candidateServiceIds: needing.map((n) => n.svc.service_id),
    },
  };
}

function buildSlabAskResult(
  rows: ConfirmationRow[],
  services: DbService[],
  session: ProgressiveSession,
  collectedServiceIds: string[],
): ProgressiveTurnResult | null {
  const attached = attachSlabKeysToRows(rows, services, session);
  const needing: DbService[] = [];
  for (const row of attached) {
    if (!row.serviceId || row.slabKeys?.length) continue;
    const svc = services.find((s) => s.service_id === row.serviceId);
    if (!svc || !isSlabPricingService(svc)) continue;
    if (listRateSlabs(svc).length < 2) continue;
    needing.push(svc);
  }
  if (!needing.length) return null;

  const options: ProgressiveOption[] = [];

  // 2+ cinemas → one shared package list (apply to ALL). Avoids 17×N chip grid
  // that left only the cinemas the user happened to tap.
  if (needing.length > 1) {
    const byKey = new Map<string, { slab: ReturnType<typeof listRateSlabs>[0]; count: number }>();
    for (const svc of needing) {
      for (const slab of listRateSlabs(svc)) {
        const prev = byKey.get(slab.key);
        if (prev) {
          prev.count += 1;
          continue;
        }
        byKey.set(slab.key, { slab, count: 1 });
      }
    }
    const sorted = [...byKey.entries()].sort((a, b) => {
      const na = Number(a[0].replace(/\D/g, '')) || 0;
      const nb = Number(b[0].replace(/\D/g, '')) || 0;
      return na - nb;
    });
    for (const [key, { slab, count }] of sorted) {
      const label = formatSlabPackageChipLabel(slab, false);
      options.push({
        id: `slab_pkg:${key}`,
        label: count < needing.length ? `${label} (${count} cinemas)` : label,
      });
    }
  } else {
    const svc = needing[0];
    for (const slab of listRateSlabs(svc)) {
      options.push({
        id: `slab:${svc.service_id}|${slab.key}`,
        label: formatSlabChipLabel(slab),
        serviceId: svc.service_id,
      });
    }
  }
  if (!options.length) return null;

  const place =
    String(
      (needing[0].metadata as { area_name?: string } | undefined)?.area_name || '',
    ).trim() || 'this location';

  return {
    step: 'pick_slab',
    botText: compactFunnelReply(
      needing.length === 1
        ? `Rate options available for ${place}.`
        : `Rate packages for ${needing.length} cinemas.`,
      'Which rates do you need?',
    ),
    options,
    allowMulti: true,
    session: {
      ...session,
      pendingRows: attached,
      collectedRows: attached,
      collectedServiceIds,
      candidateServiceIds: needing.map((s) => s.service_id),
    },
  };
}

function finalizeQuoteReady(
  rows: ConfirmationRow[],
  session: ProgressiveSession,
  services: DbService[] | undefined,
  collectedServiceIds: string[],
): ProgressiveTurnResult {
  let finalRows = rows;
  if (services?.length) {
    const askTheatre = buildSlabAskResult(rows, services, session, collectedServiceIds);
    if (askTheatre) return askTheatre;
    const askQty = buildQtySlabAskResult(rows, services, session, collectedServiceIds);
    if (askQty) return askQty;
    finalRows = attachSlabKeysToRows(rows, services, session);
  }
  const raw = {
    step: 'quote_ready' as const,
    botText: copyQuoteReady(
      { ...session, pendingRows: finalRows, collectedRows: finalRows },
      finalRows,
    ),
    options: [] as ProgressiveOption[],
    session: {
      ...session,
      pendingRows: finalRows,
      collectedRows: finalRows,
      collectedServiceIds,
      pendingMedia: [],
      segments: undefined,
    },
    quoteRows: finalRows,
  };
  const noted = withBatchUnavailableNote(raw.botText, raw.session);
  return { ...raw, botText: noted.botText, session: noted.session };
}

function finalizeSelection(
  selected: DbService[],
  session: ProgressiveSession,
  services?: DbService[],
): ProgressiveTurnResult {
  const quotable = selected.filter((s) => hasQuotablePricing(s));
  const unpriced = selected.filter((s) => !hasQuotablePricing(s));
  const unpricedLabels = unpriced.map((s) => {
    const medium = getMediumKey(s) || s.service_name || 'service';
    const city = funnelCityFromDb(s) || session.city || '—';
    return `${medium} (${city})`;
  });
  if (unpricedLabels.length && services && !quotable.length) {
    return continueAfterNoPricing(session, services, unpricedLabels);
  }
  const useSelected = quotable.length ? quotable : selected;
  const { rows, belowMin } = buildRowsForServices(
    useSelected,
    session.qty,
    session.durationText,
    session.originalText,
    session.qtyByServiceId,
    session.city,
  );

  const collectedRows = [...(session.collectedRows || []), ...rows];
  const collectedServiceIds = [
    ...(session.collectedServiceIds || []),
    ...useSelected.map((s) => s.service_id),
  ];

  // Place-locked (OMR / locality): one site Confirm → quote.
  // Same-medium type leftovers on workQueue (Frontlit → Nonlit): never "Next up: Hoarding".
  // Same-medium DIFFERENT cities on workQueue must continue (multi-city Confirm).
  const isMultiServiceBatch = !!(session.segments && session.segments.length >= 2);
  const currentMedEarly = canonicalizeServiceName(
    session.medium
    || (selected[0] ? getMediumKey(selected[0]) : '')
    || '',
  );
  const multiCityQueue = workQueueHasOtherCities(session);
  const queuedMustContinue = workQueueMustContinue(session);
  const placeLockedQuote =
    !!(session.placeHint || session.area)
    && !isMultiServiceBatch
    && !multiCityQueue
    && !queuedMustContinue;
  const sameMediumTypeQueue =
    !isMultiServiceBatch
    && !!(session.workQueue?.length)
    && !!currentMedEarly
    && session.workQueue.every(
      (w) => canonicalizeServiceName(w.medium) === currentMedEarly,
    )
    && !multiCityQueue
    && !queuedMustContinue;

  // Sequential multi-city / true multi-service queue — continue before quote
  if (services && !placeLockedQuote && !sameMediumTypeQueue) {
    const pending = continuePendingWork(
      { ...session, pendingRows: undefined },
      collectedRows,
      collectedServiceIds,
      services,
    );
    if (pending) {
      if (unpricedLabels.length) {
        return {
          ...pending,
          botText: joinNoteAndAsk(
            copyNoCurrentPricing(unpricedLabels),
            pending.botText,
          ),
        };
      }
      return pending;
    }
  }

  // Batch multi-select already finished — never sequential "Next — pick"
  const isBatch = isMultiServiceBatch;

  const currentMed = currentMedEarly;
  const restMedia = isBatch
    ? []
    : (session.pendingMedia || []).filter(
        (m) => canonicalizeServiceName(m) !== currentMed,
      );

  // More media types left (legacy single-path multi only)
  if (restMedia.length > 0 && services) {
    return startMediumFlow(
      restMedia[0],
      {
        ...session,
        pendingMedia: restMedia.slice(1),
        collectedRows,
        collectedServiceIds,
        medium: canonicalizeServiceName(restMedia[0]),
        browseToken: canonicalizeServiceName(restMedia[0]),
        area: undefined,
        candidateServiceIds: undefined,
        pendingRows: undefined,
      },
      services,
      compactFunnelReply(
        `Now choosing ${titleCase(restMedia[0])}${session.city ? ` in ${session.city}` : ''}.`,
      ),
    );
  }

  // Ask min-qty when user typed qty and any collected row is below DB minimum
  const anyExplicitQty =
    session.qty != null
    || Object.keys(session.qtyByServiceId || {}).length > 0;
  if (anyExplicitQty && restMedia.length === 0 && services) {
    const mergedRows = [...(session.collectedRows || []), ...rows];
    // Dedupe by serviceId keeping last
    const byId = new Map<string, ConfirmationRow>();
    for (const r of mergedRows) {
      if (r.serviceId) byId.set(r.serviceId, r);
      else byId.set(`${r.service}|${r.city}|${r.qty}`, r);
    }
    const allRows = [...byId.values()];
    const belowAll: Array<{ service: string; requested: number; minimum: number; serviceId?: string }> = [];
    const fixedRows = allRows.map((r) => {
      if (!r.serviceId) return r;
      const svc = services.find((s) => s.service_id === r.serviceId);
      if (!svc) return r;
      const minQty = getMinQuantityFromDbService(svc);
      const requested = typeof r.qty === 'number' ? r.qty : parseInt(String(r.qty), 10) || 0;
      const hasExplicit =
        session.qtyByServiceId?.[r.serviceId] != null
        || session.qty != null;
      if (hasExplicit && minQty && minQty > 1 && requested < minQty) {
        belowAll.push({
          service: (svc.service_name || '').split('·')[0].trim() || friendlyServiceLabel(svc),
          requested,
          minimum: minQty,
          serviceId: r.serviceId,
        });
        return { ...r, qty: minQty };
      }
      return r;
    });

    if (belowAll.length > 0) {
      const raw = {
        step: 'min_qty_confirm' as const,
        botText: minQtyConfirmBotText(belowAll),
        belowMinDetails: belowAll.map((b) => ({
          service: b.service,
          requested: b.requested,
          minimum: b.minimum,
          serviceId: b.serviceId,
        })),
        options: minQtyConfirmOptions(),
        session: {
          ...session,
          pendingRows: fixedRows,
          collectedRows: fixedRows,
          collectedServiceIds,
          candidateServiceIds: selected.map((s) => s.service_id),
        },
      };
      const noted = withBatchUnavailableNote(raw.botText, raw.session);
      return { ...raw, botText: noted.botText, session: noted.session };
    }

    return finalizeQuoteReady(allRows, session, services, collectedServiceIds);
  }

  if (anyExplicitQty && belowMin.length > 0 && restMedia.length === 0) {
    const fixedBatch = rows.map((r) => {
      const hit = belowMin.find((b) => b.svc.service_id === r.serviceId);
      return hit ? { ...r, qty: hit.minimum } : r;
    });
    const pendingRows = [
      ...(session.collectedRows || []),
      ...fixedBatch,
    ];
    const svcName = (svc: DbService) =>
      ((svc.service_name || '').split('·')[0] || friendlyServiceLabel(svc)).trim();
    return {
      step: 'min_qty_confirm',
      botText: minQtyConfirmBotText(
        belowMin.map((b) => ({
          service: svcName(b.svc),
          requested: b.requested,
          minimum: b.minimum,
        })),
      ),
      belowMinDetails: belowMin.map((b) => ({
        service: svcName(b.svc),
        requested: b.requested,
        minimum: b.minimum,
        serviceId: b.svc.service_id,
      })),
      options: minQtyConfirmOptions(),
      session: {
        ...session,
        pendingRows,
        collectedRows: pendingRows,
        collectedServiceIds,
        candidateServiceIds: selected.map((s) => s.service_id),
      },
    };
  }

  return finalizeQuoteReady(collectedRows, session, services, collectedServiceIds);
}

/**
 * Continue after chip / Yes-No selection.
 */
export function continueProgressiveAction(
  actionId: string,
  session: ProgressiveSession,
  services: DbService[],
  selectedIds?: string[],
): ProgressiveTurnResult {
  logFunnelReq('action', {
    action: actionId,
    selected: selectedIds,
    session,
  });
  const safeServices = (services || []).filter(
    (s): s is DbService => !!s && !!(s.service_id || s.service_name),
  );
  const inner = USE_NEW_CHAT_ENGINE
    ? continueChatActionSync(actionId, session, safeServices, selectedIds)
    : continueProgressiveActionInner(actionId, session, safeServices, selectedIds);
  const result = stampResultOpener(inner);
  logFunnelRes(result);
  return result;
}

function continueProgressiveActionInner(
  actionId: string,
  session: ProgressiveSession,
  services: DbService[],
  selectedIds?: string[],
): ProgressiveTurnResult {
  // Did you mean
  if (actionId === 'yes' && session.bestGuessKind === 'place' && session.bestGuessLabel) {
    const place = session.bestGuessLabel;
    // Batch list was stashed with a trailing place hint
    if (session.segments && session.segments.length >= 2) {
      return startBatchMultiSelect(
        session.segments,
        {
          ...session,
          placeHint: place,
          area: place,
          bestGuessKind: undefined,
          bestGuessLabel: undefined,
          pendingMedia: [],
        },
        services,
      );
    }
    return startPlaceTypeBrowse(
      place,
      false,
      {
        ...session,
        placeHint: place,
        area: place,
        bestGuessKind: undefined,
        bestGuessLabel: undefined,
      },
      services,
    );
  }
  if (actionId === 'yes' && session.bestGuessKind === 'service' && (session.bestGuessLabel || session.medium)) {
    const medium = session.bestGuessLabel || session.medium || '';
    return advanceFunnel(
      {
        ...session,
        medium: canonicalizeServiceName(medium),
        browseToken: canonicalizeServiceName(medium),
        bestGuessKind: undefined,
        bestGuessLabel: undefined,
        bestGuessServiceId: undefined,
        // Full catalog for this service — never skip city when DB has many
        candidateServiceIds: undefined,
        city: undefined,
        area: session.placeHint || undefined,
        mediumType: undefined,
      },
      services,
    );
  }
  if (actionId === 'yes' && session.bestGuessServiceId) {
    const svc = services.find((s) => s.service_id === session.bestGuessServiceId);
    if (svc) {
      return advanceFunnel(
        {
          ...session,
          medium: getMediumKey(svc),
          browseToken: getMediumKey(svc),
          bestGuessServiceId: undefined,
          candidateServiceIds: undefined,
          city: undefined,
          area: session.placeHint || undefined,
          mediumType: undefined,
        },
        services,
      );
    }
  }
  if (actionId === 'no') {
    return softClarifyNeed(services, {
      ...session,
      bestGuessKind: undefined,
      bestGuessLabel: undefined,
      bestGuessServiceId: undefined,
    });
  }

  if (actionId === 'show_others') {
    return softClarifyNeed(
      services,
      session,
      'Which service do you need?',
    );
  }

  if (actionId === 'try_again') {
    return softClarifyNeed(services, session, copyWhichService());
  }

  if (actionId === 'yes_min' && session.pendingRows?.length) {
    return finalizeQuoteReady(
      session.pendingRows,
      session,
      services,
      session.collectedServiceIds
        || session.pendingRows.map((r) => r.serviceId).filter((id): id is string => !!id),
    );
  }

  // Theatre / multi-rate slab package Confirm
  // slab:serviceId|slab_N (single cinema) OR slab_pkg:slab_N (apply to all pending)
  if (
    actionId.startsWith('slab:')
    || actionId.startsWith('slab_pkg:')
    || (selectedIds?.length
      && selectedIds.every((id) => id.startsWith('slab:') || id.startsWith('slab_pkg:')))
  ) {
    const ids = (selectedIds?.length ? selectedIds : [actionId]).filter(
      (id) => id.startsWith('slab:') || id.startsWith('slab_pkg:'),
    );
    const keysByService: Record<string, string[]> = {
      ...(session.slabKeysByServiceId || {}),
    };
    const globalKeys: string[] = [];
    for (const id of ids) {
      if (id.startsWith('slab_pkg:')) {
        const slabKey = id.slice('slab_pkg:'.length).trim().toLowerCase();
        if (slabKey && !globalKeys.includes(slabKey)) globalKeys.push(slabKey);
        continue;
      }
      const rest = id.slice(5);
      const pipe = rest.lastIndexOf('|');
      if (pipe < 0) continue;
      const serviceId = rest.slice(0, pipe).trim();
      const slabKey = rest.slice(pipe + 1).trim().toLowerCase();
      if (!serviceId || !slabKey) continue;
      const list = keysByService[serviceId] || [];
      if (!list.includes(slabKey)) list.push(slabKey);
      keysByService[serviceId] = list;
    }
    // Apply shared packages to every pending / candidate slab cinema that has them
    if (globalKeys.length) {
      const targetIds = new Set<string>([
        ...(session.candidateServiceIds || []),
        ...(session.pendingRows || [])
          .map((r) => r.serviceId)
          .filter((id): id is string => !!id),
        ...(session.collectedRows || [])
          .map((r) => r.serviceId)
          .filter((id): id is string => !!id),
      ]);
      for (const serviceId of targetIds) {
        const svc = services.find((s) => s.service_id === serviceId);
        if (!svc || !isSlabPricingService(svc)) continue;
        const available = new Set(listRateSlabs(svc).map((s) => s.key));
        const apply = globalKeys.filter((k) => available.has(k));
        if (!apply.length) continue;
        const list = keysByService[serviceId] || [];
        for (const k of apply) {
          if (!list.includes(k)) list.push(k);
        }
        keysByService[serviceId] = list;
      }
    }
    if (!Object.values(keysByService).some((ks) => ks.length > 0)) {
      const pending = session.pendingRows || session.collectedRows || [];
      const reask =
        buildSlabAskResult(pending, services, session, session.collectedServiceIds || [])
        || buildQtySlabAskResult(pending, services, session, session.collectedServiceIds || []);
      if (reask) {
        return {
          ...reask,
          botText: compactFunnelReply(
            'Please select at least one rate package.',
            'Which rates do you need?',
          ),
        };
      }
    }
    // Also apply shared / per-service picks onto qty_slabs catalog rows
    if (globalKeys.length) {
      const targetIds = new Set<string>([
        ...(session.candidateServiceIds || []),
        ...(session.pendingRows || [])
          .map((r) => r.serviceId)
          .filter((id): id is string => !!id),
        ...(session.collectedRows || [])
          .map((r) => r.serviceId)
          .filter((id): id is string => !!id),
      ]);
      for (const serviceId of targetIds) {
        const svc = services.find((s) => s.service_id === serviceId);
        if (!svc || isSlabPricingService(svc)) continue;
        const available = new Set(
          listQtySlabs((svc.metadata || {}) as Record<string, unknown>).map((s) => s.key),
        );
        const apply = globalKeys.filter((k) => available.has(k));
        if (!apply.length) continue;
        const list = keysByService[serviceId] || [];
        for (const k of apply) {
          if (!list.includes(k)) list.push(k);
        }
        keysByService[serviceId] = list;
      }
    }
    const nextSession: ProgressiveSession = {
      ...session,
      slabKeysByServiceId: keysByService,
    };
    const baseRows = session.pendingRows?.length
      ? session.pendingRows
      : (session.collectedRows || []);
    // Attach keys onto pending rows (theatre merge + qty_slabs attach)
    const withKeys = baseRows.map((row) => {
      if (!row.serviceId) return row;
      const picked = keysByService[row.serviceId];
      if (!picked?.length) return row;
      const svc = services.find((s) => s.service_id === row.serviceId);
      if (svc && isSlabPricingService(svc)) {
        return { ...row, qty: 1, slabKeys: [...picked] };
      }
      return { ...row, slabKeys: [...picked] };
    });
    const rows = mergeRowsWithSlabPicks(withKeys, keysByService, services, nextSession);
    const collectedIds =
      session.collectedServiceIds
      || rows.map((r) => r.serviceId).filter((id): id is string => !!id);
    const askTheatre = buildSlabAskResult(rows, services, nextSession, collectedIds);
    if (askTheatre) return askTheatre;
    const askQty = buildQtySlabAskResult(rows, services, nextSession, collectedIds);
    if (askQty) return askQty;
    return finalizeQuoteReady(rows, nextSession, services, collectedIds);
  }

  if (actionId === 'quit_min' || actionId === 'no_min' || actionId === 'quit_flow') {
    // Quit cancels the quote path — clean chat, no "adjust qty" loop.
    const cleanSession: ProgressiveSession = {
      originalText: '',
      qty: null,
    };
    return {
      step: 'no_match',
      botText: compactFunnelReply(
        'Okay — cancelled.',
        'Type a service or pick one below whenever you are ready.',
      ),
      options: [],
      session: stampReplyMeta(cleanSession, ''),
    };
  }

  // Sole-location Continue (req 2) — same as yes_generate city confirm
  if (actionId === 'continue_single_location' || actionId === 'yes_generate') {
    const cityPool = sessPoolForSoleContinue(session, services);
    const city = session.city || session.bestGuessLabel || '';
    const locked = city
      ? lockOneCity(
        { ...session, needsContinueConfirm: false },
        cityPool.length ? cityPool : filterPoolBySession(services, session),
        city,
      )
      : { ...session, needsContinueConfirm: false };
    return advanceFunnel(locked, services);
  }

  if (actionId === 'no_generate') {
    return softClarifyNeed(
      services,
      { ...session, city: undefined, needsContinueConfirm: false },
      'Which city or service do you need?',
    );
  }

  // Batch multi-city ask ("madurai and chennai") — city Confirm starts city-locked batch
  if (
    session.segments
    && session.segments.length >= 2
    && !session.medium
    && !session.browseToken
    && !session.workQueue?.length
    && (
      actionId.startsWith('city:')
      || (selectedIds?.length && selectedIds.every((id) => id.startsWith('city:')))
    )
  ) {
    const cities = (selectedIds?.length ? selectedIds : [actionId])
      .filter((id) => id.startsWith('city:'))
      .map((id) => titleCase(id.slice(5)));
    if (cities.length) {
      for (const city of cities) {
        const probe = startBatchWithCityLock(
          session.segments,
          city,
          { ...session, city },
          services,
        );
        if (probe.step !== 'no_match') {
          return probe;
        }
      }
      return startBatchWithCityLock(
        session.segments,
        cities[0]!,
        { ...session, city: cities[0] },
        services,
      );
    }
  }

  // Combined City · Area / locality place pick — supports multi Confirm
  if (
    actionId.startsWith('place:')
    || (selectedIds?.length && selectedIds.every((id) => id.startsWith('place:') || id.startsWith('area:') || id.startsWith('city:')))
  ) {
    const ids = (selectedIds?.length ? selectedIds : [actionId]).filter((id) =>
      id.startsWith('place:') || id.startsWith('area:') || id.startsWith('city:'),
    );
    const token = session.browseToken || session.medium || '';
    const pool = filterForBrowseOrFamily(services, token);
    let allHits: DbService[] = [];
    let lastSession = session;

    for (const id of ids) {
      if (id.startsWith('city:')) {
        const city = titleCase(id.slice(5));
        const nextSession: ProgressiveSession = { ...session, city, area: undefined, browseToken: token, medium: session.medium || token };
        const cityHits = filterHitsBySessionLocation(pool, nextSession);
        // If only city and many have direction → keep accumulating; else accumulate
        for (const h of cityHits) {
          if (!allHits.some((x) => x.service_id === h.service_id)) allHits.push(h);
        }
        lastSession = nextSession;
        continue;
      }
      if (id.startsWith('area:')) {
        const areaKey = id.slice(5);
        const areaPool = session.city
          ? areasForMediumCity(services, token, session.city)
          : pool;
        const areaLabel =
          areaPool
            .map((s) => getFunnelAreaLabel(s) || getAreaLabel(s) || getLocalityFromMetaCity(s))
            .find((a) => a && areaDisplayKey(a) === areaDisplayKey(areaKey))
          || titleCase(areaKey.replace(/-/g, ' '));
        const nextSession: ProgressiveSession = {
          ...session,
          area: areaLabel,
          browseToken: token,
          medium: session.medium || token,
        };
        const hits = filterHitsBySessionLocation(areaPool.length ? areaPool : pool, nextSession);
        for (const h of hits) {
          if (!allHits.some((x) => x.service_id === h.service_id)) allHits.push(h);
        }
        lastSession = nextSession;
        continue;
      }
      // place:
      const payload = id.slice(6);
      const pipe = payload.indexOf('|');
      const cityKey = pipe >= 0 ? payload.slice(0, pipe) : payload;
      const areaKey = pipe >= 0 ? payload.slice(pipe + 1) : '';
      const isLocality = cityKey === 'locality';
      const areaLabel =
        pool
          .map((s) => getAreaLabel(s) || getLocalityFromMetaCity(s))
          .find((a) => a && areaDisplayKey(a) === areaDisplayKey(areaKey))
        || titleCase(areaKey.replace(/-/g, ' '));
      let city: string | undefined;
      if (isLocality) {
        const localityHits = pool.filter((s) => {
          const loc = getLocalityFromMetaCity(s) || getAreaLabel(s);
          return loc && canonicalizeServiceName(loc) === areaKey;
        });
        city = (localityHits.length > 0 ? extractRealCityFromDbService(localityHits[0]) : null) || undefined;
        // Prefer matching by locality for hits
        const locHits = filterByLocality(pool, areaLabel);
        for (const h of locHits) {
          if (!allHits.some((x) => x.service_id === h.service_id)) allHits.push(h);
        }
      } else {
        city = titleCase(cityKey);
        const nextSession: ProgressiveSession = {
          ...session,
          city,
          area: areaLabel,
          browseToken: token || session.browseToken,
          medium: session.medium || token,
        };
        const hits = filterHitsBySessionLocation(pool, nextSession);
        for (const h of hits) {
          if (!allHits.some((x) => x.service_id === h.service_id)) allHits.push(h);
        }
        lastSession = nextSession;
        continue;
      }
      lastSession = {
        ...session,
        city,
        area: areaLabel,
        browseToken: token || session.browseToken,
        medium: session.medium || token,
      };
    }

    // Single city chip → continue funnel (Type → Area → Direction)
    if (ids.length === 1 && ids[0].startsWith('city:')) {
      const city = titleCase(ids[0].slice(5));
      const nextSession: ProgressiveSession = {
        ...session,
        city,
        area: undefined,
        placeHint: undefined,
        needsContinueConfirm: false,
        unresolvedPlaceOffer: false,
        candidateServiceIds: undefined,
        pendingCityQueue: undefined,
      };
      if (token) {
        return advanceFunnel({
          ...nextSession,
          browseToken: token,
          medium: session.medium || token,
        }, services);
      }
      return advanceFunnel(
        nextSession,
        services,
        copyPlaceServices(city),
      );
    }

    // Multi-city / multi-area Confirm → ONE quote with a line per selection (RULE 5)
    if (ids.length > 1) {
      const uniqueCities: string[] = [];
      const uniqueAreas: string[] = [];
      const seenCity = new Set<string>();
      const seenArea = new Set<string>();
      for (const id of ids) {
        let cityLabel = '';
        if (id.startsWith('city:')) {
          cityLabel = titleCase(id.slice(5));
        } else if (id.startsWith('area:')) {
          const areaKey = id.slice(5);
          const areaPool = session.city
            ? areasForMediumCity(services, token, session.city)
            : pool;
          const areaLabel =
            areaPool
              .map((s) => getFunnelAreaLabel(s) || getAreaLabel(s) || getLocalityFromMetaCity(s))
              .find((a) => a && areaDisplayKey(a) === areaDisplayKey(areaKey))
            || titleCase(areaKey.replace(/-/g, ' '));
          const ak = areaDisplayKey(areaLabel);
          if (areaLabel && !seenArea.has(ak)) {
            seenArea.add(ak);
            uniqueAreas.push(areaLabel);
          }
          continue;
        } else if (id.startsWith('place:')) {
          const payload = id.slice(6);
          const pipe = payload.indexOf('|');
          const cityKey = pipe >= 0 ? payload.slice(0, pipe) : payload;
          const areaKey = pipe >= 0 ? payload.slice(pipe + 1) : '';
          if (cityKey === 'locality' && areaKey) {
            const areaLabel =
              pool
                .map((s) => getAreaLabel(s) || getLocalityFromMetaCity(s))
                .find((a) => a && areaDisplayKey(a) === areaDisplayKey(areaKey))
              || titleCase(areaKey.replace(/-/g, ' '));
            const ak = areaDisplayKey(areaLabel);
            if (areaLabel && !seenArea.has(ak)) {
              seenArea.add(ak);
              uniqueAreas.push(areaLabel);
            }
            continue;
          }
          if (cityKey === 'locality') continue;
          cityLabel = titleCase(cityKey);
        }
        const key = cityLabel.toLowerCase();
        if (cityLabel && !seenCity.has(key)) {
          seenCity.add(key);
          uniqueCities.push(cityLabel);
        }
      }

      const medium = canonicalizeServiceName(
        session.medium || token || getMediumKey(allHits[0]) || '',
      );

      // Multi-area (same city) → auto-lock 1-site areas; ask direction only for 2+ site areas
      if (uniqueAreas.length > 0 && uniqueCities.length === 0) {
        const repsByArea = new Map<string, { label: string; reps: DbService[] }>();
        const candPool = session.candidateServiceIds?.length
          ? services.filter((s) => session.candidateServiceIds!.includes(s.service_id))
          : [];
        // Same pool Area chips use (medium + city), then optional candidate intersect
        let basePool = session.city && (token || medium)
          ? areasForMediumCity(services, token || medium, session.city)
          : token || medium
            ? filterForBrowseOrFamily(services, token || medium)
            : services;
        if (session.mediumType) {
          const mt = canonicalizeServiceName(session.mediumType);
          const typed = basePool.filter((s) => {
            const got = getMediumTypeFromDb(s);
            return !!got && canonicalizeServiceName(got) === mt;
          });
          if (typed.length) basePool = typed;
        }
        if (candPool.length) {
          const candSet = new Set(session.candidateServiceIds);
          const narrowed = basePool.filter((s) => candSet.has(s.service_id));
          if (narrowed.length) basePool = narrowed;
        }
        if (!basePool.length && candPool.length) basePool = candPool;

        for (const areaLabel of uniqueAreas) {
          const areaKey = areaDisplayKey(areaLabel);
          let hits = filterHitsBySessionLocation(basePool, {
            ...session,
            area: areaLabel,
            city: session.city,
          });
          if (!hits.length) {
            hits = basePool.filter((s) => {
              const labels = [
                getFunnelAreaLabel(s),
                getAreaLabel(s),
                getLocalityFromMetaCity(s),
                getMetaAreaRaw(s),
              ];
              return labels.some(
                (lab) => lab && areaDisplayKey(lab) === areaKey,
              );
            });
          }
          if (!hits.length) continue;

          const areaReps: DbService[] = [];
          const seenInArea = new Set<string>();
          for (const rep of hits) {
            if (seenInArea.has(rep.service_id)) continue;
            seenInArea.add(rep.service_id);
            areaReps.push(rep);
          }
          if (areaReps.length) {
            repsByArea.set(areaKey, { label: areaLabel, reps: areaReps });
          }
        }

        const autoLocked: DbService[] = [];
        const needPick: DbService[] = [];
        const needPickAreas: string[] = [];
        const seenPick = new Set<string>();
        const seenAuto = new Set<string>();

        for (const { label, reps } of repsByArea.values()) {
          if (reps.length === 1) {
            const only = reps[0];
            if (!seenAuto.has(only.service_id)) {
              seenAuto.add(only.service_id);
              autoLocked.push(only);
            }
          } else if (reps.length >= 2) {
            needPickAreas.push(label);
            for (const rep of reps) {
              if (!seenPick.has(rep.service_id)) {
                seenPick.add(rep.service_id);
                needPick.push(rep);
              }
            }
          }
        }

        if (autoLocked.length === 0 && needPick.length === 0) {
          return {
            step: 'no_match',
            botText: copyUnknownArea('those areas'),
            options: [],
            session,
          };
        }

        // No multi-site areas → quote all single-site locks
        if (needPick.length === 0) {
          return finalizeSelection(autoLocked, {
            ...session,
            needsContinueConfirm: false,
          }, services);
        }

        // Seed single-site rows so Confirm on multi-site chips merges into one quote
        const { rows: autoRows } = buildRowsForServices(
          autoLocked,
          session.qty,
          session.durationText,
          session.originalText,
          session.qtyByServiceId,
          session.city,
        );

        return buildMultiAreaSitePicker(needPick, {
          ...session,
          needsContinueConfirm: false,
          // Keep remaining batch services (for example No Parking Board)
          // while the current service's multi-area sites are being selected.
          workQueue: session.workQueue,
          pendingCityQueue: session.pendingCityQueue,
          collectedRows: [...(session.collectedRows || []), ...autoRows],
          collectedServiceIds: [
            ...(session.collectedServiceIds || []),
            ...autoLocked.map((s) => s.service_id),
          ],
        }, needPickAreas);
      }

      if (uniqueCities.length === 0) {
        return afterLocationResolved(allHits, lastSession, services);
      }

      const mediumToken =
        medium
        || token
        || session.segments?.[0]?.token
        || (session.batchServiceLabels?.[0]
          ? canonicalizeServiceName(session.batchServiceLabels[0])
          : '')
        || '';
      return beginMultiCityMediumFlowOrTheatre(
        mediumToken,
        uniqueCities,
        {
          ...session,
          medium: canonicalizeServiceName(mediumToken || session.medium || ''),
          browseToken: canonicalizeServiceName(mediumToken || session.browseToken || ''),
          needsContinueConfirm: false,
        },
        services,
      );
    }

    return afterLocationResolved(allHits, lastSession, services);
  }

  // City pick (single — multi already handled above when mixed with place/area)
  if (actionId.startsWith('city:') && !(selectedIds && selectedIds.length > 1)) {
    const city = titleCase(actionId.slice(5));
    // Batch services waiting on city (no medium yet)
    if (
      session.segments
      && session.segments.length >= 2
      && !session.medium
      && !session.browseToken
      && !session.workQueue?.length
    ) {
      return startBatchWithCityLock(
        session.segments,
        city,
        { ...session, city },
        services,
      );
    }
    const token = session.browseToken || session.medium || '';
    // Service-first city pick: clear stale area/place + candidates so Madurai isn't
    // filtered by a previous Vadapalani/Hosur session or a type-skewed id list
    const nextSession: ProgressiveSession = {
      ...session,
      city,
      area: undefined,
      placeHint: undefined,
      needsContinueConfirm: false,
      candidateServiceIds: undefined,
      pendingCityQueue: undefined,
    };
    if (token) {
      const cityPool = filterHitsBySessionLocation(
        filterForBrowseOrFamily(services, token),
        { ...nextSession, medium: session.medium || token, browseToken: token },
      );
      if (cityPool.length && !cityPool.some((row) => hasQuotablePricing(row))) {
        const label = uniqueMediumOnlyOptions(cityPool)[0]?.label
          || String(session.medium || token).trim();
        return continueAfterNoPricing(
          {
            ...nextSession,
            browseToken: token,
            medium: session.medium || token,
          },
          services,
          [`${label} (${city})`],
        );
      }
      return advanceFunnel({
        ...nextSession,
        browseToken: token,
        medium: session.medium || token,
      }, services);
    }
    return advanceFunnel(
      nextSession,
      services,
      copyPlaceServices(city),
    );
  }

  // Area-only pick (after city) — single; multi handled in place block above
  if (actionId.startsWith('area:') && !(selectedIds && selectedIds.length > 1)) {
    const areaKey = actionId.slice(5);
    const token = session.browseToken || session.medium || '';
    const pool = session.city
      ? areasForMediumCity(services, token || session.medium || '', session.city)
      : (token ? filterForBrowseOrFamily(services, token) : services);
    const areaLabel =
      pool
        .map((s) => getAreaLabel(s))
        .find((a) => a && areaDisplayKey(a) === areaDisplayKey(areaKey))
      || titleCase(areaKey.replace(/-/g, ' '));
    const nextSession: ProgressiveSession = {
      ...session,
      area: areaLabel,
      browseToken: token || session.browseToken,
      medium: session.medium || token || undefined,
    };
    return advanceFunnel(nextSession, services);
  }

  // Medium / type chip (from city type list or catalog) — after location, narrow to type
  if (actionId.startsWith('medium:') || (selectedIds?.length && selectedIds.every((id) => id.startsWith('medium:')))) {
    // Collect all selected medium tokens (multi-select confirm may send several)
    // Tokens may be "Metro Station" or "Metro Station|elevated" (medium + medium_type).
    const allChips = (selectedIds?.length ? selectedIds : [actionId])
      .filter((id) => id.startsWith('medium:'))
      .map((id) => parseMediumChipToken(id.slice(7)));
    const primary = allChips[0];
    const primaryMedium = primary?.medium || '';
    const pending = session.pendingMedia || [];

    // Multi-service Confirm → one quote with all lines when each medium can resolve
    if (allChips.length > 1) {
      const mediumKeys = [
        ...new Set(
          allChips
            .map((c) => canonicalizeServiceName(c.medium))
            .filter(Boolean),
        ),
      ];
      const typeKeys = [
        ...new Set(
          allChips
            .map((c) => (c.mediumType ? canonicalizeServiceName(c.mediumType) : ''))
            .filter(Boolean),
        ),
      ];
      // Same medium, multiple types (Frontlit + Nonlit / Elevated + Underground):
      // ONE union candidate set. Keep batch workQueue so remaining services still ask.
      const sameMediumMultiType =
        mediumKeys.length === 1
        && typeKeys.length >= 1;
      const isBatchMulti = !!(session.segments && session.segments.length >= 2);
      const keepBatchQueue = isBatchMulti || workQueueMustContinue(session);
      const placeLocked =
        !!(session.placeHint || session.area)
        && !keepBatchQueue;

      if (sameMediumMultiType || placeLocked) {
        const seenIds = new Set<string>();
        const merged: DbService[] = [];
        for (const chip of allChips) {
          const med = canonicalizeServiceName(chip.medium);
          if (!med) continue;
          let hits = filterByExactMedium(services, med);
          if (!hits.length) {
            hits = services.filter((s) => serviceMatchesMediumChip(s, chip));
          }
          hits = filterHitsBySessionLocation(hits, {
            ...session,
            medium: med,
            area: session.area || session.placeHint,
            city: session.city,
          });
          if (chip.mediumType) {
            const mt = canonicalizeServiceName(chip.mediumType);
            const typed = hits.filter((s) => {
              const got = getMediumTypeFromDb(s);
              return !!got && canonicalizeServiceName(got) === mt;
            });
            if (typed.length) hits = typed;
          }
          for (const h of hits) {
            if (!seenIds.has(h.service_id)) {
              seenIds.add(h.service_id);
              merged.push(h);
            }
          }
        }
        if (!merged.length) {
          return softClarifyNeed(
            services,
            session,
            copyUnknownArea(
              session.area || session.placeHint || session.city || 'that place',
            ),
          );
        }
        const selectedLabels = allChips
          .map((c) => {
            const m = titleCase(c.medium);
            return c.mediumType ? `${m} — ${titleCase(c.mediumType)}` : m;
          })
          .join(', ');
        return advanceFunnel(
          {
            ...session,
            medium: canonicalizeServiceName(primaryMedium),
            browseToken: canonicalizeServiceName(primaryMedium),
            // Keep all selected types in candidates — do not lock mediumType to one
            mediumType: typeKeys.length === 1 ? typeKeys[0] : undefined,
            // Critical: skip type re-ask when mediumType is intentionally unset for union
            typesResolved: true,
            candidateServiceIds: merged.map((s) => s.service_id),
            // Batch: keep remaining services. Place-only: clear type leftovers.
            workQueue: keepBatchQueue ? session.workQueue : undefined,
            pendingCityQueue: keepBatchQueue ? session.pendingCityQueue : undefined,
            batchServiceLabels: keepBatchQueue ? session.batchServiceLabels : undefined,
            needsContinueConfirm: placeLocked && !session.city,
            area: session.area || session.placeHint,
            placeHint: session.placeHint || session.area,
          },
          services,
          keepBatchQueue
            ? `Added ${selectedLabels} to your quote.`
            : undefined,
        );
      }

      type WorkItem = {
        medium: string;
        browseToken?: string;
        qty: number | null;
        city?: string;
        candidateServiceIds?: string[];
      };
      const readyReps: DbService[] = [];
      const needFunnel: WorkItem[] = [];
      const unpricedLabels: string[] = [];

      for (const chip of allChips) {
        const med = canonicalizeServiceName(chip.medium);
        if (!med) continue;
        let hits = filterByExactMedium(services, med);
        if (!hits.length) {
          hits = services.filter((s) => serviceMatchesMediumChip(s, chip));
        }
        if (session.city) {
          const scoped = filterHitsBySessionLocation(hits, { ...session, medium: med, city: session.city });
          // City locked → never widen to other metros if this type/medium isn't there
          if (!scoped.length) continue;
          hits = scoped;
        }
        if (session.area || session.placeHint) {
          const scoped = filterHitsBySessionLocation(hits, {
            ...session,
            medium: med,
            area: session.area || session.placeHint,
          });
          if (!scoped.length) continue;
          hits = scoped;
        }
        if (!hits.length) continue;

        if (!hits.some((row) => hasQuotablePricing(row))) {
          unpricedLabels.push(chipDisplayLabel(chip));
          continue;
        }

        if (chip.mediumType) {
          const mt = canonicalizeServiceName(chip.mediumType);
          const typed = hits.filter((s) => {
            const got = getMediumTypeFromDb(s);
            return !!got && canonicalizeServiceName(got) === mt;
          });
          if (typed.length) hits = typed;
          else if (session.city) continue; // type not in locked city
        } else {
          // Multi-select must not skip Type (Elevated / Underground) by auto-picking
          // one site when direction_remarks are empty or a single site exists.
          const types = uniqueTypeOnlyOptions(hits, med);
          if (types.length > 1) {
            needFunnel.push({
              medium: med,
              browseToken: med,
              qty: session.qty,
              city: session.city || undefined,
              candidateServiceIds: hits.map((s) => s.service_id),
            });
            continue;
          }
          if (types.length === 1) {
            const mt = canonicalizeServiceName(types[0].mediumType || types[0].label);
            const typed = hits.filter((s) => {
              const got = getMediumTypeFromDb(s);
              return !!got && canonicalizeServiceName(got) === mt;
            });
            if (typed.length) hits = typed;
          }
        }

        const cities = uniqueCityOptionsFromPool(hits, med);
        // Shared city on session, or exactly one city in pool → try to pick a rep
        const cityLock =
          session.city
          || (cities.length === 1 ? (cities[0].city || cities[0].label) : undefined);

        let scoped = hits;
        if (cityLock) {
          scoped = filterHitsBySessionLocation(hits, {
            ...session,
            medium: med,
            city: cityLock,
          });
          // Never fall back to all cities when a city is locked
          if (!scoped.length) continue;
        }

        const withDir = scoped.filter((s) => !!getDirectionLabel(s));
        const dirKeys = [
          ...new Set(
            withDir
              .map((s) => canonicalizeServiceName(getDirectionLabel(s) || ''))
              .filter(Boolean),
          ),
        ];

        // Ready when city known and at most one direction (or no directions / single site)
        if (cityLock && (dirKeys.length <= 1 || scoped.length === 1)) {
          const rep =
            (dirKeys.length === 1 && (pickPreferredDbService(withDir) || withDir[0]))
            || pickPreferredDbService(scoped)
            || scoped[0];
          if (rep && hasQuotablePricing(rep)) readyReps.push(rep);
          else if (rep) unpricedLabels.push(chipDisplayLabel(chip));
          continue;
        }

        needFunnel.push({
          medium: med,
          browseToken: med,
          qty: session.qty,
          city: cityLock,
          candidateServiceIds: scoped.map((s) => s.service_id),
        });
      }

      // All selected options unavailable or unpriced — skip and continue batch
      if (readyReps.length === 0 && needFunnel.length === 0) {
        if (unpricedLabels.length) {
          return continueAfterNoPricing(session, services, unpricedLabels);
        }
        const label = allChips
          .map((c) => chipDisplayLabel(c))
          .join(', ') || titleCase(session.medium || 'this service');
        if (session.city) {
          const skipMsg = copyNotOfferedInCity(label, session.city, session);
          const continued = continuePendingWork(
            {
              ...session,
              needsContinueConfirm: false,
              pendingRows: undefined,
              candidateServiceIds: undefined,
            },
            [...(session.collectedRows || [])],
            [...(session.collectedServiceIds || [])],
            services,
          );
          if (continued) {
            return {
              ...continued,
              botText: joinNoteAndAsk(skipMsg, continued.botText),
            };
          }
          return softClarifyNeed(services, session, skipMsg);
        }
      }

      // All resolved → collect lines; keep batch workQueue so next services still ask
      if (readyReps.length > 0 && needFunnel.length === 0) {
        const built = buildRowsForServices(
          readyReps,
          session.qty,
          session.durationText,
          session.originalText,
          session.qtyByServiceId,
          session.city,
        );
        const collectedRows = [...(session.collectedRows || []), ...built.rows];
        const collectedServiceIds = [
          ...(session.collectedServiceIds || []),
          ...readyReps.map((s) => s.service_id),
        ];
        const continued = continuePendingWork(
          { ...session, collectedRows, collectedServiceIds },
          collectedRows,
          collectedServiceIds,
          services,
        );
        if (continued) {
          if (unpricedLabels.length) {
            const nextLabel = titleCase(
              continued.session.medium || continued.session.browseToken || '',
            );
            return {
              ...continued,
              botText: copyNoCurrentPricing(unpricedLabels, nextLabel || undefined),
            };
          }
          return continued;
        }
        return finalizeSelection(readyReps, {
          ...session,
          needsContinueConfirm: false,
          // Do NOT clear workQueue — remaining batch services must continue
        }, services);
      }

      // Some need funnel — queue unmet chips AFTER remaining batch work
      let seedRows: ConfirmationRow[] = [...(session.collectedRows || [])];
      let seedIds: string[] = [...(session.collectedServiceIds || [])];
      if (readyReps.length > 0) {
        const built = buildRowsForServices(
          readyReps,
          session.qty,
          session.durationText,
          session.originalText,
          session.qtyByServiceId,
          session.city,
        );
        seedRows = [...seedRows, ...built.rows];
        seedIds = [...seedIds, ...readyReps.map((s) => s.service_id)];
      }

      if (needFunnel.length === 0) {
        if (seedRows.length) {
          const continued = continuePendingWork(
            { ...session, collectedRows: seedRows, collectedServiceIds: seedIds },
            seedRows,
            seedIds,
            services,
          );
          if (continued) return continued;
          return finalizeSelection([], {
            ...session,
            collectedRows: seedRows,
            collectedServiceIds: seedIds,
            needsContinueConfirm: false,
          }, services);
        }
      } else {
        const [first, ...rest] = needFunnel;
        const priorQueue = session.workQueue || [];
        const nextLabel = titleCase(first.medium);
        const handoff = unpricedLabels.length
          ? copyNoCurrentPricing(unpricedLabels, nextLabel)
          : `Now choosing ${nextLabel}${first.city ? ` in ${first.city}` : ''}.`;
        const result = advanceFunnel(
          {
            ...session,
            medium: canonicalizeServiceName(first.medium),
            browseToken: canonicalizeServiceName(first.browseToken || first.medium),
            mediumType: undefined,
            city: first.city || session.city,
            area: session.area || session.placeHint,
            qty: first.qty,
            candidateServiceIds: first.candidateServiceIds,
            workQueue: [...rest, ...priorQueue],
            pendingCityQueue: undefined,
            collectedRows: seedRows,
            collectedServiceIds: seedIds,
            needsContinueConfirm: false,
            typesResolved: undefined,
          },
          services,
        );
        if (unpricedLabels.length) {
          return { ...result, botText: handoff };
        }
        return rest.length || priorQueue.length
          ? withBatchStepPrompt(result, handoff)
          : result;
      }
    }

    const nextMedium = canonicalizeServiceName(primaryMedium);
    const previousMedium = canonicalizeServiceName(
      session.medium || session.browseToken || '',
    );
    // RULE 8: type lock on same medium keeps place.
    // Place-first (OMR/ECR): picking a service MUST keep area/placeHint → city = that metro only.
    // Only clear place when switching medium with no locked place (stale city from earlier turn).
    const mediumChanged = !previousMedium || previousMedium !== nextMedium;
    const lockingType = !!primary?.mediumType;
    const prevType = canonicalizeServiceName(session.mediumType || '');
    const nextType = lockingType
      ? canonicalizeServiceName(primary!.mediumType!)
      : '';
    const typeChanged = lockingType && !!nextType && nextType !== prevType;
    const keepPlace = !!(session.placeHint || session.area) && !typeChanged;
    // Keep typed/batch city across type picks ("auto in chennai" → Auto Back Sticker).
    // Never clear city on medium change — that reopened Rotn / other metros.
    // Type change clears direction (+ area-dependent site pool) per final rule.

    const nextSession: ProgressiveSession = {
      ...session,
      medium: nextMedium,
      browseToken: nextMedium,
      needsContinueConfirm: keepPlace
        ? true
        : mediumChanged || typeChanged
          ? false
          : session.needsContinueConfirm,
      area: mediumChanged && !keepPlace
        ? undefined
        : typeChanged
          ? session.area || session.placeHint
          : (session.area || session.placeHint),
      placeHint: mediumChanged && !keepPlace
        ? undefined
        : typeChanged
          ? session.placeHint || session.area
          : (session.placeHint || session.area),
      city: session.city,
      // Re-scope candidates for the new medium/type; funnel filters by city again
      candidateServiceIds: mediumChanged || typeChanged ? undefined : session.candidateServiceIds,
      directionHint: typeChanged ? undefined : session.directionHint,
      pendingCityQueue: mediumChanged && !session.city ? undefined : session.pendingCityQueue,
      // Place-locked single type: never carry stale type leftovers into the site ask.
      // Still keep a true batch queue (another service / another city).
      workQueue: keepPlace && !workQueueMustContinue(session)
        ? undefined
        : session.workQueue,
      batchServiceLabels: keepPlace ? undefined : session.batchServiceLabels,
      mediumType: lockingType
        ? canonicalizeServiceName(primary!.mediumType!)
        : mediumChanged
          ? undefined
          : session.mediumType,
      typesResolved: lockingType
        ? true
        : mediumChanged
          ? undefined
          : session.typesResolved,
      pendingMedia: pending.filter(
        (m) => !allChips.some((c) => canonicalizeServiceName(c.medium) === canonicalizeServiceName(m)),
      ),
    };

    // Continue strict funnel: Type → City → Area → Direction
    return advanceFunnel(nextSession, services);
  }

  // Product chip without serviceId — resolve by label against candidates (multi-select ok)
  if (actionId.startsWith('product:') || (selectedIds?.length && selectedIds.every((id) => id.startsWith('product:')))) {
    const keys = (selectedIds?.length ? selectedIds : [actionId])
      .filter((id) => id.startsWith('product:'))
      .map((id) => id.slice(8));
    const pool = session.candidateServiceIds?.length
      ? services.filter((s) => session.candidateServiceIds!.includes(s.service_id))
      : services;
    const hits = pool.filter((s) => {
      const label = canonicalizeServiceName((s.service_name || '').split('·')[0] || '');
      return keys.some((key) => label === key || label.includes(key) || key.includes(label));
    });
    if (hits.length === 0) {
      return softPickTypes(
        services,
        session,
        session.city,
        copyAskType(session.browseToken || session.medium || 'that'),
      );
    }
    if (keys.length > 1) {
      // One rep per product key
      const reps: DbService[] = [];
      const seen = new Set<string>();
      for (const key of keys) {
        const match = hits.find((s) => {
          const label = canonicalizeServiceName((s.service_name || '').split('·')[0] || '');
          return label === key || label.includes(key) || key.includes(label);
        });
        if (match && !seen.has(match.service_id)) {
          seen.add(match.service_id);
          reps.push(match);
        }
      }
      if (reps.length) return finalizeSelection(reps, session, services);
    }
    // Need city?
    if (!session.city) {
      const cities = new Set(
        hits.map((s) => extractRealCityFromDbService(s)).filter(Boolean) as string[],
      );
      if (cities.size >= 1) {
        const medium = getMediumKey(hits[0]);
        const family = (medium || '').split(/\s+/)[0] || medium;
        return {
          step: 'pick_city',
          botText: copyAskCities(family || medium),
          options: [...cities].sort().map((c) => ({
            id: `city:${c.toLowerCase()}`,
            label: c,
            city: c,
            medium: family || medium,
          })),
          allowMulti: true,
          session: { ...session, medium: family || medium, candidateServiceIds: hits.map((s) => s.service_id) },
        };
      }
    }
    const city = session.city;
    const cityHits = city
      ? hits.filter((s) => (extractRealCityFromDbService(s) || '').toLowerCase() === city.toLowerCase())
      : hits;
    const use = cityHits.length ? cityHits : hits;
    const withAreas = use.filter((s) => {
      const a = getAreaLabel(s);
      return !!a && !isNumericOnlyLabel(a);
    });
    if (withAreas.length > 1) {
      return {
        step: 'pick_area',
        botText: copyAskArea(
          city || extractRealCityFromDbService(use[0]) || undefined,
          getMediumKey(use[0]),
        ),
        options: uniqueServiceOptions(withAreas),
        allowMulti: true,
        session: { ...session, medium: getMediumKey(use[0]), candidateServiceIds: withAreas.map((s) => s.service_id) },
      };
    }
    const withDir = use.filter(hasRealSiteDirection);
    const packageRows = use.filter(isCityPackageRow);
    if (
      (withDir.length > 1 || (withDir.length >= 1 && packageRows.length >= 1))
      && withAreas.length <= 1
    ) {
      return buildDirectionPicker(
        use.filter(hasQuotablePricing),
        session,
        city || session.area || '',
      );
    }
    // City locked + no real sites → quote preferred (never re-ask Design/Display as "related")
    if (city || (session.medium && isExactCatalogMedium(session.medium, services))) {
      return finalizeNoRealSiteDirections(use, {
        ...session,
        medium: session.medium || getMediumKey(use[0]),
        candidateServiceIds: use.map((s) => s.service_id),
      }, services);
    }
    if (use.length > 1) {
      return {
        step: 'related_services',
        botText: 'Here are some related options that may fit your brief:',
        options: uniqueServiceOptions(use),
        allowMulti: true,
        session: { ...session, medium: getMediumKey(use[0]), candidateServiceIds: use.map((s) => s.service_id) },
      };
    }
    return finalizeSelection(use, session, services);
  }

  // Direction pick — single or multi confirm
  if (
    actionId.startsWith('direction:')
    || (selectedIds?.length && selectedIds.every((id) => id.startsWith('direction:')))
  ) {
    const ids = selectedIds?.length
      ? selectedIds.flatMap((id) => (id.startsWith('direction:') ? id.slice(10).split(',') : [id]))
      : actionId.slice(10).split(',');
    const selected = services.filter((s) => ids.includes(s.service_id));
    if (selected.length) return finalizeSelection(selected, session, services);
  }

  // Batch-group confirm: compact id `batch-group:seg|place|idx` → look up session.batchGroupMap
  // Legacy ids still encode uuid lists: `batch-group:id1,id2,...`
  const hasBatchGroup = (selectedIds || [actionId]).some((id) => id.startsWith('batch-group:'));
  if (hasBatchGroup) {
    const selectedChips = (selectedIds || [actionId]).filter((id) => id.startsWith('batch-group:'));

    type WorkItem = {
      medium: string;
      browseToken?: string;
      qty: number | null;
      city?: string;
      candidateServiceIds: string[];
    };
    const workItems: WorkItem[] = [];

    for (const chipId of selectedChips) {
      const mapped = session.batchGroupMap?.[chipId];
      const ids = mapped?.length
        ? mapped
        : chipId.slice(12).split(',').filter((x) => x.length > 8 && !x.includes('|'));
      let candidates = services.filter((s) => ids.includes(s.service_id));
      if (!candidates.length && chipId.includes('|')) {
        // Compact id without map (e.g. restored history) — recover by seg/place label
        const parts = chipId.slice(12).split('|');
        const segKey = parts[0] || '';
        const placeKey = parts[1] || '';
        candidates = services.filter((s) => {
          const med = canonicalizeServiceName(getMediumKey(s));
          if (segKey && !med.includes(segKey) && !canonicalizeServiceName(s.service_name || '').includes(segKey)) {
            return false;
          }
          if (!placeKey) return true;
          const city = extractRealCityFromDbService(s);
          const loc = getLocalityFromMetaCity(s);
          return (
            (city && canonicalizeServiceName(city) === placeKey)
            || (loc && canonicalizeServiceName(loc) === placeKey)
          );
        });
      }
      if (!candidates.length) continue;
      const rep = candidates[0];
      const city =
        extractRealCityFromDbService(rep)
        || (rep && matchKnownCityLabel(getMetaCityRaw(rep) || '') ? matchKnownCityLabel(getMetaCityRaw(rep) || '') : null)
        || undefined;
      // Never lock work-item city to a locality (Anna Nagar) — only known metros
      const cityLock =
        city
        || (ids
          .map((id) => services.find((s) => s.service_id === id))
          .map((s) => (s ? extractRealCityFromDbService(s) : null))
          .find(Boolean) || undefined);
      const medium = getMediumKey(rep) || session.browseToken || session.medium || 'service';
      const family = canonicalizeServiceName(medium).split(/\s+/).filter(Boolean)[0] || medium;

      // Expand to ALL family rows in this real city so Metro shows Elevated/Underground/Wrap/Train Inside
      if (cityLock && family.length >= 3) {
        const broader = filterForBrowseOrFamily(services, family).filter((s) => {
          const real = extractRealCityFromDbService(s);
          if (real && canonicalizeServiceName(real) === canonicalizeServiceName(cityLock)) {
            return true;
          }
          // Locality-only rows promoted when sole city of this chip group
          return !real && ids.includes(s.service_id);
        });
        if (broader.length > candidates.length) candidates = broader;
      }

      let qty: number | null = session.qty;
      for (const id of ids) {
        if (session.qtyByServiceId?.[id] != null) {
          qty = session.qtyByServiceId[id];
          break;
        }
      }
      workItems.push({
        // Lock family token ("metro") so pool includes Station / Wrap / Train Inside
        medium: canonicalizeServiceName(family),
        browseToken: canonicalizeServiceName(family),
        qty,
        city: cityLock || undefined,
        candidateServiceIds: candidates.map((s) => s.service_id),
      });
    }

    // Autos already in collectedRows — keep them
    const autoRows = session.collectedRows || [];
    const autoIds = session.collectedServiceIds || [];

    if (!workItems.length) {
      if (autoIds.length) {
        const autoSvcs = services.filter((s) => autoIds.includes(s.service_id));
        const autoRepMap = new Map<string, DbService>();
        for (const svc of autoSvcs) {
          const gk = batchGroupKey(svc);
          if (!autoRepMap.has(gk)) autoRepMap.set(gk, svc);
        }
        if (autoRepMap.size) {
          const continuation = continuePendingWork(
            {
              ...session,
              collectedRows: autoRows,
              collectedServiceIds: autoIds,
              workQueue: session.workQueue,
              pendingCityQueue: session.pendingCityQueue,
            },
            autoRows,
            autoIds,
            services,
          );
          if (continuation) return continuation;
          return finalizeSelection([...autoRepMap.values()], {
            ...session,
            collectedRows: autoRows,
            collectedServiceIds: [],
            segments: undefined,
            // Do not finalize while another requested service is queued.
            workQueue: session.workQueue,
            pendingCityQueue: session.pendingCityQueue,
          }, services);
        }
      }
      return {
        step: 'no_match',
        botText: copyWhichService(),
        options: [],
        session,
      };
    }

    // Deduplicate work by medium+city
    const uniqWork: WorkItem[] = [];
    const seenW = new Set<string>();
    for (const w of workItems) {
      const key = `${canonicalizeServiceName(w.medium)}|${(w.city || '').toLowerCase()}`;
      if (seenW.has(key)) continue;
      seenW.add(key);
      uniqWork.push(w);
    }

    const [first, ...rest] = uniqWork;
    return advanceFunnel(
      {
        ...session,
        medium: canonicalizeServiceName(first.medium),
        browseToken: canonicalizeServiceName(first.browseToken || first.medium),
        mediumType: undefined,
        city: first.city,
        area: session.placeHint || undefined,
        qty: first.qty,
        candidateServiceIds: first.candidateServiceIds,
        workQueue: rest,
        pendingCityQueue: undefined,
        collectedRows: autoRows,
        collectedServiceIds: autoIds,
        segments: session.segments,
        typesResolved: undefined,
      },
      services,
      rest.length
        ? `Starting ${titleCase(first.medium)}${first.city ? ` in ${first.city}` : ''}.`
        : undefined,
    );
  }

  // Direct service_id selection (area chips) — multi
  if (selectedIds && selectedIds.length > 0) {
    const selected = services.filter((s) => selectedIds.includes(s.service_id));
    if (selected.length) return finalizeSelection(selected, session, services);
  }

  const byId = services.find((s) => s.service_id === actionId);
  if (byId) return finalizeSelection([byId], session, services);

  return {
    step: 'no_match',
        botText: copyWhichService(),
    options: [],
    session,
  };
}

/** Phase 4 — batch entry (shared / mixed / sequential city). */
export function resolveBatchFromSegments(
  segments: BatchSegment[],
  session: ProgressiveSession,
  services: DbService[],
  reply?: string | null,
): ProgressiveTurnResult {
  return startBatchMultiSelect(segments, session, services, reply);
}

/** Phase 4 — advance workQueue / pendingCityQueue after one service completes. */
export function continueBatchQueue(
  session: ProgressiveSession,
  collectedRows: ConfirmationRow[],
  collectedServiceIds: string[],
  services: DbService[],
): ProgressiveTurnResult | null {
  return continuePendingWork(session, collectedRows, collectedServiceIds, services);
}

/** Phase 5 — chip/confirm inner (exported for continueChatAction). */
export function continueProgressiveActionLegacy(
  actionId: string,
  session: ProgressiveSession,
  services: DbService[],
  selectedIds?: string[],
): ProgressiveTurnResult {
  return continueProgressiveActionInner(actionId, session, services, selectedIds);
}
