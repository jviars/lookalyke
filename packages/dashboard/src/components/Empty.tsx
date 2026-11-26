import { EMPTY } from "../lib/format";

/**
 * The mark for "nothing here". Always the same character in the same (sans) font: an em dash set in a monospace
 * font is a third as wide and looks like a different dash (the handoff's "two different dashes" finding).
 */
export function Empty() {
  return (
    <span className="empty-mark" role="img" aria-label="none">
      {EMPTY}
    </span>
  );
}
