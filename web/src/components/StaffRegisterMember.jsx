import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import {
  startCamera, stopCamera, captureEnrollmentDescriptor, loadModels,
} from '../lib/face.js';
import { FaceTips, useFaceFeedback } from './FaceTips.jsx';
import { ageLabel } from '../lib/age.js';

const EMPTY_FORM = {
  fullName: '',
  birthDate: '',
  gender: 'male',
  guardianPhone: '',
  guardianPhoneConfirm: '',
};

/**
 * Staff-assisted registration (AJK/teacher/admin):
 * Register a remaja on behalf of an absent or unregistered parent, with:
 * - Double-entry guardian phone confirmation (prevents attaching a child to a stranger's number)
 * - Duplicate candidate review across ALL active members (including existing dependents)
 * - Optional one-tap face enrollment right after registration
 */
export default function StaffRegisterMember({ onRegistered }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [candidates, setCandidates] = useState(null);
  const [linkingId, setLinkingId] = useState('');
  const [createdMember, setCreatedMember] = useState(null);

  // Optional face enrollment right after registering the remaja.
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [enrolling, setEnrolling] = useState(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [faceStatus, setFaceStatus] = useState('');
  const [faceBusy, setFaceBusy] = useState(false);
  const feedback = useFaceFeedback(videoRef, cameraOn, { enabled: !faceBusy });

  useEffect(() => () => stopCamera(streamRef.current), []);

  function update(key, value) {
    setForm((f) => ({ ...f, [key]: value }));
    if (key === 'fullName') setCandidates(null);
  }

  function validateGuardianPhones() {
    const p1 = form.guardianPhone.trim();
    const p2 = form.guardianPhoneConfirm.trim();
    if (!p1) return { ok: true, phone: null };
    if (p1.replace(/\D/g, '').length < 8) {
      return { ok: false, error: 'Please enter a valid guardian phone number.' };
    }
    if (p1.replace(/\D/g, '') !== p2.replace(/\D/g, '')) {
      return { ok: false, error: 'Guardian phone numbers do not match. Please double-check.' };
    }
    return { ok: true, phone: p1 };
  }

  async function submitRegistration({ confirmDuplicate = false } = {}) {
    setError('');
    setNotice('');

    if (!form.fullName.trim() || form.fullName.trim().length < 2) {
      setError('Please enter the member’s full name.');
      return;
    }
    if (!form.birthDate) {
      setError('Please enter the member’s date of birth.');
      return;
    }
    const phoneCheck = validateGuardianPhones();
    if (!phoneCheck.ok) {
      setError(phoneCheck.error);
      return;
    }

    setBusy(true);
    try {
      const res = await api.staffRegisterMember({
        fullName: form.fullName.trim(),
        birthDate: form.birthDate,
        gender: form.gender,
        guardianPhone: phoneCheck.phone,
        confirmDuplicate,
      });
      setCandidates(null);
      setCreatedMember(res.member);
      const guardianMsg = res.guardian
        ? res.guardianCreated
          ? ` Linked to a new parent placeholder (${res.guardian.phone}). When the parent signs in with this number, they will automatically see ${res.member.fullName}.`
          : ` Linked to existing parent ${res.guardian.fullName} (${res.guardian.phone}).`
        : ' No guardian linked yet.';
      setNotice(`Registered ${res.member.fullName}.${guardianMsg}`);
      setForm(EMPTY_FORM);
      onRegistered?.(res.member);
    } catch (err) {
      if (err.status === 409 && err.code === 'DUPLICATE_CANDIDATES' && Array.isArray(err.candidates)) {
        setCandidates(err.candidates);
      } else {
        setError(err.message || 'Could not register member.');
      }
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(e) {
    e.preventDefault();
    submitRegistration({ confirmDuplicate: false });
  }

  async function linkCandidate(candidate) {
    setError('');
    setNotice('');
    const phoneCheck = validateGuardianPhones();
    if (!phoneCheck.ok || !phoneCheck.phone) {
      setError(phoneCheck.error || 'Enter and confirm the guardian phone number first.');
      return;
    }
    setLinkingId(candidate.id);
    try {
      const res = await api.linkMemberGuardian(candidate.id, phoneCheck.phone);
      setCandidates(null);
      setCreatedMember(res.member);
      const guardianMsg = res.guardianCreated
        ? `a new parent placeholder (${res.guardian.phone})`
        : `${res.guardian.fullName} (${res.guardian.phone})`;
      setNotice(`Linked existing member ${res.member.fullName} to ${guardianMsg}.`);
      setForm(EMPTY_FORM);
      onRegistered?.(res.member);
    } catch (err) {
      setError(err.message || 'Could not link member to guardian.');
    } finally {
      setLinkingId('');
    }
  }

  async function openFaceCamera(member) {
    setError('');
    setNotice('');
    setEnrolling(member);
    setFaceStatus('Loading face models…');
    try {
      await loadModels();
      // Ensure the <video> element has mounted after setEnrolling(member) even
      // when loadModels() resolves immediately from cache.
      if (!videoRef.current) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      setFaceStatus('Opening rear camera…');
      // Use rear camera when enrolling someone else.
      const stream = await startCamera(videoRef.current, 'environment');
      streamRef.current = stream;
      setCameraOn(true);
      setFaceStatus(`Center ${member.fullName}’s face and tap Capture.`);
    } catch (err) {
      setError(err.message || 'Could not open camera.');
      setFaceStatus('');
      setEnrolling(null);
    }
  }

  function closeFaceCamera() {
    stopCamera(streamRef.current);
    streamRef.current = null;
    setCameraOn(false);
    setFaceStatus('');
    setEnrolling(null);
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
          ? `Face enrolled for ${enrolling.fullName}. Anyone with a phone can now check them in.`
          : `Face enrolled for ${enrolling.fullName}, but scan quality was low. Consider re-enrolling in better light.`,
      );
      setCreatedMember(null);
      closeFaceCamera();
      onRegistered?.(enrolling);
    } catch (err) {
      setError(err.message || 'Could not capture face. Try again.');
      setFaceStatus('');
    } finally {
      setFaceBusy(false);
    }
  }

  return (
    <div className="card">
      <h2 className="card-title">Register a remaja (for another parent)</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        Use this when a parent is not at the surau or has phone issues. Entering their phone
        number creates a placeholder parent account so they automatically inherit the child
        when they sign in later.
      </p>

      {error && <div className="alert alert-error" style={{ marginTop: 12 }}>{error}</div>}
      {notice && <div className="alert alert-success" style={{ marginTop: 12 }}>{notice}</div>}

      {createdMember && !enrolling && (
        <div className="row" style={{ marginTop: 10, gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => openFaceCamera(createdMember)}
          >
            Enroll {createdMember.fullName}’s face now
          </button>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={() => setCreatedMember(null)}
          >
            Skip for now
          </button>
        </div>
      )}

      {enrolling && (
        <div className="face-enroll-grid" style={{ marginTop: 14 }}>
          <div>
            <div className="camera-wrap">
              <video ref={videoRef} playsInline muted />
              {cameraOn && <div className="camera-overlay" />}
              {cameraOn && (
                <div className="camera-hint">{feedback || 'Center the face in the frame'}</div>
              )}
            </div>
            {faceStatus && <div className="alert alert-info" style={{ marginTop: 10 }}>{faceStatus}</div>}
            <div className="row" style={{ marginTop: 10, gap: 8 }}>
              <button
                type="button"
                className="btn"
                style={{ flex: 1 }}
                disabled={!cameraOn || faceBusy}
                onClick={captureFace}
              >
                {faceBusy ? 'Saving…' : 'Capture face'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={closeFaceCamera}>
                Cancel
              </button>
            </div>
          </div>
          <FaceTips compact title="Face enrollment tips" />
        </div>
      )}

      {candidates && candidates.length > 0 && (
        <div className="alert alert-warn" style={{ marginTop: 14 }}>
          <strong>Possible duplicate found</strong>
          <p style={{ margin: '6px 0 10px' }}>
            Someone with the name <strong>{form.fullName.trim()}</strong> is already registered.
            Review the list below before creating a new account:
          </p>
          <div style={{ display: 'grid', gap: 8 }}>
            {candidates.map((c) => (
              <div
                key={c.id}
                className="row-between"
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'rgba(255,255,255,0.6)',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div>
                  <strong>{c.fullName}</strong>
                  <div className="muted" style={{ fontSize: 13 }}>
                    {c.birthDate ? `DOB ${c.birthDate} (${ageLabel(c.birthDate)})` : 'No DOB'}
                    {c.gender ? ` · ${c.gender}` : ''}
                    {c.phoneLast4 ? ` · Own phone ••••${c.phoneLast4}` : ''}
                    {c.hasGuardian
                      ? ` · Guardian: ${c.guardianName || 'Registered'}${c.guardianPhoneLast4 ? ` (••••${c.guardianPhoneLast4})` : ''}`
                      : ' · No guardian linked'}
                  </div>
                </div>
                {!c.hasGuardian && form.guardianPhone.trim() && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={linkingId === c.id}
                    onClick={() => linkCandidate(c)}
                  >
                    {linkingId === c.id ? 'Linking…' : 'Link to this guardian'}
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="row" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={busy}
              onClick={() => submitRegistration({ confirmDuplicate: true })}
            >
              {busy ? 'Registering…' : 'Not the same person — register new'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => setCandidates(null)}
            >
              Back to edit
            </button>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} style={{ marginTop: 14 }}>
        <div className="field">
          <label className="label" htmlFor="staff-reg-name">Full name</label>
          <input
            id="staff-reg-name"
            className="input"
            type="text"
            placeholder="e.g. Ahmad bin Ali"
            value={form.fullName}
            onChange={(e) => update('fullName', e.target.value)}
            required
          />
        </div>

        <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
          <div className="field" style={{ flex: 1, minWidth: 160 }}>
            <label className="label" htmlFor="staff-reg-dob">Date of birth</label>
            <input
              id="staff-reg-dob"
              className="input"
              type="date"
              value={form.birthDate}
              onChange={(e) => update('birthDate', e.target.value)}
              required
            />
          </div>
          <div className="field" style={{ flex: 1, minWidth: 140 }}>
            <label className="label" htmlFor="staff-reg-gender">Gender</label>
            <select
              id="staff-reg-gender"
              className="input"
              value={form.gender}
              onChange={(e) => update('gender', e.target.value)}
            >
              <option value="male">Male</option>
              <option value="female">Female</option>
            </select>
          </div>
        </div>

        <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
          <div className="field" style={{ flex: 1, minWidth: 180 }}>
            <label className="label" htmlFor="staff-reg-phone">Parent / guardian phone (optional)</label>
            <input
              id="staff-reg-phone"
              className="input"
              type="tel"
              placeholder="e.g. 012-345 6789"
              value={form.guardianPhone}
              onChange={(e) => update('guardianPhone', e.target.value)}
            />
          </div>
          <div className="field" style={{ flex: 1, minWidth: 180 }}>
            <label className="label" htmlFor="staff-reg-phone-confirm">Confirm parent phone</label>
            <input
              id="staff-reg-phone-confirm"
              className="input"
              type="tel"
              placeholder="Re-type to avoid typos"
              value={form.guardianPhoneConfirm}
              onChange={(e) => update('guardianPhoneConfirm', e.target.value)}
              disabled={!form.guardianPhone.trim()}
            />
          </div>
        </div>

        <button className="btn btn-block" type="submit" disabled={busy}>
          {busy ? 'Checking & registering…' : 'Register remaja'}
        </button>
      </form>
    </div>
  );
}
