import { useContext, useEffect, useState } from 'react';
import { Sidebar } from '../../components/site/Sidebar';
import { DeleteAccountPanel } from '../../components/site/DeleteAccountPanel';
import { Topbar } from '../../components/site/Topbar';
import { Icon } from '../../components/ui/Icon';
import { useAuthenticatedApi } from '../../hooks/useAuthenticatedApi';
import { AuthContext } from '../../context/AuthContext';
import { jsonBody, requireSuccess } from '../../services/apiResponse';
import { useWorkspaceAction } from '../hooks/useWorkspaceAction';
import { RecruiterPageHeading } from '../components/ui/RecruiterPageHeading';
import { CompanyField, fieldStyle, primaryAction, WorkspaceError, secondaryAction, workspaceCard } from '../components/WorkspaceControls';
import { recruiterNavigationItems } from '../data/navigations';

type Profile = {
  displayName: string;
  email: string;
  professionalTitle: string | null;
  phone: string | null;
  location: string | null;
};

const fields = [
  ['displayName', 'Full name'],
  ['professionalTitle', 'Professional title'],
  ['phone', 'Phone number'],
  ['location', 'Location'],
] as const;

async function readProfile(response: Response): Promise<Profile> {
  const data = await (await requireSuccess(response)).json();
  return data.profile;
}

export function RecruiterProfile() {
  const auth = useContext(AuthContext);
  const userId = auth?.session?.user.id;
  const [editing, setEditing] = useState(false);
  const { run, busy, error, clearError } = useWorkspaceAction();
  const { request } = useAuthenticatedApi();
  const [user, setUser] = useState<Profile | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    request('/recruiters/me', { signal: controller.signal })
      .then(readProfile)
      .then(data => { if (!controller.signal.aborted) setUser(data); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [request, attempt]);

  function save(form: FormData) {
    if (!user) return;
    void run(async () => {
      const changes: Partial<Record<typeof fields[number][0], string>> = {};
      for (const [key] of fields) {
        const value = String(form.get(key) ?? '').trim();
        if (value !== (user[key] ?? '')) changes[key] = value;
      }
      if (changes.displayName !== undefined && !/\S\s+\S/.test(changes.displayName)) {
        throw new Error('Enter both your first and last name.');
      }
      if (changes.phone && (!/^[0-9 +().-]+$/.test(changes.phone) || !/\d/.test(changes.phone))) {
        throw new Error('Enter a valid phone number.');
      }
      if (Object.keys(changes).length) {
        const updated = await readProfile(await request('/recruiters/me', jsonBody('PATCH', changes)));
        setUser(updated);
        if (userId && changes.displayName) auth.updateUserName(userId, updated.displayName);
      }
      setEditing(false);
    });
  }

  const initials = user?.displayName.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
  return (
    <div className="flex min-h-screen bg-surface font-body-md text-on-surface">
      <Sidebar items={recruiterNavigationItems} activePath="/recruiter/profile" navigationLabel="Recruiter navigation" />
      <div className="min-w-0 flex-1">
        <Topbar pageTitle="My Profile" workspaceTitle="Recruiter Workspace" />
        <main className="space-y-6 p-4 sm:p-8">
          <header>
            <RecruiterPageHeading title="My Profile" description="Your personal account information." />
          </header>
          {failed ? (
            <div role="alert" className="space-y-3">
              <p className="text-error">Could not load your profile.</p>
              <button type="button" className={secondaryAction} onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>Retry</button>
            </div>
          ) : user && editing ? (
            <form className={`${workspaceCard} space-y-6 p-5 sm:p-8`} onSubmit={event => {
              event.preventDefault();
              save(new FormData(event.currentTarget));
            }}>
              <h2 className="text-xl font-bold">Edit Profile</h2>
              <fieldset disabled={busy} className="grid gap-5 sm:grid-cols-2">
                {fields.map(([key, label]) => (
                  <CompanyField key={key} label={label}>
                    <input className={fieldStyle} name={key} defaultValue={user[key] ?? ''}
                      type={key === 'phone' ? 'tel' : 'text'} maxLength={key === 'phone' ? 30 : 100}
                      required={key === 'displayName'} />
                  </CompanyField>
                ))}
              </fieldset>
              <WorkspaceError>{error}</WorkspaceError>
              <div className="flex flex-wrap justify-end gap-3">
                <button type="button" className={secondaryAction} disabled={busy} onClick={() => { clearError(); setEditing(false); }}>Cancel</button>
                <button type="submit" className={primaryAction} disabled={busy}>{busy ? 'Saving…' : 'Save Changes'}</button>
              </div>
            </form>
          ) : user ? (
            <section className={`${workspaceCard} p-5 sm:p-8`}>
              <div className="flex flex-wrap items-center gap-4">
                <span aria-hidden="true" className="grid size-16 shrink-0 place-items-center rounded-full bg-primary-container text-xl font-bold">
                  {initials || <Icon name="person" />}
                </span>
                <div className="min-w-0">
                  <h2 className="wrap-anywhere text-xl font-bold">{user.displayName || user.email}</h2>
                  <p className="mt-1 text-sm text-secondary">{user.professionalTitle || 'Recruiter'}</p>
                </div>
                <button type="button" className={`${primaryAction} sm:ml-auto`} onClick={() => setEditing(true)}>
                  <Icon name="edit" /> Edit Profile
                </button>
              </div>
              <dl className="mt-6 grid gap-5 border-t border-outline-variant/30 pt-6 sm:grid-cols-2">
                {[
                  ['Phone number', user.phone],
                  ['Location', user.location],
                  ['Email address', user.email],
                ].map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-xs font-semibold text-secondary">{label}</dt>
                    <dd className="mt-1 wrap-anywhere text-sm font-semibold">{value || 'Not set'}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ) : <p role="status">Loading your profile…</p>}
          {user && !editing && <DeleteAccountPanel key={userId} />}
        </main>
      </div>
    </div>
  );
}
