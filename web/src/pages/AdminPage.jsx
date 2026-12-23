import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.jsx';
import AddressAutocomplete from '../components/AddressAutocomplete.jsx';
import DataTable from '../components/DataTable.jsx';
import { FaceTips, useFaceFeedback } from '../components/FaceTips.jsx';
import MemberPicker from '../components/MemberPicker.jsx';
import ProgramsAdmin from '../components/ProgramsAdmin.jsx';
import StaffRegisterMember from '../components/StaffRegisterMember.jsx';
import {
  startCamera, stopCamera, captureEnrollmentDescriptor, loadModels,
} from '../lib/face.js';
import { duplicateNameKeys, nameKey } from '../lib/members.js';
import {
  PRAYERS, PRAYER_LABELS, todayISO, formatDate, formatDateTime, ROLES, ROLE_LABELS, can,
} from '../lib/constants.js';

/**
 * Admin / Staff page.
 *
 * Quran and Merits now have their own tabs in the bottom nav, so this page
 * covers member management and attendance only.
 */
export default function AdminPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const canAttendance = can(user, 'manageAttendance');
  const canPrograms = can(user, 'managePrograms');

  const [tab, setTab] = useState(isAdmin ? 'members' : 'attendance');
  const [users, setUsers] = useState([]);
  const [date, setDate] = useState(todayISO());
  const [dayAttendance, setDayAttendance] = useState([]);
  const [error, setError] = useState('');
  const [manual, setManual] = useState({ userId: '', prayer: 'subuh', date: todayISO() });
  const [notice, setNotice] = useState('');
  const [loginCode, setLoginCode] = useState(null);
  const [codeBusy, setCodeBusy] = useState('');
  const [deleteBusy, setDeleteBusy] = useState('');

  // Admin edit-member state.
  const editCardRef = useRef(null);
  const [editing, setEditing] = useState(null);
  const [editForm, setEditForm] = useState({
    fullName: '',
    birthDate: '',
    gender: '',
    phone: '',
    address: '',
    guardianPhone: '',
  });
  const [editBusy, setEditBusy] = useState(false);

  // Admin face enrollment state (one member at a time, rear camera).
  const faceCardRef = useRef(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [enrolling, setEnrolling] = useState(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [faceStatus, setFaceStatus] = useState('');
  const [faceBusy, setFaceBusy] = useState(false);
  const feedback = useFaceFeedback(videoRef, cameraOn, { enabled: !faceBusy });

  useEffect(() => () => stopCamera(streamRef.current), []);
  useEffect(() => {
    if (tab !== 'members') {
      stopCamera(streamRef.current);
      streamRef.current = null;
      setCameraOn(false);
      setEnrolling(null);
      setFaceStatus('');
      setEditing(null);
    }
  }, [tab]);

  function loadUsers() {
    api.listUsers().then((d) => setUsers(d.users)).catch((e) => setError(e.message));
  }

  function loadDay() {
    api.attendanceByDate(date).then((d) => setDayAttendance(d.attendance)).catch((e) => setError(e.message));
  }

  useEffect(loadUsers, []);
  useEffect(() => {
    if (canAttendance) loadDay();
  }, [date, canAttendance]);

  async function toggleActive(target) {
    try {
      await api.setUserActive(target.id, !target.isActive);
      loadUsers();
    } catch (err) {
      setError(err.message);
    }
  }

  async function changeRole(target, role) {
    setError('');
    setNotice('');
    try {
      await api.setUserRole(target.id, role);
      setNotice(`${target.fullName} is now ${ROLE_LABELS[role]}.`);
      loadUsers();
    } catch (err) {
      setError(err.message);
    }
  }

  async function generateCode(target) {
    setError('');
    setNotice('');
    setCodeBusy(target.id);
    try {
      const res = await api.generateLoginCode(target.id);
      setLoginCode(res);
    } catch (err) {
      setError(err.message);
    } finally {
      setCodeBusy('');
    }
  }

  function startEdit(target) {
    closeFaceEnroll();
    setError('');
    setNotice('');
    setEditing(target);
    setEditForm({
      fullName: target.fullName || '',
      birthDate: target.birthDate || '',
      gender: target.gender || '',
      phone: target.phone || '',
      address: target.address || '',
      guardianPhone: target.guardianPhone || '',
    });
    requestAnimationFrame(() => {
      editCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  function cancelEdit() {
    setEditing(null);
  }

  async function saveEdit(e) {
    e.preventDefault();
    if (!editing) return;
    setError('');
    setNotice('');
    setEditBusy(true);
    try {
      const payload = {
        fullName: editForm.fullName.trim(),
        birthDate: editForm.birthDate || null,
        gender: editForm.gender || null,
        phone: editForm.phone.trim() || null,
        address: editForm.address.trim() || null,
      };
      // Only send guardianPhone when it actually changed from what was loaded,
      // so editing a parent's name/phone never touches guardian_id.
      const prevGuardianPhone = (editing.guardianPhone || '').trim();
      const nextGuardianPhone = editForm.guardianPhone.trim();
      if (nextGuardianPhone !== prevGuardianPhone) {
        payload.guardianPhone = nextGuardianPhone || null;
      }
      const res = await api.adminUpdateUser(editing.id, payload);
      const guardianMsg = res.guardian
        ? res.guardianCreated
          ? ` Linked to new placeholder parent (${res.guardian.phone}).`
          : ` Linked to parent ${res.guardian.fullName} (${res.guardian.phone}).`
        : '';
      setNotice(`Updated ${res.user.fullName}.${guardianMsg}`);
      setEditing(null);
      loadUsers();
    } catch (err) {
      setError(err.message || 'Could not update member.');
    } finally {
      setEditBusy(false);
    }
  }

  function closeFaceEnroll() {
    stopCamera(streamRef.current);
    streamRef.current = null;
    setCameraOn(false);
    setEnrolling(null);
    setFaceStatus('');
  }

  async function startFaceEnroll(target) {
    setEditing(null);
    setError('');
    setNotice('');
    stopCamera(streamRef.current);
    streamRef.current = null;
    setCameraOn(false);
    setEnrolling(target);
    setFaceStatus('Loading face models…');
    requestAnimationFrame(() => {
      faceCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    try {
      await loadModels();
      if (!videoRef.current) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      setFaceStatus('Opening rear camera…');
      streamRef.current = await startCamera(videoRef.current, 'environment');
      setCameraOn(true);
      setFaceStatus(`Center ${target.fullName}’s face and tap Capture.`);
    } catch (err) {
      setError(`Camera error: ${err.message}`);
      setFaceStatus('');
      setEnrolling(null);
    }
  }

  async function captureFace() {
    if (!enrolling || !videoRef.current) return;
    setError('');
    setFaceBusy(true);
    setFaceStatus('Starting — hold still…');
    try {
      const result = await captureEnrollmentDescriptor(videoRef.current, {
        shots: 5,
        onProgress: (done, total) => setFaceStatus(`Hold still… ${done + 1} of ${total}`),
      });
      if (!result) {
        setFaceStatus('No face detected. Improve the lighting and centre the face, then try again.');
        return;
      }
      setFaceStatus('Saving face…');
      await api.enrollMemberFace(enrolling.id, result.descriptor);
      setNotice(
        result.clean >= 2
          ? `${enrolling.fullName}’s face enrolled successfully!`
          : `${enrolling.fullName}’s face enrolled, but scan quality was low. Consider re-enrolling in better light.`,
      );
      closeFaceEnroll();
      loadUsers();
    } catch (err) {
      setError(err.message || 'Could not enroll face.');
      setFaceStatus('');
    } finally {
      setFaceBusy(false);
    }
  }

  async function removeUser(target) {
    const ok = window.confirm(
      `Permanently delete ${target.fullName}?\n\nThis will also wipe all their attendance, Quran, and merit records and cannot be undone.\n\nIf you want to keep their history, cancel and use Deactivate instead.`,
    );
    if (!ok) return;
    setError('');
    setNotice('');
    setDeleteBusy(target.id);
    try {
      await api.deleteUser(target.id);
      if (editing?.id === target.id) setEditing(null);
      if (enrolling?.id === target.id) closeFaceEnroll();
      setNotice(`Deleted ${target.fullName}.`);
      loadUsers();
    } catch (err) {
      setError(err.message || 'Could not delete member.');
    } finally {
      setDeleteBusy('');
    }
  }

  async function submitManual(e) {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!manual.userId) {
      setError('Please choose a member.');
      return;
    }
    try {
      await api.manualCheckIn(manual);
      setNotice('Manual check-in recorded.');
      loadDay();
    } catch (err) {
      setError(err.message);
    }
  }

  // Members sharing a name — flagged so AJK can review them (names are not
  // unique by design, but duplicates are worth a human look).
  const duplicateNames = useMemo(() => duplicateNameKeys(users), [users]);

  // Member table columns. Kept in a memo because DataTable uses it as a
  // dependency for filtering/sorting.
  const memberColumns = useMemo(
    () => [
      {
        key: 'fullName',
        label: 'Name',
        sortable: true,
        render: (u) => (
          <div className="leader-name">
            {u.fullName}
            {duplicateNames.has(nameKey(u.fullName)) && (
              <span className="pill warn" title="Another member has the same name">
                duplicate name
              </span>
            )}
            {u.guardianName ? (
              <div className="muted" style={{ fontWeight: 400 }}>
                child of {u.guardianName}
              </div>
            ) : null}
          </div>
        ),
      },
      {
        key: 'phone',
        label: 'Phone',
        sortable: true,
        render: (u) => u.phone || <span className="muted">no phone</span>,
      },
      {
        key: 'gender',
        label: 'Gender',
        sortable: true,
        render: (u) =>
          u.gender ? (
            u.gender === 'male' ? 'Male' : 'Female'
          ) : (
            <span className="muted">—</span>
          ),
      },
      {
        key: 'age',
        label: 'Age',
        sortable: true,
        // Age is derived from birthDate server-side; nulls sort last.
        render: (u) =>
          u.age != null ? u.age : <span className="muted">—</span>,
      },
      {
        key: 'address',
        label: 'Address',
        sortable: true,
        render: (u) =>
          u.address ? (
            <span className="cell-truncate" title={u.address}>
              {u.address}
            </span>
          ) : (
            <span className="muted">—</span>
          ),
      },
      {
        key: 'role',
        label: 'Role',
        sortable: true,
        // Dependents inherit the guardian's role, so show a pill instead.
        render: (u) =>
          u.isDependent ? (
            <span className="pill">Dependent</span>
          ) : (
            <select
              value={u.role}
              onChange={(e) => changeRole(u, e.target.value)}
              style={{ width: 'auto' }}
              title="Change role"
            >
              {ROLES.map((r) => (
                <option key={r.key} value={r.key}>
                  {r.label}
                </option>
              ))}
            </select>
          ),
      },
      {
        key: 'hasFace',
        label: 'Face',
        sortable: true,
        render: (u) => (
          <span className={`pill ${u.hasFace ? '' : 'warn'}`}>{u.hasFace ? '✓' : 'no'}</span>
        ),
      },
      {
        key: 'telegramLinked',
        label: 'Telegram',
        sortable: true,
        render: (u) => (
          <span className={`pill ${u.telegramLinked ? '' : 'warn'}`}>
            {u.telegramLinked ? '✓' : 'no'}
          </span>
        ),
      },
      {
        key: 'createdAt',
        label: 'Registered',
        sortable: true,
        render: (u) => <span className="muted">{formatDate(u.createdAt)}</span>,
      },
      {
        key: 'isActive',
        label: 'Status',
        sortable: true,
        render: (u) => (
          <span className={`pill ${u.isActive ? '' : 'warn'}`}>
            {u.isActive ? 'Active' : 'Inactive'}
          </span>
        ),
      },
      {
        key: 'actions',
        label: 'Actions',
        align: 'right',
        searchValue: () => '',
        render: (u) => (
          <div className="row-btns">
            <button
              className="btn btn-sm btn-secondary"
              onClick={() => startEdit(u)}
            >
              Edit
            </button>
            <button
              className="btn btn-sm btn-secondary"
              disabled={!u.isActive}
              title={
                u.isActive
                  ? u.hasFace
                    ? 'Re-enroll face using rear camera'
                    : 'Enroll face using rear camera'
                  : 'Activate account first to enroll face'
              }
              onClick={() => startFaceEnroll(u)}
            >
              {u.hasFace ? 'Re-enroll' : 'Face'}
            </button>
            <button
              className="btn btn-sm btn-secondary"
              disabled={codeBusy === u.id || !u.phone}
              title={
                u.phone
                  ? 'Last resort: generate a code to read out if the member cannot use Telegram'
                  : 'Dependents have no phone to log in with'
              }
              onClick={() => generateCode(u)}
            >
              {codeBusy === u.id ? '…' : 'Code'}
            </button>
            <button
              className={`btn btn-sm ${u.isActive ? 'btn-secondary' : ''}`}
              onClick={() => toggleActive(u)}
            >
              {u.isActive ? 'Deactivate' : 'Activate'}
            </button>
            <button
              className="btn btn-sm btn-danger"
              disabled={deleteBusy === u.id || u.id === user?.id}
              title={
                u.id === user?.id
                  ? 'You cannot delete your own account'
                  : 'Permanently delete member'
              }
              onClick={() => removeUser(u)}
            >
              {deleteBusy === u.id ? '…' : 'Delete'}
            </button>
          </div>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [codeBusy, deleteBusy, duplicateNames, user?.id],
  );

  // Daily attendance table columns.
  const attendanceColumns = useMemo(
    () => [
      {
        key: 'full_name',
        label: 'Member',
        sortable: true,
        render: (row) => (
          <div className="leader-name">
            {row.full_name}
            {row.guardian_name ? (
              <div className="muted" style={{ fontWeight: 400 }}>
                child of {row.guardian_name}
              </div>
            ) : null}
          </div>
        ),
      },
      {
        key: 'prayer',
        label: 'Prayer',
        sortable: true,
        // Sort by the canonical order of prayers, not alphabetically.
        sortValue: (row) => PRAYERS.findIndex((p) => p.key === row.prayer),
        render: (row) => PRAYER_LABELS[row.prayer] || row.prayer,
      },
      {
        key: 'phone',
        label: 'Phone',
        sortable: true,
        render: (row) => row.phone || <span className="muted">dependent</span>,
      },
      {
        key: 'method',
        label: 'Method',
        sortable: true,
        render: (row) => <span className="pill">{row.method}</span>,
      },
      {
        key: 'checked_in_at',
        label: 'Checked in',
        sortable: true,
        sortValue: (row) => (row.checked_in_at ? new Date(row.checked_in_at).getTime() : null),
        render: (row) => <span className="muted">{formatDateTime(row.checked_in_at)}</span>,
      },
    ],
    [],
  );


  return (
    <div>
      <h1 className="page-title">{isAdmin ? 'Admin' : 'Staff'}</h1>
      <p className="page-sub">
        {isAdmin
          ? 'Manage members and attendance.'
          : `Signed in as ${ROLE_LABELS[user?.role] || 'staff'}.`}
      </p>

      {isAdmin && (
        <p className="muted" style={{ marginTop: -8 }}>
          <Link to="/api-docs">📘 API reference</Link>
        </p>
      )}

      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      {loginCode && (
        <div className="alert alert-success">
          <div className="row-between">
            <strong>Login code for {loginCode.fullName}</strong>
            <button className="btn btn-sm btn-secondary" onClick={() => setLoginCode(null)}>
              Dismiss
            </button>
          </div>
          <div style={{ fontSize: '2rem', fontWeight: 800, letterSpacing: '0.2em', margin: '8px 0' }}>
            {loginCode.code}
          </div>
          <div className="muted">
            Last resort — read this to {loginCode.fullName} ({loginCode.phone}). It expires in a few
            minutes. Prefer asking them to link Telegram instead.
          </div>
        </div>
      )}

      <div className="tab-row">
        {isAdmin && (
          <button className={`tab ${tab === 'members' ? 'active' : ''}`} onClick={() => setTab('members')}>
            Members
          </button>
        )}
        {canAttendance && (
          <button className={`tab ${tab === 'attendance' ? 'active' : ''}`} onClick={() => setTab('attendance')}>
            Daily attendance
          </button>
        )}
        {canAttendance && (
          <button className={`tab ${tab === 'manual' ? 'active' : ''}`} onClick={() => setTab('manual')}>
            Manual check-in
          </button>
        )}
        {canPrograms && (
          <button className={`tab ${tab === 'programs' ? 'active' : ''}`} onClick={() => setTab('programs')}>
            Programs
          </button>
        )}
      </div>

      {tab === 'members' && isAdmin && (
        <>
        <StaffRegisterMember onRegistered={() => loadUsers()} />

        {editing && (
          <form className="card" ref={editCardRef} onSubmit={saveEdit}>
            <div className="row-between" style={{ marginBottom: 12 }}>
              <h2 className="card-title" style={{ margin: 0 }}>
                Edit member — {editing.fullName}
              </h2>
              <button type="button" className="btn btn-sm btn-secondary" onClick={cancelEdit}>
                Cancel
              </button>
            </div>

            <div className="field">
              <label htmlFor="admin-edit-name">Full name</label>
              <input
                id="admin-edit-name"
                value={editForm.fullName}
                onChange={(e) => setEditForm((f) => ({ ...f, fullName: e.target.value }))}
                required
              />
            </div>

            <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
              <div className="field" style={{ flex: 1, minWidth: 160 }}>
                <label htmlFor="admin-edit-dob">Date of birth</label>
                <input
                  id="admin-edit-dob"
                  type="date"
                  max={todayISO()}
                  value={editForm.birthDate}
                  onChange={(e) => setEditForm((f) => ({ ...f, birthDate: e.target.value }))}
                />
              </div>
              <div className="field" style={{ flex: 1, minWidth: 140 }}>
                <label htmlFor="admin-edit-gender">Gender</label>
                <select
                  id="admin-edit-gender"
                  value={editForm.gender}
                  onChange={(e) => setEditForm((f) => ({ ...f, gender: e.target.value }))}
                >
                  <option value="">Not set</option>
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                </select>
              </div>
            </div>

            <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
              <div className="field" style={{ flex: 1, minWidth: 180 }}>
                <label htmlFor="admin-edit-phone">
                  Phone {editing.isDependent ? '(optional — gives own login)' : ''}
                </label>
                <input
                  id="admin-edit-phone"
                  type="tel"
                  placeholder="e.g. 012-345 6789"
                  value={editForm.phone}
                  onChange={(e) => setEditForm((f) => ({ ...f, phone: e.target.value }))}
                />
              </div>
              <div className="field" style={{ flex: 1, minWidth: 180 }}>
                <label htmlFor="admin-edit-guardian">
                  Parent / guardian phone {editing.guardianName ? `(${editing.guardianName})` : '(optional)'}
                </label>
                <input
                  id="admin-edit-guardian"
                  type="tel"
                  placeholder="Leave blank if none"
                  value={editForm.guardianPhone}
                  onChange={(e) => setEditForm((f) => ({ ...f, guardianPhone: e.target.value }))}
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="admin-edit-address">Address</label>
              <AddressAutocomplete
                id="admin-edit-address"
                value={editForm.address}
                onChange={(v) => setEditForm((f) => ({ ...f, address: v }))}
                placeholder="e.g. No 12, Jalan Cerdik, Taman Universiti"
              />
            </div>

            <div className="row" style={{ gap: 8 }}>
              <button className="btn" style={{ flex: 1 }} type="submit" disabled={editBusy}>
                {editBusy ? 'Saving…' : 'Save changes'}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={cancelEdit}
                disabled={editBusy}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {enrolling && (
          <div className="card" ref={faceCardRef}>
            <div className="row-between" style={{ marginBottom: 8 }}>
              <h2 className="card-title" style={{ margin: 0 }}>
                {enrolling.hasFace ? 'Re-enroll' : 'Enroll'} face — {enrolling.fullName}
              </h2>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={closeFaceEnroll}
                disabled={faceBusy}
              >
                Cancel
              </button>
            </div>
            <p className="muted" style={{ marginBottom: 12 }}>
              We store a mathematical face descriptor — not a photo.
            </p>
            {faceStatus && <div className="alert alert-info">{faceStatus}</div>}
            <div className="face-enroll-grid">
              <div>
                <div className="camera-wrap">
                  <video ref={videoRef} playsInline muted />
                  {cameraOn && <div className="camera-overlay" />}
                  {cameraOn && (
                    <div className="camera-hint">{feedback || 'Center the face in the frame'}</div>
                  )}
                </div>
                <div className="row" style={{ marginTop: 12, gap: 8 }}>
                  <button
                    type="button"
                    className="btn"
                    style={{ flex: 1 }}
                    onClick={captureFace}
                    disabled={!cameraOn || faceBusy}
                  >
                    {faceBusy ? 'Scanning…' : 'Capture & enroll'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={closeFaceEnroll}
                    disabled={faceBusy}
                  >
                    Cancel
                  </button>
                </div>
              </div>
              <FaceTips compact title="Face enrollment tips" />
            </div>
          </div>
        )}

        <div className="card">
          <h2 className="card-title">Members ({users.length})</h2>
          <DataTable
            columns={memberColumns}
            rows={users}
            getRowKey={(u) => u.id}
            initialSort={{ key: 'createdAt', dir: 'desc' }}
            searchPlaceholder="Search name, phone, role…"
            emptyMessage="No members yet."
          />
        </div>
        </>
      )}

      {tab === 'attendance' && canAttendance && (
        <div className="card">
          <div className="row-between" style={{ marginBottom: 12 }}>
            <h2 className="card-title">Attendance ({dayAttendance.length})</h2>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              style={{ width: 'auto' }}
            />
          </div>
          <DataTable
            columns={attendanceColumns}
            rows={dayAttendance}
            getRowKey={(row) => row.id}
            initialSort={{ key: 'full_name', dir: 'asc' }}
            searchPlaceholder="Search member, phone, prayer…"
            emptyMessage={`No records for ${formatDate(date)}.`}
          />
        </div>
      )}

      {tab === 'manual' && canAttendance && (
        <form className="card" onSubmit={submitManual}>
          <h2 className="card-title">Manual check-in</h2>
          <p className="muted" style={{ marginBottom: 12 }}>
            Record attendance on behalf of a member (e.g. if face verification failed).
          </p>
          <div className="field">
            <label>Member</label>
            <MemberPicker
              value={manual.userId}
              emptyLabel="Select member…"
              placeholder="Search a member…"
              noResultsLabel="No members match that name."
              onChange={(id) => setManual({ ...manual, userId: id })}
              options={users.map((u) => ({
                value: u.id,
                label: u.fullName,
                sublabel: u.phone || 'dependent',
                searchText: [u.phone, u.guardianName, u.isDependent ? 'dependent child' : '']
                  .filter(Boolean)
                  .join(' '),
              }))}
            />
          </div>
          <div className="row">
            <div className="field" style={{ flex: 1 }}>
              <label>Prayer</label>
              <select
                value={manual.prayer}
                onChange={(e) => setManual({ ...manual, prayer: e.target.value })}
              >
                {PRAYERS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label>Date</label>
              <input
                type="date"
                value={manual.date}
                onChange={(e) => setManual({ ...manual, date: e.target.value })}
              />
            </div>
          </div>
          <button className="btn btn-block">Record check-in</button>
        </form>
      )}

      {tab === 'programs' && canPrograms && <ProgramsAdmin />}
    </div>
  );
}
