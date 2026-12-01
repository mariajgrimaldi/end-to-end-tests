import type { APIRequestContext, Response } from '@playwright/test';

import { expect, test, type StudioColleague } from '../../../src/fixtures';
import { TIMEOUTS, type AppConfig } from '../../../src/config';
import {
  AUTHZ_BASE,
  LIBRARY_ROLES,
  fetchStudioUsername,
  listUserAssignments,
  teamMembersGroupingOf,
} from '../../../src/api';
import { seedScopeAssignments } from '../../../src/steps';
import { RolesTable, readRolesPage } from '../../../src/pages/admin-console';
import { RBAC_TAGS } from '../helpers';

/** One assignment as `users/` and `users/<username>/assignments/` answer it. */
interface RawAssignment {
  readonly role?: string;
  readonly scope?: string;
}

/**
 * Makes a fresh Studio user the Library Admin of `library`, as the worker
 * author who created it. A fresh account holds no course role anywhere, which
 * is the case's premise; a cast member could hold one from another spec.
 */
async function libraryAdminViewer(
  author: APIRequestContext,
  config: AppConfig,
  library: string,
  studioColleague: () => Promise<StudioColleague>,
): Promise<StudioColleague> {
  const viewer = await studioColleague();
  await seedScopeAssignments(
    author,
    config,
    library,
    [viewer.identity.username],
    ['library_admin'],
  );
  return viewer;
}

/** The roles a request filters by, sorted, from its `roles` query parameter. */
function rolesParam(response: Response): string[] {
  return (new URL(response.url()).searchParams.get('roles') ?? '')
    .split(',')
    .filter(Boolean)
    .sort();
}

/**
 * Case "A library-only viewer" on frontend-app-admin-console `master`
 * (18ce66c): a Library Admin with no course role sees library roles only, in
 * Team Members, in a user's audit view and in the roles table. The console
 * decides it from the viewer's view-team permissions
 * (`hooks/useViewTeamPermissions.ts`): with no course view it asks Team
 * Members and the audit view for the library roles alone
 * (`team-members/TeamMembersTable.tsx:70-80`, `audit-user/index.tsx:47-57`)
 * and the roles table for the `lib` scope type alone
 * (`roles-permissions/RolesPermissionsTable.tsx:48-54`).
 *
 * Each surface is its own test, so one that leaks a course role does not
 * hide the others. The worker author is the subject whose roles are read: it
 * administers the viewer's library and the worker's AuthZ course, so it holds
 * both kinds of role and the filter has something to leave out.
 */
test.describe(
  'Roles and Permissions console: library-only viewer',
  { tag: ['@regression', ...RBAC_TAGS, '@rbac-console-next', '@content-libraries'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /** Team Members lists library assignments only, as the API answered the console. */
    test('a Library Admin sees only library assignments in Team Members', async ({
      page,
      config,
      adminConsole,
      authzTarget,
      authoringLibrary,
      studioAuthorSession,
      studioColleague,
    }) => {
      void studioAuthorSession;
      void authzTarget;
      const viewer = await libraryAdminViewer(
        page.request,
        config,
        authoringLibrary.id,
        studioColleague,
      );
      const viewerConsole = adminConsole.consoleFor(viewer.page);
      const table = adminConsole.teamMembersFor(viewer.page);

      const list = await viewerConsole.waitForTeamMembersList(undefined, () =>
        viewerConsole.goto(),
      );
      expect(teamMembersGroupingOf(list.url())).toBe('user');
      expect(rolesParam(list)).toEqual([...LIBRARY_ROLES].sort());

      const body = (await list.json()) as {
        results: { assignments?: RawAssignment[] }[];
      };
      const courseAssignments = body.results
        .flatMap((user) => user.assignments ?? [])
        .filter((assignment) => !(assignment.scope ?? '').startsWith('lib:'));
      expect(courseAssignments).toEqual([]);
      await expect(table.rows).toHaveCount(body.results.length);
    });

    /** The audit view of a user who holds course roles lists their library roles only. */
    test('a Library Admin sees only library assignments in a user’s audit view', async ({
      page,
      config,
      adminConsole,
      authzTarget,
      authoringLibrary,
      studioAuthorSession,
      studioColleague,
    }) => {
      void studioAuthorSession;
      const viewer = await libraryAdminViewer(
        page.request,
        config,
        authoringLibrary.id,
        studioColleague,
      );
      const subject = await fetchStudioUsername(page.request, config);

      // The premise: the subject holds a course role and a library role.
      const held = (await listUserAssignments(page.request, config, subject, { pageSize: 100 }))
        .assignments;
      expect(held.map((assignment) => assignment.scope)).toEqual(
        expect.arrayContaining([authzTarget.courseKey, authoringLibrary.id]),
      );

      const audit = adminConsole.auditFor(viewer.page);
      const path = `${AUTHZ_BASE}/users/${encodeURIComponent(subject)}/assignments/`;
      const [listed] = await Promise.all([
        viewer.page.waitForResponse(
          (r) => new URL(r.url()).pathname.endsWith(path) && r.request().method() === 'GET',
          { timeout: TIMEOUTS.navigation },
        ),
        audit.goto(subject),
      ]);
      expect(rolesParam(listed)).toEqual([...LIBRARY_ROLES].sort());

      const body = (await listed.json()) as { results: RawAssignment[] };
      expect(body.results.length).toBeGreaterThan(0);
      expect(body.results.filter((row) => !(row.scope ?? '').startsWith('lib:'))).toEqual([]);
      await expect(audit.rows).toHaveCount(body.results.length);
    });

    /** The roles table asks for, and lists, library roles only. */
    test('a Library Admin sees only library roles in the roles table', async ({
      page,
      config,
      adminConsole,
      authoringLibrary,
      studioAuthorSession,
      studioColleague,
    }) => {
      void studioAuthorSession;
      const viewer = await libraryAdminViewer(
        page.request,
        config,
        authoringLibrary.id,
        studioColleague,
      );
      const roles = new RolesTable(viewer.page);
      const response = await roles.open(adminConsole.consoleFor(viewer.page));

      expect(new URL(response.url()).searchParams.get('scope_types')).toBe('lib');
      const listed = await readRolesPage(response);
      expect(listed.results.map((role) => role.role).sort()).toEqual([...LIBRARY_ROLES].sort());
      expect(listed.results.filter((role) => role.scope_types.join(',') !== 'lib')).toEqual([]);
      await expect(roles.roleNames).toHaveText(listed.results.map((role) => role.display_name));
    });
  },
);
