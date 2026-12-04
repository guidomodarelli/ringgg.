import type { Position } from '@/lib/geo';
import type { VisitReply } from '@/constants/doorbell';
import type { HomeSummary, ResidentRosterEntry } from './residents';

export type DeliveryStatus = 'registered' | 'sent' | 'partial' | 'unavailable';
/** `enabled = false` pauses the bell until someone resumes it; `paused_until` pauses it until that moment. */
/** `latitude`/`longitude` locate the door (optional); `nearby_only` asks visitors to be near it. Residents only. */
export interface Home { id: number; name: string; token: string; enabled: boolean; paused_until: string | null; quiet_start: string | null; quiet_end: string | null; latitude: number | null; longitude: number | null; nearby_only: boolean }
/** Home as shown to residents: `paused` and `quiet` are derived on the server when it is read. */
export interface HomeState extends Home { paused: boolean; quiet: boolean }
/** `receipts` counts the devices whose service worker confirmed it received the ring. */
export interface Visit { id: string; message: string; created_at: string; answered_at: string | null; delivery: DeliveryStatus; reply: VisitReply | null; answered_by: string | null; note: string | null; noted_at: string | null; receipts: number }
/**
 * A device as one home sees it: the name this home gave it, its owner as the home calls them, and the
 * delivery health of the browser subscription (shared by every home it rings for).
 */
export interface Device { id: string; name: string; created_at: string; owner: string | null; last_success_at: string | null; last_failure_at: string | null; last_failure_status: number | null; last_received_at: string | null;
  /** Notices the provider accepted for this device after its last receipt (see `PUSH.unconfirmed`). */
  unconfirmed_deliveries: number }
/** What the provider answered for one device in one send: it took the push, it failed, or the subscription no longer exists. */
export type DeviceDeliveryOutcome = 'accepted' | 'failed' | 'gone';
/** Why a visitor's ring did not go through; the server's `code` for it (see `RING_REJECTION_CODES`). */
export type RingRejectionCode = 'PAUSED' | 'QUIET_HOURS' | 'LOCATION_REQUIRED' | 'LOCATION_IMPRECISE' | 'TOO_FAR' | 'COOLDOWN' | 'RATE_LIMITED' | 'BUSY';
/** How many rings of one home did not go through today for one reason; nothing about the visitors. */
export interface RingRejection { code: RingRejectionCode; count: number }
/**
 * A device the provider gave up on (its subscription answered 404 or 410), as this home called it: the
 * device is gone, this trace says which one, whose it was and when, until it connects again or expires.
 */
export interface RemovedDevice { id: string; name: string; owner: string | null; status: number; removed_at: string }
/** `rejectedRings` counts today's, in the home's time zone; `removedDevices` lists the newest first. */
export interface DashboardSnapshot { home: HomeState; visits: Visit[]; devices: Device[]; rejectedRings: RingRejection[]; removedDevices: RemovedDevice[] }
/**
 * The signed-in resident: `name` is how this home calls them (`null` until they choose it), and
 * `suggestedName` prefills that choice from their other homes or their account.
 */
export interface Viewer { name: string | null; suggestedName: string; email: string }
/** `chatEnabled`: this deployment runs the visit chat (it has `CHAT_URL` and `CHAT_SECRET`). */
export interface DashboardData extends DashboardSnapshot { pushReady: boolean; origin: string; viewer: Viewer; homes: HomeSummary[]; residents: ResidentRosterEntry[]; focusVisitId?: string; chatEnabled?: boolean }
/** A visitor's ring: `id` makes retries idempotent and `client` is the salted key its rate limits count. */
export interface RingRequest { id: string; message: string; client: string; /** Where the visitor is; only checked, never stored. */ position?: Position | null }
/** Visitor-facing visit: never includes the message, the note, or who answered. */
export interface PublicVisit { id: string; created_at: string; answered_at: string | null; delivery: DeliveryStatus; reply: VisitReply | null; noted: boolean }
/** `pausedUntil` is only set for a pause that ends on its own; `nearbyOnly` asks for the visitor's location, never revealing the door's. */
export interface PublicHome { name: string; paused: boolean; pausedUntil: string | null; quiet: boolean; quietUntil: string | null; nearbyOnly: boolean }
