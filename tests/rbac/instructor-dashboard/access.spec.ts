import type { APIRequestContext } from '@playwright/test';

import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import { ApiError, fetchInstructorCourse } from '../../../src/api';
import { InstructorDashboardPage } from '../../../src/pages/lms/instructor/dashboard.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { AUTHZ_TABS, rowName, rowsFor, type AuthzTab, type MatrixRow } from './role-matrix';

/**
 * Who opens the instructor dashboard, and which of the six AuthZ tabs each
 * role is offered, with `authz.enable_course_authoring` off and on (FR-1 of
 * the openedx-authz#485 e2e spec; action A of the role matrix).
 *
 * Each case puts one actor in one role on a course of its own, so the course
 * override, the role and the migration it may trigger touch nothing else. The
 * actor's readings are taken together in one poll: the dashboard model's status,
 * the AuthZ tabs among its `tabs[]`, and the tab links the dashboard nav
 * renders, which must be exactly the model's tabs. Tabs outside the six (Data
 * Downloads, Certificates, Open Responses, Bulk Email, Special Exams) keep
 * their legacy rules on both paths and are not compared here.
 */

/** One actor's view of the dashboard: the model's status and AuthZ tabs, and the nav's links. */
async function readAccess(
  request: APIRequestContext,
  dashboard: InstructorDashboardPage,
  config: AppConfig,
  courseKey: string,
) {
  let course;
  try {
    course = await fetchInstructorCourse(request, config, courseKey);
  } catch (error) {
    if (error instanceof ApiError) return { status: error.status };
    throw error;
  }
  const offered = new Set(course.tabs.map((tab) => tab.tab_id));
  const tabUrls = course.tabs.map((tab) => tab.url).sort();
  await dashboard.goto(courseKey);
  const navHrefs = [...(await dashboard.navTabHrefs())].sort();
  return {
    status: 200,
    tabs: AUTHZ_TABS.filter((tab) => offered.has(tab)),
    navLinksNotTabs: navHrefs.filter((href) => !tabUrls.includes(href)),
    tabsNotInNav: tabUrls.filter((url) => !navHrefs.includes(url)),
  };
}

/** The organization of the row's course: one of its own when its role reaches a whole organization. */
function orgFor(row: MatrixRow, slot: string): string | undefined {
  return needsOwnOrg(row) ? newOrgName(getRunId(), slot) : undefined;
}

/** The migration capability a row needs, as a tag list the capability gate reads. */
function modeTags(row: MatrixRow): string[] {
  return row.mode === undefined ? [] : [row.mode];
}

/**
 * The target's migration mode. Without an admin account there is none, and
 * every case skips at its first admin step before the mode matters.
 */
function modeOf(probe: MigrationModeProbe | undefined): MigrationMode {
  return probe?.mode ?? 'manual';
}

/** What {@link readAccess} reads for a row whose expectation holds. */
function expectedAccess(tabs: readonly AuthzTab[] | undefined) {
  return tabs === undefined
    ? { status: 403 }
    : { status: 200, tabs: [...tabs], navLinksNotTabs: [], tabsNotInNav: [] };
}

for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard access, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} ${row.tabs === undefined ? 'is refused the dashboard' : 'sees its tabs'}`,
          { tag: ['@regression', ...modeTags(row)] },
          async (
            {
              page,
              config,
              adminLms,
              authzMigrationMode,
              studioAuthorSession,
              resyncStudioAuthor,
              roundTripLearner,
            },
            testInfo,
          ) => {
            void studioAuthorSession;
            const slot = `D${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            const org = orgFor(row, slot);
            await resyncStudioAuthor();
            const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
            const actor = roundTripLearner;
            const ctx = {
              config,
              author: page.request,
              adminLms,
              courseKey,
              org: org ?? config.org ?? courseKey.slice('course-v1:'.length).split('+')[0]!,
              mode: modeOf(authzMigrationMode),
              actor,
            };
            const setup = await setUpRow(row, ctx);
            try {
              const dashboard = new InstructorDashboardPage(actor.page, config);
              await expect
                .poll(() => readAccess(actor.request, dashboard, config, courseKey), {
                  timeout: TIMEOUTS.rbacMigration,
                })
                .toEqual(expectedAccess(row.tabs));
            } finally {
              await tearDownRow(ctx, setup);
            }
          },
        );
      });
    },
  );
}

/**
 * Opening a hidden tab by its URL (T-3): with the flag on, the dashboard shows
 * the tab's Access Denied alert in place of its content and no data rows, and
 * the nav still does not offer the tab. Course Editor covers the four AuthZ tabs
 * it lacks, which are the four with tab-level data (Course Info, Enrollments,
 * Date Extensions and Cohorts). The MFE gates a tab only where AuthZ is enabled
 * for the course, so the legacy path is covered by the API refusals instead.
 */
test.describe('Instructor dashboard hidden tabs', { tag: [...DASHBOARD_AUTHZ_TAGS] }, () => {
  test.describe.configure({ timeout: TIMEOUTS.contentTest });

  const row = rowsFor('authz').find((candidate) => candidate.role === 'courseEditor')!;
  const hidden = AUTHZ_TABS.filter((tab) => !(row.tabs ?? []).includes(tab));

  test(
    'opening a hidden tab by URL shows Access Denied and no data',
    { tag: ['@regression', '@mfe-instructor-dashboard'] },
    async (
      {
        page,
        config,
        adminLms,
        authzMigrationMode,
        studioAuthorSession,
        resyncStudioAuthor,
        roundTripLearner,
      },
      testInfo,
    ) => {
      void studioAuthorSession;
      const slot = `DH${testInfo.parallelIndex}R${testInfo.retry}`;
      await resyncStudioAuthor();
      const courseKey = await migrationCourse(page.request, config, getRunId(), slot);
      const ctx = {
        config,
        author: page.request,
        adminLms,
        courseKey,
        org: config.org ?? courseKey.slice('course-v1:'.length).split('+')[0]!,
        mode: modeOf(authzMigrationMode),
        actor: roundTripLearner,
      };
      const setup = await setUpRow(row, ctx);
      try {
        const dashboard = new InstructorDashboardPage(roundTripLearner.page, config);
        const readings: Record<string, unknown> = {};
        for (const tab of hidden) {
          await dashboard.goto(courseKey, tab);
          await dashboard.accessDeniedAlert.first().waitFor();
          readings[tab] = {
            accessDenied: await dashboard.accessDeniedAlert.count(),
            dataRows: await dashboard.rows().count(),
            inNav: await dashboard.tabLink(courseKey, tab).count(),
          };
        }
        expect(readings).toEqual(
          Object.fromEntries(
            hidden.map((tab) => [tab, { accessDenied: 1, dataRows: 0, inNav: 0 }]),
          ),
        );
      } finally {
        await tearDownRow(ctx, setup);
      }
    },
  );
});
