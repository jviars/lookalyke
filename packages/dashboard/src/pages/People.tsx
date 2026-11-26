import { Trash } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Navigate } from "react-router";
import { CopyIconButton } from "../components/Connect";
import { Modal } from "../components/Modal";
import { Avatar } from "../shell/AccountMenu";
import { actions, useStore } from "../data/store";
import type { Person } from "../data/types";

const days = (ms: number) => Math.max(0, Math.ceil(ms / 86_400_000));

/**
 * Who has access: everyone has the same rights (no roles), invite links, and removing someone. Not available when
 * sign-in is off on this machine, since there is nobody else to name.
 */
export function People() {
  const session = useStore((s) => s.session);
  const people = useStore((s) => s.people);
  const invites = useStore((s) => s.invites);
  const [removing, setRemoving] = useState<Person | null>(null);
  const [justMade, setJustMade] = useState<string | null>(null);
  // Re-draw now and then so "Expires in N days" stays true on a page left open.
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  if (session.mode !== "account") return <Navigate to="/setup" replace />;
  const meId = session.person?.id;

  return (
    <div className="page setup people">
      <header>
        <h1 className="page__title">People</h1>
        <p className="page__lede">Everyone has the same rights; there are no roles. Give each person their own sandbox if they shouldn&rsquo;t share data.</p>
      </header>

      <section className="block" aria-labelledby="who">
        <h2 className="block__title" id="who">
          Who has access <span className="count">{people.length}</span>
        </h2>
        <ul className="rows-plain person-list">
          {people.map((p) => (
            <li key={p.id} className="person-row">
              <Avatar name={p.name} size={36} />
              <div className="person-row__who">
                <div className="person-row__name">
                  {p.name}
                  {p.owner && <span className="badge">Owner</span>}
                  {p.id === meId && <span className="badge">You</span>}
                </div>
                <div className="person-row__email">{p.email}</div>
              </div>
              <span className="person-row__seen">{p.lastSeen}</span>
              {!p.owner && p.id !== meId ? (
                <button className="icon-btn" aria-label={`Remove ${p.name}`} onClick={() => setRemoving(p)}>
                  <Trash size={18} />
                </button>
              ) : (
                <span className="person-row__spacer" />
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="block" aria-labelledby="invites">
        <h2 className="block__title" id="invites">
          Invite links
        </h2>
        <p className="block__sub">Anyone with a link can set up an account once. A link stops working after 7 days.</p>
        <div className="invite-actions">
          <button
            className="btn"
            onClick={async () => {
              const inv = await actions.createInvite();
              if (inv) setJustMade(actions.inviteUrl(inv));
            }}
          >
            Make an invite link
          </button>
        </div>
        {invites.length > 0 && (
          <ul className="rows-plain invite-list">
            {invites.map((inv) => {
              const url = actions.inviteUrl(inv);
              return (
                <li key={inv.id} className="invite-row">
                  <code className="mono invite-row__url">{url}</code>
                  <span className="invite-row__exp">Expires in {days(inv.expiresAt - Date.now())} days</span>
                  <CopyIconButton value={url} label="invite link" />
                  <button className="btn btn--sm" onClick={() => actions.revokeInvite(inv.id)}>
                    Revoke
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {justMade && (
          <p className="block__sub" role="status" style={{ marginTop: 10 }}>
            Made. Send it to the person you want to invite.
          </p>
        )}
      </section>

      {removing && (
        <Modal
          title={`Remove ${removing.name}?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <button className="btn" onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button
                className="btn btn--danger"
                onClick={() => {
                  actions.removePerson(removing.id);
                  setRemoving(null);
                }}
              >
                Remove {removing.name}
              </button>
            </>
          }
        >
          <p>{removing.name} signs out right away and can&rsquo;t get back in without a new invite. Their sandboxes stay.</p>
        </Modal>
      )}
    </div>
  );
}
