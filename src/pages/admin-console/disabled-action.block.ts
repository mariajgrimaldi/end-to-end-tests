import type { Locator } from '@playwright/test';

/**
 * The console's greyed action (`DisabledActionButton` in
 * `components/TableCells.tsx`): a disabled icon button inside a wrapper that
 * carries its tooltip, since Paragon gives a disabled button
 * `pointer-events: none` and it cannot be hovered itself. The Team Members view
 * button and the audit view's delete control both use it for a course where
 * `authz.enable_course_authoring` is off.
 */
const DISABLED_ACTION_WRAPPER = 'span.d-inline-block:has(> button.btn-icon:disabled)';

/** Paragon's tooltip, asserted by presence: its copy is localized. */
export const CONSOLE_TOOLTIP = '[role="tooltip"]';

/** The greyed action inside `cell`, as the wrapper a pointer can hover. */
export function disabledAction(cell: Locator): Locator {
  return cell.locator(DISABLED_ACTION_WRAPPER);
}
