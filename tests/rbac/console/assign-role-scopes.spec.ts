import type { Page } from '@playwright/test';

import { expect, test, type AdminConsoleFixture } from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import {
  assignRole,
  fetchCourseIndex,
  fetchStudioUsername,
  listRoleUsers,
  listUserAssignments,
  revokeRole,
} from '../../../src/api';
import {
  disableAuthzForCourse,
  enableAuthzForCourse,
  seedScopeAssignments,
} from '../../../src/steps';
import {
  AssignRoleScopeStep,
  AssignRoleWizard,
  PLATFORM_COURSES_SCOPE,
  orgCoursesScope,
} from '../../../src/pages/admin-console';
import { sharedCaseCourse } from '../instructor-dashboard/case-setup';
import { newOrgName } from '../transition/helpers';
import { RBAC_TAGS } from '../helpers';

/** The body of the `PUT roles/users/` the wizard sends, as the API answers it (207). */
interface SaveOutcome {
  readonly completed: readonly { readonly user_identifier?: string; readonly scope?: string }[];
  readonly errors: readonly {
    readonly user_identifier?: string;
    readonly scope?: string;
    readonly error?: string;
  }[];
}

/**
 * Drives the Assign Role wizard in `page` to assign `role` to `username` in
 * every scope of `scopes`, and returns the save the console sent.
 *
 * A scope may sit past the first page of the wizard's paginated list, so each
 * one comes with the course name to search for, which puts it on screen; a
 * scope without a name (the platform-wide entry) is always at the top. The
 * selection survives each new search.
 */
async function assignThroughWizard(
  page: Page,
  config: AppConfig,
  adminConsole: AdminConsoleFixture,
  username: string,
  role: string,
  scopes: readonly { readonly scope: string; readonly search?: string }[],
) {
  const wizard = new AssignRoleWizard(page, config, adminConsole.origin);
  const step = new AssignRoleScopeStep(page);
  await wizard.open();
  await wizard.fillWhoAndRole(username, role);
  await wizard.validateAndAdvance();
  for (const { scope, search } of scopes) {
    if (search !== undefined) await step.search(search);
    await wizard.chooseScope(scope);
  }
  const response = await wizard.save();
  return { wizard, step, response, outcome: (await response.json()) as SaveOutcome };
}

/** The course block's display name, which is what the wizard's scope search matches. */
async function courseName(page: Page, config: AppConfig, courseKey: string): Promise<string> {
  return (await fetchCourseIndex(page.request, config, courseKey)).course_structure.display_name;
}

/**
 * The Assign Role wizard's second step on frontend-app-admin-console `master`
 * (18ce66c): the organization-wide and platform-wide entries it offers, and a
 * save to several scopes that the API takes only in part
 * (`role-assignation-wizard/hooks/useScopeListData.ts`,
 * `AssignRoleWizard.tsx:170-199`).
 *
 * The UI drives each save. The API decides what it did: the save's own 207
 * answer, then the assignments and the course reads of the account the role
 * went to.
 */
test.describe(
  'Roles and Permissions console: Assign Role scopes',
  { tag: ['@regression', ...RBAC_TAGS, '@rbac-console-next'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * Case "Assign a role at organization or platform scope", organization
     * row. The organization is one of this test's own, with one course where
     * AuthZ is on, because the wizard offers the organization-wide entry only
     * for an organization with authoring on somewhere
     * (`useScopeListData.ts:113-130`).
     */
    test('Global Staff assigns Course Staff to all courses in an organization', async ({
      page,
      config,
      adminConsole,
      adminLms,
      authzTarget,
      studioAuthorSession,
      resyncStudioAuthor,
      studioColleague,
      staffTaxonomyColleague,
    }, testInfo) => {
      void studioAuthorSession;
      const slot = `CO${testInfo.parallelIndex}R${testInfo.retry}`;
      const org = newOrgName(getRunId(), slot);
      await resyncStudioAuthor();
      const { courseKey } = await sharedCaseCourse(page.request, config, slot, org, {});
      const search = await courseName(page, config, courseKey);
      await adminLms((session) =>
        enableAuthzForCourse(session, config, courseKey, {
          mode: authzTarget.mode,
          note: `e2e console org scope ${slot}`,
        }),
      );
      const subject = await studioColleague();
      const staff = await staffTaxonomyColleague();
      const scope = orgCoursesScope(org);
      const username = subject.identity.username;

      try {
        // The premise: the account cannot open the course before the save.
        await expect(fetchCourseIndex(subject.request, config, courseKey)).rejects.toMatchObject({
          status: 403,
        });

        const { wizard, outcome } = await assignThroughWizard(
          staff.page,
          config,
          adminConsole,
          username,
          'course_staff',
          [{ scope, search }],
        );
        expect(outcome.errors).toEqual([]);
        expect(outcome.completed.map((row) => row.scope)).toEqual([scope]);
        await expect(wizard.usersInput).toBeHidden({ timeout: TIMEOUTS.navigation });

        // The API names the assignment by the organization it reaches.
        const held = await listUserAssignments(staff.request, config, username);
        expect(
          held.assignments.map(({ role, scope: s, org: o }) => ({ role, scope: s, org: o })),
        ).toEqual([{ role: 'course_staff', scope, org }]);

        // Team Members names the organization in place of the scope key
        // (`AssignedRolesCell.tsx:54-63`).
        const team = adminConsole.teamMembersFor(staff.page);
        await adminConsole.consoleFor(staff.page).goto();
        await team.search(username);
        const row = team.rowsFor(username);
        await expect(row).toHaveCount(1);
        const assigned = await team.cell(row, 'scope');
        await expect(assigned).toContainText(org);
        await expect(assigned).not.toContainText(scope);

        // The audit view names the organization in its Organization column
        // and the aggregate in its Scope column, never the raw key
        // (`components/TableCells.tsx:68-100`).
        const audit = adminConsole.auditFor(staff.page);
        await audit.goto(username);
        await expect(audit.rows).toHaveCount(1);
        await expect(audit.cell(audit.row(0), 1)).not.toContainText(scope);
        await expect(audit.cell(audit.row(0), 2)).toHaveText(org);

        // And the account opens the organization's course in Studio.
        expect(await fetchCourseIndex(subject.request, config, courseKey)).toBeDefined();
      } finally {
        await revokeRole(
          staff.request,
          config,
          { role: 'course_staff', scope, users: [username] },
          { allowErrors: true },
        );
        await adminLms((session) =>
          disableAuthzForCourse(session, config, courseKey, {
            mode: authzTarget.mode,
            note: `e2e console org scope ${slot} teardown`,
          }),
        );
      }
    });

    /**
     * Case "Assign a role at organization or platform scope", platform row.
     * The platform-wide entry is offered to a viewer who may manage the team
     * of `course-v1:*`, which Global Staff may (`useScopePermissions.ts`). The
     * role reaches every course where AuthZ is on, so the worker's AuthZ course
     * is the course the account must now open. The assignment reaches the whole
     * platform, so it is revoked however the test ends.
     */
    test('Global Staff assigns Course Staff to all courses on the platform', async ({
      config,
      adminConsole,
      authzTarget,
      studioAuthorSession,
      studioColleague,
      staffTaxonomyColleague,
    }) => {
      void studioAuthorSession;
      const subject = await studioColleague();
      const staff = await staffTaxonomyColleague();
      const scope = PLATFORM_COURSES_SCOPE;
      const username = subject.identity.username;
      const courseKey = authzTarget.courseKey;

      try {
        await expect(fetchCourseIndex(subject.request, config, courseKey)).rejects.toMatchObject({
          status: 403,
        });

        const { wizard, outcome } = await assignThroughWizard(
          staff.page,
          config,
          adminConsole,
          username,
          'course_staff',
          [{ scope }],
        );
        expect(outcome.errors).toEqual([]);
        expect(outcome.completed.map((row) => row.scope)).toEqual([scope]);
        await expect(wizard.usersInput).toBeHidden({ timeout: TIMEOUTS.navigation });

        // The API marks a platform-wide assignment with the organization `*`
        // (openedx-authz `rest_api/v1/admin_console/serializers.py:134-142`).
        const held = await listUserAssignments(staff.request, config, username);
        expect(
          held.assignments.map(({ role, scope: s, org }) => ({ role, scope: s, org })),
        ).toEqual([{ role: 'course_staff', scope, org: '*' }]);

        // Team Members names the reach of the assignment, never its key. Its
        // label is the one the audit view gives the organization `*`
        // ("All platform", `AssignedRolesCell.tsx:57-59` and
        // `components/TableCells.tsx:86-92` read the same message), so the
        // two cells must read alike.
        const team = adminConsole.teamMembersFor(staff.page);
        await adminConsole.consoleFor(staff.page).goto();
        await team.search(username);
        const row = team.rowsFor(username);
        await expect(row).toHaveCount(1);
        const assigned = await team.cell(row, 'scope');
        await expect(assigned).not.toContainText(scope);
        const platformLabel = ((await assigned.textContent()) ?? '').trim();
        expect(platformLabel).not.toBe('');

        const audit = adminConsole.auditFor(staff.page);
        await audit.goto(username);
        await expect(audit.rows).toHaveCount(1);
        await expect(audit.cell(audit.row(0), 1)).not.toContainText(scope);
        const organization = audit.cell(audit.row(0), 2);
        await expect(organization).not.toHaveText(held.assignments[0]?.org ?? '');
        expect(platformLabel).toContain(((await organization.textContent()) ?? '').trim());

        expect(await fetchCourseIndex(subject.request, config, courseKey)).toBeDefined();
      } finally {
        await revokeRole(
          staff.request,
          config,
          { role: 'course_staff', scope, users: [username] },
          { allowErrors: true },
        );
      }
    });

    /**
     * Case "Assign a role to several scopes at once". The account already
     * holds Course Staff in the second course, so one save to both courses
     * assigns the first and reports the second inline, as a warning because
     * part of the save landed (`DefineApplicationScopeStep.tsx:78-103`). The
     * second course is in the worker course's organization, and the worker
     * author is Course Admin of both.
     */
    test('a Course Admin assigns Course Staff to two courses in one save and sees the one that failed', async ({
      page,
      config,
      adminConsole,
      adminLms,
      authzTarget,
      studioAuthorSession,
      resyncStudioAuthor,
      studioColleague,
    }, testInfo) => {
      void studioAuthorSession;
      const slot = `CM${testInfo.parallelIndex}R${testInfo.retry}`;
      const first = authzTarget.courseKey;
      await resyncStudioAuthor();
      const { courseKey: second } = await sharedCaseCourse(
        page.request,
        config,
        slot,
        authzTarget.org,
        {},
      );
      const me = await fetchStudioUsername(page.request, config);
      await adminLms(async (session) => {
        await enableAuthzForCourse(session, config, second, {
          mode: authzTarget.mode,
          note: `e2e console multi-scope ${slot}`,
        });
        // In manual mode nothing migrated the author's legacy role.
        if (authzTarget.mode === 'manual') {
          await assignRole(
            session,
            config,
            { role: 'course_admin', scopes: [second], users: [me] },
            { allowErrors: true },
          );
        }
      });

      try {
        const subject = await studioColleague();
        const username = subject.identity.username;
        await seedScopeAssignments(page.request, config, second, [username], ['course_staff']);

        const { step, response, outcome } = await assignThroughWizard(
          page,
          config,
          adminConsole,
          username,
          'course_staff',
          [
            { scope: first, search: await courseName(page, config, first) },
            { scope: second, search: await courseName(page, config, second) },
          ],
        );
        expect(response.status()).toBe(207);
        expect(outcome.completed.map((row) => row.scope)).toEqual([first]);
        expect(outcome.errors.map(({ scope, error }) => ({ scope, error }))).toEqual([
          { scope: second, error: 'user_already_has_role' },
        ]);

        // The wizard stays open and reports the failed pair inline, naming
        // the user and the course.
        await expect(step.partialFailure).toBeVisible();
        await expect(step.totalFailure).toHaveCount(0);
        await expect(step.partialFailureLines).toHaveCount(1);
        await expect(step.partialFailureLines.first()).toContainText(username);
        await expect(step.partialFailureLines.first()).toContainText(second);

        // The first course has the new member, in the API and in Team Members.
        const team = await listRoleUsers(page.request, config, first, { pageSize: 100 });
        expect(team.members.find((member) => member.username === username)?.roles).toEqual([
          'course_staff',
        ]);
        const table = adminConsole.teamMembers;
        await adminConsole.console.goto(first);
        await table.search(username);
        await expect(table.rowsFor(username)).toHaveCount(1);
      } finally {
        await adminLms((session) =>
          disableAuthzForCourse(session, config, second, {
            mode: authzTarget.mode,
            note: `e2e console multi-scope ${slot} teardown`,
          }),
        );
      }
    });
  },
);
