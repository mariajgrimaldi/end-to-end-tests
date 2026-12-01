import type { Locator, Page, Response } from '@playwright/test';

import { TIMEOUTS } from '../../config';
import { AUTHZ_BASE } from '../../api';
import type { AdminConsolePage } from './console.page';

/**
 * Anchors of the roles table, measured against frontend-app-admin-console
 * `master` 18ce66c. Each one names the control it stands in for, since every
 * label on this surface is localized copy.
 */
const ROLES_TABLE_SELECTORS = {
  /** The Roles and Permissions tab, the only tab the console gives a stable id. */
  tab: '#libraries-permissions-roles-tab',
  /** Only the shown tab panel is not `aria-hidden`; both tables stay mounted. */
  panel: '[role="tabpanel"][aria-hidden="false"]',
  /** The search box ("Search"), the control bar's one text input. */
  searchInput: 'input.form-control[type="text"]',
  /**
   * The "Type of resource" filter: a `MultipleChoiceFilter` dropdown, whose
   * toggle turns from Paragon's outline variant to its primary one once a
   * choice is applied.
   */
  filterToggle: '.filters button.dropdown-toggle',
  filterToggleApplied: '.filters button.dropdown-toggle.btn-primary',
  /** A choice of the open filter menu, whose `value` is the scope type (`course-v1`, `lib`). */
  filterOption: (scopeType: string): string =>
    `.dropdown-menu.show input[type="checkbox"][value="${scopeType}"]`,
  /**
   * "Showing N roles of M.", the control bar's live status. Scoped to the bar,
   * since a loading table also renders a spinner with the same role.
   */
  count: '.authz-table-control-bar [role="status"]',
  table: 'table.pgn__data-table',
  columnHeader: 'th[role="columnheader"]',
  /** Paragon's sort-direction icon, which only a sortable header carries before it is sorted. */
  sortIcon: '[data-testid="arrow-drop-up-down"]',
  row: 'tbody tr.pgn__data-table-row',
  /** The role's display name, the first span of the Role cell (a custom role adds a second). */
  roleName: 'td:first-child span:first-child',
  footer: '[data-testid="table-footer"]',
  /** The pager's two buttons, previous first (`RBAC-005`: both carry the `previous` class). */
  pagerButton: '.pagination li.page-item button',
  /**
   * A row's "More actions" toggle. The console gives it the id
   * `role-actions-<role key>`, which names the row without its label.
   */
  actionsToggle: (role: string): string => `[id="role-actions-${role}"]`,
  /** The open actions menu. */
  openMenu: '.dropdown-menu.show',
  /**
   * The open menu's items. "Duplicate" renders as a link and "Assign role" as a
   * `<button>` (`RoleActionsCell.tsx`), so the tag tells the two apart.
   */
  menuItem: '.dropdown-menu.show .dropdown-item',
  assignRoleItem: '.dropdown-menu.show button.dropdown-item',
} as const;

/** The columns of the roles table, by position, as `RolesPermissionsTable.tsx` orders them. */
export const ROLES_TABLE_COLUMNS = {
  role: 0,
  resourceType: 1,
  members: 2,
  permissions: 3,
  lastUpdated: 4,
  actions: 5,
} as const;

export type RolesTableColumn = keyof typeof ROLES_TABLE_COLUMNS;

/**
 * The `sort_by` each sortable column sends (`ROLES_SORT_BY` in
 * `roles-permissions/constants.ts`). Permissions and Actions have none.
 */
export const ROLES_SORT_BY = {
  role: 'display_name',
  resourceType: 'scope_type',
  members: 'user_count',
  lastUpdated: 'updated_at',
} as const;

export type RolesSortColumn = keyof typeof ROLES_SORT_BY;

/** One role as `GET roles/` answers it, the part of it the roles table renders. */
export interface RolesPageRole {
  readonly role: string;
  readonly display_name: string;
  readonly scope_types: readonly string[];
  readonly user_count: number;
  readonly updated_at: string | null;
}

/** One page of the roles table, as the console's own request received it. */
export interface RolesPage {
  readonly count: number;
  readonly results: readonly RolesPageRole[];
}

/**
 * Whether a response is the roles table's own page request. The table asks
 * `GET roles/` for ten roles at a time, while the role catalog the console
 * loads for its other screens asks for a hundred, so the page size tells them
 * apart.
 */
export function isRolesTableResponse(response: Response): boolean {
  const url = new URL(response.url());
  return (
    url.pathname.endsWith(`${AUTHZ_BASE}/roles/`) &&
    url.searchParams.get('page_size') === '10' &&
    response.request().method() === 'GET'
  );
}

/**
 * Whether a response is the console's answer to "may this viewer manage a
 * team?" (`courses.manage_course_team` through `permissions/validate/me`),
 * which decides whether a roles table row offers "Assign role"
 * (`useAssignableRoleGroups.ts`). Until it arrives no row offers it, so a spec
 * waits for it before it asserts that a row does not.
 */
export function isManageTeamCheck(response: Response): boolean {
  const request = response.request();
  return (
    new URL(response.url()).pathname.endsWith(`${AUTHZ_BASE}/permissions/validate/me`) &&
    request.method() === 'POST' &&
    (request.postData() ?? '').includes('courses.manage_course_team')
  );
}

/**
 * The console's **Roles and Permissions** tab on frontend-app-admin-console
 * `master`: a table of roles read from `GET /api/authz/v1/roles/`, which
 * searches, filters, sorts and pages on the server
 * (`roles-permissions/RolesPermissionsTable.tsx`).
 *
 * Every action waits for the page request it causes and returns it, so a spec
 * asserts the rendered rows against the page the console received.
 */
export class RolesTable {
  private readonly s = ROLES_TABLE_SELECTORS;

  readonly tab: Locator;
  readonly panel: Locator;
  readonly searchInput: Locator;
  readonly filterToggle: Locator;
  readonly appliedFilterToggle: Locator;
  readonly count: Locator;
  readonly table: Locator;
  readonly columnHeaders: Locator;
  readonly rows: Locator;
  readonly roleNames: Locator;
  readonly footer: Locator;
  readonly previousPage: Locator;
  readonly nextPage: Locator;
  readonly menuItems: Locator;
  readonly assignRoleItem: Locator;

  constructor(readonly page: Page) {
    this.tab = page.locator(this.s.tab);
    this.panel = page.locator(this.s.panel);
    this.searchInput = this.panel.locator(this.s.searchInput).first();
    this.filterToggle = this.panel.locator(this.s.filterToggle).first();
    this.appliedFilterToggle = this.panel.locator(this.s.filterToggleApplied);
    this.count = this.panel.locator(this.s.count).first();
    this.table = this.panel.locator(this.s.table).first();
    this.columnHeaders = this.table.locator(this.s.columnHeader);
    this.rows = this.table.locator(this.s.row);
    this.roleNames = this.rows.locator(this.s.roleName);
    this.footer = this.panel.locator(this.s.footer);
    this.previousPage = this.footer.locator(this.s.pagerButton).first();
    this.nextPage = this.footer.locator(this.s.pagerButton).last();
    this.menuItems = page.locator(this.s.menuItem);
    this.assignRoleItem = page.locator(this.s.assignRoleItem);
  }

  /**
   * Opens the console and its Roles and Permissions tab, and returns the first
   * page the table received.
   *
   * The table is mounted with the console, hidden behind its tab, so its first
   * request leaves on load and is awaited from before the navigation.
   */
  async open(console: AdminConsolePage): Promise<Response> {
    const [response] = await Promise.all([
      this.page.waitForResponse(isRolesTableResponse, { timeout: TIMEOUTS.navigation }),
      this.page.goto(console.url(), { waitUntil: 'domcontentloaded' }),
    ]);
    await this.tab.click({ timeout: TIMEOUTS.navigation });
    await this.rows.first().waitFor({ state: 'visible', timeout: TIMEOUTS.navigation });
    return response;
  }

  /** Runs `action` and returns the roles page request it caused that `matches`. */
  private async withPage(
    action: () => Promise<void>,
    matches: (url: URL) => boolean,
  ): Promise<Response> {
    const [response] = await Promise.all([
      this.page.waitForResponse((r) => isRolesTableResponse(r) && matches(new URL(r.url())), {
        timeout: TIMEOUTS.navigation,
      }),
      action(),
    ]);
    return response;
  }

  /** Types a search term and waits for the debounced request that carries it. */
  async search(term: string): Promise<Response> {
    return this.withPage(
      () => this.searchInput.fill(term),
      (url) => url.searchParams.get('search') === term,
    );
  }

  /**
   * Ticks one choice of the "Type of resource" filter and waits for the
   * request that asks for that type alone.
   *
   * Only a viewer who can see more than one resource type gets a new request:
   * for anyone else the chosen type is already the whole query, so the console
   * serves it from cache.
   */
  async filterResourceType(scopeType: string): Promise<Response> {
    await this.filterToggle.click();
    const response = await this.withPage(
      () => this.page.locator(this.s.filterOption(scopeType)).check(),
      (url) => url.searchParams.get('scope_types') === scopeType,
    );
    await this.appliedFilterToggle.waitFor({ state: 'visible', timeout: TIMEOUTS.action });
    // The menu stays open over the table until something else takes the click.
    await this.page.keyboard.press('Escape');
    return response;
  }

  /**
   * Sorts by a column with one click on its header and waits for the request
   * that carries that column's `sort_by`. A first click sorts ascending.
   */
  async sortBy(column: RolesSortColumn): Promise<Response> {
    return this.withPage(
      () => this.columnHeaders.nth(ROLES_TABLE_COLUMNS[column]).click(),
      (url) => url.searchParams.get('sort_by') === ROLES_SORT_BY[column],
    );
  }

  /** Whether a column's header carries Paragon's sort control. */
  sortIcon(column: RolesTableColumn): Locator {
    return this.columnHeaders.nth(ROLES_TABLE_COLUMNS[column]).locator(this.s.sortIcon);
  }

  /** A role row's "More actions" toggle, by role key. */
  actionsToggle(role: string): Locator {
    return this.panel.locator(this.s.actionsToggle(role));
  }

  /** Opens a role row's "More actions" menu and waits for it to show. */
  async openActions(role: string): Promise<void> {
    await this.actionsToggle(role).click();
    await this.page
      .locator(this.s.openMenu)
      .first()
      .waitFor({ state: 'visible', timeout: TIMEOUTS.action });
  }
}

/** Reads one roles page the console received. */
export async function readRolesPage(response: Response): Promise<RolesPage> {
  const body = (await response.json()) as Partial<RolesPage>;
  return { count: body.count ?? 0, results: body.results ?? [] };
}
