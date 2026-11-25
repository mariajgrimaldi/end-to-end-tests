import type { APIRequestContext, APIResponse } from '@playwright/test';

import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import {
  CSRF_HEADER,
  addToCohortV1,
  cohortApiUrls,
  createCohortV1,
  fetchCsrfToken,
  type Cohort,
} from '../../../src/api';
import { InstructorCohortsPage } from '../../../src/pages/lms/instructor/cohorts.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import {
  addCaseContent,
  expectedOutcomes,
  readActions,
  type ActionOutcome,
  type CaseLearner,
} from './case-setup';
import {
  DASHBOARD_AUTHZ_TAGS,
  needsOwnOrg,
  setUpRow,
  tearDownRow,
  type RowSetupContext,
} from './helpers';
import { rowName, rowsFor, type ActionId, type MatrixRow } from './role-matrix';

/**
 * Cohort management and the other consumers of the cohort endpoints, for every
 * role of the matrix with `authz.enable_course_authoring` off and on (FR-7,
 * FR-12 and NFR-3 of the openedx-authz#485 e2e spec; actions L, O and P of the
 * role matrix).
 *
 * Each case puts one actor in one role on a course of its own, with cohorts on,
 * one cohort and one enrolled learner in it, all written by the worker author
 * before the role and the flag are set up. The actor then runs every request
 * of the three actions, and each request is read through `readActions`:
 *
 * - L, through the v1 cohorts API the Cohorts tab calls: list the cohorts,
 *   create one, remove the learner from the cohort and add them back.
 * - O, the LMS cohort settings view Studio calls
 *   (`/courses/<key>/cohorts/settings`): GET to view and PATCH to manage. It
 *   answers `404` to a user without access, on both paths.
 * - P, the cohort CSV upload (`CohortCSV`).
 *
 * The Cohorts tab has no control that removes a learner, so the removal uses
 * the v1 endpoint the tab's API module sits on (`DELETE …/users/<username>`).
 *
 * With the flag on, a second set of cases opens the Cohorts tab as the actor
 * and reads which of its controls render (T-36, T-37).
 */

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

/** What the worker author put in the case's course before the row was set up. */
interface CohortCase {
  readonly ctx: RowSetupContext;
  readonly cohort: Cohort;
  readonly learner: CaseLearner;
}

/**
 * Creates the case's course with cohorts on, one manual cohort and the learner
 * enrolled and placed in it, all as the worker author, so that on an automatic
 * target the migration finds them when the flag is turned on.
 */
async function prepareCase(
  row: MatrixRow,
  slot: string,
  fixtures: {
    readonly author: APIRequestContext;
    readonly config: AppConfig;
    readonly adminLms: RowSetupContext['adminLms'];
    readonly mode: MigrationMode;
    readonly actor: RowSetupContext['actor'];
    readonly learner: CaseLearner;
  },
): Promise<CohortCase> {
  const { author, config, learner } = fixtures;
  const org = orgFor(row, slot);
  const courseKey = await migrationCourse(author, config, getRunId(), slot, org);
  await addCaseContent(author, config, courseKey, `E2E cohorts ${slot}`, {
    cohorts: true,
    learner,
  });
  const cohort = await createCohortV1(author, config, courseKey, {
    name: `E2E cohort ${slot}`,
    assignmentType: 'manual',
  });
  await addToCohortV1(author, config, courseKey, cohort.id, [learner.identity.username]);
  return {
    cohort,
    learner,
    ctx: {
      config,
      author,
      adminLms: fixtures.adminLms,
      courseKey,
      org: org ?? config.org ?? courseKey.slice('course-v1:'.length).split('+')[0]!,
      mode: fixtures.mode,
      actor: fixtures.actor,
    },
  };
}

/** One request of an action, as the actor sends it. */
interface CohortRequest {
  readonly name: string;
  readonly action: ActionId;
  readonly send: () => Promise<APIResponse>;
}

/**
 * Every request of actions L, O and P, in the order they run. The learner
 * starts in the case's cohort, so the removal and the addition each succeed
 * whether or not the other one ran.
 */
function cohortRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  cohort: Cohort,
  learner: CaseLearner,
  slot: string,
  csrfToken: string,
): readonly CohortRequest[] {
  const urls = cohortApiUrls(config, courseKey);
  const json = { Accept: 'application/json' };
  const write = { ...json, [CSRF_HEADER]: csrfToken, Referer: config.baseUrls.lms };
  const username = learner.identity.username;
  const csv = `username,cohort\n${username},${cohort.name}\n`;
  return [
    { name: 'list cohorts', action: 'L', send: () => actor.get(urls.list, { headers: json }) },
    {
      name: 'create a cohort',
      action: 'L',
      send: () =>
        actor.post(urls.create, {
          headers: write,
          data: { name: `E2E actor cohort ${slot}`, assignment_type: 'manual' },
        }),
    },
    {
      name: 'remove a learner',
      action: 'L',
      send: () => actor.delete(urls.user(cohort.id, username), { headers: write }),
    },
    {
      name: 'add a learner',
      action: 'L',
      send: () =>
        actor.post(urls.users(cohort.id), { headers: write, data: { users: [username] } }),
    },
    // The settings view is session-authenticated (`login_required`): a redirect
    // to sign-in must read as unexpected, never as an allowed sign-in page.
    {
      name: 'view the Studio cohort settings',
      action: 'O',
      send: () => actor.get(urls.studioSettings, { headers: json, maxRedirects: 0 }),
    },
    {
      name: 'change the Studio cohort settings',
      action: 'O',
      send: () =>
        actor.patch(urls.studioSettings, {
          headers: write,
          data: { is_cohorted: true },
          maxRedirects: 0,
        }),
    },
    {
      name: 'upload a cohort CSV',
      action: 'P',
      send: () =>
        actor.post(urls.csvUpload, {
          headers: write,
          multipart: {
            'uploaded-file': {
              name: `cohorts-${slot}.csv`,
              mimeType: 'text/csv',
              buffer: Buffer.from(csv),
            },
          },
        }),
    },
  ];
}

/** Reads each request's outcome through `readActions`, keyed by the request's name. */
async function readCohortRequests(
  requests: readonly CohortRequest[],
): Promise<Record<string, ActionOutcome | undefined>> {
  const readings: Record<string, ActionOutcome | undefined> = {};
  for (const request of requests) {
    readings[request.name] = (await readActions({ [request.action]: request.send }))[
      request.action
    ];
  }
  return readings;
}

/** What {@link readCohortRequests} reads for `row` when every request follows the matrix. */
function expectedCohortRequests(
  row: MatrixRow,
  requests: readonly CohortRequest[],
): Record<string, ActionOutcome | undefined> {
  return Object.fromEntries(
    requests.map((request) => [
      request.name,
      expectedOutcomes(row, [request.action])[request.action],
    ]),
  );
}

for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard cohorts, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS, '@cohorts'] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} cohort actions follow the matrix`,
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
            void studioAuthorSession;
            const slot = `C${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            await resyncStudioAuthor();
            const { ctx, cohort, learner } = await prepareCase(row, slot, {
              author: page.request,
              config,
              adminLms,
              mode: modeOf(authzMigrationMode),
              actor: roundTripLearner,
              learner: await newLearner(),
            });
            const setup = await setUpRow(row, ctx);
            try {
              const actor = roundTripLearner.request;
              const csrfToken = await fetchCsrfToken(actor, config);
              const requests = cohortRequests(
                actor,
                config,
                ctx.courseKey,
                cohort,
                learner,
                slot,
                csrfToken,
              );
              expect(await readCohortRequests(requests)).toEqual(
                expectedCohortRequests(row, requests),
              );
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
 * What the Cohorts tab renders for one actor, with cohorts on and the case's
 * cohort selected: the Access Denied alert, the view-only alert, and the
 * controls of action L.
 */
async function readCohortsTab(
  cohortsTab: InstructorCohortsPage,
  courseKey: string,
  cohort: Cohort,
) {
  const shown = await cohortsTab.openAsViewer(courseKey);
  if (shown === 'cohorts') await cohortsTab.showCohortCard(cohort.id);
  return {
    accessDenied: await cohortsTab.accessDeniedAlert.count(),
    viewOnlyAlert: await cohortsTab.viewOnlyAlert.count(),
    cohortPicker: await cohortsTab.cohortPicker.count(),
    cohortSettings: await cohortsTab.cohortSettingsTab.count(),
    addCohort: await cohortsTab.addCohortButton.count(),
    disableCohorts: await cohortsTab.disableCohortsButton.count(),
    manageLearners: await cohortsTab.manageLearnersTab.count(),
    csvUpload: await cohortsTab.csvUpload.count(),
  };
}

/**
 * What {@link readCohortsTab} reads for a row whose cell holds. The matrix has
 * one column for viewing and managing cohorts, so a row that may view them may
 * also manage them, and no row sees the view-only alert on this tab.
 */
function expectedCohortsTab(row: MatrixRow) {
  const view = row.actions.L;
  const manage = row.actions.L;
  const count = (shown: boolean) => (shown ? 1 : 0);
  return {
    accessDenied: count(!view),
    viewOnlyAlert: count(view && !manage),
    cohortPicker: count(view),
    cohortSettings: count(view),
    addCohort: count(manage),
    disableCohorts: count(manage),
    manageLearners: count(manage),
    csvUpload: count(manage),
  };
}

/**
 * The Cohorts tab's controls with the flag on (T-36, T-37), for every row that
 * opens the dashboard. A row without action L gets the tab's Access Denied
 * alert and none of its controls. The MFE gates the controls only where AuthZ
 * is enabled for the course, so the legacy path has no UI case here.
 */
test.describe(
  'Instructor dashboard cohorts tab, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS, '@cohorts'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    const opensDashboard = rowsFor('authz').filter((row) => row.tabs !== undefined);
    opensDashboard.forEach((row: MatrixRow, index) => {
      test(
        `${rowName(row)} sees the cohort controls its cell allows`,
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
          void studioAuthorSession;
          const slot = `CU${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
          await resyncStudioAuthor();
          const { ctx, cohort } = await prepareCase(row, slot, {
            author: page.request,
            config,
            adminLms,
            mode: modeOf(authzMigrationMode),
            actor: roundTripLearner,
            learner: await newLearner(),
          });
          const setup = await setUpRow(row, ctx);
          try {
            const cohortsTab = new InstructorCohortsPage(roundTripLearner.page, config);
            await expect
              .poll(() => readCohortsTab(cohortsTab, ctx.courseKey, cohort), {
                timeout: TIMEOUTS.rbacMigration,
              })
              .toEqual(expectedCohortsTab(row));
          } finally {
            await tearDownRow(ctx, setup);
          }
        },
      );
    });
  },
);
