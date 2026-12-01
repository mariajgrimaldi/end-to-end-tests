import { expect, test } from '../../../src/fixtures';
import { checkA11y } from '../../../src/a11y';
import { TIMEOUTS } from '../../../src/config';
import { seedScopeAssignments } from '../../../src/steps';
import { knownGap } from '../../../src/reporting';
import {
  ROLES_SORT_BY,
  RolesTable,
  isManageTeamCheck,
  readRolesPage,
  type RolesPage,
  type RolesPageRole,
  type RolesSortColumn,
} from '../../../src/pages/admin-console';
import { ADMIN_CONSOLE_A11Y_BASELINE, RBAC_TAGS } from '../helpers';

/** The search term of the case, a part of every course role's name. */
const SEARCH = 'Course';

/** The sortable columns, in the order the case sorts them. */
const SORTED_COLUMNS: readonly RolesSortColumn[] = [
  'role',
  'resourceType',
  'members',
  'lastUpdated',
];

/**
 * The value the roles endpoint sorts a role by, as `_role_sort_value` reads it
 * (openedx-authz `rest_api/utils.py:237`). Static roles have no `updated_at`.
 */
function sortValue(role: RolesPageRole, column: RolesSortColumn): string | number | null {
  switch (column) {
    case 'role':
      return role.display_name.toLowerCase();
    case 'resourceType':
      return role.scope_types.join(',');
    case 'members':
      return role.user_count;
    case 'lastUpdated':
      return role.updated_at;
  }
}

/**
 * The roles of a page in the ascending order the endpoint promises for
 * `column`: by value, ties by role key, and roles without a value last
 * (openedx-authz `rest_api/utils.py:248`, `sort_roles`). A spec compares the
 * order the console received against it, so a page the server sorted wrongly
 * fails with both orders in the message.
 */
function ascendingBy(page: RolesPage, column: RolesSortColumn): string[] {
  const byRole = [...page.results].sort((a, b) => a.role.localeCompare(b.role));
  const withValue = byRole.filter((role) => sortValue(role, column) !== null);
  const withoutValue = byRole.filter((role) => sortValue(role, column) === null);
  withValue.sort((a, b) => {
    const left = sortValue(a, column) as string | number;
    const right = sortValue(b, column) as string | number;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return [...withValue, ...withoutValue].map((role) => role.role);
}

/**
 * The count line's numbers, "Showing <shown> roles of <total>." with its copy
 * left out: only the two numbers the console received are matched.
 */
function countLine(shown: number, total: number): RegExp {
  return new RegExp(`\\b${shown}\\b[\\s\\S]*\\b${total}\\b`);
}

/**
 * The console's **Roles and Permissions** tab on frontend-app-admin-console
 * `master` (18ce66c): a table of roles that searches, filters, sorts and pages
 * on the server (`roles-permissions/RolesPermissionsTable.tsx`), and whose row
 * menu offers "Assign role" for a role the viewer may assign
 * (`roles-permissions/components/RoleActionsCell.tsx`).
 *
 * The viewer is the worker author, the Course Admin of the worker's AuthZ
 * course. Every action waits for the roles page the console requested, and the
 * spec asserts the rendered rows against that page and the page against the
 * endpoint's rules, so no role name is matched as copy.
 */
test.describe(
  'Roles and Permissions console: roles table',
  { tag: ['@regression', ...RBAC_TAGS, '@rbac-console-next', '@content-libraries'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * Case "Find roles in the roles table": the columns, the count, the search,
     * the Type of resource filter and every sortable column. The author also
     * administers a library of its own, so the table lists course and library
     * roles and both the search and the filter have something to narrow.
     */
    test('a Course Admin searches, filters and sorts the roles table', async ({
      page,
      adminConsole,
      authzTarget,
      authoringLibrary,
      studioAuthorSession,
    }) => {
      void studioAuthorSession;
      void authzTarget;
      void authoringLibrary;
      const roles = new RolesTable(page);
      const first = await readRolesPage(await roles.open(adminConsole.console));

      // Six columns: Role, Type of resource, Members, Permissions, Last
      // updated and Actions (`RolesPermissionsTable.tsx:124-167`). Paragon
      // marks a sortable header with its sort icon, and Permissions sets
      // `disableSortBy`.
      await expect(roles.columnHeaders).toHaveCount(6);
      for (const column of SORTED_COLUMNS) {
        await expect(roles.sortIcon(column), `${column} is sortable`).toHaveCount(1);
      }
      await expect(roles.sortIcon('permissions')).toHaveCount(0);

      // Both resource types are listed, as the console received them.
      expect(new Set(first.results.flatMap((role) => role.scope_types))).toEqual(
        new Set(['course-v1', 'lib']),
      );
      await expect(roles.roleNames).toHaveText(first.results.map((role) => role.display_name));
      await expect(roles.count).toHaveText(countLine(first.results.length, first.count));

      await checkA11y(page, {
        label: 'admin-console-roles-table',
        additionalBaseline: ADMIN_CONSOLE_A11Y_BASELINE,
      });

      // The search narrows the table to the roles whose name holds the term,
      // and the count follows (`filter_roles`, openedx-authz
      // `rest_api/utils.py:210`).
      const searched = await readRolesPage(await roles.search(SEARCH));
      expect(searched.count).toBeLessThan(first.count);
      expect(
        searched.results.filter(
          (role) => !role.display_name.toLowerCase().includes(SEARCH.toLowerCase()),
        ),
      ).toEqual([]);
      await expect(roles.roleNames).toHaveText(searched.results.map((role) => role.display_name));
      await expect(roles.count).toHaveText(countLine(searched.results.length, searched.count));

      // The filter asks for course roles alone and keeps the search.
      const filteredResponse = await roles.filterResourceType('course-v1');
      expect(new URL(filteredResponse.url()).searchParams.get('search')).toBe(SEARCH);
      const filtered = await readRolesPage(filteredResponse);
      expect(filtered.results.length).toBeGreaterThan(0);
      expect(filtered.results.filter((role) => role.scope_types.join(',') !== 'course-v1')).toEqual(
        [],
      );
      await expect(roles.roleNames).toHaveText(filtered.results.map((role) => role.display_name));

      // Each sort asks for its column with the search and the filter still
      // applied, receives the page in that column's order, and renders it.
      for (const column of SORTED_COLUMNS) {
        const response = await roles.sortBy(column);
        const params = new URL(response.url()).searchParams;
        expect({
          sortBy: params.get('sort_by'),
          order: params.get('order'),
          search: params.get('search'),
          scopeTypes: params.get('scope_types'),
        }).toEqual({
          sortBy: ROLES_SORT_BY[column],
          order: 'asc',
          search: SEARCH,
          scopeTypes: 'course-v1',
        });
        const sorted = await readRolesPage(response);
        expect(
          sorted.results.map((role) => role.role),
          `sorted by ${column}`,
        ).toEqual(ascendingBy(sorted, column));
        await expect(roles.roleNames).toHaveText(sorted.results.map((role) => role.display_name));
      }
    });

    // The built-in catalog has eight visible roles (four course and four
    // library roles, openedx-authz `applets/course_team_roles/schema/roles.yaml`
    // and `applets/content_libraries/schema/roles.yaml`), and openedx-authz
    // offers no endpoint that creates a custom role (`rest_api/v1/urls.py`), so
    // the table never reaches the ten roles a second page needs.
    test.fixme(
      'a Course Admin moves to the next page of the roles table and keeps the filter',
      {
        annotation: knownGap(
          'The roles table pages at ten, the built-in catalog has eight roles and no API creates ' +
            'a custom role, so the table has no second page to move to.',
        ),
      },
      async ({ page, adminConsole, authzTarget, studioAuthorSession }) => {
        void studioAuthorSession;
        void authzTarget;
        const roles = new RolesTable(page);
        await roles.open(adminConsole.console);
        await roles.filterResourceType('course-v1');
        await expect(roles.nextPage).toBeEnabled();
        const [response] = await Promise.all([
          page.waitForResponse(
            (r) =>
              new URL(r.url()).searchParams.get('page') === '2' &&
              new URL(r.url()).searchParams.get('page_size') === '10',
          ),
          roles.nextPage.click(),
        ]);
        expect(new URL(response.url()).searchParams.get('scope_types')).toBe('course-v1');
      },
    );

    /**
     * Case "Assign a role from the roles table", Course Admin row: the admin
     * may assign course roles, so the Course Staff row's menu offers "Assign
     * role", and it opens the wizard with that role selected
     * (`RolesPermissionsTable.tsx:78-92`, `AssignRoleWizard.tsx:52-58`).
     */
    test('a Course Admin assigns Course Staff from its row in the roles table', async ({
      page,
      adminConsole,
      authzTarget,
      studioAuthorSession,
    }) => {
      void studioAuthorSession;
      void authzTarget;
      const roles = new RolesTable(page);
      await roles.open(adminConsole.console);

      await roles.openActions('course_staff');
      await expect(roles.assignRoleItem).toHaveCount(1);
      await roles.assignRoleItem.click();

      const wizard = adminConsole.assignRole;
      await expect(wizard.usersInput).toBeVisible({ timeout: TIMEOUTS.navigation });
      await expect(wizard.roleRadio('course_staff')).toBeChecked();
    });

    /**
     * Case "Assign a role from the roles table", Course Staff row: Course Staff
     * may view the course team and not manage it (openedx-authz
     * `applets/course_authoring/schema/role_extensions.yaml`), so no row offers
     * "Assign role" and the menu holds only "Duplicate".
     */
    test('a Course Staff member is not offered Assign role in the roles table', async ({
      page,
      config,
      adminConsole,
      authzTarget,
      studioAuthorSession,
      rbacCast,
    }) => {
      void studioAuthorSession;
      const staff = await rbacCast('courseStaff');
      await seedScopeAssignments(
        page.request,
        config,
        authzTarget.courseKey,
        [staff.identity.username],
        ['course_staff'],
      );

      const roles = new RolesTable(staff.page);
      const manageAnswered = staff.page.waitForResponse(isManageTeamCheck, {
        timeout: TIMEOUTS.navigation,
      });
      await roles.open(adminConsole.consoleFor(staff.page));
      await manageAnswered;

      await roles.openActions('course_staff');
      await expect(roles.menuItems).toHaveCount(1);
      await expect(roles.assignRoleItem).toHaveCount(0);
    });
  },
);
