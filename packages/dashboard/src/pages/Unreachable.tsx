import { actions, useStore } from "../data/store";

/** Nothing answered at this address. Calm, plain, one button. Uses the sign-in page's frame and type. */
export function Unreachable() {
  const address = useStore((s) => s.address);
  return (
    <div className="frame">
      <div className="panel auth" style={{ gridTemplateColumns: "1fr" }}>
        <main className="main auth__right" role="alert">
          <div className="auth__form">
            <h1>Lookalyke isn’t answering</h1>
            <p className="auth__hint">
              Can’t reach Lookalyke at <span className="mono">{address}</span>. Is it running? Try <code className="mono">npx lookalyke</code>.
            </p>
            <button type="button" className="btn btn--primary btn--wide" onClick={() => void actions.retry()}>
              Try again
            </button>
          </div>
        </main>
      </div>
    </div>
  );
}
