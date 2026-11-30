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
import { newOrgName } from '../transition/helpers';
import {
  expectedOutcomes,
  outcomeOf,
  readActions,
  sharedCaseCourse,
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
import {
  behavesAsLegacy,
  rowName,
  rowsFor,
  type ActionId,
  type DashboardPath,
  type MatrixRow,
} from './role-matrix';

/**
 * The Course Team tab per role and path (FR-4 of the openedx-authz#485 e2e spec;
 * actions F, G and H of the role matrix).
 *
 * Each case puts a fresh actor in one role on the course its row shares in the
 * worker and checks one action, so a difference on one action does not hide the
 * result of the others.
 * The API cases act on a fresh `newLearner()` account: one lists the team (F),
 * one adds the account to the `staff` course role and removes it again (G), and
 * one does the same with the `Moderator` forum role (H). Removals go through the
 * endpoint the MFE's Edit modal calls (`DELETE …/team/<user>`). Every request
 * reads as an outcome, and a denial must carry `error_code: permission_denied`
 * (NFR-3).
 *
 * The UI cases run on the AuthZ path, where the MFE reads the user's
 * permissions from openedx-authz: "Add Team Member" and the Edit button of the
 * "Actions" column appear exactly when the row may manage the team, and a row
 * that may only list it sees the view-only alert (T-36, T-37).
 */

/** The course role and the forum role the cases add and remove. */
const COURSE_ROLE: CourseTeamRoleV2 = 'staff';
const FORUM_ROLE: CourseTeamRoleV2 = 'Moderator';

/** The actions of this tab, one API case each. */
type TeamAction = Extract<ActionId, 'F' | 'G' | 'H'>;
const TEAM_ACTIONS: readonly TeamAction[] = ['F', 'G', 'H'];
/** The actions whose case also removes the role it added. */
const MANAGE_ACTIONS: readonly ActionId[] = ['G', 'H'];

/** What each action's case does, as its test title says it. */
const TEAM_ACTION_TITLES: Readonly<Record<TeamAction, string>> = {
  F: 'lists the course team',
  G: 'adds and removes a course role',
  H: 'adds and removes a forum role',
};

/**
 * A case's title: the row, what the case does and its action letters. On the
 * AuthZ path it marks the cases whose result is the role's result on `master`,
 * so a reader knows AuthZ does not decide them. The first letter is the action
 * that decides the case, and the only one this mark reads.
 */
function caseTitle(
  row: MatrixRow,
  path: DashboardPath,
  does: string,
  actions: readonly [ActionId, ...ActionId[]],
): string {
  const legacy = path === 'authz' && behavesAsLegacy(row, actions[0]);
  return `${rowName(row)} ${does} (${actions.join(', ')})${legacy ? ' [not migrated, behaves as on master]' : ''}`;
}

const FORUM_ROLE_GAP_ISSUE = 'https://github.com/openedx/openedx-platform/pull/39365';

/**
 * IDASH-04-1. The forum roles (H) are not migrated, so a row keeps its legacy
 * result there, but #39365 checks `courses.manage_course_team` before every
 * write to the team endpoint, forum roles included. With the flag on, a row
 * allowed H and not G (a Discussion Admin migrated to Course Staff, the Admin
 * role left unmigrated) is refused the forum roles.
 */
function forumRoleGap(row: MatrixRow): string | undefined {
  return row.path === 'authz' && row.actions.H && !row.actions.G
    ? 'IDASH-04-1: forum role writes need courses.manage_course_team with the flag on'
    : undefined;
}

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
 * Gets the course the row's cases share in this worker (in an organization of
 * its own when the row's role reaches a whole organization), runs `before` as
 * the author while the course still has its legacy roles, puts the actor in the
 * row's role, runs `body`, and tears the row down. Sharing the course saves
 * creating one per case. Each case acts on its own fresh accounts, and the
 * teardown turns the course override off again, so the next case of the row
 * starts from the same course state.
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
  const { courseKey } = await sharedCaseCourse(page.request, config, slot, org, {});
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

/**
 * Both readings of one action's case: the listing or the addition, then, for G
 * and H, the removal of the role just added. Reading one action keeps the case
 * independent of the others.
 */
async function readTeamAction(probes: ReturnType<typeof teamProbes>, action: ActionId) {
  const added = await readActions({ [action]: probes.added[action] });
  const removed = await readActions({ [action]: probes.removed[action] });
  return { added, removed };
}

/** What {@link readTeamAction} reads for `row` when `action` follows the matrix. */
function expectedTeamAction(row: MatrixRow, action: ActionId) {
  return {
    added: expectedOutcomes(row, [action]),
    removed: MANAGE_ACTIONS.includes(action) ? expectedOutcomes(row, [action]) : {},
  };
}

/**
 * One case per row and action, so each of F, G and H passes or fails on its
 * own. The forum role gap concerns H only, so only the H case carries it.
 */
for (const path of ['legacy', 'authz'] as const) {
  test.describe(
    `Instructor dashboard course team, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        TEAM_ACTIONS.forEach((action) => {
          const gap = action === 'H' ? forumRoleGap(row) : undefined;

          test(
            `${caseTitle(row, path, TEAM_ACTION_TITLES[action], [action])}`,
            {
              tag: ['@regression', ...modeTags(row)],
              annotation: gap ? [knownGap(gap), issue(FORUM_ROLE_GAP_ISSUE)] : [],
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
              test.fail(gap !== undefined, `${gap}: ${FORUM_ROLE_GAP_ISSUE}`);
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
                  .poll(() => readTeamAction(probes, action), { timeout: TIMEOUTS.rbacMigration })
                  .toEqual(expectedTeamAction(row, action));
              });
            },
          );
        });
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
  },
);

/** Whether the MFE offers `row` the controls that manage the team (G and H together). */
function canManageTeam(row: MatrixRow): boolean {
  return row.actions.G && row.actions.H;
}

/**
 * One UI case of the Course Team tab: the actions it checks, with the deciding
 * one first, what its title says it does, the controls it counts and the counts
 * the matrix expects.
 */
interface ControlCase {
  readonly actions: readonly [ActionId, ...ActionId[]];
  readonly does: string;
  readonly read: (
    team: InstructorCourseTeamPage,
    member: string,
  ) => Promise<Record<string, number>>;
  readonly expected: (row: MatrixRow) => Record<string, number>;
}

/**
 * The UI cases, split by the action that decides each control. The view-only
 * alert depends on F and on G and H together, and goes with F because it is
 * the alert a row that may only list the team sees. "Add Team Member" and the
 * Edit button go in one case for G and H, because the MFE gates both actions
 * together on `courses.manage_course_team` and cannot show one without the
 * other. G decides that case: H is not migrated, so G's permission is the one
 * the MFE reads.
 */
const CONTROL_CASES: readonly ControlCase[] = [
  {
    actions: ['F'],
    does: 'lists the course team with the view-only alert it may see',
    read: async (team) => ({ viewOnlyAlert: await team.viewOnlyAlert.count() }),
    expected: (row) => ({ viewOnlyAlert: row.actions.F && !canManageTeam(row) ? 1 : 0 }),
  },
  {
    actions: ['G', 'H'],
    does: 'sees the add and edit team controls it may use',
    read: async (team, member) => ({
      addMember: await team.addMemberButton().count(),
      edit: await team.editButtonFor(member).count(),
    }),
    expected: (row) => {
      const shown = canManageTeam(row) ? 1 : 0;
      return { addMember: shown, edit: shown };
    },
  },
];

/**
 * T-36 and T-37 for the Course Team tab: every AuthZ-path row that is offered
 * the tab opens it and finds another member listed, a `Moderator` the author
 * adds before the row is set up. Each row gets one case per entry of
 * {@link CONTROL_CASES}, so the view-only alert and the management controls
 * pass or fail on their own.
 */
test.describe(
  'Instructor dashboard course team controls, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    rowsFor('authz').forEach((row: MatrixRow, index) => {
      if (!(row.tabs ?? []).includes('course_team')) return;

      CONTROL_CASES.forEach((controls) => {
        test(
          `${caseTitle(row, 'authz', controls.does, controls.actions)}`,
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
                await expect
                  .poll(() => controls.read(team, member))
                  .toEqual(controls.expected(row));
              },
              async (courseKey) => {
                await grantCourseTeamRole(page.request, config, courseKey, [member], FORUM_ROLE);
              },
            );
          },
        );
      });
    });
  },
);
