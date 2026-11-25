import type { APIRequestContext, APIResponse } from '@playwright/test';

import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import { CSRF_HEADER, fetchCsrfToken, instructorApiBase } from '../../../src/api';
import { InstructorGradingPage } from '../../../src/pages/lms/instructor/grading.page';
import { submitProblem, type MigrationMode, type MigrationModeProbe } from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import {
  addCaseContent,
  expectedOutcomes,
  learnerSearchProbe,
  outcomeOf,
  readActions,
  type ActionOutcome,
  type CaseLearner,
} from './case-setup';
import { issue, knownGap } from '../../../src/reporting';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { rowName, rowsFor, type ActionId, type MatrixRow } from './role-matrix';

/**
 * The Grading tab and the two instructor-only grading actions of the v1 API,
 * with `authz.enable_course_authoring` off and on (FR-5 and FR-11 of the
 * openedx-authz#485 e2e spec; actions I, J, M and N of the role matrix).
 *
 * Each case puts one actor in one role on a course of its own, with a graded
 * problem a learner has answered wrong, and sends every request the Grading
 * tab sends for that learner and problem, plus the two v1 requests. The
 * outcome is the authorization result of each request, so the background
 * tasks that rescoring, overriding and the All Learners actions queue are not
 * awaited.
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

/**
 * Whether the learner search (`LearnerView`) answers the row. The matrix has no
 * column for it. On the legacy path it checks `VIEW_DASHBOARD`, the rule of
 * action A. With the flag on it accepts `courses.view_gradebook` or
 * `courses.view_learner_extensions`, and the hidden legacy AuthZ roles fall back
 * to `VIEW_DASHBOARD`, so it still follows A, apart from Course Editor and Course
 * Auditor, which open the dashboard through `courses.view_course_team` and
 * `courses.view_grading_settings` and hold neither learner permission
 * (`role-matrix.md`, note 3).
 */
function searchAllowed(row: MatrixRow): boolean {
  const readOnly = row.role === 'courseEditor' || row.role === 'courseAuditor';
  return row.actions.A && !(row.path === 'authz' && readOnly);
}

/** The learner and problem every grading request of a case targets. */
interface GradingTarget {
  readonly learner: CaseLearner;
  readonly problemKey: string;
}

/**
 * Sends one write as the actor with its LMS session, as the dashboard does:
 * the CSRF token of that session and the LMS as `Referer`.
 */
function writeProbe(
  actor: APIRequestContext,
  config: AppConfig,
  method: 'POST' | 'PUT' | 'DELETE',
  url: string,
  body?: { readonly json?: unknown; readonly form?: Record<string, string> },
): () => Promise<APIResponse> {
  return async () => {
    const token = await fetchCsrfToken(actor, config);
    return actor.fetch(url, {
      method,
      ...(body?.json !== undefined ? { data: body.json } : {}),
      ...(body?.form !== undefined ? { form: body.form } : {}),
      headers: { [CSRF_HEADER]: token, Referer: config.baseUrls.lms },
    });
  };
}

/** One request of the Grading tab or the v1 API, the matrix action it belongs to, and its probe. */
interface GradingRequest {
  readonly label: string;
  readonly action: ActionId;
  readonly probe: () => Promise<APIResponse>;
}

/**
 * The v2 requests the MFE sends from the Single Learner (I) and All Learners (J)
 * tools (`src/grading/data/api.ts`), in the order a case sends them: the single
 * reset and the delete need the learner's state, so the delete comes last.
 */
function tabRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  { learner, problemKey }: GradingTarget,
): readonly GradingRequest[] {
  const base = `${instructorApiBase(config, courseKey)}/${problemKey}/grading`;
  const forLearner = `?${new URLSearchParams({ learner: learner.identity.username })}`;
  return [
    {
      label: 'I reset attempts',
      action: 'I',
      probe: writeProbe(actor, config, 'POST', `${base}/attempts/reset${forLearner}`),
    },
    {
      label: 'I rescore',
      action: 'I',
      probe: writeProbe(actor, config, 'POST', `${base}/scores/rescore${forLearner}`),
    },
    {
      label: 'I override score',
      action: 'I',
      probe: writeProbe(actor, config, 'PUT', `${base}/scores${forLearner}`, {
        json: { score: 1 },
      }),
    },
    {
      label: 'I delete state',
      action: 'I',
      probe: writeProbe(actor, config, 'DELETE', `${base}/state${forLearner}`),
    },
    {
      label: 'J reset attempts',
      action: 'J',
      probe: writeProbe(actor, config, 'POST', `${base}/attempts/reset`),
    },
    {
      label: 'J rescore',
      action: 'J',
      probe: writeProbe(actor, config, 'POST', `${base}/scores/rescore`),
    },
  ];
}

/**
 * The two v1 requests of FR-11: deleting the learner's state through
 * `reset_student_attempts` with `delete_module` (M), and rescoring the
 * entrance exam (N) of the case's course.
 */
function v1Requests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  { learner, problemKey }: GradingTarget,
): readonly GradingRequest[] {
  const base = `${config.baseUrls.lms}/courses/${courseKey}/instructor/api`;
  const student = learner.identity.username;
  return [
    {
      label: 'M',
      action: 'M',
      probe: writeProbe(actor, config, 'POST', `${base}/reset_student_attempts`, {
        form: {
          problem_to_reset: problemKey,
          unique_student_identifier: student,
          delete_module: 'true',
        },
      }),
    },
    {
      label: 'N',
      action: 'N',
      probe: writeProbe(actor, config, 'POST', `${base}/rescore_entrance_exam`, {
        form: { unique_student_identifier: student },
      }),
    },
  ];
}

/** Sends each request in order and reads its outcome, keyed by its label. */
async function readRequests(
  requests: readonly GradingRequest[],
): Promise<Record<string, ActionOutcome | undefined>> {
  const readings: Record<string, ActionOutcome | undefined> = {};
  for (const { label, action, probe } of requests) {
    readings[label] = (await readActions({ [action]: probe }))[action];
  }
  return readings;
}

/** What {@link readRequests} reads for `row` when every request follows the matrix. */
function expectedRequests(
  row: MatrixRow,
  requests: readonly GradingRequest[],
): Record<string, ActionOutcome | undefined> {
  return Object.fromEntries(
    requests.map(({ label, action }) => [label, expectedOutcomes(row, [action])[action]]),
  );
}

/** A difference between the platform and the matrix that a row's case runs into. */
interface GradingGap {
  readonly reason: string;
  readonly issue: string;
}

/**
 * IDASH-05-1. The All Learners requests check the instructor level inside the
 * view, after `InstructorAuthzPermission` let a staff-level user through, and
 * answer `403` with `{"error": "Instructor access required for bulk operations"}`
 * and no `error_code`, so a row with action I and without action J misses NFR-3.
 */
const BULK_DENIAL_GAP: GradingGap = {
  reason:
    'IDASH-05-1: the All Learners requests deny staff-level users inside the view, without error_code permission_denied',
  issue: 'https://github.com/openedx/openedx-platform/pull/39366',
};

/**
 * IDASH-05-2. The v1 `reset_student_attempts` checks the instructor level only
 * for `all_students`, so deleting one learner's state with `delete_module` needs
 * only the staff level (`GIVE_STUDENT_EXTENSION`). The instructor check the
 * matrix cites (`api.py:2226`) belongs to `ResetStudentAttemptsForEntranceExam`.
 * Every row whose legacy rule reaches the staff level, directly or through the
 * compatibility layer, is allowed M.
 */
const V1_DELETE_GAP: GradingGap = {
  reason:
    'IDASH-05-2: v1 reset_student_attempts with delete_module accepts the staff level, not only the instructor level',
  issue: 'https://github.com/openedx/openedx-authz/issues/493',
};

/**
 * Whether the row reaches the legacy staff level, which the v1 views check on
 * both paths: every row with action I, whose legacy rule or legacy equivalent
 * is the staff level, and the Staff role left unmigrated in manual mode
 * (`role-matrix.md`, note 6).
 */
function legacyStaffLevel(row: MatrixRow): boolean {
  return row.actions.I || row.legacyRole === 'staffRole';
}

/** The known gaps a row's API case runs into. */
function gradingGaps(row: MatrixRow): GradingGap[] {
  const gaps: GradingGap[] = [];
  if (row.actions.I && !row.actions.J) gaps.push(BULK_DENIAL_GAP);
  if (legacyStaffLevel(row) && !row.actions.M) gaps.push(V1_DELETE_GAP);
  return gaps;
}

for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard grading, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} searches learners and runs the grading actions as its row allows`,
          {
            tag: ['@regression', ...modeTags(row)],
            annotation: gradingGaps(row).flatMap((gap) => [knownGap(gap.reason), issue(gap.issue)]),
          },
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
            const gaps = gradingGaps(row);
            test.fail(gaps.length > 0, gaps.map((gap) => `${gap.reason}: ${gap.issue}`).join('; '));
            void studioAuthorSession;
            const slot = `G${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            const org = orgFor(row, slot);
            await resyncStudioAuthor();
            const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
            const learner = await newLearner();
            const content = await addCaseContent(page.request, config, courseKey, slot, {
              learner,
              gradedProblem: true,
              entranceExam: true,
            });
            const { problem } = content.graded!;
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
              const target = { learner, problemKey: problem.usageKey };
              const tab = tabRequests(actor.request, config, courseKey, target);
              const v1 = v1Requests(actor.request, config, courseKey, target);

              const search = await outcomeOf(
                'I',
                await learnerSearchProbe(actor.request, config, courseKey, learner)(),
              );
              const tabReadings = await readRequests(tab);
              // The delete of action I removes the learner's state, which M deletes
              // again, so the learner answers once more before the v1 requests.
              await submitProblem(learner.request, config, courseKey, problem, problem.incorrect);
              const v1Readings = await readRequests(v1);

              expect({ search, ...tabReadings, ...v1Readings }).toEqual({
                search: searchAllowed(row) ? 'allowed' : 'denied',
                ...expectedRequests(row, tab),
                ...expectedRequests(row, v1),
              });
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
 * What a row sees on the Grading tab with the flag on (T-36, T-37, T-26). The
 * learner tools, their five Single Learner cards and Pending Tasks need
 * `courses.manage_learner_grading` (action I), the three All Learners cards
 * belong to action J, and a row offered the tab without action I sees the
 * view-only alert instead. View Gradebook needs `courses.view_gradebook`, which
 * every row with action I holds and Course Editor and Course Auditor do not
 * (`role-matrix.md`, note 3). Every row offered the tab sees the overflow menu
 * with the Course Grading Settings link. No row sees the Access Denied alert or
 * an error dialog, so the unmigrated `list_instructor_tasks` behind Pending
 * Tasks does not break the tab for Course Editor and Course Auditor (T-26).
 */
function expectedControls(row: MatrixRow) {
  const manage = row.actions.I;
  return {
    accessDenied: 0,
    errorDialog: 0,
    viewOnlyAlert: manage ? 0 : 1,
    learnerTools: manage ? 1 : 0,
    singleLearnerCards: manage ? 5 : 0,
    pendingTasks: manage ? 1 : 0,
    gradebookLink: manage ? 1 : 0,
    gradingMenu: 1,
  };
}

/** The Grading controls the actor sees on load, counted together. */
async function readControls(grading: InstructorGradingPage) {
  return {
    accessDenied: await grading.accessDeniedAlert.count(),
    errorDialog: await grading.dialog.count(),
    viewOnlyAlert: await grading.viewOnlyAlert.count(),
    learnerTools: await grading.scopeGroup.count(),
    singleLearnerCards: await grading.actionCards.count(),
    pendingTasks: await grading.pendingTasks.count(),
    gradebookLink: await grading.gradebookLink.count(),
    gradingMenu: await grading.gradingMenuToggle.count(),
  };
}

test.describe('Instructor dashboard grading controls', { tag: [...DASHBOARD_AUTHZ_TAGS] }, () => {
  test.describe.configure({ timeout: TIMEOUTS.contentTest });

  rowsFor('authz')
    .filter((row) => row.tabs?.includes('grading'))
    .forEach((row: MatrixRow, index) => {
      test(
        `${rowName(row)} sees the Grading controls its row allows`,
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
          const slot = `GU${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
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
            const grading = new InstructorGradingPage(actor.page, config);
            await grading.goto(courseKey, 'grading');
            await grading.waitForPermissions();
            await expect.poll(() => readControls(grading)).toEqual(expectedControls(row));

            await grading.showAllLearnersTools();
            await grading.openGradingMenu();
            await expect
              .poll(async () => ({
                allLearnersCards: await grading.actionCards.count(),
                gradingSettingsLink: await grading.studioGradingLink.count(),
              }))
              .toEqual({ allLearnersCards: row.actions.J ? 3 : 0, gradingSettingsLink: 1 });
          } finally {
            await tearDownRow(ctx, setup);
          }
        },
      );
    });
});
