import type { APIRequestContext, APIResponse, Page } from '@playwright/test';

import { expect, test, type TestFixtures, type WorkerFixtures } from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import {
  CSRF_HEADER,
  clearCourseFlagOverride,
  fetchCsrfToken,
  instructorApiBase,
  setCourseFlagOverride,
} from '../../../src/api';
import type { InstructorGradingPage } from '../../../src/pages/lms/instructor/grading.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { newOrgName } from '../transition/helpers';
import {
  addLearnerContent,
  expectedOutcomes,
  learnerSearchProbe,
  readActions,
  sharedCaseCourse,
  type ActionOutcome,
  type CaseLearner,
  type CourseContentOptions,
} from './case-setup';
import { issue, knownGap } from '../../../src/reporting';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { behavesAsLegacy, rowName, rowsFor, type ActionId, type MatrixRow } from './role-matrix';
import { GradingOptionsTab, type GradebookVisit } from './tab-pages';

/**
 * The Grading tab and the two instructor-only grading actions of the v1 API,
 * with `authz.enable_course_authoring` off and on (FR-5 and FR-11 of the
 * openedx-authz#485 e2e spec; actions R, I, J, M and N of the role matrix),
 * and the Gradebook (S) and grading settings (T) the tab links to.
 *
 * Each case puts one actor in one role on the course its row shares in the
 * worker, with a graded problem the case's own learner has answered wrong, and
 * sends the requests of one action for that learner and problem, so every
 * action passes or fails on its own. The All Learners case (J) resets and
 * rescores every learner of the shared course, but it keeps their problem state,
 * so the Single Learner (I) and v1 delete (M) cases still find their own
 * learner's state, and each case reads only the authorization result. The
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
 * The v2 requests the MFE sends from the Single Learner tools (action I,
 * `src/grading/data/api.ts`), in the order a case sends them: the reset, rescore
 * and override need the learner's state, so the delete comes last.
 */
function singleLearnerRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  { learner, problemKey }: GradingTarget,
): readonly GradingRequest[] {
  const base = `${instructorApiBase(config, courseKey)}/${problemKey}/grading`;
  const forLearner = `?${new URLSearchParams({ learner: learner.identity.username })}`;
  return [
    {
      label: 'reset attempts',
      action: 'I',
      probe: writeProbe(actor, config, 'POST', `${base}/attempts/reset${forLearner}`),
    },
    {
      label: 'rescore',
      action: 'I',
      probe: writeProbe(actor, config, 'POST', `${base}/scores/rescore${forLearner}`),
    },
    {
      label: 'override score',
      action: 'I',
      probe: writeProbe(actor, config, 'PUT', `${base}/scores${forLearner}`, {
        json: { score: 1 },
      }),
    },
    {
      label: 'delete state',
      action: 'I',
      probe: writeProbe(actor, config, 'DELETE', `${base}/state${forLearner}`),
    },
  ];
}

/** The v2 requests the MFE sends from the All Learners tools (action J). */
function allLearnersRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  { problemKey }: GradingTarget,
): readonly GradingRequest[] {
  const base = `${instructorApiBase(config, courseKey)}/${problemKey}/grading`;
  return [
    {
      label: 'reset attempts',
      action: 'J',
      probe: writeProbe(actor, config, 'POST', `${base}/attempts/reset`),
    },
    {
      label: 'rescore',
      action: 'J',
      probe: writeProbe(actor, config, 'POST', `${base}/scores/rescore`),
    },
  ];
}

/** The v1 URL of an instructor API view, which M and N call. */
function v1Url(config: AppConfig, courseKey: string, view: string): string {
  return `${config.baseUrls.lms}/courses/${courseKey}/instructor/api/${view}`;
}

/**
 * The v1 request of FR-11 for action M: deleting the learner's state through
 * `reset_student_attempts` with `delete_module`.
 */
function deleteStateV1Requests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  { learner, problemKey }: GradingTarget,
): readonly GradingRequest[] {
  return [
    {
      label: 'delete state',
      action: 'M',
      probe: writeProbe(actor, config, 'POST', v1Url(config, courseKey, 'reset_student_attempts'), {
        form: {
          problem_to_reset: problemKey,
          unique_student_identifier: learner.identity.username,
          delete_module: 'true',
        },
      }),
    },
  ];
}

/** The v1 request of FR-11 for action N: rescoring the entrance exam of the case's course. */
function entranceExamRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  { learner }: GradingTarget,
): readonly GradingRequest[] {
  return [
    {
      label: 'rescore entrance exam',
      action: 'N',
      probe: writeProbe(actor, config, 'POST', v1Url(config, courseKey, 'rescore_entrance_exam'), {
        form: { unique_student_identifier: learner.identity.username },
      }),
    },
  ];
}

/** The learner search the Grading tab sends before any learner tool (action R). */
function learnerSearchRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  { learner }: GradingTarget,
): readonly GradingRequest[] {
  return [
    {
      label: 'search',
      action: 'R',
      probe: learnerSearchProbe(actor, config, courseKey, learner),
    },
  ];
}

/**
 * The Gradebook API's assignment types (`GET /api/grades/v1/gradebook/<key>/grading-info`)
 * for action S. It answers `403` to a user without course author access, the
 * check behind `has_gradebook_access`.
 */
function gradebookRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): readonly GradingRequest[] {
  const url = `${config.baseUrls.lms}/api/grades/v1/gradebook/${courseKey}/grading-info`;
  return [
    {
      label: 'Gradebook grading info',
      action: 'S',
      probe: () => actor.get(url, { headers: { Accept: 'application/json' } }),
    },
  ];
}

/**
 * The grading configuration the options menu opens (`GET …/grading-config`), for
 * action T. It needs `courses.view_grading_settings` with the flag on and
 * `VIEW_DASHBOARD` with it off (`GradingConfigView` in
 * `lms/djangoapps/instructor/views/api_v2.py`).
 */
function gradingConfigRequests(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): readonly GradingRequest[] {
  const url = `${instructorApiBase(config, courseKey)}/grading-config`;
  return [{ label: 'grading configuration', action: 'T', probe: () => actor.get(url) }];
}

/**
 * One capability of the API cases: a matrix action, what it does as a title
 * reads it, and the requests that exercise it. Each gets its own test, so a
 * difference on one action does not hide the result of the others.
 */
interface GradingCapability {
  readonly action: ActionId;
  readonly does: string;
  readonly requests: (
    actor: APIRequestContext,
    config: AppConfig,
    courseKey: string,
    target: GradingTarget,
  ) => readonly GradingRequest[];
}

/** The capabilities of the API cases, in matrix order of the tab's flow. */
const API_CAPABILITIES: readonly GradingCapability[] = [
  { action: 'R', does: 'searches the learner', requests: learnerSearchRequests },
  { action: 'I', does: 'runs the Single Learner grading actions', requests: singleLearnerRequests },
  { action: 'J', does: 'runs the All Learners grading actions', requests: allLearnersRequests },
  {
    action: 'M',
    does: "deletes the learner's problem state through the v1 API",
    requests: deleteStateV1Requests,
  },
  {
    action: 'N',
    does: 'rescores the entrance exam through the v1 API',
    requests: entranceExamRequests,
  },
  { action: 'S', does: 'reads the Gradebook API', requests: gradebookRequests },
  { action: 'T', does: 'reads the grading configuration', requests: gradingConfigRequests },
];

/**
 * What the course of a row's API cases holds. The row's Gradebook cases share
 * that course, so both call sites pass this one value.
 */
const API_CASE_CONTENT: CourseContentOptions = { gradedProblem: true, entranceExam: true };

/**
 * A capability test's title. On the AuthZ path, a row whose result for the
 * action is its role's result on `master` says so, so the report does not read
 * it as an AuthZ check.
 */
function capabilityTitle(row: MatrixRow, does: string, action: ActionId): string {
  const legacy =
    row.path === 'authz' && behavesAsLegacy(row, action)
      ? ' [not migrated, behaves as on master]'
      : '';
  return `${rowName(row)} ${does} (${action})${legacy}`;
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
 * The known gaps a row's API case for `action` runs into. The bulk denial gap
 * concerns the All Learners requests only, so it marks the J case alone.
 */
function gradingGaps(row: MatrixRow, action: ActionId): GradingGap[] {
  const gaps: GradingGap[] = [];
  if (action === 'J' && row.actions.I && !row.actions.J) gaps.push(BULK_DENIAL_GAP);
  return gaps;
}

/**
 * One API test per row and capability, so each of R, I, J, M, N, S and T
 * passes or fails on its own. The tests of one row share one course per worker, built
 * with the same content, so the setup does not depend on which capability the
 * test checks or which test of the row runs first.
 */
for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard grading, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        for (const { action, does, requests } of API_CAPABILITIES) {
          const gaps = gradingGaps(row, action);

          test(
            `${capabilityTitle(row, does, action)}`,
            {
              tag: ['@regression', ...modeTags(row)],
              annotation: gaps.flatMap((gap) => [knownGap(gap.reason), issue(gap.issue)]),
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
              test.fail(
                gaps.length > 0,
                gaps.map((gap) => `${gap.reason}: ${gap.issue}`).join('; '),
              );
              void studioAuthorSession;
              const slot = `G${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
              const org = orgFor(row, slot);
              await resyncStudioAuthor();
              const { courseKey, content: course } = await sharedCaseCourse(
                page.request,
                config,
                slot,
                org,
                API_CASE_CONTENT,
              );
              const learner = await newLearner();
              const content = await addLearnerContent(learner, config, courseKey, course);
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
                const sent = requests(actor.request, config, courseKey, {
                  learner,
                  problemKey: problem.usageKey,
                });
                expect(await readRequests(sent)).toEqual(expectedRequests(row, sent));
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
 * What a row sees on the Grading tab on load with the flag on (T-36, T-37,
 * T-26), which action I decides. The learner tools, their five Single Learner
 * cards and Pending Tasks need `courses.manage_learner_grading` (action I), and
 * a row offered the tab without action I sees the view-only alert instead. View
 * Gradebook needs `courses.view_gradebook`, which every row with action I holds
 * and Course Editor and Course Auditor do not (`role-matrix.md`, note 3). Every
 * row offered the tab sees the overflow menu with the Course Grading Settings
 * link. No row sees the Access Denied alert or an error dialog, so the
 * unmigrated `list_instructor_tasks` behind Pending Tasks does not break the tab
 * for Course Editor and Course Auditor (T-26).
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

/** The fixtures a UI case needs to put its actor in a role and open the Grading tab. */
type GradingTabFixtures = Pick<
  TestFixtures,
  'config' | 'adminLms' | 'resyncStudioAuthor' | 'roundTripLearner'
> &
  Pick<WorkerFixtures, 'authzMigrationMode'> & { readonly page: Page };

/**
 * Puts the actor in the row's role on the course the row's UI cases share in
 * the worker, and opens the Grading tab as the actor. The cases only read the
 * tab, so they can share the course. Runs `check` once the tab has resolved the
 * actor's permissions, and removes the role again whatever `check` does, so
 * each UI case shares this setup and keeps only its own assertions.
 */
async function withGradingTab(
  fixtures: GradingTabFixtures,
  row: MatrixRow,
  slot: string,
  check: (grading: GradingOptionsTab, courseKey: string) => Promise<void>,
): Promise<void> {
  const { page, config, adminLms, authzMigrationMode, resyncStudioAuthor, roundTripLearner } =
    fixtures;
  const org = orgFor(row, slot);
  await resyncStudioAuthor();
  const { courseKey } = await sharedCaseCourse(page.request, config, slot, org, {});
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
    const grading = new GradingOptionsTab(actor.page, config);
    await grading.goto(courseKey, 'grading');
    await grading.waitForPermissions();
    await check(grading, courseKey);
  } finally {
    await tearDownRow(ctx, setup);
  }
}

/**
 * The flag that lets the Gradebook API list a course's grades
 * (`WRITABLE_GRADEBOOK` in `lms/djangoapps/grades/config/waffle.py`, checked by
 * `verify_writable_gradebook_enabled` on `GradebookView`). The case "Open the
 * Gradebook" asks for it on the course.
 */
const WRITABLE_GRADEBOOK_FLAG = 'grades.writable_gradebook';

/**
 * Whether the Gradebook MFE refuses a row that View Gradebook let in. The MFE
 * accepts global staff and the staff, limited staff, instructor and support
 * roles held on the exact course (`getCanUserViewGradebook` in
 * frontend-app-gradebook 2.0.0-alpha.9), and the enrollment roles API reports
 * an organization-wide AuthZ assignment without a course
 * (`_get_orgs_and_course_ids_from_authz_scope` in
 * `common/djangoapps/student/roles.py`). A role that reaches the whole
 * organization is therefore refused, as the case expects.
 */
function gradebookRefuses(row: MatrixRow): boolean {
  return needsOwnOrg(row);
}

/**
 * Whether AuthZ allows the row every permission name, even one no schema
 * defines. openedx-authz lets staff and superusers through on any course scope
 * (`is_admin_or_superuser_check` in `src/openedx_authz/engine/matcher.py`),
 * and global staff is the only such row.
 */
function allowsUndefinedPermissions(row: MatrixRow): boolean {
  return row.role === 'globalStaff';
}

/**
 * frontend-app-instructor-dashboard#276 shows View Grading Configuration only
 * with `courses.view_grading_configuration` (`GradingActionRow.tsx`, line 58),
 * which openedx-authz does not define, while `GradingConfigView` serves the
 * configuration with `courses.view_grading_settings`. Every row that may view
 * the grading settings misses the item, except global staff.
 */
const CONFIGURATION_ITEM_GAP: GradingGap = {
  reason:
    'View Grading Configuration needs courses.view_grading_configuration, which openedx-authz does not define, instead of courses.view_grading_settings',
  issue: 'https://github.com/openedx/frontend-app-instructor-dashboard/pull/276',
};

/** The known gaps the configuration case of `row` runs into. */
function configurationGaps(row: MatrixRow): GradingGap[] {
  return row.actions.T && !allowsUndefinedPermissions(row) ? [CONFIGURATION_ITEM_GAP] : [];
}

/** The fixtures the Gradebook case needs on top of the Grading tab ones. */
type GradebookFixtures = GradingTabFixtures & Pick<TestFixtures, 'newLearner'>;

/**
 * Puts the actor in the row's role on the course the row's API cases share,
 * which holds a graded problem, adds a learner of this test who answered it,
 * and turns the writable Gradebook on for the course, then opens the Grading
 * tab as the actor and runs `check`. The role and the flag override are
 * removed again whatever `check` does. The API cases only read the course, so
 * the Gradebook case can share it.
 */
async function withGradebookCourse(
  fixtures: GradebookFixtures,
  row: MatrixRow,
  slot: string,
  check: (grading: GradingOptionsTab, courseKey: string, learner: CaseLearner) => Promise<void>,
): Promise<void> {
  const {
    page,
    config,
    adminLms,
    authzMigrationMode,
    resyncStudioAuthor,
    roundTripLearner,
    newLearner,
  } = fixtures;
  const org = orgFor(row, slot);
  await resyncStudioAuthor();
  const { courseKey, content: course } = await sharedCaseCourse(
    page.request,
    config,
    slot,
    org,
    API_CASE_CONTENT,
  );
  const learner = await newLearner();
  await addLearnerContent(learner, config, courseKey, course);
  const note = `e2e ${slot} gradebook`;
  await adminLms((session) =>
    setCourseFlagOverride(session, config, courseKey, {
      flag: WRITABLE_GRADEBOOK_FLAG,
      choice: 'on',
      enabled: true,
      note,
    }),
  );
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
  try {
    const setup = await setUpRow(row, ctx);
    try {
      const grading = new GradingOptionsTab(actor.page, config);
      await grading.goto(courseKey, 'grading');
      await grading.waitForPermissions();
      await check(grading, courseKey, learner);
    } finally {
      await tearDownRow(ctx, setup);
    }
  } finally {
    await adminLms((session) =>
      clearCourseFlagOverride(session, config, courseKey, WRITABLE_GRADEBOOK_FLAG, note),
    );
  }
}

/**
 * What the Gradebook shows so far: whether it shows the refusal warning, and
 * the usernames of the first grade list it loaded
 * (`GET /api/grades/v1/gradebook/<key>/` answered `200`), or `null` before one.
 */
async function readGradebook(
  visit: GradebookVisit,
): Promise<{ readonly refused: number; readonly learners: string[] | null }> {
  const loaded = visit.gradeResponses.find((response) => response.status() === 200);
  const body = loaded
    ? ((await loaded.json()) as { results?: readonly { username?: string }[] })
    : undefined;
  return {
    refused: await visit.refusal.count(),
    learners: body ? (body.results ?? []).map((entry) => entry.username ?? '') : null,
  };
}

/**
 * The UI tests of each row offered the Grading tab, one per capability, so
 * each passes or fails on its own: the controls action I gates, the All
 * Learners cards of action J, the grading configuration and Studio's grading
 * settings the options menu opens (T), and the Gradebook View Gradebook opens
 * (S).
 */
test.describe('Instructor dashboard grading controls', { tag: [...DASHBOARD_AUTHZ_TAGS] }, () => {
  test.describe.configure({ timeout: TIMEOUTS.contentTest });

  rowsFor('authz')
    .filter((row) => row.tabs?.includes('grading'))
    .forEach((row: MatrixRow, index) => {
      test(
        `${capabilityTitle(row, 'sees the Single Learner grading controls its row allows', 'I')}`,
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
          const fixtures = {
            page,
            config,
            adminLms,
            authzMigrationMode,
            resyncStudioAuthor,
            roundTripLearner,
          };
          await withGradingTab(fixtures, row, slot, async (grading) => {
            await expect.poll(() => readControls(grading)).toEqual(expectedControls(row));
            await grading.openGradingMenu();
            await expect.poll(() => grading.studioGradingLink.count()).toBe(1);
          });
        },
      );

      test(
        `${capabilityTitle(row, 'sees the All Learners grading controls its row allows', 'J')}`,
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
          const fixtures = {
            page,
            config,
            adminLms,
            authzMigrationMode,
            resyncStudioAuthor,
            roundTripLearner,
          };
          await withGradingTab(fixtures, row, slot, async (grading) => {
            await grading.showAllLearnersTools();
            await expect.poll(() => grading.actionCards.count()).toBe(row.actions.J ? 3 : 0);
          });
        },
      );

      const configGaps = configurationGaps(row);

      /**
       * "Open the grading configuration and settings", first half: the options
       * menu offers View Grading Configuration to a row that may view the
       * grading settings, and the item opens the configuration modal with the
       * course's configuration (`GET …/grading-config`, `GradingConfigView`).
       */
      test(
        `${capabilityTitle(row, 'opens the grading configuration from the options menu', 'T')}`,
        {
          tag: ['@regression', ...modeTags(row)],
          annotation: configGaps.flatMap((gap) => [knownGap(gap.reason), issue(gap.issue)]),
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
          },
          testInfo,
        ) => {
          test.fail(
            configGaps.length > 0,
            configGaps.map((gap) => `${gap.reason}: ${gap.issue}`).join('; '),
          );
          void studioAuthorSession;
          const slot = `GU${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
          const fixtures = {
            page,
            config,
            adminLms,
            authzMigrationMode,
            resyncStudioAuthor,
            roundTripLearner,
          };
          await withGradingTab(fixtures, row, slot, async (grading) => {
            await grading.openGradingMenu();
            await expect(grading.configurationOption).toHaveCount(row.actions.T ? 1 : 0);
            if (!row.actions.T) return;
            const configuration = await grading.openConfiguration();
            expect(configuration.status()).toBe(200);
            await expect(grading.dialog).toBeVisible();
          });
        },
      );

      /**
       * "Open the grading configuration and settings", second half: the options
       * menu offers View Course Grading Settings to a row that may view the
       * grading settings, and the item opens Settings > Grading of the course in
       * Studio, whose grading policy request
       * (`GET /api/contentstore/v1/course_grading/<key>`) needs the same
       * `courses.view_grading_settings` with the flag on (`CourseGradingView` in
       * `cms/djangoapps/contentstore/rest_api/v1/views/grading.py`).
       */
      test(
        `${capabilityTitle(row, "opens Studio's grading settings from the options menu", 'T')}`,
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
          const fixtures = {
            page,
            config,
            adminLms,
            authzMigrationMode,
            resyncStudioAuthor,
            roundTripLearner,
          };
          await withGradingTab(fixtures, row, slot, async (grading, courseKey) => {
            await grading.openGradingMenu();
            await expect(grading.studioGradingLink).toHaveCount(row.actions.T ? 1 : 0);
            if (!row.actions.T) return;
            const studio = await grading.openStudioSettings(courseKey);
            try {
              expect({
                opensGradingSettings: new URL(studio.page.url()).pathname.includes(
                  `/course/${courseKey}/settings/grading`,
                ),
                gradingPolicy: studio.grading.status(),
              }).toEqual({ opensGradingSettings: true, gradingPolicy: 200 });
            } finally {
              await studio.page.close();
            }
          });
        },
      );

      /**
       * "Open the Gradebook": View Gradebook is shown when the dashboard model
       * reports `has_gradebook_access` (action S, `GradingActionRow.tsx`). It
       * opens the Gradebook with the learner's grade, except for a role that
       * reaches the whole organization, which the Gradebook refuses
       * ({@link gradebookRefuses}).
       */
      test(
        `${capabilityTitle(row, 'opens the Gradebook from View Gradebook', 'S')}`,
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
          const apiIndex = rowsFor('authz').indexOf(row);
          const slot = `Ga${apiIndex}W${testInfo.parallelIndex}R${testInfo.retry}`;
          const fixtures = {
            page,
            config,
            adminLms,
            authzMigrationMode,
            resyncStudioAuthor,
            roundTripLearner,
            newLearner,
          };
          await withGradebookCourse(fixtures, row, slot, async (grading, courseKey, learner) => {
            await expect(grading.gradebookLink).toHaveCount(row.actions.S ? 1 : 0);
            if (!row.actions.S) return;
            const visit = await grading.followGradebook(courseKey);
            await expect
              .poll(() => readGradebook(visit), { timeout: TIMEOUTS.navigation })
              .toEqual(
                gradebookRefuses(row)
                  ? { refused: 1, learners: null }
                  : { refused: 0, learners: expect.arrayContaining([learner.identity.username]) },
              );
          });
        },
      );
    });
});
