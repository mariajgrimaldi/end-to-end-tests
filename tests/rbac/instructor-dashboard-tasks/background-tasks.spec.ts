import type { APIRequestContext } from '@playwright/test';

import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS, type AppConfig } from '../../../src/config';
import { INSTRUCTOR_API_V2_PATH, cohortApiUrls, instructorApiBase } from '../../../src/api';
import { issue, knownGap } from '../../../src/reporting';
import {
  LEGACY_PATHS_TAGS,
  getJson,
  postCohortCsv,
  postForm,
  sendJson,
  withFlaggedCourse,
  type CaseFixtures,
  type FlaggedCase,
} from './helpers';

/**
 * Who may start an instructor task from a migrated v2 action, and who may read
 * the task's status, history and result report, with
 * `authz.enable_course_authoring` on for the course
 * (`unmigrated-and-tasks-audit.md`, Task B). Starting a task follows the AuthZ
 * permission of the migrated action. Reading it stays on legacy checks:
 * `SHOW_TASKS` on the v2 status and history views
 * (`lms/djangoapps/instructor/views/api_v2.py:421-422`, `api_v2.py:2816-2817`,
 * `lms/djangoapps/instructor/permissions.py:71`), and no check at all on
 * `/instructor_task_status/` (`lms/djangoapps/instructor_task/views.py:36-87`).
 *
 * No test reads a task's `progress`. `TaskStatusView` builds it from `current`
 * and `total` in `task_output` (`api_v2.py:2881-2887`), which these tasks never
 * write.
 */

/** A queued task as the v2 grading endpoints answer it (`api_v2.py:3774-3792`). */
interface QueuedTask {
  readonly task_id: string;
  readonly status_url: string;
}

/** One task of the v2 history (`instructor_task_helpers.py:108-144`). */
interface HistoryTask {
  readonly task_id: string;
  readonly task_type: string;
  readonly requester: string;
}

const ISSUE_39366 = 'https://github.com/openedx/openedx-platform/pull/39366';

/** The URL of a v2 grading action on the case's problem, for one learner or for all. */
function gradingUrl(config: AppConfig, testCase: FlaggedCase, action: string, learner?: string) {
  const base = `${instructorApiBase(config, testCase.courseKey)}/${testCase.problemKey}/grading/${action}`;
  return learner === undefined ? base : `${base}?${new URLSearchParams({ learner })}`;
}

/** The v2 status path of one task, as `status_url` names it without the host. */
function statusPath(courseKey: string, taskId: string): string {
  return `${INSTRUCTOR_API_V2_PATH}/${courseKey}/tasks/${taskId}`;
}

/** The v2 history of the case's problem. */
function historyUrl(config: AppConfig, testCase: FlaggedCase): string {
  const query = new URLSearchParams({ problem_location_str: testCase.problemKey });
  return `${instructorApiBase(config, testCase.courseKey)}/instructor_tasks?${query}`;
}

/**
 * What a start request answered: its status, and for a `202` whether
 * `status_url` points at the v2 status view of the returned task.
 */
async function readStart(
  response: Awaited<ReturnType<typeof sendJson>>,
  courseKey: string,
): Promise<{ readonly status: number; readonly statusUrlMatches?: boolean }> {
  if (response.status() !== 202) return { status: response.status() };
  const queued = (await response.json()) as QueuedTask;
  return {
    status: 202,
    statusUrlMatches: queued.status_url === statusPath(courseKey, queued.task_id),
  };
}

/** The task with `taskId` in a v2 history listing, or the HTTP status when the view refuses. */
async function readHistoryTask(
  reader: APIRequestContext,
  url: string,
  taskId: string,
): Promise<HistoryTask | string | undefined> {
  const response = await getJson(reader, url);
  if (!response.ok()) return `HTTP ${response.status()}`;
  const { tasks } = (await response.json()) as { tasks: readonly HistoryTask[] };
  return tasks.find((task) => task.task_id === taskId);
}

/**
 * Starts a single-learner rescore as `admin`, which a Course Admin may run with
 * the flag on, and returns its task id. The reader tests use it as a task of
 * the course that the reader did not start.
 */
async function startRescore(
  admin: APIRequestContext,
  config: AppConfig,
  testCase: FlaggedCase,
): Promise<string> {
  const url = gradingUrl(config, testCase, 'scores/rescore', testCase.learner.identity.username);
  const response = await sendJson(admin, config, 'POST', url);
  expect(response.status(), await response.text()).toBe(202);
  return ((await response.json()) as QueuedTask).task_id;
}

/** The slot every test of this spec shares: one course per worker and retry. */
function slotOf(testInfo: { parallelIndex: number; retry: number }): string {
  return `BTW${testInfo.parallelIndex}R${testInfo.retry}`;
}

test.describe(
  'Instructor dashboard background task permissions with the flag on',
  { tag: [...LEGACY_PATHS_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * PR #39366 states that Course Admin gets `202` on the All Learners reset
     * with the flag on, and the answer points at the task's v2 status view.
     */
    test(
      "Course Admin starts the task that resets every learner's attempts",
      { tag: ['@regression'] },
      async (
        {
          page,
          config,
          adminLms,
          authzMigrationMode,
          studioAuthorSession,
          resyncStudioAuthor,
          newLearner,
        },
        testInfo,
      ) => {
        void studioAuthorSession;
        const fixtures: CaseFixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          newLearner,
        };
        const admin = await newLearner();
        await withFlaggedCourse(
          fixtures,
          slotOf(testInfo),
          [{ account: admin, role: 'course_admin' }],
          async (testCase) => {
            const response = await sendJson(
              admin.request,
              config,
              'POST',
              gradingUrl(config, testCase, 'attempts/reset'),
            );
            expect(await readStart(response, testCase.courseKey)).toEqual({
              status: 202,
              statusUrlMatches: true,
            });
          },
        );
      },
    );

    /**
     * Course Staff holds `courses.manage_learner_grading`, which the All
     * Learners reset checks with the flag on (`api_v2.py:3873-3881`), so the
     * integration branch answers `202`. On `master` the reset needs the
     * instructor level, so the test asserts `403`. PR #39366 asks in its
     * Concerns section whether the change is acceptable, and openedx-authz#661
     * adds `courses.manage_bulk_learner_grading`, which the platform never checks.
     */
    test(
      "Course Staff starts the task that resets every learner's attempts",
      {
        tag: ['@regression'],
        annotation: [
          knownGap(
            'PR #39366 Concerns: Course Staff starts the All Learners tasks with the flag on, which master refuses',
          ),
          issue(ISSUE_39366),
        ],
      },
      async (
        {
          page,
          config,
          adminLms,
          authzMigrationMode,
          studioAuthorSession,
          resyncStudioAuthor,
          newLearner,
        },
        testInfo,
      ) => {
        test.fail(
          true,
          `Course Staff starts the All Learners tasks with the flag on, an open question of the PR: ${ISSUE_39366}`,
        );
        void studioAuthorSession;
        const fixtures: CaseFixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          newLearner,
        };
        const staff = await newLearner();
        await withFlaggedCourse(
          fixtures,
          slotOf(testInfo),
          [{ account: staff, role: 'course_staff' }],
          async (testCase) => {
            const response = await sendJson(
              staff.request,
              config,
              'POST',
              gradingUrl(config, testCase, 'attempts/reset'),
            );
            expect(await readStart(response, testCase.courseKey)).toEqual({ status: 403 });
          },
        );
      },
    );

    /**
     * PR #39366 states that Course Admin gets `202` on the score override, the
     * single-learner action that starts a task (`api_v2.py:4100-4180`).
     */
    test(
      "Course Admin starts the task that overrides a learner's score",
      { tag: ['@regression'] },
      async (
        {
          page,
          config,
          adminLms,
          authzMigrationMode,
          studioAuthorSession,
          resyncStudioAuthor,
          newLearner,
        },
        testInfo,
      ) => {
        void studioAuthorSession;
        const fixtures: CaseFixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          newLearner,
        };
        const admin = await newLearner();
        await withFlaggedCourse(
          fixtures,
          slotOf(testInfo),
          [{ account: admin, role: 'course_admin' }],
          async (testCase) => {
            const learner = testCase.learner.identity.username;
            const response = await sendJson(
              admin.request,
              config,
              'PUT',
              gradingUrl(config, testCase, 'scores', learner),
              { score: 1 },
            );
            expect(await readStart(response, testCase.courseKey)).toEqual({
              status: 202,
              statusUrlMatches: true,
            });
          },
        );
      },
    );

    /**
     * PR #39363 states that Course Staff may upload a cohort CSV with the flag
     * on, which starts the `cohort_students` task
     * (`lms/djangoapps/instructor/views/api.py:1846-1889`). The task writes its
     * result as a `cohort_results` report (`tasks_helper/misc.py:263`). Course
     * Staff may list reports through v2, which checks `ENROLLMENT_REPORT`
     * (`api_v2.py:833-836`), and is refused the v1 list, which checks
     * `CAN_RESEARCH` (`views/api.py:2911-2912`).
     */
    test(
      'Course Staff starts the cohort CSV task and lists reports through v2 only',
      { tag: ['@regression'] },
      async (
        {
          page,
          config,
          adminLms,
          authzMigrationMode,
          studioAuthorSession,
          resyncStudioAuthor,
          newLearner,
        },
        testInfo,
      ) => {
        void studioAuthorSession;
        const fixtures: CaseFixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          newLearner,
        };
        const slot = slotOf(testInfo);
        const staff = await newLearner();
        await withFlaggedCourse(
          fixtures,
          slot,
          [{ account: staff, role: 'course_staff' }],
          async (testCase) => {
            const { courseKey } = testCase;
            const csv = `username,cohort\n${testCase.learner.identity.username},E2E cohort ${slot}\n`;
            const upload = await postCohortCsv(
              staff.request,
              config,
              cohortApiUrls(config, courseKey).csvUpload,
              `cohorts-${slot}.csv`,
              csv,
            );
            const v2Reports = await getJson(
              staff.request,
              `${instructorApiBase(config, courseKey)}/reports`,
            );
            const v1Reports = await postForm(
              staff.request,
              config,
              `${config.baseUrls.lms}/courses/${courseKey}/instructor/api/list_report_downloads`,
              {},
            );
            expect({
              upload: upload.status(),
              v2Reports: v2Reports.status(),
              v1Reports: v1Reports.status(),
            }).toEqual({ upload: 204, v2Reports: 200, v1Reports: 403 });
          },
        );
      },
    );

    /**
     * A Course Data Researcher maps back to the legacy `data_researcher` role
     * (`common/djangoapps/student/roles.py:219-257`), which `SHOW_TASKS`
     * accepts, so it reads the status and history of a task another user
     * started, with that user as requester.
     */
    test(
      "Course Data Researcher reads the status and history of another user's task",
      { tag: ['@regression'] },
      async (
        {
          page,
          config,
          adminLms,
          authzMigrationMode,
          studioAuthorSession,
          resyncStudioAuthor,
          newLearner,
        },
        testInfo,
      ) => {
        void studioAuthorSession;
        const fixtures: CaseFixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          newLearner,
        };
        const admin = await newLearner();
        const reader = await newLearner();
        await withFlaggedCourse(
          fixtures,
          slotOf(testInfo),
          [
            { account: admin, role: 'course_admin' },
            { account: reader, role: 'course_data_researcher' },
          ],
          async (testCase) => {
            const taskId = await startRescore(admin.request, config, testCase);
            const status = await getJson(
              reader.request,
              `${config.baseUrls.lms}${statusPath(testCase.courseKey, taskId)}`,
            );
            const history = await readHistoryTask(
              reader.request,
              historyUrl(config, testCase),
              taskId,
            );
            expect({ status: status.status(), history }).toEqual({
              status: 200,
              history: expect.objectContaining({
                task_type: 'rescore_problem',
                requester: admin.identity.username,
              }),
            });
          },
        );
      },
    );

    /**
     * Course Editor has no legacy equivalent (`roles.py:244-246`), so the
     * `SHOW_TASKS` check refuses it the status and the history of any task.
     * PR #39366 states that `TaskStatusView` is not migrated.
     */
    test(
      "Course Editor cannot read the status or history of another user's task",
      { tag: ['@regression'] },
      async (
        {
          page,
          config,
          adminLms,
          authzMigrationMode,
          studioAuthorSession,
          resyncStudioAuthor,
          newLearner,
        },
        testInfo,
      ) => {
        void studioAuthorSession;
        const fixtures: CaseFixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          newLearner,
        };
        const admin = await newLearner();
        const reader = await newLearner();
        await withFlaggedCourse(
          fixtures,
          slotOf(testInfo),
          [
            { account: admin, role: 'course_admin' },
            { account: reader, role: 'course_editor' },
          ],
          async (testCase) => {
            const taskId = await startRescore(admin.request, config, testCase);
            const status = await getJson(
              reader.request,
              `${config.baseUrls.lms}${statusPath(testCase.courseKey, taskId)}`,
            );
            const history = await getJson(reader.request, historyUrl(config, testCase));
            expect({ status: status.status(), history: history.status() }).toEqual({
              status: 403,
              history: 403,
            });
          },
        );
      },
    );

    /**
     * `/instructor_task_status/` has no login or course check
     * (`instructor_task/views.py:36-87`, mounted at `lms/urls.py:844-851`), so
     * a signed-in user with no role on the course reads a task by its id, while
     * the v2 status view refuses the same user. This is `master`'s behavior,
     * and whether it should change is a question for the PR authors.
     */
    test(
      'A user with no role on the course reads a task through /instructor_task_status/ only',
      { tag: ['@regression'] },
      async (
        {
          page,
          config,
          adminLms,
          authzMigrationMode,
          studioAuthorSession,
          resyncStudioAuthor,
          newLearner,
        },
        testInfo,
      ) => {
        void studioAuthorSession;
        const fixtures: CaseFixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          newLearner,
        };
        const admin = await newLearner();
        const outsider = await newLearner();
        await withFlaggedCourse(
          fixtures,
          slotOf(testInfo),
          [{ account: admin, role: 'course_admin' }],
          async (testCase) => {
            const taskId = await startRescore(admin.request, config, testCase);
            const legacy = await getJson(
              outsider.request,
              `${config.baseUrls.lms}/instructor_task_status/?${new URLSearchParams({ task_id: taskId })}`,
            );
            const legacyTaskId = legacy.ok()
              ? ((await legacy.json()) as { task_id?: string }).task_id
              : `HTTP ${legacy.status()}`;
            const v2 = await getJson(
              outsider.request,
              `${config.baseUrls.lms}${statusPath(testCase.courseKey, taskId)}`,
            );
            expect({ legacyTaskId, v2: v2.status() }).toEqual({ legacyTaskId: taskId, v2: 403 });
          },
        );
      },
    );
  },
);
