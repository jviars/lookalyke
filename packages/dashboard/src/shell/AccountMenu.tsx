import * as DM from "@radix-ui/react-dropdown-menu";
import { ArrowSquareOut, BookOpen, CaretRight, Check, Desktop, Monitor, Moon, Plus, SignOut, SlidersHorizontal, Stack, Sun, User, UsersThree } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { Modal } from "../components/Modal";
import { Tip } from "../components/Tooltip";
import { CopyIconButton } from "../components/Connect";
import { actions, useStore } from "../data/store";
import type { Sandbox } from "../data/types";
import { initials } from "../lib/format";
import { DOCS_URL, GITHUB_URL } from "../lib/links";
import { useTheme, type ThemePref } from "../theme/ThemeProvider";

const ICON = 18;
const THEMES: Array<{ id: ThemePref; label: string; icon: typeof Sun }> = [
  { id: "light", label: "Light", icon: Sun },
  { id: "dark", label: "Dark", icon: Moon },
  { id: "system", label: "System", icon: Monitor },
];

/** Initials in a soft green circle; a computer when sign-in is off and there is no one to name. */
export function Avatar({ name, size = 32.7, computer }: { name?: string; size?: number; computer?: boolean }) {
  return (
    <span className="acct-avatar" style={{ width: size, height: size, fontSize: size * 0.38 }} aria-hidden="true">
      {computer ? <Desktop size={size * 0.5} weight="regular" /> : initials(name ?? "")}
    </span>
  );
}

function Item({ icon, children, value, onSelect, asChild }: { icon: ReactNode; children: ReactNode; value?: ReactNode; onSelect?: (e: Event) => void; asChild?: boolean }) {
  return (
    <DM.Item className="am-item" onSelect={onSelect} asChild={asChild}>
      {asChild ? (
        children
      ) : (
        <>
          <span className="am-item__icon">{icon}</span>
          <span className="am-item__label">{children}</span>
          {value}
        </>
      )}
    </DM.Item>
  );
}

/**
 * The account row's menu. It opens upward from the row, in the order the handoff gives: name and email; Sandbox
 * (a submenu); Your account; People with a count; Theme (a submenu); Help and docs; GitHub; Sign out; the version.
 *
 * Radix gives the keyboard rules the handoff asks for: arrows move between items, right opens a submenu, left
 * closes it, Escape closes the submenu first and then the menu, a click outside closes both, and only one
 * submenu is open at a time. It floats over the page; nothing underneath moves.
 */
export function AccountMenu({ collapsed, mobile = false, children }: { collapsed: boolean; mobile?: boolean; children: ReactNode }) {
  const session = useStore((s) => s.session);
  const people = useStore((s) => s.people);
  const sandboxes = useStore((s) => s.sandboxes);
  const activeId = useStore((s) => s.activeSandbox);
  const enabledCount = useStore((s) => s.enabled.length);
  const version = useStore((s) => s.version);
  const { pref, setPref } = useTheme();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);

  // Local (sign-in off) and admin-token callers act as the owner: no person, no People, nothing to sign out of.
  const local = session.mode !== "account";
  const admin = session.mode === "admin";
  const me = session.person;
  const active = sandboxes.find((b) => b.id === activeId) ?? sandboxes[0]!;
  const themeLabel = THEMES.find((t) => t.id === pref)?.label ?? "Dark";
  const ThemeIcon = THEMES.find((t) => t.id === pref)?.icon ?? Moon;
  const who = admin ? "Admin token" : session.mode === "apikey" ? "API key" : "This computer";
  const tipLabel = local ? `${who} · ${active.name} sandbox` : me ? `${me.name} · ${active.name} sandbox` : "Account";

  return (
    <>
      <DM.Root open={open} onOpenChange={setOpen} modal={false}>
        <Tip label={tipLabel} disabled={!collapsed || open}>
          <DM.Trigger asChild>{children}</DM.Trigger>
        </Tip>
        <DM.Portal>
          <DM.Content
            className={`am${collapsed ? " am--rail" : ""}`}
            side={mobile ? "bottom" : collapsed ? "right" : "top"}
            align={mobile || collapsed ? "end" : "start"}
            sideOffset={collapsed ? 12 : 10.4}
            alignOffset={collapsed ? -2 : 0}
            collisionPadding={8}
            loop
            aria-label="Account"
          >
            <div className="am__head">
              <div className="am__name">{local ? who : me?.name}</div>
              <div className="am__email">{admin ? "Signed in with the admin token" : local ? "Sign-in is off on this machine" : me?.email}</div>
            </div>
            <DM.Separator className="am__sep" />

            <DM.Sub>
              <DM.SubTrigger className="am-item am-item--sub">
                <span className="am-item__icon">
                  <Stack size={ICON} />
                </span>
                <span className="am-item__label">Sandbox</span>
                <span className="am-item__value">
                  <span className={`dot ${active.active ? "dot--green" : "dot--idle"}`} />
                  {active.name}
                </span>
                <CaretRight className="am-item__caret" size={14} />
              </DM.SubTrigger>
              <DM.Portal>
                <DM.SubContent className="am am--sub am--sandboxes" sideOffset={11} alignOffset={-8} collisionPadding={8} aria-label="Sandboxes">
                  <DM.Label className="am__label">Sandboxes</DM.Label>
                  <DM.RadioGroup className="am-sbx-list" value={activeId} onValueChange={(id) => void actions.switchSandbox(id)}>
                    {sandboxes.map((b) => (
                      <SandboxRow key={b.id} sandbox={b} appsOn={b.id === activeId ? enabledCount : b.appsOn} />
                    ))}
                  </DM.RadioGroup>
                  <DM.Separator className="am__sep am__sep--wide" />
                  <DM.Item className="am-item am-item--plain" onSelect={() => setCreating(true)}>
                    <span className="am-item__icon">
                      <Plus size={ICON} />
                    </span>
                    <span className="am-item__label">New sandbox</span>
                  </DM.Item>
                  <DM.Item className="am-item am-item--plain" asChild>
                    <Link to="/setup#sandboxes">
                      <span className="am-item__icon">
                        <SlidersHorizontal size={ICON} />
                      </span>
                      <span className="am-item__label">Manage in Setup</span>
                    </Link>
                  </DM.Item>
                  <p className="am__note">Each sandbox has its own data, keys and webhook addresses.</p>
                </DM.SubContent>
              </DM.Portal>
            </DM.Sub>
            <DM.Separator className="am__sep" />

            {!local && (
              <Item asChild icon={null}>
                <Link to="/account">
                  <span className="am-item__icon">
                    <User size={ICON} />
                  </span>
                  <span className="am-item__label">Your account</span>
                </Link>
              </Item>
            )}
            {!local && (
              <Item asChild icon={null}>
                <Link to="/people">
                  <span className="am-item__icon">
                    <UsersThree size={ICON} />
                  </span>
                  <span className="am-item__label">People</span>
                  <span className="am-item__count">{people.length}</span>
                </Link>
              </Item>
            )}

            <DM.Sub>
              <DM.SubTrigger className="am-item am-item--sub">
                <span className="am-item__icon">
                  <ThemeIcon size={ICON} />
                </span>
                <span className="am-item__label">Theme</span>
                <span className="am-item__value am-item__value--plain">{themeLabel}</span>
                <CaretRight className="am-item__caret" size={14} />
              </DM.SubTrigger>
              <DM.Portal>
                <DM.SubContent className="am am--sub am--theme" sideOffset={11} align="end" alignOffset={-5} collisionPadding={8} aria-label="Theme">
                  <DM.Label className="am__label">Theme</DM.Label>
                  <DM.RadioGroup value={pref} onValueChange={(v) => { setPref(v as ThemePref); setOpen(false); }}>
                    {THEMES.map(({ id, label, icon: I }) => (
                      <DM.RadioItem key={id} value={id} className="am-item am-item--plain" aria-label={label}>
                        <span className="am-item__icon">
                          <I size={ICON} />
                        </span>
                        <span className="am-item__label">{label}</span>
                        <DM.ItemIndicator className="am-item__check">
                          <Check size={16} weight="bold" />
                        </DM.ItemIndicator>
                      </DM.RadioItem>
                    ))}
                  </DM.RadioGroup>
                </DM.SubContent>
              </DM.Portal>
            </DM.Sub>
            <DM.Separator className="am__sep" />

            <Item asChild icon={null}>
              <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
                <span className="am-item__icon">
                  <BookOpen size={ICON} />
                </span>
                <span className="am-item__label">Help and docs</span>
              </a>
            </Item>
            <Item asChild icon={null}>
              <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
                <span className="am-item__icon">
                  <ArrowSquareOut size={ICON} />
                </span>
                <span className="am-item__label">GitHub</span>
              </a>
            </Item>
            {!local && (
              <>
                <DM.Separator className="am__sep" />
                <Item
                  icon={<SignOut size={ICON} />}
                  onSelect={() => {
                    actions.signOut();
                    navigate("/sign-in");
                  }}
                >
                  Sign out
                </Item>
              </>
            )}
            {version && <p className="am__version">Lookalyke v{version}</p>}
          </DM.Content>
        </DM.Portal>
      </DM.Root>

      {creating && <NewSandboxDialog onClose={() => setCreating(false)} />}
    </>
  );
}

function SandboxRow({ sandbox: b, appsOn }: { sandbox: Sandbox; appsOn: number }) {
  return (
    <DM.RadioItem value={b.id} className="am-sbx" aria-label={b.name}>
      <span className={`dot ${b.active ? "dot--green" : "dot--idle"}`} />
      <span className="am-sbx__text">
        <span className="am-sbx__name">{b.name}</span>
        <span className="am-sbx__sub">
          {appsOn} {appsOn === 1 ? "app" : "apps"} on<span className="am-sbx__sep"> · </span>
          {b.usedBy}
        </span>
      </span>
      <DM.ItemIndicator className="am-item__check">
        <Check size={16} weight="bold" />
      </DM.ItemIndicator>
    </DM.RadioItem>
  );
}

/** New sandbox: asks for a name, then shows its keys. */
function NewSandboxDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [made, setMade] = useState<Sandbox | null>(null);
  const [busy, setBusy] = useState(false);

  const make = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const sb = await actions.newSandbox(name);
    setBusy(false);
    if (sb) setMade(sb);
  };

  if (made) {
    return (
      <Modal
        title={`Made \u201c${made.name}\u201d`}
        onClose={onClose}
        actions={
          <button className="btn btn--primary" onClick={onClose}>
            Done
          </button>
        }
      >
        <p>It has its own data, keys and webhook addresses. You&rsquo;re in it now.</p>
        <dl className="keys-list">
          <div>
            <dt>Secret key</dt>
            <dd>
              <input className="cfield__input mono" readOnly value={made.secretKey} aria-label="Secret key" onFocus={(e) => e.currentTarget.select()} />
              <CopyIconButton value={made.secretKey} label="secret key" />
            </dd>
          </div>
          <div>
            <dt>Public key</dt>
            <dd>
              <input className="cfield__input mono" readOnly value={made.publicKey} aria-label="Public key" onFocus={(e) => e.currentTarget.select()} />
              <CopyIconButton value={made.publicKey} label="public key" />
            </dd>
          </div>
        </dl>
      </Modal>
    );
  }

  return (
    <Modal
      title="New sandbox"
      onClose={onClose}
      actions={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn--primary" disabled={!name.trim() || busy} onClick={make}>
            Make sandbox
          </button>
        </>
      }
    >
      <p>One per app, branch, worktree or teammate. It gets its own fake data, keys and webhook address.</p>
      <label className="input input--lg">
        <input
          className="mono"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void make();
          }}
          placeholder="feature-x"
          aria-label="Sandbox name"
        />
      </label>
    </Modal>
  );
}
