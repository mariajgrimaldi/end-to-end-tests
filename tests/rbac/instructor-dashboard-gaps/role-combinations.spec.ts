import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS } from '../../../src/config';
import { cohortApiUrls, instructorApiBase, type CourseTeamRoleV2 } from '../../../src/api';
import { issue, knownGap } from '../../../src/reporting';
import { DASHBOARD_AUTHZ_TAGS } from '../instructor-dashboard/helpers';
import {
  getJson,
  readStatuses,
  sendWrite,
  withGapCase,
  type CaseNeeds,
  type GapCaseContext,
  type KnownGapMark,
  type PathSetups,
  type StatusCase,
} from './helpers';

/**
 * Users who hold more than one role on a course, or an organization role next
 * to a course role (gap rows G-1 to G-11). With the flag on, a user who holds
 * Course Limited Staff, Course Data Researcher or Course Beta Tester falls back
 * to the full legacy check whenever AuthZ denies, and that check counts every
 * other legacy and forum role the user holds
 * (`lms/djangoapps/instructor/authz/api.py:61-70`). A single-role matrix cannot
 * show what that fallback adds, so each case here puts one actor in a whole
 * role combination and checks one capability on both paths.
 *
 * The expected result is the `master` result for the same user. Where the
 * flag-on code differs and no PR states the change, the AuthZ path test asserts
 * the `master` result and is marked `test.fail` with the issue that reports it.
 */

/** The roles that fall back to the legacy check with the flag on, as each path grants them. */
const COMPAT_ROLES = [
  { name: 'Course Beta Tester', legacy: 'beta', authz: 'course_beta_tester' },
  { name: 'Course Data Researcher', legacy: 'data_researcher', authz: 'course_data_researcher' },
] as const satisfies readonly {
  name: string;
  legacy: CourseTeamRoleV2;
  authz: string;
}[];

/** The forum roles that the legacy cohort read check accepts (`legacy.py:130-150`). */
const FORUM_ROLES = ['Community TA', 'Moderator', 'Administrator'] as const;

/** A compatibility role plus a forum role, as each path grants it. */
function compatWithForum(
  compat: (typeof COMPAT_ROLES)[number],
  forum: (typeof FORUM_ROLES)[number],
): PathSetups {
  const name = `${compat.name} and ${forum}`;
  return {
    legacy: { name, courseTeam: [compat.legacy, forum] },
    authz: { name, courseTeam: [forum], authz: [compat.authz] },
  };
}

/** Course Beta Tester plus one forum role, the setup of the single-combination cohort rows. */
const betaWith = (forum: (typeof FORUM_ROLES)[number]): PathSetups =>
  compatWithForum(COMPAT_ROLES[0], forum);

/**
 * The cohort read the compatibility fallback opens to forum roles. Reported in
 * https://github.com/openedx/openedx-platform/pull/39363#discussion_r4757453702,
 * where the flag-off result is `404` and the flag-on result `200`.
 */
const COHORT_STAFF_CHECK_GAP: KnownGapMark = {
  reason:
    'With the flag on, CohortSettings and CohortUsers skip the staff check, and the compatibility fallback runs has_cohort_view_access, which accepts forum roles',
  issue: 'https://github.com/openedx/openedx-platform/pull/39363#discussion_r4757453702',
};

/**
 * Course Staff is refused forum role writes with the flag on, since only Course
 * Admin holds `courses.manage_course_team` and Course Staff has no compatibility
 * permission. PR #39365 lists Course Staff as unable to add members and says
 * nothing about forum roles, which legacy staff with the forum Administrator
 * role could grant on `master`.
 */
const FORUM_ROLE_WRITE_GAP: KnownGapMark = {
  reason:
    'Course Staff with the forum Administrator role cannot grant forum roles with the flag on, since the endpoint checks courses.manage_course_team',
  issue: 'https://github.com/openedx/openedx-platform/pull/39365',
};

/** Reads the cohort settings the Cohorts tab reads (`CohortSettings` GET). */
const cohortSettings = ({ actor, config, courseKey }: GapCaseContext) =>
  getJson(actor, `${config.baseUrls.lms}/api/cohorts/v1/settings/${courseKey}`);

/** Lists the members of the case's cohort (`CohortUsers` GET). */
const cohortUsers = ({ actor, config, courseKey, cohort }: GapCaseContext) =>
  getJson(actor, cohortApiUrls(config, courseKey).users(cohort!.id));

/** The course team endpoint of the Course Team tab. */
const teamUrl = ({ config, courseKey }: GapCaseContext) =>
  `${instructorApiBase(config, courseKey)}/team`;

/** Grants `role` to the case's target account through the course team endpoint. */
const grantToTarget = (ctx: GapCaseContext, role: CourseTeamRoleV2) =>
  sendWrite(ctx.actor, ctx.config, 'POST', teamUrl(ctx), {
    json: { identifiers: [ctx.target!.identity.username], role, action: 'allow' },
  });

/** The enrollment list of the Enrollments tab (`CourseEnrollmentsView` GET). */
const enrollments = ({ actor, config, courseKey }: GapCaseContext) =>
  getJson(actor, `${instructorApiBase(config, courseKey)}/enrollments?page_size=100`);

const COHORT_READ: CaseNeeds = { cohort: true };

const CASES: readonly StatusCase[] = [
  /**
   * G-1. On `master` the cohort settings view lets forum roles through its
   * permission and then runs the course staff check, which answers `404`
   * (`c14af76030:openedx/core/djangoapps/course_groups/views.py:510`). With the
   * flag on the staff check is skipped (`views.py:449-450`).
   */
  ...COMPAT_ROLES.flatMap((compat) =>
    FORUM_ROLES.map((forum): StatusCase => ({
      id: 'G-1',
      does: 'reads the cohort settings',
      setups: compatWithForum(compat, forum),
      needs: {},
      cohorts: true,
      requests: (ctx) => ({ 'cohort settings': () => cohortSettings(ctx) }),
      expected: { legacy: { 'cohort settings': 404 }, authz: { 'cohort settings': 404 } },
      gap: COHORT_STAFF_CHECK_GAP,
    })),
  ),
  /**
   * G-2. The cohort member list returns each member's username, email and full
   * name (`openedx/core/djangoapps/course_groups/serializers.py:10-22`). On
   * `master` the staff check answers `404`
   * (`c14af76030:openedx/core/djangoapps/course_groups/views.py:783`).
   */
  ...COMPAT_ROLES.flatMap((compat) =>
    FORUM_ROLES.map((forum): StatusCase => ({
      id: 'G-2',
      does: 'lists the members of a cohort',
      setups: compatWithForum(compat, forum),
      needs: COHORT_READ,
      cohorts: true,
      requests: (ctx) => ({ 'cohort members': () => cohortUsers(ctx) }),
      expected: { legacy: { 'cohort members': 404 }, authz: { 'cohort members': 404 } },
      gap: COHORT_STAFF_CHECK_GAP,
    })),
  ),
  /**
   * G-3. The cohort list keeps its course `load` check on both paths, which a
   * forum role passes, so the fallback gives the same `200` as `master`
   * (`views.py:629-633, 639`).
   */
  {
    id: 'G-3',
    does: 'lists the cohorts',
    setups: betaWith('Administrator'),
    needs: {},
    cohorts: true,
    requests: ({ actor, config, courseKey }) => ({
      'cohort list': () => getJson(actor, cohortApiUrls(config, courseKey).list),
    }),
    expected: { legacy: { 'cohort list': 200 }, authz: { 'cohort list': 200 } },
  },
  /**
   * G-4. The LMS cohort settings view keeps its course staff check as the
   * fallback (`_legacy_cohort_staff_access`, `views.py:123-154`), so the forum
   * role does not open it on either path.
   */
  {
    id: 'G-4',
    does: 'reads the cohort settings through the LMS cohort settings view',
    setups: betaWith('Community TA'),
    needs: {},
    cohorts: true,
    requests: ({ actor, config, courseKey }) => ({
      'settings view': () => getJson(actor, cohortApiUrls(config, courseKey).studioSettings),
    }),
    expected: { legacy: { 'settings view': 404 }, authz: { 'settings view': 404 } },
  },
  /**
   * G-5. Cohort writes never accepted forum roles, since `master` allowed them
   * on GET only (`c14af76030:openedx/core/djangoapps/course_groups/permissions.py:23-38`),
   * and the flag-on fallback is `has_cohort_manage_access` (`legacy.py:108-127`).
   */
  {
    id: 'G-5',
    does: 'creates a cohort and adds a learner to one',
    setups: betaWith('Community TA'),
    needs: COHORT_READ,
    cohorts: true,
    requests: (ctx) => {
      const urls = cohortApiUrls(ctx.config, ctx.courseKey);
      return {
        'create a cohort': () =>
          sendWrite(ctx.actor, ctx.config, 'POST', urls.create, {
            json: { name: `E2E gap actor cohort ${ctx.courseKey}`, assignment_type: 'manual' },
          }),
        'add a learner': () =>
          sendWrite(ctx.actor, ctx.config, 'POST', urls.users(ctx.cohort!.id), {
            json: { users: [ctx.learner!.identity.username] },
          }),
      };
    },
    expected: {
      legacy: { 'create a cohort': 403, 'add a learner': 403 },
      authz: { 'create a cohort': 403, 'add a learner': 403 },
    },
  },
  /**
   * G-6. On `master` staff with the forum Administrator role pass
   * `CourseTeamPermission` and may grant forum roles
   * (`c14af76030:lms/djangoapps/instructor/permissions.py:97-114`). With the
   * flag on the endpoint needs `courses.manage_course_team`
   * (`api_v2.py:3557`), which Course Staff lacks.
   */
  {
    id: 'G-6',
    does: 'grants the Moderator forum role',
    setups: {
      legacy: { name: 'Course Staff and Administrator', courseTeam: ['staff', 'Administrator'] },
      authz: {
        name: 'Course Staff and Administrator',
        courseTeam: ['Administrator'],
        authz: ['course_staff'],
      },
    },
    needs: { target: true },
    requests: (ctx) => ({ 'grant Moderator': () => grantToTarget(ctx, 'Moderator') }),
    expected: { legacy: { 'grant Moderator': 200 }, authz: { 'grant Moderator': 200 } },
    gap: FORUM_ROLE_WRITE_GAP,
  },
  /**
   * G-7. The same user as G-6 who also holds Course Beta Tester. AuthZ denies,
   * the beta tester's compatibility permission sends the check to
   * `has_course_team_access`, and staff with the forum Administrator role pass
   * it (`legacy.py:89-105`), which gives the `master` result back.
   */
  {
    id: 'G-7',
    does: 'grants the Moderator forum role',
    setups: {
      legacy: {
        name: 'Course Staff, Administrator and Course Beta Tester',
        courseTeam: ['staff', 'Administrator', 'beta'],
      },
      authz: {
        name: 'Course Staff, Administrator and Course Beta Tester',
        courseTeam: ['Administrator'],
        authz: ['course_staff', 'course_beta_tester'],
      },
    },
    needs: { target: true },
    requests: (ctx) => ({ 'grant Moderator': () => grantToTarget(ctx, 'Moderator') }),
    expected: { legacy: { 'grant Moderator': 200 }, authz: { 'grant Moderator': 200 } },
  },
  /**
   * G-8. Limited staff counts as staff in the legacy check
   * (`common/djangoapps/student/roles.py:749-753`), so with the forum
   * Administrator role it passes `has_course_team_access` on both paths.
   */
  {
    id: 'G-8',
    does: 'lists the course team',
    setups: limitedStaffWithAdministrator(),
    needs: {},
    requests: (ctx) => ({ 'team list': () => getJson(ctx.actor, teamUrl(ctx)) }),
    expected: { legacy: { 'team list': 200 }, authz: { 'team list': 200 } },
  },
  /** G-8. Forum role writes need only the team access the setup passes (`api_v2.py:3557`). */
  {
    id: 'G-8',
    does: 'grants the Moderator forum role',
    setups: limitedStaffWithAdministrator(),
    needs: { target: true },
    requests: (ctx) => ({ 'grant Moderator': () => grantToTarget(ctx, 'Moderator') }),
    expected: { legacy: { 'grant Moderator': 200 }, authz: { 'grant Moderator': 200 } },
  },
  /**
   * G-8. A course role also needs instructor access, which `_can_manage_course_roles`
   * checks on both paths (`api_v2.py:3273-3286`), so the grant is refused.
   */
  {
    id: 'G-8',
    does: 'grants the staff course role',
    setups: limitedStaffWithAdministrator(),
    needs: { target: true },
    requests: (ctx) => ({ 'grant staff': () => grantToTarget(ctx, 'staff') }),
    expected: { legacy: { 'grant staff': 403 }, authz: { 'grant staff': 403 } },
  },
  /**
   * G-9. A beta tester has no staff access, so the forum Administrator role
   * does not open the course team on either path (`legacy.py:89-105`).
   */
  {
    id: 'G-9',
    does: 'lists the course team',
    setups: betaWith('Administrator'),
    needs: {},
    requests: (ctx) => ({ 'team list': () => getJson(ctx.actor, teamUrl(ctx)) }),
    expected: { legacy: { 'team list': 403 }, authz: { 'team list': 403 } },
  },
  /**
   * G-10. A course override migrates only the course's own role rows
   * (openedx-authz `handlers.py:322`, `engine/utils.py:283-290`), so an
   * organization staff row stays legacy-only. PR #39365 states that with the
   * flag on "only AuthZ is consulted, except for the legacy roles that
   * openedx-authz maps without dashboard permissions", and PR #39403 lists
   * "No role: 403 on all four", so the AuthZ path asserts `403`.
   */
  {
    id: 'G-10',
    does: 'lists the enrollments',
    setups: {
      legacy: { name: 'Organization staff', orgRole: 'staff' },
      authz: { name: 'Organization staff', orgRole: 'staff' },
    },
    needs: {},
    requests: (ctx) => ({ enrollments: () => enrollments(ctx) }),
    expected: { legacy: { enrollments: 200 }, authz: { enrollments: 403 } },
  },
  /**
   * G-11. The same organization staff with Course Beta Tester on the course:
   * the beta tester's compatibility permission runs `VIEW_ENROLLMENTS`, which
   * reads organization roles (`lms/djangoapps/courseware/rules.py:174-178`), so
   * the `master` result comes back.
   */
  {
    id: 'G-11',
    does: 'lists the enrollments',
    setups: {
      legacy: {
        name: 'Organization staff and Course Beta Tester',
        orgRole: 'staff',
        courseTeam: ['beta'],
      },
      authz: {
        name: 'Organization staff and Course Beta Tester',
        orgRole: 'staff',
        authz: ['course_beta_tester'],
      },
    },
    needs: {},
    requests: (ctx) => ({ enrollments: () => enrollments(ctx) }),
    expected: { legacy: { enrollments: 200 }, authz: { enrollments: 200 } },
  },
];

/** Course Limited Staff plus the forum Administrator role, as each path grants it. */
function limitedStaffWithAdministrator(): PathSetups {
  const name = 'Course Limited Staff and Administrator';
  return {
    legacy: { name, courseTeam: ['limited_staff', 'Administrator'] },
    authz: { name, courseTeam: ['Administrator'], authz: ['course_limited_staff'] },
  };
}

/**
 * One test per case and path. The cases of one path share a course per worker
 * with cohorts on, except an organization role case, which builds its course in
 * an organization of its own so the role reaches no other course.
 */
for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard role combinations, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      CASES.forEach((gapCase, index) => {
        const setup = gapCase.setups[path];
        const gap = path === 'authz' ? gapCase.gap : undefined;
        const slotPrefix = setup.orgRole === undefined ? `GC${path[0]}` : `GO${path[0]}${index}`;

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
            const slot = `${slotPrefix}W${testInfo.parallelIndex}R${testInfo.retry}`;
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
                slot,
                label: `${index}`,
                path,
                setup,
                content: { cohorts: true },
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
