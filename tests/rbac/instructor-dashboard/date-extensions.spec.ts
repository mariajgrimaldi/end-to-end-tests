import type { APIRequestContext } from '@playwright/test';

import { expect, test, type AdminLmsRunner, type RoundTripLearner } from '../../../src/fixtures';
import { INSTRUCTOR_TAB_IDS, TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import { listUnitExtensions } from '../../../src/api';
import { InstructorDateExtensionsPage } from '../../../src/pages/lms/instructor/date-extensions.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import {
  DATE_EXTENSION_STEP_ACTION,
  DATE_EXTENSION_STEPS,
  addCaseContent,
  dateExtensionProbes,
  expectedOutcomes,
  readDateExtensions,
  type CaseLearner,
} from './case-setup';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { rowName, rowsFor, type MatrixRow } from './role-matrix';

/**
 * The Date Extensions tab for every role, with `authz.enable_course_authoring`
 * off and on (FR-6 and FR-10 of the openedx-authz#485 e2e spec; action K of the
 * role matrix).
 *
 * Each case builds a course of its own with a graded subsection due in a week,
 * which a learner has answered and which carries an extension the author grants
 * before the actor gets its role. The API cases read the four requests of the
 * tab as the actor (learner search, list, grant, reset), and each must match
 * the row's K cell, with every denial a `403` carrying `permission_denied`. The
 * UI cases run on the AuthZ path for every row that opens the dashboard.
 */

/** The fixtures a case uses to build its course and put the actor in its role. */
interface CaseFixtures {
  readonly page: { readonly request: APIRequestContext };
  readonly config: AppConfig;
  readonly adminLms: AdminLmsRunner;
  readonly authzMigrationMode: MigrationModeProbe | undefined;
  readonly resyncStudioAuthor: () => Promise<void>;
  readonly roundTripLearner: RoundTripLearner;
  readonly newLearner: () => Promise<CaseLearner>;
}

/** What a case acts on once the actor holds its role. */
interface ExtensionCase {
  readonly courseKey: string;
  readonly subsectionKey: string;
  readonly learner: CaseLearner;
  readonly actor: RoundTripLearner;
}

/** The target's migration mode, `manual` without an admin account (every case skips then). */
function modeOf(probe: MigrationModeProbe | undefined): MigrationMode {
  return probe?.mode ?? 'manual';
}

/**
 * Builds the case's course in an organization of its own when the row's role
 * reaches a whole organization, adds the graded subsection the learner answered,
 * grants the learner an extension as the author while the flag is still off,
 * puts the actor in the row's role, runs `body`, and tears the role down.
 */
async function withExtensionCase(
  row: MatrixRow,
  slot: string,
  fixtures: CaseFixtures,
  body: (testCase: ExtensionCase) => Promise<void>,
): Promise<void> {
  const { page, config, adminLms, roundTripLearner: actor } = fixtures;
  const org = needsOwnOrg(row) ? newOrgName(getRunId(), slot) : undefined;
  await fixtures.resyncStudioAuthor();
  const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
  const learner = await fixtures.newLearner();
  const content = await addCaseContent(page.request, config, courseKey, slot, {
    learner,
    gradedProblem: true,
  });
  const subsectionKey = content.graded!.subsectionKey;
  const seeded = await dateExtensionProbes(
    page.request,
    config,
    courseKey,
    learner,
    subsectionKey,
  ).grant();
  expect(seeded.status(), await seeded.text()).toBe(200);

  const ctx = {
    config,
    author: page.request,
    adminLms,
    courseKey,
    org: org ?? config.org ?? courseKey.slice('course-v1:'.length).split('+')[0]!,
    mode: modeOf(fixtures.authzMigrationMode),
    actor,
  };
  const setup = await setUpRow(row, ctx);
  try {
    await body({ courseKey, subsectionKey, learner, actor });
  } finally {
    await tearDownRow(ctx, setup);
  }
}

/** The migration capability a row needs, as a tag list the capability gate reads. */
function modeTags(row: MatrixRow): string[] {
  return row.mode === undefined ? [] : [row.mode];
}

/** What {@link readDateExtensions} reads for a row whose Q, R and K cells hold. */
function expectedSteps(row: MatrixRow) {
  return Object.fromEntries(
    DATE_EXTENSION_STEPS.map((step) => {
      const action = DATE_EXTENSION_STEP_ACTION[step];
      return [step, expectedOutcomes(row, [action])[action]];
    }),
  );
}

/** Whether the row is offered the Date Extensions tab. */
const seesTab = (row: MatrixRow): boolean =>
  (row.tabs ?? []).includes(INSTRUCTOR_TAB_IDS.dateExtensions);

/** The learner's extensions as the list API returns them: subsection and due date to the minute. */
async function listedExtensions(
  request: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  username: string,
) {
  const listed = await listUnitExtensions(request, config, courseKey, {
    emailOrUsername: username,
  });
  return listed.results.map((extension) => ({
    unit: extension.unit_location,
    due: extension.extended_due_date.slice(0, 16),
  }));
}

for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard date extensions, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} searches, lists, grants and resets as action K`,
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
              newLearner,
            },
            testInfo,
          ) => {
            const fixtures = {
              page,
              config,
              adminLms,
              authzMigrationMode,
              resyncStudioAuthor,
              roundTripLearner,
              newLearner,
            };
            void studioAuthorSession;
            const slot = `X${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            await withExtensionCase(row, slot, fixtures, async (testCase) => {
              const probes = dateExtensionProbes(
                testCase.actor.request,
                fixtures.config,
                testCase.courseKey,
                testCase.learner,
                testCase.subsectionKey,
              );
              await expect
                .poll(() => readDateExtensions(probes), { timeout: TIMEOUTS.rbacMigration })
                .toEqual(expectedSteps(row));
            });
          },
        );
      });
    },
  );
}

/**
 * The Date Extensions controls with the flag on (T-36, T-37), for every AuthZ
 * row that opens the dashboard. A row offered the tab sees the add button and
 * the reset button of the seeded extension exactly when K is allowed, and the
 * view-only alert exactly when K is denied. A row allowed K then resets the
 * seeded extension and grants a new one through the UI, and the list API
 * confirms each. A row that opens the dashboard without the tab gets Access
 * Denied on the tab's URL and no add button.
 */
test.describe(
  'Instructor dashboard date extensions controls, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    const opensDashboard = rowsFor('authz').filter((row) => row.tabs !== undefined);

    opensDashboard.filter(seesTab).forEach((row: MatrixRow, index) => {
      test(
        `${rowName(row)} sees the controls action K allows`,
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
            newLearner,
          },
          testInfo,
        ) => {
          const fixtures = {
            page,
            config,
            adminLms,
            authzMigrationMode,
            resyncStudioAuthor,
            roundTripLearner,
            newLearner,
          };
          void studioAuthorSession;
          const slot = `XU${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
          await withExtensionCase(row, slot, fixtures, async ({ courseKey, learner, actor }) => {
            const tab = new InstructorDateExtensionsPage(actor.page, fixtures.config);
            const username = learner.identity.username;
            const manages = row.actions.K;

            await tab.gotoTab(courseKey);
            await expect(tab.rowFor(username)).toHaveCount(1);
            await expect
              .poll(async () => ({
                accessDenied: await tab.accessDeniedAlert.count(),
                viewOnly: await tab.viewOnlyAlert.count(),
                add: await tab.addButton.count(),
                reset: await tab.resetButtonFor(username).count(),
              }))
              .toEqual({
                accessDenied: 0,
                viewOnly: manages ? 0 : 1,
                add: manages ? 1 : 0,
                reset: manages ? 1 : 0,
              });
          });
        },
      );
    });

    opensDashboard
      .filter((row) => seesTab(row) && row.actions.K)
      .forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} resets and grants an extension from the tab`,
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
              newLearner,
            },
            testInfo,
          ) => {
            const fixtures = {
              page,
              config,
              adminLms,
              authzMigrationMode,
              resyncStudioAuthor,
              roundTripLearner,
              newLearner,
            };
            void studioAuthorSession;
            const slot = `XG${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            await withExtensionCase(
              row,
              slot,
              fixtures,
              async ({ courseKey, subsectionKey, learner, actor }) => {
                const tab = new InstructorDateExtensionsPage(actor.page, config);
                const username = learner.identity.username;
                await tab.gotoTab(courseKey);

                const reset = await tab.resetExtension(username);
                expect(reset.status()).toBe(200);
                await expect
                  .poll(() => listedExtensions(actor.request, config, courseKey, username))
                  .toEqual([]);

                const extended = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
                extended.setUTCSeconds(0, 0);
                const added = await tab.addExtension({
                  emailOrUsername: username,
                  subsectionUsageKey: subsectionKey,
                  due: extended,
                  reason: `E2E ${slot}`,
                });
                expect(added.status()).toBe(200);
                expect(await listedExtensions(actor.request, config, courseKey, username)).toEqual([
                  { unit: subsectionKey, due: extended.toISOString().slice(0, 16) },
                ]);
              },
            );
          },
        );
      });

    opensDashboard
      .filter((row) => !seesTab(row))
      .forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} is refused the tab by URL`,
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
              newLearner,
            },
            testInfo,
          ) => {
            const fixtures = {
              page,
              config,
              adminLms,
              authzMigrationMode,
              resyncStudioAuthor,
              roundTripLearner,
              newLearner,
            };
            void studioAuthorSession;
            const slot = `XD${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            await withExtensionCase(row, slot, fixtures, async ({ courseKey, actor }) => {
              const tab = new InstructorDateExtensionsPage(actor.page, fixtures.config);
              await tab.goto(courseKey, INSTRUCTOR_TAB_IDS.dateExtensions);
              await expect(tab.accessDeniedAlert).toHaveCount(1);
              await expect(tab.addButton).toHaveCount(0);
            });
          },
        );
      });
  },
);
