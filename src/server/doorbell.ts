import { DOORBELL, HTTP, PAUSE, VISIT_REPLIES, type PauseMode, type VisitReply } from '@/constants/doorbell';
import { ERROR_CODES, RING_REJECTION_CODES } from '@/constants/error-codes';
import { PUSH, type PushKind } from '@/constants/push';
import { TIME } from '@/constants/time';
import type { Home, HomeState, Visit, Device, PublicVisit, PublicHome, DeliveryStatus, DashboardSnapshot, RingRequest, RingRejection, RingRejectionCode, RemovedDevice } from '@/types/doorbell';
import type { HomeMember } from '@/types/residents';
import { isQuietTime } from '@/lib/quiet-hours';
import { isPaused, pauseEnd, pauseEndLabel } from '@/lib/pause';
import type { Database } from './database';
import { AppError, logError } from './errors';
import { sendPush, type PushRequest } from './push';
import { enforceRingLimits } from './rate-limit';
import { homeNameSchema, requireFreeHomeName } from './homes';
import { listResidentHomes, residentSettings } from './residents';
import { requireNearby, requiresNearby } from './location';

const HOME_COLUMNS = 'id, name, token, enabled, paused_until, quiet_start, quiet_end, latitude, longitude, nearby_only';
const PUBLIC_VISIT_COLUMNS = 'id, created_at, answered_at, delivery, reply, note IS NOT NULL AS noted';
const RECEIPTS_COLUMN = '(SELECT COUNT(*)::int FROM visit_receipts r WHERE r.visit_id = visits.id) AS receipts';
const VISIT_COLUMNS = `id, message, created_at, answered_at, delivery, reply, answered_by, note, noted_at, ${RECEIPTS_COLUMN}`;
/**
 * A device as this home sees it: its name here, its owner as this home calls them, and the notices the provider
 * accepted for it after its last receipt and more than `$2` seconds ago, without a receipt of their own (any
 * home's: the device is one browser). `sent_at` is written once every provider answered, so a device can confirm
 * a notice before its delivery row exists: its receipt for that visit is what rules the notice out, not the time.
 */
const HOME_DEVICES = `SELECT d.id, dh.name, dh.created_at, COALESCE(m.display_name, d.owner_name, split_part(d.resident_email, '@', 1)) AS owner,
  d.last_success_at, d.last_failure_at, d.last_failure_status, d.last_received_at,
  (SELECT COUNT(*)::int FROM visit_deliveries vd WHERE vd.device_id = d.id AND vd.outcome = 'accepted'
    AND vd.sent_at > COALESCE(d.last_received_at, '-infinity'::timestamptz) AND vd.sent_at < NOW() - $2 * INTERVAL '1 second'
    AND NOT EXISTS (SELECT 1 FROM visit_receipts r WHERE r.visit_id = vd.visit_id AND r.device_id = vd.device_id)) AS unconfirmed_deliveries
  FROM device_homes dh JOIN devices d ON d.id = dh.device_id LEFT JOIN home_members m ON m.home_id = dh.home_id AND m.email = d.resident_email
  WHERE dh.home_id = $1 ORDER BY dh.created_at, d.id`;

const INVALID_DOORBELL_MESSAGE = 'Este timbre ya no está disponible. Pedí el QR actualizado.';

function homeNotFound() {
  return new AppError(HTTP.notFound, 'HOME_NOT_FOUND', 'Esa casa ya no existe.');
}

export async function getHome(database: Database, homeId: number): Promise<Home> {
  const [home] = (await database.query<Home>(`SELECT ${HOME_COLUMNS} FROM homes WHERE id = $1`, [homeId])).rows;
  if (!home) throw homeNotFound();
  return home;
}

/** The QR token is the visitor's only key: it identifies the home and nothing else. */
async function homeByToken(database: Database, token: string, lock = false): Promise<Home> {
  const [home] = (await database.query<Home>(`SELECT ${HOME_COLUMNS} FROM homes WHERE token = $1${lock ? ' FOR UPDATE' : ''}`, [token])).rows;
  if (!home) throw new AppError(HTTP.notFound, 'INVALID_DOORBELL', INVALID_DOORBELL_MESSAGE);
  return home;
}

export function homeState(home: Home, now = new Date()): HomeState {
  return { ...home, paused: isPaused(home, now), quiet: isQuietTime(home, now) };
}

/**
 * The drivers return timestamps as `Date` objects. Encoding the snapshot as JSON turns them into the ISO
 * strings its type declares, the same values the dashboard API sends.
 */
function toJsonSnapshot(snapshotRows: DashboardSnapshot): DashboardSnapshot {
  const json = JSON.stringify(snapshotRows);
  return JSON.parse(json) as DashboardSnapshot;
}

/**
 * The home with what the panel tells about it besides visits and devices, so the snapshot keeps three
 * queries: today's rejected rings by reason (`$2`, the home's time zone, decides the day) and the devices the
 * provider removed inside the retention window (`$3` days), named and owned as this home calls them.
 */
const SNAPSHOT_HOME = `SELECT ${HOME_COLUMNS},
  (SELECT COALESCE(json_agg(json_build_object('code', r.code, 'count', r.count) ORDER BY r.count DESC, r.code), '[]') FROM ring_rejections r
    WHERE r.home_id = homes.id AND r.day = (NOW() AT TIME ZONE $2)::date) AS rejected_rings,
  (SELECT COALESCE(json_agg(json_build_object('id', g.device_id, 'name', g.name, 'owner', COALESCE(m.display_name, g.owner_name, split_part(g.resident_email, '@', 1)), 'status', g.status, 'removed_at', g.removed_at) ORDER BY g.removed_at DESC), '[]')
    FROM device_removals g LEFT JOIN home_members m ON m.home_id = g.home_id AND m.email = g.resident_email
    WHERE g.home_id = homes.id AND g.removed_at > NOW() - $3 * INTERVAL '1 day') AS removed_devices
  FROM homes WHERE id = $1`;

type SnapshotHome = Home & { rejected_rings: RingRejection[]; removed_devices: RemovedDevice[] };

/** Only visits inside the retention window are shown, even when nobody rang to trigger a purge. */
export async function snapshot(database: Database, homeId: number): Promise<DashboardSnapshot> {
  const [homes, visits, devices] = await Promise.all([
    database.query<SnapshotHome>(SNAPSHOT_HOME, [homeId, DOORBELL.timeZone, DOORBELL.retentionDays]),
    database.query<Visit>(`SELECT ${VISIT_COLUMNS} FROM visits WHERE home_id = $3 AND created_at > NOW() - $2 * INTERVAL '1 day' ORDER BY created_at DESC LIMIT $1`, [DOORBELL.historyLimit, DOORBELL.retentionDays, homeId]),
    database.query<Device>(HOME_DEVICES, [homeId, PUSH.unconfirmed.graceSeconds]),
  ]);
  const [found] = homes.rows;
  if (!found) throw homeNotFound();
  const { rejected_rings: rejectedRings, removed_devices: removedDevices, ...home } = found;
  return toJsonSnapshot({ home: homeState(home), visits: visits.rows, devices: devices.rows, rejectedRings, removedDevices });
}

export async function publicHome(database: Database, token: string): Promise<PublicHome> {
  const home = await homeByToken(database, token);
  const quiet = isQuietTime(home);
  return { name: home.name, paused: isPaused(home), pausedUntil: pauseEnd(home), quiet, quietUntil: quiet ? home.quiet_end : null, nearbyOnly: requiresNearby(home) };
}

function pausedMessage(home: Home) {
  const end = pauseEnd(home);
  return end ? `El timbre está en pausa ${pauseEndLabel(end)}. Intentá más tarde.` : 'El timbre está en pausa. Intentá más tarde.';
}

/** A notice this request claimed: the stored text it announces and the home it goes to. */
interface ClaimedNotice { state: 'claimed'; text: string; home: Pick<Home, 'id' | 'name'> }

/**
 * A visit's notice as one request finds it: claimed by this request; `held` by another request that may
 * still be sending it; or `none` to send (not due, or a note that already went out).
 */
export type NoticeClaim = ClaimedNotice | { state: 'held' } | { state: 'none' };

/** What a visitor's request stored and the state of the notice it announces. */
export interface VisitorSubmission { visit: PublicVisit; created: boolean; notice: NoticeClaim }

/** The notices a visit sends to its home: the ring and the visitor's note. */
type NoticeKind = Extract<PushKind, 'ring' | 'note'>;
type NoticeRequest = PushRequest & { kind: NoticeKind; visitId: string };

const NO_NOTICE: NoticeClaim = { state: 'none' };

function noticeKey(kind: NoticeKind, visitId: string) {
  return `notice-${kind}:${visitId}`;
}

/**
 * When a visit's notice is still due, with the stored text it announces and its home: a ring nobody answered
 * that never got a delivery, while it can still be answered (later it would be useless), or a stored note.
 * The visit id is `$3`.
 */
const DUE_NOTICES: Record<NoticeKind, [string, unknown[]]> = {
  ring: [
    `SELECT v.message AS text, h.id AS home_id, h.name AS home_name FROM visits v JOIN homes h ON h.id = v.home_id
     WHERE v.id = $3 AND v.delivery = 'registered' AND v.answered_at IS NULL AND v.created_at > NOW() - $4 * INTERVAL '1 second'`,
    [DOORBELL.responseWindowSeconds],
  ],
  note: ['SELECT v.note AS text, h.id AS home_id, h.name AS home_name FROM visits v JOIN homes h ON h.id = v.home_id WHERE v.id = $3 AND v.note IS NOT NULL', []],
};

/**
 * Claims a due notice for this request in one statement, unless another request holds it. A claim is a
 * limit of one notice per visit, so it lives in `rate_limits`: it expires after `PUSH.claimSeconds`, and a
 * sent note keeps it while the visit is kept, so a claim that outlives a send means the note went out. The
 * last subquery reads the claim as it was before this statement; one claimed at that same moment by a
 * concurrent request reads as `none`.
 */
async function claimNotice(database: Database, kind: NoticeKind, visitId: string): Promise<NoticeClaim> {
  const [due, dueParameters] = DUE_NOTICES[kind];
  const result = await database.query<{ text: string; home_id: number; home_name: string; claimed: boolean; held: boolean }>(
    `WITH due AS (${due}),
     claim AS (INSERT INTO rate_limits (key, attempts, expires_at) SELECT $1, 1, NOW() + $2 * INTERVAL '1 second' FROM due
       ON CONFLICT (key) DO UPDATE SET attempts = rate_limits.attempts + 1, expires_at = EXCLUDED.expires_at WHERE rate_limits.expires_at <= NOW() RETURNING key)
     SELECT due.text, due.home_id, due.home_name, EXISTS (SELECT 1 FROM claim) AS claimed,
       EXISTS (SELECT 1 FROM rate_limits WHERE key = $1 AND expires_at > NOW() AND expires_at <= NOW() + $2 * INTERVAL '1 second') AS held
     FROM due`,
    [noticeKey(kind, visitId), PUSH.claimSeconds, visitId, ...dueParameters],
  );
  const [row] = result.rows;
  if (row?.claimed) return { state: 'claimed', text: row.text, home: { id: row.home_id, name: row.home_name } };
  return row?.held ? { state: 'held' } : NO_NOTICE;
}

/**
 * Sends a claimed notice. `sendPush` only rejects before it reaches the provider, so the claim is released
 * and the visitor's next request sends it; the request still fails with the original cause. When releasing
 * fails too, the claim expires on its own after `PUSH.claimSeconds`.
 */
async function sendNotice(database: Database, request: NoticeRequest) {
  try { return await sendPush(database, request); }
  catch (error) {
    await database.query('DELETE FROM rate_limits WHERE key = $1', [noticeKey(request.kind, request.visitId)])
      .catch((releaseError: unknown) => { logError('doorbell.releaseNotice', releaseError, { kind: request.kind, visitId: request.visitId }); });
    throw new Error(`Doorbell:sendNotice failed: the ${request.kind} notice of visit ${request.visitId} was not sent`, { cause: error });
  }
}

/**
 * Nothing else records that a note was sent, so its claim stays while the visit is kept. Failing to keep
 * it does not fail a note that already went out: the visitor stops after this success, and only a retry
 * after the claim expires (one whose answer to this request was lost too) would send it again.
 */
async function keepNoteNotice(database: Database, visitId: string) {
  await database.query(`UPDATE rate_limits SET expires_at = NOW() + $2 * INTERVAL '1 day' WHERE key = $1`, [noticeKey('note', visitId), DOORBELL.retentionDays])
    .catch((keepError: unknown) => { logError('doorbell.keepNoteNotice', keepError, { visitId }); });
}

/**
 * The home row lock makes rate limits and idempotency atomic across every server instance. A new visit is
 * stored with its notice claimed; a retry claims it only if no request sent it, so one that failed before
 * sending is announced now.
 */
export async function registerVisit(database: Database, token: string, ring: RingRequest): Promise<VisitorSubmission> {
  return database.transaction(async (transaction) => {
    const home = await homeByToken(transaction, token, true);
    const [existing] = (await transaction.query<PublicVisit & { home_id: number }>(`SELECT home_id, ${PUBLIC_VISIT_COLUMNS} FROM visits WHERE id = $1`, [ring.id])).rows;
    if (existing) {
      // A retry of this ring returns it; an id taken by another home's visit is never disclosed.
      if (existing.home_id !== home.id) throw new AppError(HTTP.conflict, 'RING_ID_TAKEN', 'No pudimos registrar el timbrazo. Volvé a tocar el timbre.');
      const { home_id: _homeId, ...visit } = existing;
      return { visit, created: false, notice: visit.delivery === 'registered' ? await claimNotice(transaction, 'ring', ring.id) : NO_NOTICE };
    }
    if (isPaused(home)) throw new AppError(HTTP.conflict, ERROR_CODES.paused, pausedMessage(home));
    if (isQuietTime(home)) throw new AppError(HTTP.conflict, ERROR_CODES.quietHours, `Ahora es horario de descanso en esta casa. Probá después de las ${home.quiet_end}.`);
    requireNearby(home, ring.position);
    await enforceRingLimits(transaction, home.id, ring.client);
    await transaction.query(`DELETE FROM visits WHERE home_id = $2 AND created_at < NOW() - $1 * INTERVAL '1 day'`, [DOORBELL.retentionDays, home.id]);
    const result = await transaction.query<PublicVisit>(`INSERT INTO visits (id, home_id, message) VALUES ($1, $2, $3) RETURNING ${PUBLIC_VISIT_COLUMNS}`, [ring.id, home.id, ring.message]);
    return { visit: result.rows[0], created: true, notice: await claimNotice(transaction, 'ring', ring.id) };
  });
}

/** Milliseconds since `receivedAt`, a reading of `performance.now()`. */
function elapsedMs(receivedAt: number) {
  return Math.round(performance.now() - receivedAt);
}

/**
 * Sends a ring this request claimed and stores its delivery with how long the ring took: since `receivedAt`
 * when this request stored the visit, otherwise (`null`: a retry or the visitor's poll sends what an earlier
 * request left unsent) since the visit was stored. The title names the home: a resident of several homes
 * knows which door rang.
 */
async function sendRing(database: Database, visitId: string, notice: ClaimedNotice, receivedAt: number | null): Promise<PublicVisit> {
  const outcome = await sendNotice(database, { kind: 'ring', homeId: notice.home.id, title: `${notice.home.name}: hay alguien en la puerta`, body: notice.text || 'Tocaron el timbre. Abrí Ringgg para responder.', visitId, answerable: true });
  return setDelivery(database, visitId, outcome.delivery, receivedAt === null ? null : elapsedMs(receivedAt));
}

function isRingRejection(code: string): code is RingRejectionCode {
  return RING_REJECTION_CODES.some((rejection) => rejection === code);
}

/**
 * Counts a ring that did not go through for the home of `token`, in a statement of its own after the ring's
 * transaction rolled back. Only the day and the reason are kept: never who rang, from where or what they
 * wrote. Best effort: a failure is logged and the visitor still gets the original answer.
 */
async function countRejection(database: Database, token: string, visitId: string, error: unknown) {
  if (!(error instanceof AppError) || !isRingRejection(error.code)) return;
  await database.query(
    `INSERT INTO ring_rejections (home_id, day, code, count) SELECT id, (NOW() AT TIME ZONE $3)::date, $2, 1 FROM homes WHERE token = $1
     ON CONFLICT (home_id, day, code) DO UPDATE SET count = ring_rejections.count + 1`,
    [token, error.code, DOORBELL.timeZone],
  ).catch((countError: unknown) => { logError('doorbell.countRejection', countError, { code: error.code, visitId }); });
}

/**
 * Registers a visitor's ring and notifies the home once: only the request holding its notice sends it and
 * stores the delivery. A retry after a failure before sending rings the residents then; one that finds the
 * notice still held answers with the stored visit, and the visitor's poll ({@link followVisit}) sends it.
 * A ring that does not go through is counted for the panel and fails with the same answer. `receivedAt`, the
 * `performance.now()` of the request's arrival, times the ring until its delivery is stored.
 */
export async function ringAndNotify(database: Database, token: string, ring: RingRequest, receivedAt = performance.now()): Promise<PublicVisit> {
  const { visit, created, notice } = await registerVisit(database, token, ring).catch(async (error: unknown) => {
    await countRejection(database, token, ring.id, error);
    throw error;
  });
  return notice.state === 'claimed' ? sendRing(database, visit.id, notice, created ? receivedAt : null) : visit;
}

/** Sends a note this request claimed and keeps its claim: nothing else records that the note went out. */
async function sendNote(database: Database, visitId: string, notice: ClaimedNotice) {
  await sendNotice(database, { kind: 'note', homeId: notice.home.id, title: `${notice.home.name}: te dejaron un mensaje`, body: notice.text, visitId });
  await keepNoteNotice(database, visitId);
}

/**
 * The visitor's poll while they wait for an answer, and the read that resumes their visit after a reload
 * or a new scan of the QR. A ring left without a delivery, or a note left without its notice (its request
 * failed after storing it, while holding the notice), is sent here once that claim expires: a resumed page
 * shows a stored note as left, so it never retries it. A noted visit can no longer ring: a note needs the
 * answer window closed or a «No estoy». A failed send is logged and left to the next read, which still
 * answers with the visit as read.
 */
export async function followVisit(database: Database, token: string, id: string): Promise<PublicVisit> {
  const visit = await readVisit(database, token, id);
  const kind: NoticeKind = visit.noted ? 'note' : 'ring';
  if (kind === 'ring' && (visit.delivery !== 'registered' || visit.answered_at)) return visit;
  const notice = await claimNotice(database, kind, id);
  if (notice.state !== 'claimed') return visit;
  try {
    if (kind === 'ring') return await sendRing(database, id, notice, null);
    await sendNote(database, id, notice);
    return visit;
  } catch (error) {
    logError('doorbell.followVisit', error, { visitId: id, kind });
    return visit;
  }
}

/** One round trip: the token check and the visit of that home come from the same query. */
export async function readVisit(database: Database, token: string, id: string): Promise<PublicVisit> {
  const result = await database.query<PublicVisit & { found: boolean }>(
    `SELECT v.id IS NOT NULL AS found, v.id, v.created_at, v.answered_at, v.delivery, v.reply, v.note IS NOT NULL AS noted
     FROM homes h LEFT JOIN visits v ON v.id = $2 AND v.home_id = h.id WHERE h.token = $1`,
    [token, id],
  );
  const [row] = result.rows;
  if (!row) throw new AppError(HTTP.notFound, 'INVALID_DOORBELL', INVALID_DOORBELL_MESSAGE);
  if (!row.found) throw new AppError(HTTP.notFound, 'VISIT_NOT_FOUND', 'No encontramos este timbrazo.');
  const { found: _found, ...visit } = row;
  return visit;
}

/** The home a visit belongs to, so an answer from a notification can be authorized for that home. */
export async function visitHomeId(database: Database, id: string): Promise<number> {
  const [visit] = (await database.query<{ home_id: number }>('SELECT home_id FROM visits WHERE id = $1', [id])).rows;
  if (!visit) throw new AppError(HTTP.notFound, 'VISIT_NOT_FOUND', 'Ese timbrazo ya no está en el historial.');
  return visit.home_id;
}

/** A visit of one home: an answer only reaches a visit of the home it comes from. */
export interface VisitKey { homeId: number; id: string }

/** Repeated acknowledgments preserve the first answer, reply and resident, and reject expired visits. */
export async function answerVisit(database: Database, visit: VisitKey, reply: VisitReply = 'coming', answeredBy: string | null = null): Promise<Visit> {
  if (!Object.hasOwn(VISIT_REPLIES, reply)) throw new AppError(HTTP.badRequest, 'INVALID_REPLY', 'Elegí una respuesta válida.');
  const result = await database.query<Visit>(
    `UPDATE visits SET answered_at = COALESCE(answered_at, NOW()), reply = CASE WHEN answered_at IS NULL THEN $3 ELSE reply END, answered_by = CASE WHEN answered_at IS NULL THEN $4 ELSE answered_by END
     WHERE id = $1 AND home_id = $5 AND (answered_at IS NOT NULL OR created_at > NOW() - $2 * INTERVAL '1 second') RETURNING ${VISIT_COLUMNS}`,
    [visit.id, DOORBELL.responseWindowSeconds, reply, answeredBy?.slice(0, DOORBELL.answeredByMaxLength) || null, visit.homeId],
  );
  if (!result.rows[0]) throw new AppError(HTTP.conflict, 'VISIT_EXPIRED', 'Este timbrazo ya venció. Podés consultarlo en el historial.');
  return result.rows[0];
}

/**
 * A visitor can leave one note when nobody answered in time or the residents said they are away.
 * Retrying returns the stored note; it claims the notice only if no request sent it, like a ring. The note
 * and its claim commit together, so a stored note always has its notice claimed, sent or claimable.
 */
export async function leaveNote(database: Database, token: string, id: string, note: string): Promise<VisitorSubmission> {
  return database.transaction(async (transaction) => {
    const home = await homeByToken(transaction, token);
    const updated = await transaction.query<PublicVisit>(
      `UPDATE visits SET note = $2, noted_at = NOW()
       WHERE id = $1 AND home_id = $5 AND note IS NULL AND created_at > NOW() - $3 * INTERVAL '1 second'
         AND ((answered_at IS NULL AND created_at <= NOW() - $4 * INTERVAL '1 second') OR reply = 'away')
       RETURNING ${PUBLIC_VISIT_COLUMNS}`,
      [id, note, DOORBELL.noteWindowSeconds, DOORBELL.responseWindowSeconds, home.id],
    );
    const [created] = updated.rows;
    const visit = created ?? await readVisit(transaction, token, id);
    if (!visit.noted) throw new AppError(HTTP.conflict, 'NOTE_UNAVAILABLE', 'Ya no se puede dejar un mensaje para este timbrazo.');
    return { visit, created: Boolean(created), notice: await claimNotice(transaction, 'note', id) };
  });
}

/**
 * Stores a visitor's note and notifies the home once, like {@link ringAndNotify}; the notice carries the
 * stored note. Nothing polls after a note, so success means it went out: while another request holds an
 * unsent notice, the visitor is asked to retry, and the retry sends it once that claim expires.
 */
export async function leaveNoteAndNotify(database: Database, token: string, id: string, note: string): Promise<PublicVisit> {
  const { visit, notice } = await leaveNote(database, token, id, note);
  if (notice.state === 'held') throw new AppError(HTTP.conflict, 'NOTE_NOTICE_PENDING', 'Guardamos tu mensaje, pero todavía no confirmamos el aviso a la casa. Volvé a tocar «Dejar mensaje» en unos segundos.');
  if (notice.state === 'none') return visit;
  await sendNote(database, id, notice);
  return visit;
}

/**
 * Stores a ring's delivery and how long the ring took in one statement, and returns the visitor-facing visit
 * so the ring response needs no extra read. Without `ringMs` the time counts since the visit was stored, on
 * the database's clock; a delivery stored again keeps the first time.
 */
export async function setDelivery(database: Database, id: string, delivery: DeliveryStatus, ringMs: number | null = null): Promise<PublicVisit> {
  const result = await database.query<PublicVisit>(
    `UPDATE visits SET delivery = $2, ring_ms = COALESCE(ring_ms, $3::int, (EXTRACT(EPOCH FROM clock_timestamp() - created_at) * $4)::int) WHERE id = $1 RETURNING ${PUBLIC_VISIT_COLUMNS}`,
    [id, delivery, ringMs, TIME.secondMs],
  );
  return result.rows[0];
}

/**
 * Only the name: the pause has its own operation, so a stale form never resumes a paused bell. The
 * name must differ from the resident's other homes, so their home switcher never shows two alike.
 */
export async function updateHomeName(database: Database, member: HomeMember, input: string, settings = residentSettings()) {
  const name = homeNameSchema.parse(input);
  requireFreeHomeName(await listResidentHomes(database, member, settings), name, member.homeId);
  await database.query('UPDATE homes SET name = $1 WHERE id = $2', [name, member.homeId]);
}

/** Both ends are set together; `null` for both turns quiet hours off. */
export async function updateQuietHours(database: Database, homeId: number, start: string | null, end: string | null) {
  if ((start === null) !== (end === null) || (start !== null && start === end)) throw new AppError(HTTP.badRequest, 'INVALID_QUIET_HOURS', 'Elegí un horario de inicio y de fin distintos.');
  await database.query('UPDATE homes SET quiet_start = $1, quiet_end = $2 WHERE id = $3', [start, end, homeId]);
}

/**
 * Timed pauses end on their own: nothing has to run when they expire. "Morning" is the next
 * occurrence of the resume time in the home's time zone, so pausing at 1:00 resumes the same day.
 * The home id is always the last parameter.
 */
const PAUSE_UPDATES: Record<PauseMode, [string, unknown[]]> = {
  resume: ['UPDATE homes SET enabled = TRUE, paused_until = NULL WHERE id = $1', []],
  indefinite: ['UPDATE homes SET enabled = FALSE, paused_until = NULL WHERE id = $1', []],
  hour: [`UPDATE homes SET enabled = TRUE, paused_until = NOW() + $1 * INTERVAL '1 minute' WHERE id = $2`, [PAUSE.hourMinutes]],
  morning: [
    `UPDATE homes SET enabled = TRUE, paused_until = (
       date_trunc('day', NOW() AT TIME ZONE $1)
       + CASE WHEN (NOW() AT TIME ZONE $1)::time < $2::time THEN INTERVAL '0 day' ELSE INTERVAL '1 day' END
       + $2::time
     ) AT TIME ZONE $1 WHERE id = $3`,
    [DOORBELL.timeZone, PAUSE.morningResumeTime],
  ],
};

export async function setPause(database: Database, homeId: number, mode: PauseMode) {
  const [sql, params] = PAUSE_UPDATES[mode];
  await database.query(sql, [...params, homeId]);
}

export async function rotateToken(database: Database, homeId: number) {
  await database.query('UPDATE homes SET token = $1 WHERE id = $2', [crypto.randomUUID(), homeId]);
}

/** What the daily cleanup deleted, by kind. */
export interface PurgedData { visits: number; rateLimits: number; rejectedRings: number; removedDevices: number }

/**
 * Daily cleanup that keeps the retention promise when nobody rings, in every home and one statement: visits
 * (with their messages, notes, receipts and per-device deliveries) older than the retention window, expired
 * visitor rate limits, and the rejected-ring counts (by day in the home's time zone) and traces of removed
 * devices older than that window.
 */
export async function purgeExpiredData(database: Database): Promise<PurgedData> {
  const result = await database.query<PurgedData>(
    `WITH visits_gone AS (DELETE FROM visits WHERE created_at < NOW() - $1 * INTERVAL '1 day' RETURNING 1),
     limits_gone AS (DELETE FROM rate_limits WHERE expires_at <= NOW() RETURNING 1),
     rejections_gone AS (DELETE FROM ring_rejections WHERE day < ((NOW() AT TIME ZONE $2) - $1 * INTERVAL '1 day')::date RETURNING 1),
     removals_gone AS (DELETE FROM device_removals WHERE removed_at < NOW() - $1 * INTERVAL '1 day' RETURNING 1)
     SELECT (SELECT COUNT(*)::int FROM visits_gone) AS visits, (SELECT COUNT(*)::int FROM limits_gone) AS "rateLimits",
       (SELECT COUNT(*)::int FROM rejections_gone) AS "rejectedRings", (SELECT COUNT(*)::int FROM removals_gone) AS "removedDevices"`,
    [DOORBELL.retentionDays, DOORBELL.timeZone],
  );
  return result.rows[0];
}
