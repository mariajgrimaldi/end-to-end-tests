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
import { newOrgName } from '../transition/helpers';
import {
  addLearnerContent,
  expectedOutcomes,
  readActions,
  sharedCaseCourse,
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
import { behavesAsLegacy, rowName, rowsFor, type ActionId, type MatrixRow } from './role-matrix';

/**
 * Cohort management and the other consumers of the cohort endpoints, for every
 * role of the matrix with `authz.enable_course_authoring` off and on (FR-7,
 * FR-12 and NFR-3 of the openedx-authz#485 e2e spec; actions L, O and P of the
 * role matrix).
 *
 * Each case puts one actor in one role on a course its row shares with the
 * row's other capability tests in the worker, with cohorts on. The case adds a
 * cohort and an enrolled learner of its own, all written by the worker author
 * before the role and the flag are set up. Each test checks one of the three
 * actions: the actor runs that action's requests, and each request is read
 * through `readActions`:
 *
 * - L, through the v1 cohorts API the Cohorts tab calls: list the cohorts,
 *   create one, remove the learner from the cohort and add them back.
 * - O, the LMS cohort settings view Studio calls
 *   (`/courses/<key>/cohorts/settings`): GET to view and PATCH to manage. It
 *   answers `404` to a user without access, on both paths. The PATCH sets
 *   `is_cohorted` to true, which the shared course already has, so it leaves
 *   the course as the row's other tests read it.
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
 * Gets the row's shared course with cohorts on, then adds this case's manual
 * cohort and its learner enrolled and placed in it, all as the worker author,
 * so that on an automatic target the migration finds them when the flag is
 * turned on. The cohort name carries `action`, since the row's other tests add
 * their own cohort to the same course and cohort names must be unique in it.
 */
async function prepareCase(
  row: MatrixRow,
  slot: string,
  action: ActionId,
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
  const { courseKey, content } = await sharedCaseCourse(author, config, slot, org, {
    cohorts: true,
  });
  await addLearnerContent(learner, config, courseKey, content);
  const cohort = await createCohortV1(author, config, courseKey, {
    name: `E2E cohort ${slot}${action}`,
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

/** The actions this spec checks, one capability test each, so one action's failure does not hide another's result. */
const COHORT_ACTIONS = ['L', 'O', 'P'] as const satisfies readonly ActionId[];

type CohortAction = (typeof COHORT_ACTIONS)[number];

/** What each action lets the actor do, as the API test titles name it. */
const API_CAPABILITY: Readonly<Record<CohortAction, string>> = {
  L: 'lists, creates and fills cohorts',
  O: 'views and changes the Studio cohort settings',
  P: 'uploads a cohort CSV',
};

/**
 * A capability test's title. On the AuthZ path, a cell that keeps its role's
 * `master` result is marked, so a reader knows AuthZ does not decide it.
 */
function capabilityTitle(row: MatrixRow, capability: string, action: ActionId): string {
  const title = `${rowName(row)} ${capability} (${action})`;
  return row.path === 'authz' && behavesAsLegacy(row, action)
    ? `${title} [not migrated, behaves as on master]`
    : title;
}

/**
 * One test per row and per action of L, O and P, so each action gets its own
 * pass or fail. Each test sends only the requests of its action.
 */
for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard cohorts, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS, '@cohorts'] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        for (const action of COHORT_ACTIONS) {
          test(
            `${capabilityTitle(row, API_CAPABILITY[action], action)}`,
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
              const { ctx, cohort, learner } = await prepareCase(row, slot, action, {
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
                ).filter((request) => request.action === action);
                expect(await readCohortRequests(requests)).toEqual(
                  expectedCohortRequests(row, requests),
                );
              } finally {
                await tearDownRow(ctx, setup);
              }
            },
          );
        }
      });
    },
  );
}

/**
 * What the Cohorts tab renders for one actor, with cohorts on and the case's
 * cohort selected: the Access Denied alert, the view-only alert, the controls
 * of action L and the CSV upload of action P.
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

type CohortsTabReading = Awaited<ReturnType<typeof readCohortsTab>>;

/**
 * What {@link readCohortsTab} reads for a row whose cell holds. The matrix has
 * one column for viewing and managing cohorts, so a row that may view them may
 * also manage them, and no row sees the view-only alert on this tab.
 */
function expectedCohortsTab(row: MatrixRow): CohortsTabReading {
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
 * The tab's controls each UI capability test reads. L decides whether the tab
 * opens at all, so its test also owns the Access Denied and view-only alerts.
 */
const UI_CONTROLS: Readonly<Record<'L' | 'P', readonly (keyof CohortsTabReading)[]>> = {
  L: [
    'accessDenied',
    'viewOnlyAlert',
    'cohortPicker',
    'cohortSettings',
    'addCohort',
    'disableCohorts',
    'manageLearners',
  ],
  P: ['csvUpload'],
};

/** What each UI capability test checks, as its title names it. */
const UI_CAPABILITY: Readonly<Record<'L' | 'P', string>> = {
  L: 'sees the cohort controls its cell allows',
  P: 'sees the cohort CSV upload its cell allows',
};

/** Keeps only the `controls` of a tab reading, so a capability test compares its own controls. */
function pickControls(
  reading: CohortsTabReading,
  controls: readonly (keyof CohortsTabReading)[],
): Partial<CohortsTabReading> {
  return Object.fromEntries(controls.map((control) => [control, reading[control]]));
}

/**
 * The Cohorts tab's controls with the flag on (T-36, T-37), for every row that
 * opens the dashboard, one test for the controls of L and one for the CSV
 * upload of P. A row without action L gets the tab's Access Denied alert and
 * none of its controls. The MFE gates the controls only where AuthZ is enabled
 * for the course, so the legacy path has no UI case here.
 *
 * The CSV upload sits in the cohort card that only L opens, and its expected
 * count still comes from L, as {@link expectedCohortsTab} has it.
 */
test.describe(
  'Instructor dashboard cohorts tab, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS, '@cohorts'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    const opensDashboard = rowsFor('authz').filter((row) => row.tabs !== undefined);
    opensDashboard.forEach((row: MatrixRow, index) => {
      for (const action of ['L', 'P'] as const) {
        test(
          `${capabilityTitle(row, UI_CAPABILITY[action], action)}`,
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
            const { ctx, cohort } = await prepareCase(row, slot, action, {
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
              const controls = UI_CONTROLS[action];
              await expect
                .poll(
                  async () =>
                    pickControls(await readCohortsTab(cohortsTab, ctx.courseKey, cohort), controls),
                  { timeout: TIMEOUTS.rbacMigration },
                )
                .toEqual(pickControls(expectedCohortsTab(row), controls));
            } finally {
              await tearDownRow(ctx, setup);
            }
          },
        );
      }
    });
  },
);
