import type { APIRequest, APIRequestContext } from '@playwright/test';

import { expect, test, type AdminLmsRunner } from '../../../src/fixtures';
import { TIMEOUTS, type AppConfig } from '../../../src/config';
import {
  AUTHZ_COURSE_AUTHORING_FLAG,
  assignRole,
  fetchCourseIndex,
  setCourseFlagOverride,
} from '../../../src/api';
import { provisionLearnerAccount } from '../../../src/accounts';
import { newCleanRequestContext } from '../../../src/auth';
import { enableAuthzForCourse, waitForCourseFlagState } from '../../../src/steps';
import {
  AssignRoleScopeStep,
  AssignRoleWizard,
  CONSOLE_TOOLTIP,
  disabledAction,
} from '../../../src/pages/admin-console';
import { sharedCaseCourse } from '../instructor-dashboard/case-setup';
import { RBAC_TAGS } from '../helpers';

/** What the three cases read: a course with AuthZ off and two accounts with roles in it. */
interface FlagOffCourse {
  readonly courseKey: string;
  /** The course block's display name, which the wizard's scope search matches. */
  readonly displayName: string;
  /** Holds Course Staff only in the course with AuthZ off. */
  readonly userA: string;
  /** Holds Course Staff in that course and in the worker's AuthZ course. */
  readonly userB: string;
}

/** The setup of this worker process, built by the first test that needs it. */
let flagOffCourse: Promise<FlagOffCourse> | undefined;

/**
 * The course with AuthZ off that the three cases share in this worker, built
 * once: the course, two fresh accounts, their Course Staff roles assigned
 * while AuthZ is on, and then the course forced off. The cases only read, so
 * sharing it changes nothing another case sees. A failed build is dropped, so
 * the next case builds it again.
 *
 * The accounts are registered here rather than taken from a cast: a cast
 * member may hold a role somewhere else, which would make its Team Members
 * row viewable and void the case.
 */
function sharedFlagOffCourse(fixtures: {
  readonly author: APIRequestContext;
  readonly api: APIRequest;
  readonly config: AppConfig;
  readonly adminLms: AdminLmsRunner;
  readonly authzCourseKey: string;
  readonly slot: string;
}): Promise<FlagOffCourse> {
  flagOffCourse ??= buildFlagOffCourse(fixtures).catch((error: unknown) => {
    flagOffCourse = undefined;
    throw error;
  });
  return flagOffCourse;
}

/** Builds what {@link sharedFlagOffCourse} shares. */
async function buildFlagOffCourse({
  author,
  api,
  config,
  adminLms,
  authzCourseKey,
  slot,
}: Parameters<typeof sharedFlagOffCourse>[0]): Promise<FlagOffCourse> {
  const { courseKey } = await sharedCaseCourse(author, config, slot, undefined, {});
  const displayName = (await fetchCourseIndex(author, config, courseKey)).course_structure
    .display_name;
  const accounts: string[] = [];
  for (let index = 0; index < 2; index += 1) {
    // A context per account: registration signs the context in.
    const request = await newCleanRequestContext(api);
    try {
      accounts.push((await provisionLearnerAccount(request, config)).username);
    } finally {
      await request.dispose();
    }
  }
  const [userA, userB] = accounts as [string, string];

  await adminLms(async (session) => {
    await enableAuthzForCourse(session, config, courseKey, {
      mode: 'manual',
      note: `e2e console flag off ${slot}`,
    });
    await assignRole(session, config, {
      role: 'course_staff',
      scopes: [courseKey],
      users: [userA, userB],
    });
    await assignRole(session, config, {
      role: 'course_staff',
      scopes: [authzCourseKey],
      users: [userB],
    });
    // Forced off rather than cleared, so the course stays off on a target
    // that turns the flag on globally.
    await setCourseFlagOverride(session, config, courseKey, {
      flag: AUTHZ_COURSE_AUTHORING_FLAG,
      choice: 'off',
      enabled: true,
      note: `e2e console flag off ${slot}`,
    });
    const state = await waitForCourseFlagState(session, config, courseKey, false);
    if (!state.satisfied) {
      throw new Error(`AuthZ stayed on for ${courseKey} after its override was forced off.`);
    }
  });
  return { courseKey, displayName, userA, userB };
}

/**
 * What the console does with a course whose `authz.enable_course_authoring`
 * flag is off, on frontend-app-admin-console `master` (18ce66c): it reads the
 * flag states (`hooks/useCourseAuthoringFlag.ts`) and leaves such a course
 * alone in the Assign Role wizard, in Team Members and in the audit view.
 *
 * The roles were assigned while the course had the flag on. With
 * `ENABLE_AUTOMATIC_AUTHZ_COURSE_AUTHORING_MIGRATION` on, turning the flag off
 * moves them back to the legacy roles and deletes them from AuthZ
 * (openedx-authz 4.3.0 `handlers.py:314` and `:359`), so the case exists only
 * where migration is manual. The viewer is Global Staff, who may manage every
 * scope, so only the flag can explain what the console withholds.
 */
test.describe(
  'Roles and Permissions console: courses with AuthZ off',
  { tag: ['@regression', ...RBAC_TAGS, '@rbac-console-next', '@authz-manual-migration'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * The wizard does not offer the course as a scope although the API lists
     * it, because course scopes are filtered by the flag
     * (`role-assignation-wizard/hooks/useScopeListData.ts:46-61`). The worker's
     * AuthZ course is offered first, which also shows the flag states loaded.
     */
    test('Global Staff is not offered a course with AuthZ off in the Assign Role wizard', async ({
      page,
      playwright,
      config,
      adminConsole,
      adminLms,
      authzTarget,
      manualMigrationTarget,
      studioAuthorSession,
      resyncStudioAuthor,
      staffTaxonomyColleague,
    }, testInfo) => {
      void studioAuthorSession;
      void manualMigrationTarget;
      await resyncStudioAuthor();
      const off = await sharedFlagOffCourse({
        author: page.request,
        api: playwright.request,
        config,
        adminLms,
        authzCourseKey: authzTarget.courseKey,
        slot: `CF${testInfo.parallelIndex}R${testInfo.retry}`,
      });
      const staff = await staffTaxonomyColleague();
      const wizard = new AssignRoleWizard(staff.page, config, adminConsole.origin);
      const step = new AssignRoleScopeStep(staff.page);

      await wizard.open();
      await wizard.fillWhoAndRole(off.userA, 'course_staff');
      await wizard.validateAndAdvance();

      await step.search(authzTarget.displayName);
      await expect(wizard.scopeToggle(authzTarget.courseKey)).toHaveCount(1);

      const searched = await step.search(off.displayName);
      const listed = ((await searched.json()) as { results: { external_key?: string }[] }).results;
      expect(listed.map((scope) => scope.external_key)).toContain(off.courseKey);
      // The list has moved on to this search once the earlier course is gone.
      await expect(wizard.scopeToggle(authzTarget.courseKey)).toHaveCount(0);
      await expect(wizard.scopeToggle(off.courseKey)).toHaveCount(0);
    });

    /**
     * User A's only assignment is in the course with the flag off, so the view
     * button of their row is disabled with a tooltip
     * (`team-members/components/TeamMemberViewActionCell.tsx:40-53`). User B's
     * row is read first: its button turns enabled only once the flag states
     * have loaded, before which every course reads as off.
     */
    test('Global Staff cannot open the audit view of a user whose roles are all in courses with AuthZ off', async ({
      page,
      playwright,
      config,
      adminConsole,
      adminLms,
      authzTarget,
      manualMigrationTarget,
      studioAuthorSession,
      resyncStudioAuthor,
      staffTaxonomyColleague,
    }, testInfo) => {
      void studioAuthorSession;
      void manualMigrationTarget;
      await resyncStudioAuthor();
      const off = await sharedFlagOffCourse({
        author: page.request,
        api: playwright.request,
        config,
        adminLms,
        authzCourseKey: authzTarget.courseKey,
        slot: `CF${testInfo.parallelIndex}R${testInfo.retry}`,
      });
      const staff = await staffTaxonomyColleague();
      const team = adminConsole.teamMembersFor(staff.page);
      await adminConsole.consoleFor(staff.page).goto();

      await team.search(off.userB);
      const rowB = team.rowsFor(off.userB);
      await expect(rowB).toHaveCount(1);
      await expect(await team.viewButton(rowB)).toBeEnabled();

      await team.search(off.userA);
      const rowA = team.rowsFor(off.userA);
      await expect(rowA).toHaveCount(1);
      const greyed = disabledAction(await team.cell(rowA, 'actions'));
      await expect(greyed).toHaveCount(1);
      await expect(greyed.locator('button')).toBeDisabled();
      await greyed.hover();
      await expect(staff.page.locator(CONSOLE_TOOLTIP)).toBeVisible();
    });

    /**
     * In user B's audit view the delete control of the assignment in the
     * course with the flag off is disabled with a tooltip, while the one in the
     * worker's AuthZ course is live (`components/TableCells.tsx:190-203`). The
     * live one is read first, since it turns live only once the flag states
     * have loaded. Rows are found by the course names the API gives them.
     */
    test('Global Staff cannot remove a role in a course with AuthZ off from the audit view', async ({
      page,
      playwright,
      config,
      adminConsole,
      adminLms,
      authzTarget,
      manualMigrationTarget,
      studioAuthorSession,
      resyncStudioAuthor,
      staffTaxonomyColleague,
    }, testInfo) => {
      void studioAuthorSession;
      void manualMigrationTarget;
      await resyncStudioAuthor();
      const off = await sharedFlagOffCourse({
        author: page.request,
        api: playwright.request,
        config,
        adminLms,
        authzCourseKey: authzTarget.courseKey,
        slot: `CF${testInfo.parallelIndex}R${testInfo.retry}`,
      });
      const staff = await staffTaxonomyColleague();
      const audit = adminConsole.auditFor(staff.page);
      await audit.goto(off.userB);
      await expect(audit.rows).toHaveCount(2);

      const onAuthzCourse = audit.rows.filter({ hasText: authzTarget.displayName });
      const onOffCourse = audit.rows.filter({ hasText: off.displayName });
      await expect(audit.deleteControl(onAuthzCourse)).toHaveCount(1);

      const greyed = disabledAction(onOffCourse);
      await expect(greyed).toHaveCount(1);
      await expect(greyed.locator('button')).toBeDisabled();
      await greyed.hover();
      await expect(staff.page.locator(CONSOLE_TOOLTIP)).toBeVisible();
    });
  },
);
