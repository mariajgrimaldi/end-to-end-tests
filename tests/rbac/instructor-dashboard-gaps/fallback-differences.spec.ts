import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS } from '../../../src/config';
import { cohortApiUrls, instructorApiBase } from '../../../src/api';
import { issue, knownGap } from '../../../src/reporting';
import { DASHBOARD_AUTHZ_TAGS } from '../instructor-dashboard/helpers';
import {
  getJson,
  readStatuses,
  sendWrite,
  withGapCase,
  type GapCaseContext,
  type KnownGapMark,
  type PathSetups,
  type StatusCase,
} from './helpers';

/**
 * Users with a single role whose flag-on check is not the check `master` runs
 * (gap rows G-13 to G-22). With the flag on, a migrated endpoint asks AuthZ and
 * falls back to the legacy check only for Course Limited Staff, Course Data
 * Researcher and Course Beta Tester
 * (`lms/djangoapps/instructor/authz/api.py:61-70`), so a forum role alone, an
 * AuthZ role with no legacy equivalent, and a permission that openedx-authz
 * gives a role can each change the result. The rows whose result does not
 * change are here too, since they pin the fallback that keeps it.
 */

/** A role held alone, as the legacy course role on the legacy path and its AuthZ equivalent on the other. */
function single(
  name: string,
  legacy: 'staff' | 'limited_staff' | 'data_researcher' | 'beta',
  authz: string,
): PathSetups {
  return { legacy: { name, courseTeam: [legacy] }, authz: { name, authz: [authz] } };
}

const COMMUNITY_TA: PathSetups = {
  legacy: { name: 'Community TA', courseTeam: ['Community TA'] },
  authz: { name: 'Community TA', courseTeam: ['Community TA'] },
};
const COURSE_STAFF = single('Course Staff', 'staff', 'course_staff');
const LIMITED_STAFF = single('Course Limited Staff', 'limited_staff', 'course_limited_staff');
const DATA_RESEARCHER = single(
  'Course Data Researcher',
  'data_researcher',
  'course_data_researcher',
);
const BETA_TESTER = single('Course Beta Tester', 'beta', 'course_beta_tester');

/**
 * PR #39366 states that Course Staff gets `202` on the All Learners actions and
 * asks in its Concerns section whether that is acceptable, while openedx-authz
 * defines `courses.manage_bulk_learner_grading` for Course Admin only, which the
 * views do not check (`api_v2.py:3873-3881`, `4066-4074`).
 */
const BULK_GRADING_GAP: KnownGapMark = {
  reason:
    'The All Learners actions check courses.manage_learner_grading with the flag on, so staff-level roles run them; the change is still an open question in the PR',
  issue: 'https://github.com/openedx/openedx-platform/pull/39366',
};

/** The instructor v2 API base of the case's course. */
const v2 = ({ config, courseKey }: GapCaseContext) => instructorApiBase(config, courseKey);

/** The grading endpoints of the case's graded problem. */
const grading = (ctx: GapCaseContext) => `${v2(ctx)}/${ctx.graded!.problem.usageKey}/grading`;

/** The query that names the case's learner on the Single Learner endpoints. */
const forLearner = (ctx: GapCaseContext) =>
  `?${new URLSearchParams({ learner: ctx.learner!.identity.username })}`;

/** The learner search the Grading and Date Extensions tabs share (`LearnerView`). */
const learnerSearch = (ctx: GapCaseContext) =>
  getJson(ctx.actor, `${v2(ctx)}/learners/${encodeURIComponent(ctx.learner!.identity.username)}`);

const CASES: readonly StatusCase[] = [
  /**
   * G-13. On `master` the cohort list accepts forum roles on GET and checks
   * course `load` access (`c14af76030:openedx/core/djangoapps/course_groups/views.py:593`).
   * PR #39363 states that with the flag on "InstructorAuthzPermission is the
   * only permission check", lists the forum roles among the affected roles and
   * expects "A user with no AuthZ role: 403".
   */
  {
    id: 'G-13',
    does: 'lists the cohorts',
    setups: COMMUNITY_TA,
    needs: {},
    cohorts: true,
    requests: ({ actor, config, courseKey }) => ({
      'cohort list': () => getJson(actor, cohortApiUrls(config, courseKey).list),
    }),
    expected: { legacy: { 'cohort list': 200 }, authz: { 'cohort list': 403 } },
  },
  /**
   * G-14. On `master` the staff check answers `404`
   * (`c14af76030:openedx/core/djangoapps/course_groups/views.py:783`). With the
   * flag on AuthZ denies first, as PR #39363 states for a user with no AuthZ role.
   */
  {
    id: 'G-14',
    does: 'lists the members of a cohort',
    setups: COMMUNITY_TA,
    needs: { cohort: true },
    cohorts: true,
    requests: ({ actor, config, courseKey, cohort }) => ({
      'cohort members': () => getJson(actor, cohortApiUrls(config, courseKey).users(cohort!.id)),
    }),
    expected: { legacy: { 'cohort members': 404 }, authz: { 'cohort members': 403 } },
  },
  /** G-14. The cohort settings follow the same two checks (`c14af76030:...views.py:510`, `views.py:542-545`). */
  {
    id: 'G-14',
    does: 'reads the cohort settings',
    setups: COMMUNITY_TA,
    needs: {},
    cohorts: true,
    requests: ({ actor, config, courseKey }) => ({
      'cohort settings': () =>
        getJson(actor, `${config.baseUrls.lms}/api/cohorts/v1/settings/${courseKey}`),
    }),
    expected: { legacy: { 'cohort settings': 404 }, authz: { 'cohort settings': 403 } },
  },
  /**
   * G-15. On `master` staff need the forum Administrator role to list the team
   * (`c14af76030:lms/djangoapps/instructor/permissions.py:97-114`). PR #39365
   * lists `authz_staff` with "List members and roles: 200" with the flag on,
   * and `test_api_v2_authz.py:1371-1383` tests it.
   */
  {
    id: 'G-15',
    does: 'lists the course team',
    setups: COURSE_STAFF,
    needs: {},
    requests: (ctx) => ({ 'team list': () => getJson(ctx.actor, `${v2(ctx)}/team`) }),
    expected: { legacy: { 'team list': 403 }, authz: { 'team list': 200 } },
  },
  /**
   * G-17. On `master` the All Learners actions need instructor access on top of
   * the staff check (`c14af76030:lms/djangoapps/instructor/views/api_v2.py:3804-3805`).
   */
  {
    id: 'G-17',
    does: 'runs the All Learners reset and rescore',
    setups: COURSE_STAFF,
    needs: { gradedLearner: true },
    requests: (ctx) => ({
      'reset all': () => sendWrite(ctx.actor, ctx.config, 'POST', `${grading(ctx)}/attempts/reset`),
      'rescore all': () =>
        sendWrite(ctx.actor, ctx.config, 'POST', `${grading(ctx)}/scores/rescore`),
    }),
    expected: {
      legacy: { 'reset all': 403, 'rescore all': 403 },
      authz: { 'reset all': 403, 'rescore all': 403 },
    },
    gap: BULK_GRADING_GAP,
  },
  /**
   * G-18. openedx-authz#664 states that Course Limited Staff does not get
   * `manage_bulk_learner_grading` because "the legacy role cannot run grading
   * actions on all learners", but it does get `manage_learner_grading`, which
   * the views check.
   */
  {
    id: 'G-18',
    does: 'runs the All Learners reset and rescore',
    setups: LIMITED_STAFF,
    needs: { gradedLearner: true },
    requests: (ctx) => ({
      'reset all': () => sendWrite(ctx.actor, ctx.config, 'POST', `${grading(ctx)}/attempts/reset`),
      'rescore all': () =>
        sendWrite(ctx.actor, ctx.config, 'POST', `${grading(ctx)}/scores/rescore`),
    }),
    expected: {
      legacy: { 'reset all': 403, 'rescore all': 403 },
      authz: { 'reset all': 403, 'rescore all': 403 },
    },
    gap: BULK_GRADING_GAP,
  },
  /**
   * G-20. `VIEW_DASHBOARD` admits data researchers (`lms/djangoapps/instructor/permissions.py:75-80`),
   * and the compatibility fallback runs it with the flag on (`api_v2.py:2588-2590`).
   */
  {
    id: 'G-20',
    does: 'searches a learner',
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true },
    requests: (ctx) => ({ 'learner search': () => learnerSearch(ctx) }),
    expected: { legacy: { 'learner search': 200 }, authz: { 'learner search': 200 } },
  },
  /** G-20. PR #39362 keeps the data researcher's read of the extension list on purpose (`api_v2.py:649-651`). */
  {
    id: 'G-20',
    does: 'lists the date extensions',
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true },
    requests: (ctx) => ({
      'extension list': () =>
        getJson(
          ctx.actor,
          `${v2(ctx)}/unit_extensions?${new URLSearchParams({ email_or_username: ctx.learner!.identity.username })}`,
        ),
    }),
    expected: { legacy: { 'extension list': 200 }, authz: { 'extension list': 200 } },
  },
  /** G-20. `ProblemView` falls back to `VIEW_DASHBOARD` through its `permission_name` (`api_v2.py:2687-2691`). */
  {
    id: 'G-20',
    does: 'reads a problem with the learner score',
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true },
    requests: (ctx) => ({
      problem: () =>
        getJson(
          ctx.actor,
          `${v2(ctx)}/problems/${ctx.graded!.problem.usageKey}?${new URLSearchParams({ email_or_username: ctx.learner!.identity.username })}`,
        ),
    }),
    expected: { legacy: { problem: 200 }, authz: { problem: 200 } },
  },
  /** G-21. A date extension needs `GIVE_STUDENT_EXTENSION`, the staff level (`api_v2.py:508-510`). */
  {
    id: 'G-21',
    does: 'grants a date extension',
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true },
    requests: (ctx) => ({
      'grant extension': () =>
        sendWrite(ctx.actor, ctx.config, 'POST', `${v2(ctx)}/change_due_date`, {
          json: {
            email_or_username: ctx.learner!.identity.username,
            block_id: ctx.graded!.subsectionKey,
            due_datetime: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            reason: 'e2e gap extension',
          },
        }),
    }),
    expected: { legacy: { 'grant extension': 403 }, authz: { 'grant extension': 403 } },
  },
  /** G-21. A score override needs `OVERRIDE_GRADES`, the staff level (`api_v2.py:4106-4110`). */
  {
    id: 'G-21',
    does: "overrides the learner's score",
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true },
    requests: (ctx) => ({
      'override score': () =>
        sendWrite(ctx.actor, ctx.config, 'PUT', `${grading(ctx)}/scores${forLearner(ctx)}`, {
          json: { score: 1 },
        }),
    }),
    expected: { legacy: { 'override score': 403 }, authz: { 'override score': 403 } },
  },
  /** G-22. A beta tester has no staff access, which `VIEW_ENROLLMENTS` needs (`api_v2.py:2545-2547`). */
  {
    id: 'G-22',
    does: 'lists the enrollments',
    setups: BETA_TESTER,
    needs: {},
    requests: (ctx) => ({
      enrollments: () => getJson(ctx.actor, `${v2(ctx)}/enrollments?page_size=100`),
    }),
    expected: { legacy: { enrollments: 403 }, authz: { enrollments: 403 } },
  },
  /** G-22. Nor does it pass `VIEW_DASHBOARD`, which the learner search falls back to. */
  {
    id: 'G-22',
    does: 'searches a learner',
    setups: BETA_TESTER,
    needs: { gradedLearner: true },
    requests: (ctx) => ({ 'learner search': () => learnerSearch(ctx) }),
    expected: { legacy: { 'learner search': 403 }, authz: { 'learner search': 403 } },
  },
];

/**
 * One test per case and path. The cases of one path share a course per worker
 * with cohorts on and a graded problem, and each case adds its own learner.
 */
for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard fallback differences, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      CASES.forEach((gapCase, index) => {
        const setup = gapCase.setups[path];
        const gap = path === 'authz' ? gapCase.gap : undefined;

        test(
          `${gapCase.id} ${setup.name} ${gapCase.does}, ${path} path`,
          {
            tag: ['@regression', ...(gapCase.cohorts ? ['@cohorts'] : [])],
            annotation: gap ? [knownGap(gap.reason), issue(gap.issue)] : [],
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
            test.fail(gap !== undefined, `${gap?.reason}: ${gap?.issue}`);
            void studioAuthorSession;
            await withGapCase(
              {
                page,
                config,
                adminLms,
                authzMigrationMode,
                resyncStudioAuthor,
                roundTripLearner,
                newLearner,
              },
              {
                slot: `GF${path[0]}W${testInfo.parallelIndex}R${testInfo.retry}`,
                label: `${index}`,
                path,
                setup,
                content: { cohorts: true, gradedProblem: true },
                needs: gapCase.needs,
              },
              async (ctx) => {
                await expect
                  .poll(() => readStatuses(gapCase.requests(ctx)), {
                    timeout: TIMEOUTS.rbacMigration,
                  })
                  .toEqual(gapCase.expected[path]);
              },
            );
          },
        );
      });
    },
  );
}
