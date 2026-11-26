import { useEffect } from "react";
import { useLocation } from "react-router";
import { AppGlyph, AppTile } from "../components/AppIcon";
import { CardControls, ModeControl } from "../components/Behavior";
import { APP_BY_ID } from "../data/catalog";
import { actions, useStore } from "../data/store";

export function Break() {
  const enabled = useStore((s) => s.enabled);
  const seeds = useStore((s) => s.seeds);
  const activeSeed = useStore((s) => s.activeSeed);
  const partsOff = useStore((s) => s.partsOff);
  const { hash } = useLocation();

  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: "start" });
  }, [hash]);

  return (
    <div className="page break">
      <header>
        <h1 className="page__title">Break things</h1>
        <p className="page__lede">
          Make a service slow, fail or go down to see how your app copes. Everything goes back to normal when the fakes restart, or with Reset everything below.
        </p>
      </header>

      <section className="block" aria-labelledby="each-service">
        <h2 className="block__title" id="each-service">
          Each service
        </h2>
        {enabled.length === 0 && <p className="block__sub">Nothing is turned on. Turn an app on in Apps and it shows up here.</p>}
        <ul className="svc-rows">
          {enabled.map((id) => {
            const app = APP_BY_ID[id];
            if (!app) return null;
            const parts = (app.parts ?? []).filter((p) => !partsOff.includes(`${id}:${p.id}`));
            return (
              <li key={id} className="svc-group-rows">
                <div className="svc-row">
                  <AppTile logo={app.logo} size="sm" />
                  <div className="svc-row__who">
                    <div className="svc-row__name">{app.name}</div>
                    <div className="svc-row__addr mono">{app.path}</div>
                  </div>
                  <ModeControl id={id} />
                </div>
                {parts.map((p) => (
                  <div key={p.id} className="svc-row svc-row--part">
                    <span className="svc-row__tile">
                      <AppGlyph logo={p.logo} size={16} />
                    </span>
                    <div className="svc-row__who">
                      <div className="svc-row__name">{p.name}</div>
                      <div className="svc-row__addr mono">
                        {app.path}
                        {p.path}
                      </div>
                    </div>
                    <ModeControl id={`${id}:${p.id}`} />
                  </div>
                ))}
              </li>
            );
          })}
        </ul>
      </section>

      {enabled.includes("stripe") && (
        <section className="block" aria-labelledby="stripe-cards">
          <h2 className="block__title" id="stripe-cards">
            Stripe card payments
          </h2>
          <p className="block__sub">Decide how the next card payment ends before you press Pay in your app.</p>
          <CardControls />
        </section>
      )}

      <section className="block" id="starting-data" aria-labelledby="starting">
        <h2 className="block__title" id="starting">
          Starting data
        </h2>
        <p className="block__sub">What every fake holds when it starts or resets: clients, saved cards, invoices, texts.</p>
        <ul className="seeds">
          {seeds.map((s) => (
            <li key={s.id} className="seed">
              <div>
                <div className="seed__name">{s.name}</div>
                <div className="seed__blurb">{s.blurb}</div>
              </div>
              {activeSeed === s.id ? (
                <span className="status status--green seed__use">
                  <span className="dot dot--green" />
                  In use
                </span>
              ) : (
                <button className="btn" onClick={() => actions.loadSeed(s.id)}>
                  Load
                </button>
              )}
            </li>
          ))}
          <li className="seed seed--foot">
            <button className="seed__save" onClick={() => actions.saveSeed()}>
              Save what’s there now as starting data
            </button>
            <button className="btn btn--danger" onClick={() => actions.resetEverything()}>
              Reset everything
            </button>
          </li>
        </ul>
      </section>
    </div>
  );
}
