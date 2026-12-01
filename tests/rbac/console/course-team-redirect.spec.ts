import type { Page } from '@playwright/test';

import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS, type AppConfig } from '../../../src/config';
import { canI } from '../../../src/api';
import { seedScopeAssignments } from '../../../src/steps';
import { CourseTeamRedirect } from '../../../src/pages/admin-console';
import { RBAC_TAGS } from '../helpers';

/**
 * Opens the Course Team page of `courseKey` in `page` and reads where it
 * settled: whether it is the console, the `scope` the console was opened
 * with, and whether the permission-denied alert is shown.
 */
async function openCourseTeam(
  page: Page,
  config: AppConfig,
  consoleOrigin: string,
  courseKey: string,
) {
  const courseTeam = new CourseTeamRedirect(page, config, consoleOrigin);
  await courseTeam.open(courseKey);
  const url = new URL(page.url());
  return {
    courseTeam,
    onConsole: courseTeam.isConsole(url),
    scope: url.searchParams.get('scope'),
  };
}

/**
 * Case "Open the Course Team page": with `authz.enable_course_authoring` on
 * for the course, the authoring MFE's Course Team page
 * (`/course/<course key>/course_team`) sends a user who may view the course
 * team to that course's team in the console, and shows anyone else its
 * permission-denied alert (frontend-app-authoring `master`,
 * `src/course-team/CourseTeam.tsx:63-87`). The page asks for
 * `courses.view_course_team` on the course, so each test first reads that
 * answer from the platform for the same account.
 *
 * The course is the worker's AuthZ course, where the worker author is Course
 * Admin.
 */
test.describe(
  'Studio Course Team page with AuthZ',
  { tag: ['@regression', ...RBAC_TAGS, '@rbac-console-next'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /** A Course Admin may view the team, so the page hands them to the console. */
    test('a Course Admin opening the Course Team page is taken to the course in the console', async ({
      page,
      config,
      adminConsole,
      authzTarget,
      studioAuthorSession,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      expect(await canI(page.request, config, 'courses.view_course_team', courseKey)).toBe(true);

      const settled = await openCourseTeam(page, config, adminConsole.origin, courseKey);
      expect({ onConsole: settled.onConsole, scope: settled.scope }).toEqual({
        onConsole: true,
        scope: courseKey,
      });
    });

    /**
     * A Course Auditor may view the team too (openedx-authz
     * `applets/course_authoring/schema/role_extensions.yaml`), so the page
     * hands them to the console as well.
     */
    test('a Course Auditor opening the Course Team page is taken to the course in the console', async ({
      page,
      config,
      adminConsole,
      authzTarget,
      studioAuthorSession,
      studioColleague,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await studioColleague();
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [auditor.identity.username],
        ['course_auditor'],
      );
      expect(await canI(auditor.request, config, 'courses.view_course_team', courseKey)).toBe(true);

      const settled = await openCourseTeam(auditor.page, config, adminConsole.origin, courseKey);
      expect({ onConsole: settled.onConsole, scope: settled.scope }).toEqual({
        onConsole: true,
        scope: courseKey,
      });
    });

    /**
     * A user with no course role may not view the team, so the page stays
     * where it is and shows its permission-denied alert. The outsider of the
     * RBAC cast is granted nothing, anywhere.
     */
    test('a user with no course role opening the Course Team page is refused', async ({
      config,
      adminConsole,
      authzTarget,
      studioAuthorSession,
      rbacCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const outsider = await rbacCast('outsider');
      expect(await canI(outsider.request, config, 'courses.view_course_team', courseKey)).toBe(
        false,
      );

      const settled = await openCourseTeam(outsider.page, config, adminConsole.origin, courseKey);
      expect(settled.onConsole).toBe(false);
      await expect(settled.courseTeam.permissionDenied).toBeVisible();
    });
  },
);
