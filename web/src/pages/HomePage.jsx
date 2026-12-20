import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.jsx';
import CommunityLink from '../components/CommunityLink.jsx';
import InstallPrompt from '../components/InstallPrompt.jsx';
import QuranLogDetails from '../components/QuranLogDetails.jsx';
import { PRAYERS, PRAYER_LABELS, SURAU, can } from '../lib/constants.js';

function formatClock(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export default function HomePage() {
  const { user } = useAuth();
  const [today, setToday] = useState([]);
  const [family, setFamily] = useState([]);
  const [breakdown, setBreakdown] = useState(null);
  const [quran, setQuran] = useState(null);
  const [merits, setMerits] = useState(null);
  const [win, setWin] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showRegisterTip, setShowRegisterTip] = useState(() => {
    try {
      return localStorage.getItem('tip_staff_register_dismissed') !== '1';
    } catch {
      return true;
    }
  });

  function dismissRegisterTip() {
    setShowRegisterTip(false);
    try {
      localStorage.setItem('tip_staff_register_dismissed', '1');
    } catch {
      // ignore storage errors
    }
  }

  useEffect(() => {
    Promise.all([
      api.myToday(),
      api.myBreakdown(),
      api.familyToday(),
      api.myQuran(),
      api.myMerits(),
    ])
      .then(([t, b, f, q, m]) => {
        setToday(t.prayers);
        setBreakdown(b.breakdown);
        setFamily(f.members);
        setQuran(q);
        setMerits(m);
      })
      .catch(() => {})
      .finally(() => setLoading(false));

    const loadWindow = () => api.currentWindow().then(setWin).catch(() => {});
    loadWindow();
    const poll = setInterval(loadWindow, 60000);
    return () => clearInterval(poll);
  }, []);

  const total = breakdown ? Object.values(breakdown).reduce((a, b) => a + b, 0) : 0;
  const current = win?.current || null;
  const next = win?.next || null;
  const activePrayer = current?.prayer || null;
  const dependents = family.filter((m) => m.isDependent);
  const firstName = user?.fullName && user.fullName !== 'New Member' ? user.fullName.split(' ')[0] : null;
  const isProfileIncomplete = !user?.fullName || user.fullName === 'New Member' || !user?.birthDate;

  return (
    <div>
      <h1 className="page-title">
        Assalamualaikum{firstName ? `, ${firstName}` : ''} 👋
      </h1>
      <p className="page-sub">Your prayer, Quran and good deeds today.</p>

      {isProfileIncomplete ? (
        <div className="alert alert-warn" style={{ marginBottom: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <strong>Complete your profile:</strong> You haven't updated your full name and details yet.
            </div>
            <Link to="/register" className="btn btn-sm">
              Update profile →
            </Link>
          </div>
        </div>
      ) : !user?.hasFace ? (
        <div className="alert alert-info" style={{ marginBottom: 16 }}>
          You haven't enrolled your face yet.{' '}
          <Link to="/register"><strong>Enroll face for check-in →</strong></Link>
        </div>
      ) : null}

      <div className="card">
        <h2 className="card-title">🕌 {SURAU.name}</h2>
        <p className="muted" style={{ margin: '6px 0' }}>{SURAU.address}</p>
        <a href={SURAU.mapsUrl} target="_blank" rel="noreferrer">
          {SURAU.latitude}° N, {SURAU.longitude}° E — Open in Maps
        </a>
      </div>

      <CommunityLink variant="card" />

      {can(user, 'registerMembers') && (
        <div className="card">
          <div className="row-between" style={{ gap: 10, flexWrap: 'wrap' }}>
            <div>
              <h2 className="card-title" style={{ margin: 0 }}>
                Register a remaja{' '}
                {showRegisterTip && <span className="badge" style={{ marginLeft: 6 }}>New</span>}
              </h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                Add a youth under an unregistered or absent parent.
              </p>
            </div>
            <Link to="/family" className="btn btn-sm">
              Register →
            </Link>
          </div>
          {showRegisterTip && (
            <div
              className="alert alert-info"
              style={{ marginTop: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
            >
              <span>
                Parent not at the surau or phone issue? Register the remaja with their parent’s
                number and they’ll automatically inherit the child on login.
              </span>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={dismissRegisterTip}
                aria-label="Dismiss tip"
              >
                Got it
              </button>
            </div>
          )}
        </div>
      )}

      <InstallPrompt variant="card" />


      <div className="stat-grid" data-tour="home-stats">
        <div className="stat">
          <div className="value">{loading ? '–' : today.length}/5</div>
          <div className="label">🕌 Today</div>
        </div>
        <div className="stat">
          <div className="value">{loading ? '–' : total}</div>
          <div className="label">🕌 Check-ins</div>
        </div>
        <div className="stat">
          <div className="value">{loading ? '–' : quran?.recitation ?? 0}</div>
          <div className="label">📖 Recitations</div>
        </div>
        <div className="stat">
          <div className="value">{loading ? '–' : quran?.memorization ?? 0}</div>
          <div className="label">🧠 Memorizations</div>
        </div>
        <div className="stat">
          <div className="value">{loading ? '–' : merits?.total ?? 0}</div>
          <div className="label">🏅 Merit points</div>
        </div>
      </div>

      <div className="card">
        <div className="row-between" style={{ marginBottom: 14 }}>
          <h2 className="card-title">Today's prayers</h2>
          <Link className="pill" to="/check-in">
            Check in
          </Link>
        </div>

        {current ? (
          <div className="alert alert-success" style={{ marginBottom: 14 }}>
            <strong>{PRAYER_LABELS[current.prayer]}</strong> is open for check-in until{' '}
            {formatClock(current.end)}.
          </div>
        ) : (
          next && (
            <div className="alert alert-info" style={{ marginBottom: 14 }}>
              Next prayer: <strong>{PRAYER_LABELS[next.prayer]}</strong> at{' '}
              {formatClock(next.adhan)}.
            </div>
          )
        )}

        <div className="prayer-grid">
          {PRAYERS.map((p) => {
            const done = today.includes(p.key);
            return (
              <div
                key={p.key}
                className={`prayer-tile ${done ? 'done' : ''} ${
                  activePrayer === p.key ? 'active' : ''
                }`}
              >
                <div className="check">{done ? '✅' : '⭕'}</div>
                <div>{p.label}</div>
              </div>
            );
          })}
        </div>
      </div>

      {dependents.length > 0 && (
        <div className="card">
          <div className="row-between" style={{ marginBottom: 12 }}>
            <h2 className="card-title">👨‍👩‍👧 Family today</h2>
            <Link className="pill" to="/check-in">
              Check in
            </Link>
          </div>
          {dependents.map((m) => (
            <div key={m.id} className="leader-row">
              <div className="leader-name">
                {m.fullName}
                <div className="muted" style={{ fontWeight: 400 }}>
                  {m.prayers.length}/5 prayers
                </div>
              </div>
              <span className={`pill ${m.hasFace ? '' : 'warn'}`}>
                {m.hasFace ? 'face ✓' : 'no face'}
              </span>
            </div>
          ))}
        </div>
      )}

      {quran?.family?.length > 0 && (
        <div className="card">
          <div className="row-between" style={{ marginBottom: 12 }}>
            <h2 className="card-title">📖 My children's Quran activity</h2>
            <Link className="pill" to="/quran">
              See all
            </Link>
          </div>
          {quran.family.slice(0, 3).map((log) => (
            <div key={log.id} className="quran-log-row">
              <QuranLogDetails log={log} showMember />
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <h2 className="card-title">Your breakdown</h2>
        <p className="muted" style={{ marginBottom: 12 }}>All-time attendance per prayer</p>
        {PRAYERS.map((p) => {
          const count = breakdown?.[p.key] || 0;
          const max = breakdown ? Math.max(1, ...Object.values(breakdown)) : 1;
          return (
            <div key={p.key} style={{ marginBottom: 10 }}>
              <div className="row-between" style={{ fontSize: '0.82rem', marginBottom: 4 }}>
                <span>{p.label}</span>
                <span className="muted">{count}</span>
              </div>
              <div style={{ background: 'var(--slate-100)', borderRadius: 999, height: 8 }}>
                <div
                  style={{
                    width: `${(count / max) * 100}%`,
                    background: 'var(--teal-500)',
                    height: '100%',
                    borderRadius: 999,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>

      <div className="card">
        <div className="row-between" style={{ marginBottom: 12 }}>
          <h2 className="card-title">📖 Quran & 🏅 merits</h2>
          <Link className="pill" to="/quran">
            Log activity
          </Link>
        </div>
        {merits?.merits?.length > 0 ? (
          <>
            <p className="muted" style={{ marginBottom: 6 }}>Recent merits</p>
            {merits.merits.slice(0, 3).map((m) => (
              <div key={m.id} className="leader-row">
                <div className="leader-name">
                  {m.reason || 'Good behaviour'}
                  <div className="muted" style={{ fontWeight: 400 }}>
                    {m.awarded_by_name ? `by ${m.awarded_by_name}` : 'awarded'}
                  </div>
                </div>
                <div className="leader-score">+{m.points}</div>
              </div>
            ))}
          </>
        ) : (
          <p className="muted">
            No Quran activity or merits yet.{' '}
            <Link to="/quran"><strong>Log your first recitation →</strong></Link>
          </p>
        )}
      </div>
    </div>
  );
}