import { expect, test } from '../../../src/fixtures';
import { TIMEOUTS } from '../../../src/config';
import { cohortApiUrls, instructorApiBase } from '../../../src/api';
import { DASHBOARD_AUTHZ_TAGS } from '../instructor-dashboard/helpers';
import { readCourseInfo } from '../instructor-dashboard/case-setup';
import {
  getJson,
  keysOf,
  withGapCase,
  type CaseNeeds,
  type GapCaseContext,
  type PathSetups,
} from './helpers';

/**
 * What an allowed caller reads from the endpoints that return learner or team
 * data (gap rows G-23 to G-30), on both paths. The flag changes who may call
 * these endpoints and leaves their serializers as they are on `master`
 * (`git diff c14af76030..6c7e956b57` touches only `CourseInformationSerializerV2`
 * in `lms/djangoapps/instructor/views/serializers_v2.py`), so each case asserts
 * the exact field set `master` returns. A response that exposes a field
 * `master` does not return fails the case.
 */

/** One read of one allowed caller, compared with the same expected reading on both paths. */
interface DataCase {
  readonly id: string;
  readonly does: string;
  readonly setups: PathSetups;
  readonly needs: CaseNeeds;
  readonly cohorts?: true;
  readonly read: (ctx: GapCaseContext) => Promise<unknown>;
  readonly expected: (ctx: GapCaseContext) => unknown;
}

/** A role held alone, as each path grants it. */
function single(
  name: string,
  legacy: 'instructor' | 'staff' | 'data_researcher',
  authz: string,
): PathSetups {
  return { legacy: { name, courseTeam: [legacy] }, authz: { name, authz: [authz] } };
}

const COURSE_ADMIN = single('Course Admin', 'instructor', 'course_admin');
const COURSE_STAFF = single('Course Staff', 'staff', 'course_staff');
const DATA_RESEARCHER = single(
  'Course Data Researcher',
  'data_researcher',
  'course_data_researcher',
);

/** The instructor v2 API base of the case's course. */
const v2 = ({ config, courseKey }: GapCaseContext) => instructorApiBase(config, courseKey);

/** The query that names the case's learner as the v2 reads take it. */
const learnerQuery = (ctx: GapCaseContext) =>
  new URLSearchParams({ email_or_username: ctx.learner!.identity.username }).toString();

/** The rows of a list response, which is either an array or a page with `results`. */
function rowsOf(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body as Record<string, unknown>[];
  const results = (body as { results?: unknown } | null)?.results;
  return Array.isArray(results) ? (results as Record<string, unknown>[]) : [];
}

/** Reads a JSON response as its status and body. */
async function readJson(
  ctx: GapCaseContext,
  url: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await getJson(ctx.actor, url);
  return { status: response.status(), body: response.ok() ? await response.json() : null };
}

/** Every distinct field set of a list's rows, so one row with an extra field shows up. */
const fieldSets = (rows: readonly Record<string, unknown>[]) => [
  ...new Set(rows.map((row) => keysOf(row).join(','))),
];

const CASES: readonly DataCase[] = [
  /** G-23. The cohort settings hold the settings id and `is_cohorted` only (`openedx/core/djangoapps/course_groups/views.py:86-104`). */
  {
    id: 'G-23',
    does: 'reads the cohort settings fields',
    setups: COURSE_STAFF,
    needs: {},
    cohorts: true,
    read: async (ctx) => {
      const { status, body } = await readJson(
        ctx,
        `${ctx.config.baseUrls.lms}/api/cohorts/v1/settings/${ctx.courseKey}`,
      );
      return { status, fields: keysOf(body) };
    },
    expected: () => ({ status: 200, fields: ['id', 'is_cohorted'] }),
  },
  /**
   * G-24. Each cohort member comes with username, email and full name
   * (`openedx/core/djangoapps/course_groups/serializers.py:10-22`), and the
   * list holds the cohort's members only.
   */
  {
    id: 'G-24',
    does: 'reads the cohort member fields',
    setups: COURSE_STAFF,
    needs: { cohort: true },
    cohorts: true,
    read: async (ctx) => {
      const { status, body } = await readJson(
        ctx,
        cohortApiUrls(ctx.config, ctx.courseKey).users(ctx.cohort!.id),
      );
      const rows = rowsOf(body);
      return { status, fields: fieldSets(rows), members: rows.map((row) => row.email) };
    },
    expected: (ctx) => ({
      status: 200,
      fields: ['email,name,username'],
      members: [ctx.learner!.identity.email],
    }),
  },
  /**
   * G-25. Each team member comes with username, email, first and last name and
   * roles (`lms/djangoapps/instructor/views/api_v2.py:3512-3524`). The Moderator
   * the author added before the setup is listed with that one role.
   */
  {
    id: 'G-25',
    does: 'reads the course team member fields',
    setups: COURSE_ADMIN,
    needs: { forumMember: true },
    read: async (ctx) => {
      const { status, body } = await readJson(ctx, `${v2(ctx)}/team?page_size=100`);
      const rows = rowsOf(body);
      const member = rows.find((row) => row.username === ctx.target!.identity.username);
      const roles = (member?.roles ?? []) as { role?: string }[];
      return {
        status,
        fields: fieldSets(rows),
        member: { email: member?.email, roles: roles.map((role) => role.role) },
      };
    },
    expected: (ctx) => ({
      status: 200,
      fields: ['email,first_name,last_name,roles,username'],
      member: { email: ctx.target!.identity.email, roles: ['Moderator'] },
    }),
  },
  /**
   * G-26. Each enrollment comes with username, full name, email, mode and the
   * beta tester flag (`lms/djangoapps/instructor/views/serializers_v2.py:1017-1028`).
   */
  {
    id: 'G-26',
    does: 'reads the enrollment fields',
    setups: COURSE_STAFF,
    needs: { gradedLearner: true },
    read: async (ctx) => {
      const { status, body } = await readJson(ctx, `${v2(ctx)}/enrollments?page_size=100`);
      const rows = rowsOf(body);
      const learner = rows.find((row) => row.username === ctx.learner!.identity.username);
      return { status, fields: fieldSets(rows), learnerEmail: learner?.email };
    },
    expected: (ctx) => ({
      status: 200,
      fields: ['email,full_name,is_beta_tester,mode,username'],
      learnerEmail: ctx.learner!.identity.email,
    }),
  },
  /**
   * G-27. The learner search returns username, email, full name, progress URL
   * and enrollment status (`api_v2.py:2640-2646`). PR #39362 keeps the data
   * researcher's access to it on purpose.
   */
  {
    id: 'G-27',
    does: 'reads the learner search fields',
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true },
    read: async (ctx) => {
      const { status, body } = await readJson(
        ctx,
        `${v2(ctx)}/learners/${encodeURIComponent(ctx.learner!.identity.username)}`,
      );
      const learner = body as { email?: unknown; is_enrolled?: unknown } | null;
      return {
        status,
        fields: keysOf(body),
        email: learner?.email,
        enrolled: learner?.is_enrolled,
      };
    },
    expected: (ctx) => ({
      status: 200,
      fields: ['email', 'full_name', 'is_enrolled', 'progress_url', 'username'],
      email: ctx.learner!.identity.email,
      enrolled: true,
    }),
  },
  /**
   * G-28. A problem read for a learner adds that learner's score and attempts
   * (`api_v2.py:2755-2788`), which the data researcher reads through
   * `VIEW_DASHBOARD` on both paths.
   */
  {
    id: 'G-28',
    does: "reads the problem fields with the learner's score",
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true },
    read: async (ctx) => {
      const { status, body } = await readJson(
        ctx,
        `${v2(ctx)}/problems/${ctx.graded!.problem.usageKey}?${learnerQuery(ctx)}`,
      );
      const problem = body as { current_score?: unknown; attempts?: unknown } | null;
      return {
        status,
        fields: keysOf(body),
        score: keysOf(problem?.current_score),
        attempts: keysOf(problem?.attempts),
      };
    },
    expected: () => ({
      status: 200,
      fields: ['attempts', 'breadcrumbs', 'current_score', 'id', 'name'],
      score: ['score', 'total'],
      attempts: ['current', 'total'],
    }),
  },
  /**
   * G-29. Each date extension comes with the learner's username, full name and
   * email, the unit and the new due date
   * (`lms/djangoapps/instructor/views/serializers_v2.py:709-731`). PR #39362
   * keeps the data researcher's read of this list on purpose.
   */
  {
    id: 'G-29',
    does: 'reads the date extension fields',
    setups: DATA_RESEARCHER,
    needs: { gradedLearner: true, extension: true },
    read: async (ctx) => {
      const { status, body } = await readJson(
        ctx,
        `${v2(ctx)}/unit_extensions?${learnerQuery(ctx)}`,
      );
      const rows = rowsOf(body);
      return { status, fields: fieldSets(rows), learners: rows.map((row) => row.email) };
    },
    expected: (ctx) => ({
      status: 200,
      fields: ['email,extended_due_date,full_name,unit_location,unit_title,username'],
      learners: [ctx.learner!.identity.email],
    }),
  },
  /**
   * G-30. The data researcher gets every Course Info field, enrollment counts
   * included, on both paths. PR #39402 states it for the AuthZ and the legacy
   * role ("As a Data Researcher (AuthZ or legacy role): 200, every field filled in").
   */
  {
    id: 'G-30',
    does: 'reads the Course Info fields',
    setups: DATA_RESEARCHER,
    needs: {},
    read: (ctx) => readCourseInfo(ctx.actor, ctx.config, ctx.courseKey),
    expected: () => ({ A: 'allowed', B: 'allowed' }),
  },
];

/**
 * One test per case and path. The cases of one path share a course per worker
 * with cohorts on and a graded problem, and each case adds its own learner.
 */
for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard response data, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      CASES.forEach((dataCase, index) => {
        const setup = dataCase.setups[path];

        test(
          `${dataCase.id} ${setup.name} ${dataCase.does}, ${path} path`,
          { tag: ['@regression', ...(dataCase.cohorts ? ['@cohorts'] : [])] },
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
                slot: `GD${path[0]}W${testInfo.parallelIndex}R${testInfo.retry}`,
                label: `${index}`,
                path,
                setup,
                content: { cohorts: true, gradedProblem: true },
                needs: dataCase.needs,
              },
              async (ctx) => {
                await expect
                  .poll(() => dataCase.read(ctx), { timeout: TIMEOUTS.rbacMigration })
                  .toEqual(dataCase.expected(ctx));
              },
            );
          },
        );
      });
    },
  );
}
