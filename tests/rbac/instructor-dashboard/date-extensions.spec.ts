import type { APIRequestContext, APIResponse } from '@playwright/test';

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
  readActions,
  type ActionOutcome,
  type CaseLearner,
  type DateExtensionStep,
} from './case-setup';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { behavesAsLegacy, rowName, rowsFor, type ActionId, type MatrixRow } from './role-matrix';

/**
 * The Date Extensions tab for every role, with `authz.enable_course_authoring`
 * off and on (FR-6 and FR-10 of the openedx-authz#485 e2e spec; action K of the
 * role matrix).
 *
 * Each case builds a course of its own with a graded subsection due in a week,
 * which a learner has answered and which carries an extension the author grants
 * before the actor gets its role. The API cases read the requests of the tab
 * as the actor, one test per role and action, so each action passes or fails
 * on its own: the learner search (R), the extension list (Q), and granting and
 * resetting an extension (K). Each request must match its action's cell, with
 * every denial a `403` carrying `permission_denied`. The UI cases run on the
 * AuthZ path for every row that opens the dashboard.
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

/**
 * The matrix actions the API cases check, each with what the actor does in it.
 * Each gets its own test, so a difference on one action does not hide the
 * result of the others.
 */
const API_CAPABILITIES: readonly { readonly action: ActionId; readonly does: string }[] = [
  { action: 'R', does: 'searches the learner' },
  { action: 'Q', does: "lists the learner's date extensions" },
  { action: 'K', does: 'grants and resets a date extension' },
];

/**
 * The tab's requests that read as `action`, in the order the tab sends them, so
 * the K case grants before it resets.
 */
function stepsOf(action: ActionId): readonly DateExtensionStep[] {
  return DATE_EXTENSION_STEPS.filter((step) => DATE_EXTENSION_STEP_ACTION[step] === action);
}

/**
 * Runs only the given steps' probes, in order, each read as its matrix action,
 * so one capability's test sends only that capability's requests.
 */
async function readSteps(
  probes: Record<DateExtensionStep, () => Promise<APIResponse>>,
  steps: readonly DateExtensionStep[],
): Promise<Partial<Record<DateExtensionStep, ActionOutcome | undefined>>> {
  const readings: Partial<Record<DateExtensionStep, ActionOutcome | undefined>> = {};
  for (const step of steps) {
    const action = DATE_EXTENSION_STEP_ACTION[step];
    readings[step] = (await readActions({ [action]: probes[step] }))[action];
  }
  return readings;
}

/** What {@link readSteps} reads for the given steps of a row whose cells hold. */
function expectedSteps(row: MatrixRow, steps: readonly DateExtensionStep[]) {
  return Object.fromEntries(
    steps.map((step) => {
      const action = DATE_EXTENSION_STEP_ACTION[step];
      return [step, expectedOutcomes(row, [action])[action]];
    }),
  );
}

/**
 * A test title for one role and one action. On the AuthZ path it says when the
 * row keeps its `master` result, so a reader knows AuthZ does not decide it.
 */
function capabilityTitle(row: MatrixRow, action: ActionId, does: string): string {
  const title = `${rowName(row)} ${does} (${action})`;
  return row.path === 'authz' && behavesAsLegacy(row, action)
    ? `${title} [not migrated, behaves as on master]`
    : title;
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

/**
 * One test per row and per action of {@link API_CAPABILITIES}, on each path,
 * so every action of the tab gets its own pass or fail.
 */
for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard date extensions, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        API_CAPABILITIES.forEach(({ action, does }) => {
          test(
            `${capabilityTitle(row, action, does)}`,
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
              const slot = `X${path[0]}${action}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
              const steps = stepsOf(action);
              await withExtensionCase(row, slot, fixtures, async (testCase) => {
                const probes = dateExtensionProbes(
                  testCase.actor.request,
                  fixtures.config,
                  testCase.courseKey,
                  testCase.learner,
                  testCase.subsectionKey,
                );
                await expect
                  .poll(() => readSteps(probes, steps), { timeout: TIMEOUTS.rbacMigration })
                  .toEqual(expectedSteps(row, steps));
              });
            },
          );
        });
      });
    },
  );
}

/**
 * The Date Extensions controls with the flag on (T-36, T-37), for every AuthZ
 * row that opens the dashboard. A row offered the tab sees the add button and
 * the reset button of the seeded extension exactly when K is allowed, and the
 * view-only alert exactly when K is denied, so that test belongs to K. A row
 * allowed K then resets the seeded extension and grants a new one through the
 * UI, and the list API confirms each (K). A row that opens the dashboard
 * without the tab gets Access Denied on the tab's URL and no add button. The
 * tab is offered with the view permission alone, so that test belongs to Q.
 */
test.describe(
  'Instructor dashboard date extensions controls, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    const opensDashboard = rowsFor('authz').filter((row) => row.tabs !== undefined);

    /**
     * The add button, the reset button and the view-only alert all follow K, so
     * this is K's test. The seeded extension's row must be listed first, because
     * the reset button sits in it.
     */
    opensDashboard.filter(seesTab).forEach((row: MatrixRow, index) => {
      test(
        `${capabilityTitle(row, 'K', 'sees the controls that manage extensions')}`,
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
          const slot = `XUK${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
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

    /** Granting and resetting through the UI is K, so only rows allowed K run it. */
    opensDashboard
      .filter((row) => seesTab(row) && row.actions.K)
      .forEach((row: MatrixRow, index) => {
        test(
          `${capabilityTitle(row, 'K', 'resets and grants an extension from the tab')}`,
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
            const slot = `XGK${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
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

    /**
     * The Access Denied alert depends on Q and K together, since either
     * permission offers the tab. Viewing (Q) alone is enough, so this is Q's
     * test; the add button is missing because the tab does not render at all.
     */
    opensDashboard
      .filter((row) => !seesTab(row))
      .forEach((row: MatrixRow, index) => {
        test(
          `${capabilityTitle(row, 'Q', 'is refused the tab by URL')}`,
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
            const slot = `XDQ${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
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
