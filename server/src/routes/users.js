import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { requireAuth, requireAdmin, requireCapability } from '../middleware/auth.js';
import { asyncHandler, httpError } from '../middleware/errors.js';
import { isValidDescriptor } from '../utils/face.js';
import { toDateString } from '../utils/age.js';
import { generateOtp, hashOtp, otpExpiryDate, canonicalPhone, phoneVariants } from '../utils/otp.js';
import { ROLES } from '../utils/roles.js';
import { publicUser } from './auth.js';

const router = Router();

const profileSchema = z.object({
  fullName: z.string().min(2).max(120),
  // Required: the surau needs each member's date of birth (age is derived) and
  // gender, plus a contact address.
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  gender: z.enum(['male', 'female']),
  address: z.string().trim().min(5).max(300),
});

const dependentSchema = z.object({
  fullName: z.string().min(2).max(120),
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  gender: z.enum(['male', 'female']),
});

/**
 * Staff-assisted registration (AJK/admin): create a member account on behalf
 * of someone else, optionally under a guardian.
 *
 * The guardian phone is optional — when given and not yet registered, a
 * PLACEHOLDER parent account is created so the child can be attached to it.
 * When the parent later registers with that same number, verify-otp matches
 * the existing account and they inherit the child (no duplicate parent).
 */
const staffRegisterSchema = z.object({
  fullName: z.string().min(2).max(120),
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  gender: z.enum(['male', 'female']),
  // Optional guardian phone. When omitted the member is created without a
  // guardian and can be linked later (PATCH /users/:id/guardian).
  guardianPhone: z.string().min(8).max(20).optional().nullable(),
  // When true, a near-duplicate member blocks the request with the candidate
  // list instead of creating a new account (see the dedup search below).
  confirmDuplicate: z.boolean().optional(),
});

// Give an existing dependent their own phone number so they can log in and
// check themselves in. The account keeps its id (history + enrolled face) and
// stays linked to the guardian.
const promoteSchema = z.object({
  phone: z.string().min(8).max(20),
});

const adminUpdateUserSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal('')),
  gender: z.enum(['male', 'female']).optional().nullable().or(z.literal('')),
  address: z.string().trim().max(300).optional().nullable(),
  phone: z.string().trim().max(20).optional().nullable(),
  guardianPhone: z.string().trim().max(20).optional().nullable(),
});

/** Update own profile. */
router.put(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = profileSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'Invalid profile data');
    const { fullName, birthDate, gender, address } = parsed.data;

    const { rows } = await query(
      `UPDATE users
       SET full_name = $1, birth_date = $2, gender = $3, address = $4, updated_at = now()
       WHERE id = $5 RETURNING *`,
      [fullName, birthDate ?? null, gender ?? null, address ?? null, req.user.sub],
    );
    if (!rows[0]) throw httpError(404, 'User not found');
    res.json({ user: publicUser(rows[0]) });
  }),
);

/** Enroll (or re-enroll) a face descriptor for the current user. */
router.post(
  '/me/face',
  requireAuth,
  asyncHandler(async (req, res) => {
    const descriptor = req.body?.descriptor;
    if (!isValidDescriptor(descriptor)) {
      throw httpError(400, 'A valid 128-value face descriptor is required');
    }
    const { rows } = await query(
      `UPDATE users
       SET face_descriptor = $1, face_enrolled_at = now(), updated_at = now()
       WHERE id = $2 RETURNING *`,
      [JSON.stringify(descriptor), req.user.sub],
    );
    if (!rows[0]) throw httpError(404, 'User not found');
    res.json({ ok: true, user: publicUser(rows[0]) });
  }),
);

/**
 * Dependents (children) managed by the current user.
 * A dependent has no phone of their own and cannot log in; the guardian
 * enrolls their face and checks them in.
 *
 * NOTE: these routes deliberately use `requireAuth` ONLY — never
 * `requireCapability('manageDependents')`. Every member (including a freshly
 * registered `youth`) must be able to add their own children without an admin
 * promoting them to `parent` first. Safety comes from the `guardian_id = $X`
 * scoping below, which means a caller can only ever touch their OWN dependents.
 */
router.get(
  '/me/dependents',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT * FROM users
       WHERE guardian_id = $1 OR co_guardian_id = $1
       ORDER BY created_at ASC`,
      [req.user.sub],
    );
    res.json({ dependents: rows.map(publicUser) });
  }),
);

/** Create a dependent under the current user. */
router.post(
  '/me/dependents',
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = dependentSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'Invalid dependent data');
    const { fullName, birthDate, gender } = parsed.data;

    const { rows } = await query(
      `INSERT INTO users (phone, full_name, birth_date, gender, role, guardian_id)
       VALUES (NULL, $1, $2, $3, 'youth', $4) RETURNING *`,
      [fullName, birthDate ?? null, gender ?? null, req.user.sub],
    );
    res.status(201).json({ dependent: publicUser(rows[0]) });
  }),
);

/**
 * Give a dependent their own phone number so they can log in.
 *
 * The row is UPDATED, not recreated: attendance, Quran logs, merits and the
 * enrolled face descriptor all carry over, and `guardian_id` is kept so the
 * guardian still sees the child in the family view. Either the guardian
 * themselves or an admin may do this.
 */
router.post(
  '/me/dependents/:id/phone',
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = promoteSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'A valid phone number is required');
    const phone = canonicalPhone(parsed.data.phone);

    const isAdmin = req.user.role === 'admin';
    const { rows: depRows } = await query(
      isAdmin
        ? `SELECT * FROM users WHERE id = $1 AND guardian_id IS NOT NULL`
        : `SELECT * FROM users
           WHERE id = $1 AND (guardian_id = $2 OR co_guardian_id = $2)`,
      isAdmin ? [req.params.id] : [req.params.id, req.user.sub],
    );
    const dependent = depRows[0];
    if (!dependent) throw httpError(404, 'Dependent not found');

    // Reject a number already used by another account (match any spelling).
    const { rows: existing } = await query(
      `SELECT id FROM users WHERE phone = ANY($1::text[]) AND id <> $2`,
      [phoneVariants(phone), dependent.id],
    );
    if (existing[0]) throw httpError(409, 'That phone number is already registered to another account.');

    const { rows } = await query(
      `UPDATE users SET phone = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [phone, dependent.id],
    );
    res.json({ dependent: publicUser(rows[0]) });
  }),
);

/**
 * Set (or clear) a dependent's SECOND guardian.
 *
 * Both parents often bring the same child to the surau separately, so either
 * guardian must be able to check the child in. The primary guardian adds the
 * other parent by phone number; that parent must already have an account.
 *
 * Body: { phone } to set, or { phone: null } to clear.
 */
router.post(
  '/me/dependents/:id/co-guardian',
  requireAuth,
  asyncHandler(async (req, res) => {
    const raw = req.body?.phone;
    const isAdmin = req.user.role === 'admin';

    // Only the primary guardian (or an admin) may change this.
    const { rows: depRows } = await query(
      isAdmin
        ? `SELECT * FROM users WHERE id = $1 AND guardian_id IS NOT NULL`
        : `SELECT * FROM users WHERE id = $1 AND guardian_id = $2`,
      isAdmin ? [req.params.id] : [req.params.id, req.user.sub],
    );
    const dependent = depRows[0];
    if (!dependent) throw httpError(404, 'Dependent not found');

    // Clearing the co-guardian.
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      const { rows } = await query(
        `UPDATE users SET co_guardian_id = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
        [dependent.id],
      );
      return res.json({ dependent: publicUser(rows[0]) });
    }

    const phone = canonicalPhone(String(raw));
    const { rows: guardianRows } = await query(
      `SELECT id, full_name FROM users
       WHERE phone = ANY($1::text[]) AND is_active = TRUE AND guardian_id IS NULL`,
      [phoneVariants(phone)],
    );
    const coGuardian = guardianRows[0];
    if (!coGuardian) {
      throw httpError(
        404,
        'No active member found with that phone number. They need to register first.',
      );
    }
    if (coGuardian.id === dependent.guardian_id) {
      throw httpError(400, 'That is already the primary guardian.');
    }

    const { rows } = await query(
      `UPDATE users SET co_guardian_id = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [coGuardian.id, dependent.id],
    );
    res.json({ dependent: publicUser(rows[0]) });
  }),
);

/** Update a dependent owned by the current user. */
router.put(
  '/me/dependents/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = dependentSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'Invalid dependent data');
    const { fullName, birthDate, gender } = parsed.data;

    const { rows } = await query(
      `UPDATE users
       SET full_name = $1, birth_date = $2, gender = $3, updated_at = now()
       WHERE id = $4 AND (guardian_id = $5 OR co_guardian_id = $5) RETURNING *`,
      [fullName, birthDate ?? null, gender ?? null, req.params.id, req.user.sub],
    );
    if (!rows[0]) throw httpError(404, 'Dependent not found');
    res.json({ dependent: publicUser(rows[0]) });
  }),
);

/** Enroll (or re-enroll) a face descriptor for a dependent. */
router.post(
  '/me/dependents/:id/face',
  requireAuth,
  asyncHandler(async (req, res) => {
    const descriptor = req.body?.descriptor;
    if (!isValidDescriptor(descriptor)) {
      throw httpError(400, 'A valid 128-value face descriptor is required');
    }
    const { rows } = await query(
      `UPDATE users
       SET face_descriptor = $1, face_enrolled_at = now(), updated_at = now()
       WHERE id = $2 AND (guardian_id = $3 OR co_guardian_id = $3) RETURNING *`,
      [JSON.stringify(descriptor), req.params.id, req.user.sub],
    );
    if (!rows[0]) throw httpError(404, 'Dependent not found');
    res.json({ ok: true, dependent: publicUser(rows[0]) });
  }),
);

/** Remove a dependent (and their attendance, via ON DELETE CASCADE). */
router.delete(
  '/me/dependents/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { rowCount } = await query(
      `DELETE FROM users WHERE id = $1 AND (guardian_id = $2 OR co_guardian_id = $2)`,
      [req.params.id, req.user.sub],
    );
    if (!rowCount) throw httpError(404, 'Dependent not found');
    res.json({ ok: true });
  }),
);

/**
 * Staff (AJK/admin): register a member on behalf of someone else — e.g. a
 * remaja whose parent is not at the surau or has phone issues.
 *
 * Dedup rules:
 * - Guardian: looked up by phone (any spelling). If no account exists yet, a
 *   placeholder parent account is created for that number, so when the parent
 *   later registers with the same phone they log into the SAME account and
 *   already have this child attached — never a duplicate parent.
 * - Member: before creating, active members with the same normalised name are
 *   searched. If any exist and the caller has not confirmed, the request is
 *   rejected with the candidate list so the AJK can either link the existing
 *   member to the guardian or confirm it really is a new person. Names are not
 *   unique, so this is a confirm-first flow rather than a hard block.
 */
/**
 * Resolve an existing guardian account by phone (matching any equivalent
 * spelling) or create a placeholder parent account for an unregistered phone.
 *
 * Uses `ON CONFLICT (phone) DO NOTHING` + re-select so two AJKs registering
 * siblings under the same unregistered parent phone at the same moment never
 * hit a duplicate-key 500 error.
 */
async function resolveOrCreateGuardian(rawPhone, excludeMemberId = null) {
  const phone = canonicalPhone(String(rawPhone ?? ''));
  const phoneCheck = z.string().min(8).max(20).safeParse(phone);
  if (!phoneCheck.success) {
    throw httpError(400, 'Please enter a valid guardian phone number.');
  }

  const findExisting = async () => {
    const { rows } = await query(
      `SELECT * FROM users WHERE phone = ANY($1::text[]) AND is_active = TRUE`,
      [phoneVariants(phone)],
    );
    return rows[0] || null;
  };

  let guardian = await findExisting();
  let guardianCreated = false;

  if (!guardian) {
    const { rows: placeholderRows } = await query(
      `INSERT INTO users (phone, full_name, role)
       VALUES ($1, 'New Member', 'youth')
       ON CONFLICT (phone) DO NOTHING
       RETURNING *`,
      [phone],
    );
    if (placeholderRows[0]) {
      guardian = placeholderRows[0];
      guardianCreated = true;
    } else {
      // Another request created this phone row concurrently, or an inactive
      // account already holds it.
      guardian = await findExisting();
      if (!guardian) {
        throw httpError(
          409,
          'That phone number belongs to a deactivated account. Please ask an admin for help.',
        );
      }
    }
  }

  if (guardian.guardian_id) {
    throw httpError(400, 'That phone number belongs to a dependent account, not a parent.');
  }
  if (excludeMemberId && guardian.id === excludeMemberId) {
    throw httpError(400, 'A member cannot be their own guardian.');
  }

  return { guardian, guardianCreated };
}

router.post(
  '/dependents',
  requireAuth,
  requireCapability('registerMembers'),
  asyncHandler(async (req, res) => {
    const parsed = staffRegisterSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'Invalid member data');
    const { fullName, birthDate, gender, guardianPhone, confirmDuplicate } = parsed.data;

    // --- Member dedup: same normalised name across ALL active members
    // (including existing dependents, who are the most likely duplicates). ---
    const normalised = fullName.trim().toLowerCase().replace(/\s+/g, ' ');
    const { rows: nameMatches } = await query(
      `SELECT u.id, u.full_name, u.birth_date, u.gender, u.phone, u.guardian_id,
              g.full_name AS guardian_name, g.phone AS guardian_phone
       FROM users u
       LEFT JOIN users g ON g.id = u.guardian_id
       WHERE u.is_active = TRUE
         AND regexp_replace(lower(trim(u.full_name)), '\\s+', ' ', 'g') = $1
       ORDER BY u.created_at ASC`,
      [normalised],
    );
    if (nameMatches.length > 0 && !confirmDuplicate) {
      return res.status(409).json({
        error:
          'A member with this name may already exist. Review the list below, then either link them to the guardian or confirm they are new.',
        code: 'DUPLICATE_CANDIDATES',
        candidates: nameMatches.map((m) => ({
          id: m.id,
          fullName: m.full_name,
          birthDate: m.birth_date ? toDateString(m.birth_date) : null,
          gender: m.gender || null,
          phoneLast4: m.phone ? String(m.phone).slice(-4) : null,
          hasGuardian: Boolean(m.guardian_id),
          guardianName: m.guardian_name || null,
          guardianPhoneLast4: m.guardian_phone ? String(m.guardian_phone).slice(-4) : null,
        })),
      });
    }

    // --- Resolve (or create) the guardian. ---
    let guardianId = null;
    let guardianCreated = false;
    let guardian = null;
    if (guardianPhone) {
      const resolved = await resolveOrCreateGuardian(guardianPhone);
      guardian = resolved.guardian;
      guardianId = guardian.id;
      guardianCreated = resolved.guardianCreated;
    }

    // --- Create the member. ---
    const { rows: memberRows } = await query(
      `INSERT INTO users (phone, full_name, birth_date, gender, role, guardian_id)
       VALUES (NULL, $1, $2, $3, 'youth', $4) RETURNING *`,
      [fullName.trim(), birthDate ?? null, gender ?? null, guardianId],
    );
    const member = memberRows[0];

    res.status(201).json({
      member: publicUser(member),
      guardian: guardian ? publicUser(guardian) : null,
      guardianCreated,
    });
  }),
);

/**
 * Staff (AJK/admin): link an EXISTING member to a guardian by phone — used
 * when the dedup flow above found "that's them" instead of creating a new
 * account. The guardian is resolved exactly like registration: an existing
 * account, or a new placeholder for an unregistered phone.
 */
router.patch(
  '/:id/guardian',
  requireAuth,
  requireCapability('registerMembers'),
  asyncHandler(async (req, res) => {
    const raw = req.body?.guardianPhone;
    if (!raw) throw httpError(400, 'A guardian phone number is required');

    const { rows: memberRows } = await query(
      `SELECT * FROM users WHERE id = $1 AND is_active = TRUE`,
      [req.params.id],
    );
    const member = memberRows[0];
    if (!member) throw httpError(404, 'Member not found');
    if (member.guardian_id) {
      throw httpError(409, 'This member already has a guardian. Ask an admin to change it.');
    }

    const { guardian, guardianCreated } = await resolveOrCreateGuardian(raw, member.id);

    const { rows: updated } = await query(
      `UPDATE users SET guardian_id = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [guardian.id, member.id],
    );
    res.json({
      member: publicUser(updated[0]),
      guardian: publicUser(guardian),
      guardianCreated,
    });
  }),
);

/**
 * Staff (AJK/teacher/admin): enroll a face descriptor for an existing member
 * (for example, right after registering a remaja on behalf of an absent parent).
 */
router.post(
  '/:id/face',
  requireAuth,
  requireCapability('registerMembers'),
  asyncHandler(async (req, res) => {
    const descriptor = req.body?.descriptor;
    if (!isValidDescriptor(descriptor)) {
      throw httpError(400, 'Invalid face descriptor');
    }
    const { rows } = await query(
      `UPDATE users
       SET face_descriptor = $1::jsonb, face_enrolled_at = now(), updated_at = now()
       WHERE id = $2 AND is_active = TRUE
       RETURNING *`,
      [JSON.stringify(descriptor), req.params.id],
    );
    if (!rows[0]) throw httpError(404, 'Member not found');
    res.json({ user: publicUser(rows[0]) });
  }),
);

/** Staff: list all users (teachers/AJK need this to pick a member). */
router.get(
  '/',
  requireAuth,
  requireCapability('viewMembers'),
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT u.*, g.full_name AS guardian_name, g.phone AS guardian_phone, cg.full_name AS co_guardian_name
       FROM users u
       LEFT JOIN users g ON g.id = u.guardian_id
       LEFT JOIN users cg ON cg.id = u.co_guardian_id
       ORDER BY u.created_at DESC`,
    );
    res.json({
      users: rows.map((row) => ({
        ...publicUser(row),
        guardianName: row.guardian_name || null,
        guardianPhone: row.guardian_phone || null,
        coGuardianName: row.co_guardian_name || null,
      })),
    });
  }),
);

/**
 * Admin: update any member's profile details (name, DOB, gender, phone,
 * address, and optionally guardian link). Useful for fixing "New Member"
 * placeholder parent names, typos, phone changes, or re-linking dependents.
 */
router.put(
  '/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const parsed = adminUpdateUserSchema.safeParse(req.body);
    if (!parsed.success) throw httpError(400, 'Invalid member details');

    const { rows: targetRows } = await query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    const target = targetRows[0];
    if (!target) throw httpError(404, 'Member not found');

    const { fullName, birthDate, gender, address, phone, guardianPhone } = parsed.data;
    const nextBirthDate = birthDate ? birthDate : null;
    const nextGender = gender ? gender : null;
    const nextAddress = address && address.length > 0 ? address : null;

    // Resolve phone update (when provided).
    let nextPhone = target.phone;
    if (phone !== undefined) {
      const trimmedPhone = (phone || '').trim();
      if (!trimmedPhone) {
        nextPhone = null;
      } else {
        const canonical = canonicalPhone(trimmedPhone);
        if (canonical.length < 8 || canonical.length > 20) {
          throw httpError(400, 'Please enter a valid phone number.');
        }
        const { rows: conflict } = await query(
          `SELECT id FROM users WHERE phone = ANY($1::text[]) AND id <> $2`,
          [phoneVariants(canonical), target.id],
        );
        if (conflict[0]) {
          throw httpError(409, 'That phone number is already registered to another account.');
        }
        nextPhone = canonical;
      }
    }

    // Resolve guardian update (when provided).
    let nextGuardianId = target.guardian_id;
    let guardian = null;
    let guardianCreated = false;
    if (guardianPhone !== undefined) {
      const trimmedGuardian = (guardianPhone || '').trim();
      if (!trimmedGuardian) {
        nextGuardianId = null;
      } else {
        const { rows: depCountRows } = await query(
          `SELECT COUNT(*)::int AS count FROM users WHERE guardian_id = $1`,
          [target.id],
        );
        if (depCountRows[0].count > 0) {
          throw httpError(
            400,
            'This member has dependents of their own and cannot be linked under another guardian.',
          );
        }
        const resolved = await resolveOrCreateGuardian(trimmedGuardian, target.id);
        guardian = resolved.guardian;
        guardianCreated = resolved.guardianCreated;
        nextGuardianId = guardian.id;
      }
    }

    // Prevent stripping the phone from a non-dependent account that previously had one
    // (otherwise the account has no way to log in and no guardian).
    if (!nextPhone && !nextGuardianId && target.phone) {
      throw httpError(
        400,
        'A standalone member must keep a phone number unless linked to a guardian.',
      );
    }

    const { rows } = await query(
      `UPDATE users
       SET full_name = $1,
           birth_date = $2,
           gender = $3,
           address = $4,
           phone = $5,
           guardian_id = $6,
           updated_at = now()
       WHERE id = $7
       RETURNING *`,
      [fullName, nextBirthDate, nextGender, nextAddress, nextPhone, nextGuardianId, target.id],
    );

    res.json({
      user: publicUser(rows[0]),
      guardian: guardian ? publicUser(guardian) : null,
      guardianCreated,
    });
  }),
);

/**
 * Admin: permanently delete a member.
 *
 * Guardrails:
 * - An admin cannot delete themselves.
 * - A guardian with dependents cannot be deleted until their dependents are
 *   re-linked or removed first (since users.guardian_id uses ON DELETE CASCADE).
 */
router.delete(
  '/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { rows: targetRows } = await query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    const target = targetRows[0];
    if (!target) throw httpError(404, 'Member not found');

    if (target.id === req.user.sub) {
      throw httpError(400, 'You cannot delete your own admin account.');
    }

    const { rows: depCountRows } = await query(
      `SELECT COUNT(*)::int AS count FROM users WHERE guardian_id = $1`,
      [target.id],
    );
    const depCount = depCountRows[0].count;
    if (depCount > 0) {
      throw httpError(
        409,
        `This member still has ${depCount} dependent${depCount === 1 ? '' : 's'}. Re-link or remove their dependents first, or deactivate this account instead.`,
      );
    }

    await query('DELETE FROM users WHERE id = $1', [target.id]);
    res.json({ ok: true });
  }),
);

/** Admin: change a member's role. */
router.patch(
  '/:id/role',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const role = req.body?.role;
    if (!ROLES.includes(role)) throw httpError(400, 'Invalid role');

    const { rows: targetRows } = await query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    const target = targetRows[0];
    if (!target) throw httpError(404, 'User not found');
    if (target.guardian_id) throw httpError(400, 'Dependents inherit their guardian\'s role');

    // Never let an admin demote themselves and lock everyone out.
    if (target.id === req.user.sub && role !== 'admin') {
      throw httpError(400, 'You cannot change your own admin role');
    }

    const { rows } = await query(
      `UPDATE users SET role = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [role, req.params.id],
    );
    res.json({ user: publicUser(rows[0]) });
  }),
);

/** Admin: toggle active status. */
router.patch(
  '/:id/active',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const isActive = Boolean(req.body?.isActive);
    const { rows } = await query(
      `UPDATE users SET is_active = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [isActive, req.params.id],
    );
    if (!rows[0]) throw httpError(404, 'User not found');
    res.json({ user: publicUser(rows[0]) });
  }),
);

/**
 * Admin-assisted login: generate a one-time code for a member who cannot
 * receive Telegram/SMS. The admin reads the code out to them in person.
 * The code is returned in the response (admins are trusted) and is valid
 * for the normal OTP window.
 */
router.post(
  '/:id/login-code',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { rows: userRows } = await query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    const user = userRows[0];
    if (!user) throw httpError(404, 'User not found');
    if (!user.is_active) throw httpError(403, 'This account is deactivated');
    if (!user.phone) {
      throw httpError(400, 'This is a dependent account and has no phone number to log in with.');
    }

    const code = generateOtp();
    const codeHash = await hashOtp(code);

    await query(
      `INSERT INTO otp_codes (phone, code_hash, purpose, expires_at)
       VALUES ($1, $2, 'admin-assisted', $3)`,
      [user.phone, codeHash, otpExpiryDate()],
    );

    res.json({
      ok: true,
      code,
      phone: user.phone,
      fullName: user.full_name,
      expiresAt: otpExpiryDate(),
    });
  }),
);

export default router;
