import * as DM from "@radix-ui/react-dropdown-menu";
import { CaretDown } from "@phosphor-icons/react";
import { actions, useStore } from "../data/store";
import type { AppDef } from "../data/types";

/**
 * "Make something happen" on an app's page: every trigger the server says this app has (GET /apps/:id/triggers),
 * each with the hint it reads from the app's own records. Activity's rail shows a few of them; this shows them all.
 */
export function TriggerMenu({ app }: { app: AppDef }) {
  const triggers = useStore((s) => s.triggers[app.id]);
  if (!triggers?.length) return null;
  return (
    <DM.Root modal={false}>
      <DM.Trigger asChild>
        <button type="button" className="text-btn trig-btn">
          Make something happen
          <CaretDown size={13} aria-hidden="true" />
        </button>
      </DM.Trigger>
      <DM.Portal>
        <DM.Content className="am am--trig" side="bottom" align="end" sideOffset={6} collisionPadding={8} aria-label={`Make something happen in ${app.name}`}>
          <DM.Label className="am__note">Things that normally come from outside {app.name}.</DM.Label>
          {triggers.map((t) => (
            <DM.Item key={t.id} className="am-trig" onSelect={() => void actions.trigger(app.id, t.id)}>
              <span className="am-trig__name">{t.label}</span>
              {t.hint && <span className="am-trig__hint">{t.hint}</span>}
            </DM.Item>
          ))}
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}
