import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { config } from '../config.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { asyncHandler, httpError } from '../middleware/errors.js';
import { isValidDescriptor, findBestMatch } from '../utils/face.js';
import { withinGeofence, isValidCoordinate, formatDistance } from '../utils/geo.js';
import { getCurrentWindow, getPrayerWindows, PRAYER_KEYS } from '../utils/prayerTimes.js';
import { dateInTz } from '../utils/timezone.js';

const router = Router();

const PRAYERS = PRAYER_KEYS;

const checkInSchema = z.object({
  // Optional: when omitted the server infers the prayer from the current window.
  prayer: z.enum(PRAYERS).optional(),
  descriptor: z.array(z.number()).length(128),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  // Reported GPS accuracy in metres. Used to explain a failed geofence check
  // honestly (a coarse fix is not evidence the member is far away).
  accuracy: z.number().optional().nullable(),
  // Optional: check in on behalf of another member. Any member may do this —
  // the verified face must still match the target, which is the real proof
  // that the person is present at the surau.
  forUserId: z.string().uuid().optional(),
});

const identifySchema = z.object({
  descriptor: z.array(z.number()).length(128),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  accuracy: z.number().optional().nullable(),
});

function todayInTimezone() {
  // Attendance day is based on the surau's timezone, not the server's.
  return dateInTz(new Date(), config.prayer.timezone);
}

/**
 * Enforce the geofence when enabled. Throws a 403 with a helpful message
 * when the device is outside the surau's radius.
 *
 * `accuracy` (metres, from the browser) is used only to make the failure
 * message honest: if the reported fix is coarser than the distance we measured,
 * we cannot actually tell whether the member is inside the fence, so we say so
 * instead of asserting a distance we do not trust.
 */
function assertWithinGeofence(latitude, longitude, accuracy = null) {
  if (!config.geofence.enabled) return null;
  if (!isValidCoordinate(latitude, longitude)) {
    throw httpError(
      403,
      'Location is required to check in. Please allow location access and try again.',
    );
  }
  const { ok, distance } = withinGeofence(latitude, longitude, {
    latitude: config.prayer.latitude,
    longitude: config.prayer.longitude,
    radiusMeters: config.geofence.radiusMeters,
  });
  if (!ok) {
    const acc = Number(accuracy);
    // A fix whose error is comparable to (or larger than) the measured distance
    // cannot distinguish "at the surau" from "far away".
    if (Number.isFinite(acc) && acc > 0 && acc >= distance) {
      throw httpError(
        403,
        `We could not confirm your location accurately enough (GPS accuracy about ` +
          `${formatDistance(acc)}). Move outdoors or near a window and try again.`,
      );
    }
    throw httpError(
      403,
      `You must be at the surau to check in (you are about ${formatDistance(distance)} away).`,
    );
  }
  return distance;
}

function formatWindow(w) {
  if (!w) return null;
  return {
    prayer: w.prayer,
    adhan: w.adhan.toISOString(),
    start: w.start.toISOString(),
    end: w.end.toISOString(),
  };
}

/**
 * Which prayer is currently open for check-in, plus the next one.
 * Used by the client to auto-select the prayer and show a countdown.
 */
router.get(
  '/current',
  requireAuth,
  asyncHandler(async (req, res) => {
    let win;
    try {
      win = await getCurrentWindow();
    } catch (err) {
      // Prayer times come from an external API. When it is unreachable we
      // return 503 with a clear reason instead of an opaque 500, and the client
      // shows a retry prompt rather than "Loading…" forever.
      console.error('[attendance/current] prayer times unavailable:', err.message);
      throw httpError(
        503,
        'Prayer times are temporarily unavailable. Please try again in a moment.',
      );
    }
    const { current, next, date } = win;
    res.json({
      date,
      enforceWindow: config.prayer.enforceWindow,
      windowBeforeMinutes: config.prayer.beforeMinutes,
      windowAfterMinutes: config.prayer.afterMinutes,
      current: formatWindow(current),
      next: formatWindow(next),
    });
  }),
);

/**
 * Identify a member from a live face scan (1-to-many).
 *
 * Any member can scan a youth's face at the surau and get a *suggestion* of
 * who it is. The client must confirm before recording anything, so a false
 * match can never silently mis-attribute activity. The response carries only a
 * name and a confidence score — browsing the member list stays staff-only
 * (`viewMembers`).
 *
 * Returns the best match plus the runner-up (for confidence display).
 */
router.post(
  '/identify',
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = identifySchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'Invalid identify payload');
    const { descriptor, latitude, longitude, accuracy } = parsed.data;

    if (!isValidDescriptor(descriptor)) throw httpError(400, 'Invalid face descriptor');

    // Anyone scanning must also be at the surau.
    const distanceFromSurau = assertWithinGeofence(latitude, longitude, accuracy);

    const { rows: candidates } = await query(
      `SELECT id, full_name, guardian_id, face_descriptor FROM users
       WHERE is_active = TRUE AND face_descriptor IS NOT NULL`,
    );

    // Rank all candidates by distance so we can show a confidence margin.
    const ranked = candidates
      .map((c) => {
        const match = findBestMatch(descriptor, [c], config.faceMatchThreshold);
        return match ? { id: c.id, fullName: c.full_name, isDependent: Boolean(c.guardian_id), distance: match.distance } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.distance - b.distance);

    const best = ranked[0] || null;
    if (!best) {
      throw httpError(404, 'No matching member found. They may not have enrolled their face yet.');
    }

    const runnerUp = ranked[1] || null;
    res.json({
      match: {
        id: best.id,
        fullName: best.fullName,
        isDependent: best.isDependent,
        confidence: Number((1 - best.distance).toFixed(3)),
      },
      runnerUp: runnerUp
        ? {
            id: runnerUp.id,
            fullName: runnerUp.fullName,
            confidence: Number((1 - runnerUp.distance).toFixed(3)),
          }
        : null,
      distanceFromSurau,
    });
  }),
);

/**
 * Face-verified check-in.
 * The client sends the live face descriptor; we match it against all enrolled
 * users and record attendance for the best match within the threshold.
 *
 * The prayer is inferred from the current prayer-time window unless the client
 * explicitly sends one (and window enforcement is disabled).
 */
router.post(
  '/check-in',
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = checkInSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'Invalid check-in payload');
    const { descriptor, latitude, longitude, accuracy, forUserId } = parsed.data;

    if (!isValidDescriptor(descriptor)) throw httpError(400, 'Invalid face descriptor');

    // The device must be at the surau. Capture the distance for the response
    // diagnostics below.
    const distanceFromSurau = assertWithinGeofence(latitude, longitude, accuracy);

    // Any member may check in on behalf of someone else — a parent for their
    // child, a youth for a friend who left their phone at home, an AJK for a
    // whole class. The verified face must still match the target member, so
    // the scan itself is the proof that the person is present.
    let targetUserId = req.user.sub;
    if (forUserId && forUserId !== req.user.sub) {
      const { rows: targetRows } = await query(
        `SELECT id FROM users WHERE id = $1 AND is_active = TRUE`,
        [forUserId],
      );
      if (!targetRows[0]) throw httpError(403, 'Member not found.');
      targetUserId = forUserId;
    }

    // Members check themselves in, but only once their face is enrolled.
    const { rows: targetRows } = await query(
      `SELECT id, full_name, face_descriptor IS NOT NULL AS has_face
       FROM users WHERE id = $1 AND is_active = TRUE`,
      [targetUserId],
    );
    const target = targetRows[0];
    if (!target) throw httpError(404, 'Member not found');
    if (!target.has_face) {
      throw httpError(
        409,
        targetUserId === req.user.sub
          ? 'You need to register your face before you can check in. Open the Profile tab to enroll it.'
          : `${target.full_name} has no face enrolled yet. Ask their guardian to enroll it first.`,
      );
    }

    // Resolve which prayer this check-in is for.
    const { current } = await getCurrentWindow();
    let prayer = parsed.data.prayer;

    if (config.prayer.enforceWindow) {
      if (!current) {
        throw httpError(
          409,
          'No prayer is open for check-in right now. Please try again during the prayer window.',
        );
      }
      prayer = current.prayer;
    } else if (!prayer) {
      if (!current) throw httpError(409, 'No prayer is open for check-in right now.');
      prayer = current.prayer;
    }

    const { rows: candidates } = await query(
      `SELECT id, full_name, face_descriptor FROM users
       WHERE is_active = TRUE AND face_descriptor IS NOT NULL`,
    );

    const match = findBestMatch(descriptor, candidates, config.faceMatchThreshold);
    if (!match) {
      throw httpError(401, 'Face not recognized. Please try again or see an admin.');
    }

    // The verified face must belong to the logged-in user (or their dependent).
    if (match.user.id !== targetUserId) {
      throw httpError(403, 'This face does not match the selected member.');
    }

    const date = todayInTimezone();
    const { rows } = await query(
      // When someone checks in on behalf of another member, record who did it
      // so admins can audit unusual patterns (e.g. one member checking in a
      // whole group every day). DO NOTHING preserves the original check-in
      // timestamp and verified_by so a later accidental re-scan never
      // overwrites a self check-in or earlier audit record.
      `INSERT INTO attendance (user_id, prayer, attendance_date, method, face_score, latitude, longitude, verified_by)
       VALUES ($1, $2, $3, 'face', $4, $5, $6, $7)
       ON CONFLICT (user_id, prayer, attendance_date) DO NOTHING
       RETURNING *`,
      [
        match.user.id,
        prayer,
        date,
        match.distance,
        latitude ?? null,
        longitude ?? null,
        // Only set when checking in for someone else; self check-ins stay null.
        targetUserId === req.user.sub ? null : req.user.sub,
      ],
    );

    const alreadyCheckedIn = rows.length === 0;
    let attendance = rows[0];
    if (alreadyCheckedIn) {
      const { rows: existingRows } = await query(
        `SELECT * FROM attendance
         WHERE user_id = $1 AND prayer = $2 AND attendance_date = $3`,
        [match.user.id, prayer, date],
      );
      attendance = existingRows[0];
    }

    res.json({
      ok: true,
      alreadyCheckedIn,
      attendance,
      confidence: Number((1 - match.distance).toFixed(3)),
      distance: Number(match.distance.toFixed(3)),
      // Diagnostics: how far the device reported being, and how precise that
      // fix claimed to be. Useful when a member is at the surau but the
      // geofence disagrees.
      distanceFromSurau: distanceFromSurau ?? null,
      accuracy: Number.isFinite(Number(accuracy)) ? Number(accuracy) : null,
    });
  }),
);

/** Current user's attendance history. */
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit || 60), 365);
    const { rows } = await query(
      `SELECT * FROM attendance WHERE user_id = $1
       ORDER BY attendance_date DESC, checked_in_at DESC LIMIT $2`,
      [req.user.sub, limit],
    );
    res.json({ attendance: rows });
  }),
);

/** Today's attendance for the current user. */
router.get(
  '/me/today',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT prayer FROM attendance WHERE user_id = $1 AND attendance_date = $2`,
      [req.user.sub, todayInTimezone()],
    );
    res.json({ date: todayInTimezone(), prayers: rows.map((r) => r.prayer) });
  }),
);

/**
 * Today's attendance for the current user and all their dependents.
 * Used by the check-in page so a guardian can see who still needs checking in.
 */
router.get(
  '/family/today',
  requireAuth,
  asyncHandler(async (req, res) => {
    const date = todayInTimezone();
    const { rows } = await query(
      `SELECT u.id, u.full_name, u.guardian_id, u.face_descriptor IS NOT NULL AS has_face,
              COALESCE(array_agg(a.prayer) FILTER (WHERE a.prayer IS NOT NULL), '{}') AS prayers
       FROM users u
       LEFT JOIN attendance a ON a.user_id = u.id AND a.attendance_date = $2
       WHERE u.id = $1 OR u.guardian_id = $1 OR u.co_guardian_id = $1
       GROUP BY u.id
       ORDER BY (u.id <> $1), (u.guardian_id IS NOT NULL), u.created_at ASC`,
      [req.user.sub, date],
    );
    res.json({
      date,
      members: rows.map((r) => ({
        id: r.id,
        fullName: r.full_name,
        isDependent: r.id !== req.user.sub,
        hasFace: r.has_face,
        prayers: r.prayers,
      })),
    });
  }),
);

/** Attendance history for the current user and all their dependents. */
router.get(
  '/family',
  requireAuth,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit || 60), 365);
    const { rows } = await query(
      `SELECT a.*, u.full_name, u.guardian_id
       FROM attendance a
       JOIN users u ON u.id = a.user_id
       WHERE u.id = $1 OR u.guardian_id = $1 OR u.co_guardian_id = $1
       ORDER BY a.attendance_date DESC, a.checked_in_at DESC
       LIMIT $2`,
      [req.user.sub, limit],
    );
    res.json({ attendance: rows });
  }),
);

/** Admin: manual check-in on behalf of a user. */
router.post(
  '/manual',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const userId = req.body?.userId;
    const prayer = req.body?.prayer;
    const date = req.body?.date || todayInTimezone();
    if (!userId || !PRAYERS.includes(prayer)) throw httpError(400, 'userId and valid prayer required');

    const { rows } = await query(
      `INSERT INTO attendance (user_id, prayer, attendance_date, method, verified_by)
       VALUES ($1, $2, $3, 'manual', $4)
       ON CONFLICT (user_id, prayer, attendance_date)
       DO UPDATE SET method = 'manual', verified_by = EXCLUDED.verified_by, checked_in_at = now()
       RETURNING *`,
      [userId, prayer, date, req.user.sub],
    );
    res.json({ ok: true, attendance: rows[0] });
  }),
);

/** Admin: attendance for a given date. */
router.get(
  '/date/:date',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT a.*, u.full_name, u.phone, u.guardian_id, g.full_name AS guardian_name
       FROM attendance a
       JOIN users u ON u.id = a.user_id
       LEFT JOIN users g ON g.id = u.guardian_id
       WHERE a.attendance_date = $1
       ORDER BY a.prayer, a.checked_in_at`,
      [req.params.date],
    );
    res.json({ date: req.params.date, attendance: rows });
  }),
);

export default router;
