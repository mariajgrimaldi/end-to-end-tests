import type { APIRequestContext, APIResponse, Page } from '@playwright/test';

import { expect, test, type AdminLmsRunner, type RoundTripLearner } from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import {
  CSRF_HEADER,
  fetchCsrfToken,
  grantCourseTeamRole,
  instructorApiBase,
  listCourseTeam,
  type CourseTeamRoleV2,
} from '../../../src/api';
import { InstructorCourseTeamPage } from '../../../src/pages/lms/instructor/course-team.page';
import { issue, knownGap } from '../../../src/reporting';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import {
  expectedOutcomes,
  outcomeOf,
  readActions,
  type ActionProbes,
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
 * The Course Team tab per role and path (FR-4 of the openedx-authz#485 e2e spec;
 * actions F, G and H of the role matrix).
 *
 * Each case puts one actor in one role on a course of its own and acts on a
 * fresh `newLearner()` account. The API cases list the team (F), add the
 * account to the `staff` course role (G) and to the `Moderator` forum role (H),
 * then remove both roles again through the endpoint the MFE's Edit modal calls
 * (`DELETE …/team/<user>`). Every request reads as an outcome, and a denial must
 * carry `error_code: permission_denied` (NFR-3).
 *
 * The UI cases run on the AuthZ path, where the MFE reads the user's
 * permissions from openedx-authz: "Add Team Member" and the Edit button of the
 * "Actions" column appear exactly when the row may manage the team, and a row
 * that may only list it sees the view-only alert (T-36, T-37).
 */

/** The course role and the forum role the cases add and remove. */
const COURSE_ROLE: CourseTeamRoleV2 = 'staff';
const FORUM_ROLE: CourseTeamRoleV2 = 'Moderator';

/** The actions of this tab, in the order the cases run them. */
const TEAM_ACTIONS: readonly ActionId[] = ['F', 'G', 'H'];
const MANAGE_ACTIONS: readonly ActionId[] = ['G', 'H'];

/** The fixtures every case of this spec takes. */
interface CaseFixtures {
  readonly page: Page;
  readonly config: AppConfig;
  readonly adminLms: AdminLmsRunner;
  readonly authzMigrationMode: MigrationModeProbe | undefined;
  readonly resyncStudioAuthor: () => Promise<void>;
  readonly roundTripLearner: RoundTripLearner;
}

/**
 * The target's migration mode. Without an admin account there is none, and
 * every case skips at its first admin step before the mode matters.
 */
function modeOf(probe: MigrationModeProbe | undefined): MigrationMode {
  return probe?.mode ?? 'manual';
}

/** The migration capability a row needs, as a tag list the capability gate reads. */
function modeTags(row: MatrixRow): string[] {
  return row.mode === undefined ? [] : [row.mode];
}

/**
 * Creates the case's course (in an organization of its own when the row's role
 * reaches a whole organization), runs `before` as the author while the course
 * still has its legacy roles, puts the actor in the row's role, runs `body`, and
 * tears the row down.
 */
async function withRowCourse(
  fixtures: CaseFixtures,
  row: MatrixRow,
  slot: string,
  body: (ctx: RowSetupContext) => Promise<void>,
  before?: (courseKey: string) => Promise<void>,
): Promise<void> {
  const { page, config, adminLms, authzMigrationMode, resyncStudioAuthor, roundTripLearner } =
    fixtures;
  const org = needsOwnOrg(row) ? newOrgName(getRunId(), slot) : undefined;
  await resyncStudioAuthor();
  const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
  if (before !== undefined) await before(courseKey);
  const ctx: RowSetupContext = {
    config,
    author: page.request,
    adminLms,
    courseKey,
    org: org ?? config.org ?? courseKey.slice('course-v1:'.length).split('+')[0]!,
    mode: modeOf(authzMigrationMode),
    actor: roundTripLearner,
  };
  const setup = await setUpRow(row, ctx);
  try {
    await body(ctx);
  } finally {
    await tearDownRow(ctx, setup);
  }
}

/** Sends one course team write as `actor`, and returns the raw response. */
async function teamWrite(
  actor: APIRequestContext,
  config: AppConfig,
  method: 'POST' | 'DELETE',
  url: string,
  data: unknown,
): Promise<APIResponse> {
  const token = await fetchCsrfToken(actor, config);
  return actor.fetch(url, {
    method,
    data,
    headers: { [CSRF_HEADER]: token, Referer: config.baseUrls.lms, Accept: 'application/json' },
  });
}

/**
 * The probes of one case: listing the team and adding `target` to each role
 * (`added`), then removing it from each role (`removed`).
 */
function teamProbes(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  target: CaseLearner,
): { readonly added: ActionProbes; readonly removed: ActionProbes } {
  const team = `${instructorApiBase(config, courseKey)}/team`;
  const member = `${team}/${encodeURIComponent(target.identity.username)}`;
  const add = (role: CourseTeamRoleV2) => () =>
    teamWrite(actor, config, 'POST', team, {
      identifiers: [target.identity.username],
      role,
      action: 'allow',
    });
  const remove = (role: CourseTeamRoleV2) => () =>
    teamWrite(actor, config, 'DELETE', member, { roles: [role] });
  return {
    added: {
      F: () => actor.get(team, { headers: { Accept: 'application/json' } }),
      G: add(COURSE_ROLE),
      H: add(FORUM_ROLE),
    },
    removed: { G: remove(COURSE_ROLE), H: remove(FORUM_ROLE) },
  };
}

/** Both readings of a case: the listing and the additions, then the removals. */
async function readTeamActions(probes: ReturnType<typeof teamProbes>) {
  const added = await readActions(probes.added);
  const removed = await readActions(probes.removed);
  return { added, removed };
}

for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard course team, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        test(
          `${rowName(row)} lists and manages the team as the matrix allows`,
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
            const slot = `CT${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            const target = await newLearner();
            const fixtures = {
              page,
              config,
              adminLms,
              authzMigrationMode,
              resyncStudioAuthor,
              roundTripLearner,
            };
            await withRowCourse(fixtures, row, slot, async ({ courseKey }) => {
              const probes = teamProbes(roundTripLearner.request, config, courseKey, target);
              await expect
                .poll(() => readTeamActions(probes), { timeout: TIMEOUTS.rbacMigration })
                .toEqual({
                  added: expectedOutcomes(row, TEAM_ACTIONS),
                  removed: expectedOutcomes(row, MANAGE_ACTIONS),
                });
            });
          },
        );
      });
    },
  );
}

test.describe(
  'Instructor dashboard course team, AuthZ edge cases',
  { tag: [...DASHBOARD_AUTHZ_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * T-12 (openedx-authz#489): Course Staff, who may list the team and not manage
     * it, asks for the `instructor` role for themselves. The request is refused
     * with the standard denial, and reading the team afterwards shows the actor
     * with the `staff` role only.
     */
    test(
      'Course Staff cannot give themselves the instructor role',
      { tag: ['@regression'] },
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
        const row = rowsFor('authz').find((candidate) => candidate.role === 'courseStaff')!;
        const slot = `CTE${testInfo.parallelIndex}R${testInfo.retry}`;
        const actor = roundTripLearner;
        const fixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          roundTripLearner,
        };
        await withRowCourse(fixtures, row, slot, async ({ courseKey }) => {
          const readEscalation = async () => {
            const response = await teamWrite(
              actor.request,
              config,
              'POST',
              `${instructorApiBase(config, courseKey)}/team`,
              { identifiers: [actor.identity.username], role: 'instructor', action: 'allow' },
            );
            const team = await listCourseTeam(actor.request, config, courseKey);
            const own = team.find((member) => member.username === actor.identity.username);
            return {
              escalation: await outcomeOf('G', response),
              actorRoles: (own?.roles ?? []).map((role) => role.role),
            };
          };
          await expect
            .poll(readEscalation, { timeout: TIMEOUTS.rbacMigration })
            .toEqual({ escalation: 'denied', actorRoles: [COURSE_ROLE] });
        });
      },
    );

    /**
     * T-13: a Discussion Admin migrated to Course Staff keeps managing the forum
     * roles with the flag on, as the product intends. #39365 checks
     * `courses.manage_course_team` before any write, which Course Staff lacks, so
     * both requests are refused today.
     */
    const discussionAdmin = rowsFor('authz').find(
      (candidate) => candidate.role === 'discussionAdmin',
    )!;

    test(
      'a migrated Discussion Admin adds and removes forum roles',
      {
        tag: ['@regression', ...modeTags(discussionAdmin)],
        annotation: [
          knownGap(
            'IDASH-04-1: a Discussion Admin migrated to Course Staff loses forum role management, because #39365 requires courses.manage_course_team for every write',
          ),
          issue('https://github.com/openedx/openedx-platform/pull/39365'),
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
          roundTripLearner,
          newLearner,
        },
        testInfo,
      ) => {
        test.fail(
          true,
          'IDASH-04-1: forum role writes need courses.manage_course_team: https://github.com/openedx/openedx-platform/pull/39365',
        );
        void studioAuthorSession;
        const slot = `CTD${testInfo.parallelIndex}R${testInfo.retry}`;
        const target = await newLearner();
        const fixtures = {
          page,
          config,
          adminLms,
          authzMigrationMode,
          resyncStudioAuthor,
          roundTripLearner,
        };
        await withRowCourse(fixtures, discussionAdmin, slot, async ({ courseKey }) => {
          const probes = teamProbes(roundTripLearner.request, config, courseKey, target);
          const forumOnly = {
            added: { F: probes.added.F, H: probes.added.H },
            removed: { H: probes.removed.H },
          };
          await expect
            .poll(() => readTeamActions(forumOnly), { timeout: TIMEOUTS.rbacMigration })
            .toEqual({
              added: { F: 'allowed', H: 'allowed' },
              removed: { H: 'allowed' },
            });
        });
      },
    );
  },
);

/**
 * T-36 and T-37 for the Course Team tab: every AuthZ-path row that is offered
 * the tab opens it and finds another member listed, a `Moderator` the author
 * adds before the row is set up. "Add Team Member" and the member's Edit button
 * are present exactly when the row may manage the team (G and H, which the MFE
 * gates together on `courses.manage_course_team`), and the view-only alert is
 * shown exactly when the row may list the team (F) and not manage it.
 */
test.describe(
  'Instructor dashboard course team controls, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    rowsFor('authz').forEach((row: MatrixRow, index) => {
      if (!(row.tabs ?? []).includes('course_team')) return;

      test(
        `${rowName(row)} sees the course team controls it may use`,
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
          const slot = `CTU${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
          const member = (await newLearner()).identity.username;
          const fixtures = {
            page,
            config,
            adminLms,
            authzMigrationMode,
            resyncStudioAuthor,
            roundTripLearner,
          };
          await withRowCourse(
            fixtures,
            row,
            slot,
            async ({ courseKey }) => {
              const team = new InstructorCourseTeamPage(roundTripLearner.page, config);
              await team.gotoTab(courseKey);
              await team.rowFor(member).waitFor();
              const canManage = row.actions.G && row.actions.H;
              await expect
                .poll(async () => ({
                  addMember: await team.addMemberButton().count(),
                  edit: await team.editButtonFor(member).count(),
                  viewOnlyAlert: await team.viewOnlyAlert.count(),
                }))
                .toEqual({
                  addMember: canManage ? 1 : 0,
                  edit: canManage ? 1 : 0,
                  viewOnlyAlert: row.actions.F && !canManage ? 1 : 0,
                });
            },
            async (courseKey) => {
              await grantCourseTeamRole(page.request, config, courseKey, [member], FORUM_ROLE);
            },
          );
        },
      );
    });
  },
);
