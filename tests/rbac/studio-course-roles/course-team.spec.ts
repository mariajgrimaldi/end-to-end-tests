import { expect } from '../../../src/fixtures';
import { assignRole } from '../../../src/api';
import { TIMEOUTS } from '../../../src/config';
import { StudioCourseOutlinePage } from '../../../src/pages/studio/course-outline.page';
import {
  COURSE_PAGE_PERMISSIONS,
  StudioCoursePermissions,
  waitForPermissionCheck,
} from '../../../src/pages/studio/course-permissions.block';
import { ROLE_NAME, STUDIO_COURSE_ROLE_TAGS, test, type StudioCourseRole } from './helpers';

/**
 * Course Editor and Course Auditor and Settings > Roles and Permissions
 * (`new-tests.md`: "View the course team").
 *
 * Both roles hold `courses.view_course_team` and not
 * `courses.manage_course_team` (openedx-authz `role_extensions.yaml:73-111`).
 * With the course under AuthZ, Studio's Settings menu links to the admin
 * console's view of the course (frontend-app-authoring
 * `header/hooks.tsx:115-127`). The console offers Assign Role only to a viewer
 * who may manage a team (frontend-app-admin-console
 * `authz-module/components/AddRoleButton.tsx:26-31`) and greys the delete
 * control of a role in a scope the viewer may not manage
 * (`authz-module/components/TableCells.tsx:205-213`).
 *
 * The greyed delete control and the live Course Editor and Course Auditor
 * roles are the console after `verawood`, so these tests carry
 * `@rbac-console-next`.
 */

/** The two roles, in the order the case lists them. */
const ROLES: readonly StudioCourseRole[] = ['course_editor', 'course_auditor'];

/**
 * The question the console's audit view asks before it decides each row's
 * delete control, which is whether the viewer may manage the team of each scope listed
 * (`authz-module/audit-user/index.tsx:70-91`). The role's account holds one
 * assignment, so the question names one permission.
 */
const CONSOLE_REMOVE_PERMISSIONS: readonly string[] = ['courses.manage_course_team'];

/**
 * A row's delete control, live or not. In a scope the viewer may not manage,
 * the console renders it disabled without the tooltip wrapper that
 * `auditDisabledDeleteRole` expects (`TableCells.tsx:205-213`).
 */
const ROLE_DELETE_BUTTON = 'button.btn-icon-danger';

test.describe(
  'Course Editor and Course Auditor in Studio: course team',
  { tag: [...STUDIO_COURSE_ROLE_TAGS, '@rbac-console-next'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    for (const role of ROLES) {
      /**
       * The role reaches the console from the Settings menu, finds itself on
       * the course team, and is offered no way to assign a role or remove its
       * own. The platform refuses the role raising itself to Course Staff, the
       * one change a viewer could try on its own account.
       */
      test(`${ROLE_NAME[role]} sees the course team and cannot change it`, async ({
        config,
        roleActor,
        adminConsole,
      }) => {
        const actor = await roleActor(role);
        const outline = new StudioCourseOutlinePage(actor.page, config);
        const permissions = new StudioCoursePermissions(actor.page, config);
        const consoleView = adminConsole.consoleFor(actor.page);
        await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.settingsMenu, () =>
          outline.goto(actor.courseKey),
        );

        await permissions.openSettingsMenu();
        await expect(permissions.settingsMenuLink(consoleView.url(actor.courseKey))).toBeVisible();

        await consoleView.goto(actor.courseKey);
        const team = adminConsole.teamMembersFor(actor.page);
        await team.search(actor.identity.email);
        await expect(team.rowsFor(actor.identity.email)).toHaveCount(1);
        await expect(consoleView.assignRoleButton).toHaveCount(0);

        const audit = adminConsole.auditFor(actor.page);
        await waitForPermissionCheck(actor.page, CONSOLE_REMOVE_PERMISSIONS, () =>
          audit.goto(actor.identity.username),
        );
        await expect(audit.rows).toHaveCount(1);
        await expect(audit.rows.first().locator(ROLE_DELETE_BUTTON)).toBeDisabled();
        await expect(audit.deleteControls).toHaveCount(0);
        await expect(audit.assignRoleButton).toHaveCount(0);

        await expect(
          assignRole(actor.request, config, {
            role: 'course_staff',
            scopes: [actor.courseKey],
            users: [actor.identity.username],
          }),
        ).rejects.toMatchObject({ status: 403 });
      });
    }
  },
);
