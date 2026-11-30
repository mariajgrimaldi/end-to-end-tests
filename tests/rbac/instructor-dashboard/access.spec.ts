import type { APIRequestContext, Page } from '@playwright/test';

import { expect, test, type AdminLmsRunner, type RoundTripLearner } from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import { ApiError, fetchInstructorCourse } from '../../../src/api';
import { InstructorDashboardPage } from '../../../src/pages/lms/instructor/dashboard.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import {
  AUTHZ_TABS,
  behavesAsLegacy,
  rowName,
  rowsFor,
  type ActionId,
  type AuthzTab,
  type MatrixRow,
} from './role-matrix';

/**
 * Who opens the instructor dashboard, and which of the six AuthZ tabs each
 * role is offered, with `authz.enable_course_authoring` off and on (FR-1 of
 * the openedx-authz#485 e2e spec; action A of the role matrix).
 *
 * Each row gets one test for opening the dashboard (A) and, when it may open
 * it, one test per AuthZ tab, so a tab that moves does not hide the result of
 * the others. Each case puts one actor in one role on a course of its own, so
 * the course override, the role and the migration it may trigger touch nothing
 * else. Tabs outside the six (Data Downloads, Certificates, Open Responses, Bulk
 * Email, Special Exams) keep their legacy rules on both paths and are only
 * covered by the A test's check that the nav renders exactly the model's tabs.
 */

/** The fixtures every case needs to build its course and put its actor in the row's role. */
interface CaseFixtures {
  readonly page: Page;
  readonly config: AppConfig;
  readonly adminLms: AdminLmsRunner;
  readonly authzMigrationMode: MigrationModeProbe | undefined;
  readonly resyncStudioAuthor: () => Promise<void>;
  readonly roundTripLearner: RoundTripLearner;
}

/**
 * Creates the case's own course, puts the actor in the row's role on it, runs
 * `check` and always removes the role again, so every test of this file shares
 * one setup and each test stays independent of the others.
 */
async function inRowCourse(
  fixtures: CaseFixtures,
  row: MatrixRow,
  slot: string,
  check: (actor: RoundTripLearner, courseKey: string) => Promise<void>,
): Promise<void> {
  const { page, config, adminLms, authzMigrationMode, resyncStudioAuthor } = fixtures;
  const org = orgFor(row, slot);
  await resyncStudioAuthor();
  const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
  const actor = fixtures.roundTripLearner;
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
    await check(actor, courseKey);
  } finally {
    await tearDownRow(ctx, setup);
  }
}

/**
 * Whether the actor opens the dashboard (A): the model's status and, when it
 * opens, the nav links that are not model tabs and the model tabs the nav does
 * not render. The nav must render exactly the model's tabs, which is part of
 * opening the dashboard and covers the tabs outside the six as well.
 */
async function readDashboard(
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
  const tabUrls = course.tabs.map((tab) => tab.url).sort();
  await dashboard.goto(courseKey);
  const navHrefs = [...(await dashboard.navTabHrefs())].sort();
  return {
    status: 200,
    navLinksNotTabs: navHrefs.filter((href) => !tabUrls.includes(href)),
    tabsNotInNav: tabUrls.filter((url) => !navHrefs.includes(url)),
  };
}

/**
 * Whether the actor is offered `tab`: whether the model lists it among its
 * `tabs[]` and whether the nav renders its link. `navTabHrefs` waits for the nav
 * to render its links, so a missing link is read only once the nav is complete.
 */
async function readTab(
  request: APIRequestContext,
  dashboard: InstructorDashboardPage,
  config: AppConfig,
  courseKey: string,
  tab: AuthzTab,
) {
  let course;
  try {
    course = await fetchInstructorCourse(request, config, courseKey);
  } catch (error) {
    if (error instanceof ApiError) return { status: error.status };
    throw error;
  }
  await dashboard.goto(courseKey);
  await dashboard.navTabHrefs();
  return {
    status: 200,
    offered: course.tabs.some((offered) => offered.tab_id === tab),
    inNav: (await dashboard.tabLink(courseKey, tab).count()) > 0,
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

/**
 * A short, unique code for each tab, used in a case's slot instead of the full
 * tab id: the slot ends up in an organization short name, which is capped at 30
 * characters, and a full tab id would push the worker and retry suffix past it.
 */
const TAB_SLOT_CODE: Readonly<Record<AuthzTab, string>> = {
  course_info: 'CI',
  enrollments: 'EN',
  course_team: 'CT',
  grading: 'GR',
  date_extensions: 'DE',
  cohorts: 'CO',
};

/**
 * The end of a case's title: on the AuthZ path, a row whose result is its
 * role's result on `master` says so, so the report does not read it as an AuthZ
 * decision. Every AuthZ tab is migrated, like A, so the tab tests pass A.
 */
function legacySuffix(row: MatrixRow, action: ActionId): string {
  return row.path === 'authz' && behavesAsLegacy(row, action)
    ? ' [not migrated, behaves as on master]'
    : '';
}

/** What {@link readDashboard} reads for a row whose expectation holds. */
function expectedDashboard(tabs: readonly AuthzTab[] | undefined) {
  return tabs === undefined
    ? { status: 403 }
    : { status: 200, navLinksNotTabs: [], tabsNotInNav: [] };
}

/** What {@link readTab} reads for a row that opens the dashboard and whose expectation holds. */
function expectedTab(tabs: readonly AuthzTab[], tab: AuthzTab) {
  const offered = tabs.includes(tab);
  return { status: 200, offered, inNav: offered };
}

for (const path of ['legacy', 'authz'] as const) {
  /**
   * One test per row for opening the dashboard, and one per row and AuthZ tab
   * for whether the tab is offered, so each result passes or fails on its own.
   * A row that cannot open the dashboard gets no tab tests, since the model
   * offers it no tabs to compare.
   */
  test.describe(
    `Instructor dashboard access, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} opens the dashboard (A)${legacySuffix(row, 'A')}`,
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
            const slot = `D${path[0]}${index}AW${testInfo.parallelIndex}R${testInfo.retry}`;
            const fixtures = {
              page,
              config,
              adminLms,
              authzMigrationMode,
              resyncStudioAuthor,
              roundTripLearner,
            };
            await inRowCourse(fixtures, row, slot, async (actor, courseKey) => {
              const dashboard = new InstructorDashboardPage(actor.page, config);
              await expect
                .poll(() => readDashboard(actor.request, dashboard, config, courseKey), {
                  timeout: TIMEOUTS.rbacMigration,
                })
                .toEqual(expectedDashboard(row.tabs));
            });
          },
        );

        const tabs = row.tabs;
        if (tabs === undefined) return;
        for (const tab of AUTHZ_TABS) {
          test(
            `${rowName(row)} is offered the ${tab} tab (${tab})${legacySuffix(row, 'A')}`,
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
              const slot = `D${path[0]}${index}${TAB_SLOT_CODE[tab]}W${testInfo.parallelIndex}R${testInfo.retry}`;
              const fixtures = {
                page,
                config,
                adminLms,
                authzMigrationMode,
                resyncStudioAuthor,
                roundTripLearner,
              };
              await inRowCourse(fixtures, row, slot, async (actor, courseKey) => {
                const dashboard = new InstructorDashboardPage(actor.page, config);
                await expect
                  .poll(() => readTab(actor.request, dashboard, config, courseKey, tab), {
                    timeout: TIMEOUTS.rbacMigration,
                  })
                  .toEqual(expectedTab(tabs, tab));
              });
            },
          );
        }
      });
    },
  );
}

/**
 * Opening a tab the row is not offered by its URL (T-3): with the flag on, the
 * dashboard shows the tab's Access Denied alert in place of its content and no
 * data rows, and the nav still does not offer the tab. Every AuthZ-path row
 * that opens the dashboard gets one test per tab it lacks, which covers the
 * roles that read some of a tab's data through the API without being offered
 * the tab (Course Limited Staff and Date Extensions, Course Data Researcher and
 * Course Info). The MFE gates a tab only where AuthZ is enabled for the course,
 * so the legacy path is covered by the API refusals instead.
 */
test.describe('Instructor dashboard hidden tabs', { tag: [...DASHBOARD_AUTHZ_TAGS] }, () => {
  test.describe.configure({ timeout: TIMEOUTS.contentTest });

  const hiddenTabs = rowsFor('authz').flatMap((row, index) =>
    row.tabs === undefined
      ? []
      : AUTHZ_TABS.filter((tab) => !(row.tabs ?? []).includes(tab)).map((tab) => ({
          row,
          index,
          tab,
        })),
  );

  for (const { row, index, tab } of hiddenTabs) {
    test(
      `${rowName(row)} sees Access Denied and no data on the hidden ${tab} tab by URL (${tab})${legacySuffix(row, 'A')}`,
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
        const slot = `DH${index}${TAB_SLOT_CODE[tab]}W${testInfo.parallelIndex}R${testInfo.retry}`;
        const fixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          roundTripLearner,
        };
        await inRowCourse(fixtures, row, slot, async (actor, courseKey) => {
          const dashboard = new InstructorDashboardPage(actor.page, config);
          await dashboard.goto(courseKey, tab);
          await dashboard.accessDeniedAlert.first().waitFor();
          expect({
            accessDenied: await dashboard.accessDeniedAlert.count(),
            dataRows: await dashboard.rows().count(),
            inNav: await dashboard.tabLink(courseKey, tab).count(),
          }).toEqual({ accessDenied: 1, dataRows: 0, inNav: 0 });
        });
      },
    );
  }
});
