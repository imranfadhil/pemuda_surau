/**
 * Role-based access control.
 *
 * Roles:
 *   admin   - full access
 *   parent  - manage children + prayer check-in
 *   teacher - prayer check-in + Quran (recitation/memorization) + merits
 *             (may also record Quran for members from anywhere - see
 *             `logQuranOffsite`)
 * ajk     - prayer check-in + merits + registering members for others
 *   youth   - basic member (prayer check-in only)
 *
 * Every role may check in ANY member by face scan (`checkInOthers`): the
 * verified face is the proof of identity, so the scan itself is the
 * authorisation. `registerMembers` (AJK/admin) covers creating accounts on
 * behalf of others, e.g. a youth whose parent is not at the surau.
 *
 * Capabilities are the single source of truth for what a role may do. Both the
 * server middleware and the client (via `publicUser.capabilities`) use the same
 * names, so the UI and API stay in sync.
 */

export const ROLES = ['admin', 'parent', 'teacher', 'ajk', 'youth'];

export const ROLE_LABELS = {
  admin: 'Admin',
  parent: 'Parent',
  teacher: 'Teacher',
  ajk: 'AJK / Committee',
  youth: 'Member',
};

export const CAPABILITIES = {
  admin: [
    'manageUsers',
    'managePrograms',
    'manageMerits',
    'manageQuran',
    'logQuranOffsite',
    'manageAttendance',
    'manageDependents',
    'viewMembers',
    'identifyMembers',
    'registerMembers',
    'checkIn',
    'checkInOthers',
  ],
  parent: ['manageDependents', 'checkIn', 'checkInOthers'],
  teacher: [
    'manageQuran',
    'logQuranOffsite',
    'manageMerits',
    'viewMembers',
    'identifyMembers',
    'registerMembers',
    'checkIn',
    'checkInOthers',
  ],
  ajk: [
    'manageMerits',
    'viewMembers',
    'identifyMembers',
    'registerMembers',
    'checkIn',
    'checkInOthers',
  ],
  // Every member may manage their OWN dependents (children). The dependents
  // routes are scoped to the caller, so this is not a privilege escalation —
  // it just means a newly registered member can add their children without an
  // admin having to promote them to `parent` first.
  youth: ['manageDependents', 'checkIn', 'checkInOthers'],
};

export function capabilitiesFor(role) {
  return CAPABILITIES[role] || CAPABILITIES.youth;
}

export function roleHasCapability(role, capability) {
  return capabilitiesFor(role).includes(capability);
}
