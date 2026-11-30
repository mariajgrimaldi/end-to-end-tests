import type { APIResponse, Locator } from '@playwright/test';

import { expect, test, type RoundTripLearner } from '../../../src/fixtures';
import { INSTRUCTOR_TAB_IDS, TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import { isEnrolled, listEnrollments, type EnrollmentModifyResult } from '../../../src/api';
import { InstructorCourseInfoPage } from '../../../src/pages/lms/instructor/course-info.page';
import { InstructorEnrollmentsPage } from '../../../src/pages/lms/instructor/enrollments.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import {
  addCaseContent,
  betaTesterModifyProbe,
  enrollmentModifyProbe,
  enrollmentsProbe,
  expectedOutcomes,
  outcomeOf,
  readActions,
  readCourseInfo,
  type CaseLearner,
} from './case-setup';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { rowName, rowsFor, type AuthzTab, type MatrixRow } from './role-matrix';

/**
 * The Course Info and Enrollments tabs (FR-2, FR-3 and FR-10 of the
 * openedx-authz#485 e2e spec; actions B to E of the role matrix), with
 * `authz.enable_course_authoring` off and on. openedx-platform#39402 moves
 * Course Info to `courses.view_course_info`, and #39403 moves the Enrollments
 * endpoints to `courses.view_enrollments`, `courses.enroll_learners`,
 * `courses.unenroll_learners` and, for beta testers, `courses.manage_course_team`.
 *
 * Each case puts one actor in one role on a course of its own, which holds one
 * enrolled learner the actions target. The API cases read every action of a
 * row together and compare the whole row with the matrix, so a failure names
 * each cell that moved. The UI cases run on the AuthZ path only, where the MFE
 * reads the actor's permissions from openedx-authz, and check that each
 * control is rendered exactly when its matrix cell allows the action.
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

/** Whether the learner is listed as a beta tester, read through the actor's own enrollment list. */
async function listedAsBetaTester(
  actor: RoundTripLearner,
  config: AppConfig,
  courseKey: string,
  learner: CaseLearner,
): Promise<boolean | undefined> {
  const page = await listEnrollments(actor.request, config, courseKey, {
    search: learner.identity.username,
  });
  return page.results.find((row) => row.username === learner.identity.username)?.is_beta_tester;
}

/** The learner's enrollment state before and after enrolling them again, from the response's results. */
async function enrollmentChange(
  response: APIResponse,
): Promise<{ before: boolean | undefined; after: boolean | undefined }> {
  const body = (await response.json()) as { results: EnrollmentModifyResult[] };
  const [result] = body.results;
  return { before: result?.before?.enrollment, after: result?.after?.enrollment };
}

/**
 * Runs actions A to E as the actor against the enrolled learner, and reads
 * what each write left behind. In order: the dashboard model (A, B), the
 * enrollment list (C), enrolling the learner who is already enrolled (D, T-9),
 * adding them as a beta tester (E), removing them again, unenrolling them, and
 * enrolling them again. The beta tester status is read back through the
 * actor's enrollment list when the actor may list, and the enrollment through
 * the learner's own session.
 */
async function readEnrollmentActions(
  actor: RoundTripLearner,
  learner: CaseLearner,
  config: AppConfig,
  courseKey: string,
): Promise<Record<string, unknown>> {
  const readings: Record<string, unknown> = {
    ...(await readCourseInfo(actor.request, config, courseKey)),
  };
  let reEnrolled: APIResponse | undefined;
  const enrollAgain = enrollmentModifyProbe(actor.request, config, courseKey, learner, 'enroll');
  Object.assign(
    readings,
    await readActions({
      C: enrollmentsProbe(actor.request, config, courseKey),
      D: async () => (reEnrolled = await enrollAgain()),
      E: betaTesterModifyProbe(actor.request, config, courseKey, learner, 'add'),
    }),
  );
  if (reEnrolled?.ok()) readings.alreadyEnrolled = await enrollmentChange(reEnrolled);

  const canList = readings.C === 'allowed';
  if (canList) {
    readings.betaTesterAfterAdd = await listedAsBetaTester(actor, config, courseKey, learner);
  }
  readings['E remove'] = await outcomeOf(
    'E',
    await betaTesterModifyProbe(actor.request, config, courseKey, learner, 'remove')(),
  );
  if (canList) {
    readings.betaTesterAfterRemove = await listedAsBetaTester(actor, config, courseKey, learner);
  }
  readings['D unenroll'] = await outcomeOf(
    'D',
    await enrollmentModifyProbe(actor.request, config, courseKey, learner, 'unenroll')(),
  );
  readings.enrolledAfterUnenroll = await isEnrolled(learner.request, config, courseKey);
  readings['D enroll'] = await outcomeOf('D', await enrollAgain());
  readings.enrolledAfterEnroll = await isEnrolled(learner.request, config, courseKey);
  return readings;
}

/**
 * What {@link readEnrollmentActions} reads for a row whose cells hold. Enrolling
 * a learner who is already enrolled succeeds and leaves them enrolled (T-9), and
 * a denied write leaves the learner as they were.
 */
function expectedEnrollmentActions(row: MatrixRow): Record<string, unknown> {
  const { C, D, E } = row.actions;
  const outcome = (allowed: boolean) => (allowed ? 'allowed' : 'denied');
  return {
    ...expectedOutcomes(row, ['A', 'B', 'C', 'D', 'E']),
    ...(D ? { alreadyEnrolled: { before: true, after: true } } : {}),
    ...(C ? { betaTesterAfterAdd: E, betaTesterAfterRemove: false } : {}),
    'E remove': outcome(E),
    'D unenroll': outcome(D),
    enrolledAfterUnenroll: !D,
    'D enroll': outcome(D),
    enrolledAfterEnroll: true,
  };
}

for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard Course Info and Enrollments, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} runs the Course Info and Enrollments actions its cells allow`,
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
            const slot = `E${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            const org = orgFor(row, slot);
            await resyncStudioAuthor();
            const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
            const learner = await newLearner();
            await addCaseContent(page.request, config, courseKey, slot, { learner });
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
              const readings = await readEnrollmentActions(actor, learner, config, courseKey);
              expect(readings).toEqual(expectedEnrollmentActions(row));
            } finally {
              await tearDownRow(ctx, setup);
            }
          },
        );
      });
    },
  );
}

/** Whether a locator matches anything now; the callers poll it. */
const shown = async (locator: Locator): Promise<boolean> => (await locator.count()) > 0;

/** Which Course Info controls the actor's dashboard renders. */
async function readCourseInfoControls(courseInfo: InstructorCourseInfoPage) {
  return {
    summary: await shown(courseInfo.enrollmentCounters),
    accessDenied: await shown(courseInfo.accessDeniedAlert),
    viewOnlyAlert: await shown(courseInfo.viewOnlyAlert),
  };
}

/** Which Enrollments controls the actor's dashboard renders, the learner's row actions included. */
async function readEnrollmentsControls(
  enrollments: InstructorEnrollmentsPage,
  learner: CaseLearner,
) {
  const { username } = learner.identity;
  return {
    table: await shown(enrollments.table),
    learnerRow: await shown(enrollments.rowFor(username)),
    headerMenu: await shown(enrollments.headerMenu),
    enrollButton: await shown(enrollments.enrollLearnersButton),
    rowUnenrollButton: await shown(enrollments.rowUnenrollButton(username)),
    addBetaTestersButton: await shown(enrollments.addBetaTestersButton),
    rowBetaTesterMenu: await shown(enrollments.rowBetaTesterMenu(username)),
    accessDenied: await shown(enrollments.accessDeniedAlert),
    viewOnlyAlert: await shown(enrollments.viewOnlyAlert),
  };
}

/**
 * What {@link readCourseInfoControls} and {@link readEnrollmentsControls} read for a row whose cells hold, following the
 * MFE's rules. The MFE asks openedx-authz for the actor's permissions, without
 * the platform's legacy fallback, so a role shows a tab's content only where it
 * is offered the tab: Course Data Researcher reads Course Info through the API
 * (B) and gets Access Denied on the tab. Course Info renders behind `courses.view_course_info` alone;
 * the Enrollments tab opens with view, enroll or unenroll, renders the table
 * and its row actions only with view, and shows the view-only alert when the
 * actor can neither enroll, unenroll nor manage beta testers.
 */
function expectedControls(row: MatrixRow) {
  const offered = (tab: string) => (row.tabs ?? []).includes(tab as AuthzTab);
  const B = row.actions.B && offered('course_info');
  const { C, D, E } = row.actions;
  const opens = C || D;
  return {
    courseInfo: { summary: B, accessDenied: !B, viewOnlyAlert: false },
    enrollments: {
      table: C,
      learnerRow: C,
      headerMenu: opens,
      enrollButton: D,
      rowUnenrollButton: C && D,
      addBetaTestersButton: opens && E,
      rowBetaTesterMenu: C && E,
      accessDenied: !C,
      viewOnlyAlert: opens && !D && !E,
    },
  };
}

/**
 * The Course Info and Enrollments controls of every AuthZ-path row that opens
 * the dashboard (T-36, T-37). Both tabs are opened by URL, so a row the nav
 * does not offer a tab reads that tab's Access Denied view.
 */
test.describe(
  'Instructor dashboard Course Info and Enrollments controls, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    rowsFor('authz')
      .filter((row) => row.actions.A)
      .forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} sees the Course Info and Enrollments controls its cells allow`,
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
            const slot = `EU${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            const org = orgFor(row, slot);
            await resyncStudioAuthor();
            const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
            const learner = await newLearner();
            await addCaseContent(page.request, config, courseKey, slot, { learner });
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
              const courseInfo = new InstructorCourseInfoPage(actor.page, config);
              const enrollments = new InstructorEnrollmentsPage(actor.page, config);
              const expected = expectedControls(row);

              await courseInfo.goto(courseKey, INSTRUCTOR_TAB_IDS.courseInfo);
              await expect
                .poll(() => readCourseInfoControls(courseInfo), {
                  timeout: TIMEOUTS.rbacMigration,
                })
                .toEqual(expected.courseInfo);

              await enrollments.goto(courseKey, INSTRUCTOR_TAB_IDS.enrollments);
              await expect
                .poll(() => readEnrollmentsControls(enrollments, learner), {
                  timeout: TIMEOUTS.rbacMigration,
                })
                .toEqual(expected.enrollments);
            } finally {
              await tearDownRow(ctx, setup);
            }
          },
        );
      });
  },
);
