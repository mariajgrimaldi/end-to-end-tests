import type { APIRequestContext } from '@playwright/test';

import {
  expect,
  test,
  type AdminLmsRunner,
  type RbacCastPart,
  type StudioLearner,
} from '../../../src/fixtures';
import { TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import {
  AUTHZ_COURSE_AUTHORING_FLAG,
  assignRole,
  clearCourseFlagOverride,
  clearOrgFlagOverride,
  countMigrationRuns,
  enrollInCourseViaApi,
  fetchWaffleFlagStates,
  grantCourseTeamRole,
  grantLegacyRole,
  hasCompletedMigrationRun,
  isAuthzEnabledForCourse,
  revokeLegacyRole,
  setCourseFlagOverride,
  setOrgFlagOverride,
} from '../../../src/api';
import {
  disableAuthzForCourse,
  enableAuthzForCourse,
  type MigrationMode,
} from '../../../src/steps';
import { migrationCourse, newOrgName } from '../transition/helpers';
import {
  courseTeamListProbe,
  enrollmentsProbe,
  expectedOutcomes,
  readActions,
  readCourseInfo,
} from './case-setup';
import { DASHBOARD_AUTHZ_TAGS, orgScope, roleSetupOf } from './helpers';
import { rowsFor, type ActionId, type MatrixRole, type MatrixRow } from './role-matrix';

/**
 * Turning `authz.enable_course_authoring` on and off for a course whose team
 * already holds its roles (FR-8 and NFR-5 of the openedx-authz#485 e2e spec,
 * test plan T-21 to T-25), through a course override and through an org
 * override, in automatic and in manual migration mode.
 *
 * Each case builds one course (in an organization of its own when it changes an
 * org override), gives every member its role with the flag off, and reads each
 * member's actions after every change. A member gets the matrix row of the role
 * it holds after the change. In automatic mode the migration moves each legacy
 * role to its AuthZ equivalent and the rollback moves it back. In manual mode
 * nothing moves, so a legacy role without an AuthZ assignment gets that row
 * while the flag is on.
 *
 * Every member reads actions A and B (one request to the dashboard model), C
 * (the enrollment list) and F (the course team list). They are read-only, so a
 * phase can be read again without undoing anything, and together they tell the
 * rows of this spec apart. A and B show whether the member reaches the dashboard
 * at all, C sets Data Researcher apart from Staff, and F sets the Staff role,
 * Org Staff and Course Editor apart from what they become with the flag on. The
 * tab specs cover the other actions of each row on a course whose flag does not
 * change.
 *
 * Mode-only cases carry `@authz-auto-migration` or `@authz-manual-migration`,
 * so the capability gate runs each in the mode it describes. The case of a
 * course override that opposes an org override holds in both modes.
 */

/** The actions every member reads after each change. */
const FLAG_ACTIONS: readonly ActionId[] = ['A', 'B', 'C', 'F'];

/** A member of a case's course: the role it holds with the flag off, and who plays it. */
interface Member {
  readonly role: MatrixRole;
  /** The cast part that plays the role, or none for a fresh account of the case's own. */
  readonly part?: RbacCastPart;
}

/** A member with the account that plays it. */
interface Actor {
  readonly role: MatrixRole;
  readonly request: APIRequestContext;
  readonly identity: { readonly username: string; readonly email: string };
}

/**
 * The course team of the course override cases in automatic mode: every legacy
 * course role, two AuthZ roles assigned while the flag is off (Course Staff,
 * which has a legacy equivalent, and Course Editor, which has none), and an
 * enrolled learner. Discussion Admin, CCX Coach and Course Editor have no cast
 * part, so each case registers its own account for them.
 */
const AUTOMATIC_COURSE_TEAM: readonly Member[] = [
  { role: 'adminRole', part: 'instructor' },
  { role: 'staffRole', part: 'staff' },
  { role: 'discussionAdmin' },
  { role: 'limitedStaffRole', part: 'limitedStaff' },
  { role: 'dataResearcherRole', part: 'dataResearcher' },
  { role: 'betaTesterRole', part: 'beta' },
  { role: 'ccxCoachRole' },
  { role: 'courseStaff', part: 'courseStaff' },
  { role: 'courseEditor' },
  { role: 'learner', part: 'learner' },
];

/**
 * The course team of the manual mode case: the two legacy roles the matrix gives
 * a row without an AuthZ assignment, and Course Staff, whose AuthZ assignment
 * keeps its access while the flag is on.
 */
const MANUAL_COURSE_TEAM: readonly Member[] = [
  { role: 'adminRole', part: 'instructor' },
  { role: 'staffRole', part: 'staff' },
  { role: 'courseStaff', part: 'courseStaff' },
];

/** The legacy org roles, which only an org override moves. */
const ORG_TEAM: readonly Member[] = [
  { role: 'orgStaff', part: 'orgStaff' },
  { role: 'orgInstructor', part: 'orgInstructor' },
];

/** Two legacy course roles whose results tell the legacy path from the AuthZ path in either mode. */
const OPPOSING_OVERRIDE_TEAM: readonly Member[] = [
  { role: 'adminRole', part: 'instructor' },
  { role: 'staffRole', part: 'staff' },
];

/**
 * The AuthZ role the automatic migration gives each legacy role
 * (`LEGACY_COURSE_ROLE_EQUIVALENCES` in openedx-authz), for the legacy roles
 * whose AuthZ equivalent has a plain row in the matrix. Discussion Admin and
 * CCX Coach have a `migrated` row of their own.
 */
const MIGRATES_TO: Partial<Readonly<Record<MatrixRole, MatrixRole>>> = {
  adminRole: 'courseAdmin',
  staffRole: 'courseStaff',
  limitedStaffRole: 'courseLimitedStaff',
  dataResearcherRole: 'courseDataResearcher',
  betaTesterRole: 'courseBetaTester',
  orgInstructor: 'orgWideCourseAdmin',
  orgStaff: 'orgWideCourseStaff',
};

/** The legacy path row of `role`. */
function legacyRow(role: MatrixRole): MatrixRow {
  const row = rowsFor('legacy').find((candidate) => candidate.role === role);
  if (row === undefined) throw new Error(`The role matrix has no legacy path row for ${role}`);
  return row;
}

/**
 * The AuthZ path row a member that held `role` with the flag off gets once the
 * flag is on. It is the `migrated` or `unmigrated` row of that legacy role when
 * the matrix has one for the mode, and otherwise the row of the role the
 * automatic migration moves it to, or of the role itself.
 */
function rowWithFlagOn(role: MatrixRole, mode: MigrationMode): MatrixRow {
  const rows = rowsFor('authz');
  const origin = mode === 'automatic' ? 'migrated' : 'unmigrated';
  const target = (mode === 'automatic' ? MIGRATES_TO[role] : undefined) ?? role;
  const row =
    rows.find((candidate) => candidate.origin === origin && candidate.legacyRole === role) ??
    rows.find((candidate) => candidate.origin === undefined && candidate.role === target);
  if (row === undefined) {
    throw new Error(`The role matrix has no AuthZ path row for ${role} in ${mode} mode`);
  }
  return row;
}

/** One account per member: the cast part that plays it, or a fresh account. */
async function castMembers(
  members: readonly Member[],
  rbacCast: (
    part: RbacCastPart,
  ) => Promise<{ request: APIRequestContext; identity: Actor['identity'] }>,
  newLearner: () => Promise<StudioLearner>,
): Promise<Actor[]> {
  const actors: Actor[] = [];
  for (const member of members) {
    const account = member.part === undefined ? await newLearner() : await rbacCast(member.part);
    actors.push({ role: member.role, request: account.request, identity: account.identity });
  }
  return actors;
}

/**
 * Gives each actor the part of its role that needs no admin: the legacy course
 * roles and forum roles through the instructor course team API, as the worker
 * author, and the learner's enrollment.
 */
async function grantCourseRoles(
  author: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  actors: readonly Actor[],
): Promise<void> {
  for (const actor of actors) {
    const setup = roleSetupOf(actor.role);
    if (setup.kind === 'enrollment') await enrollInCourseViaApi(actor.request, config, courseKey);
    if (setup.kind === 'courseTeam') {
      for (const role of setup.roles) {
        await grantCourseTeamRole(author, config, courseKey, [actor.identity.email], role);
      }
    }
  }
}

/**
 * Gives each actor the part of its role that needs the admin, in the caller's
 * admin session: the legacy org roles through the Django admin and the AuthZ
 * assignments through the openedx-authz REST API. Returns the primary key of
 * each org role row.
 */
async function grantAdminRoles(
  session: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  org: string,
  actors: readonly Actor[],
): Promise<string[]> {
  const orgRolePks: string[] = [];
  for (const actor of actors) {
    const setup = roleSetupOf(actor.role);
    if (setup.kind === 'orgRole') {
      orgRolePks.push(
        await grantLegacyRole(session, config, {
          email: actor.identity.email,
          org,
          role: setup.role,
        }),
      );
    }
    if (setup.kind === 'authz') {
      await assignRole(session, config, {
        role: setup.role,
        scopes: [setup.scope === 'org' ? orgScope(org) : courseKey],
        users: [actor.identity.username],
      });
    }
  }
  return orgRolePks;
}

/** One actor's outcome of each of {@link FLAG_ACTIONS}. */
async function readMember(actor: Actor, config: AppConfig, courseKey: string) {
  return {
    ...(await readCourseInfo(actor.request, config, courseKey)),
    ...(await readActions({
      C: enrollmentsProbe(actor.request, config, courseKey),
      F: courseTeamListProbe(actor.request, config, courseKey),
    })),
  };
}

/**
 * Checks that every actor reads the outcomes of the row `rowOf` gives its role.
 * The actors read at the same time, since every request is a read, and their
 * readings are compared together, so a failure names each member and cell that
 * moved.
 */
async function expectRows(
  actors: readonly Actor[],
  config: AppConfig,
  courseKey: string,
  rowOf: (role: MatrixRole) => MatrixRow,
): Promise<void> {
  const expected = Object.fromEntries(
    actors.map((actor) => [actor.role, expectedOutcomes(rowOf(actor.role), FLAG_ACTIONS)]),
  );
  await expect
    .poll(
      async () => {
        const readings = await Promise.all(
          actors.map((actor) => readMember(actor, config, courseKey)),
        );
        return Object.fromEntries(actors.map((actor, index) => [actor.role, readings[index]]));
      },
      { timeout: TIMEOUTS.rbacMigration },
    )
    .toEqual(expected);
}

/** The organization of a course key. */
const orgOf = (courseKey: string): string => courseKey.slice('course-v1:'.length).split('+')[0]!;

/** Turns a scope's flag on and off, each in one admin session. */
interface FlagSwitch<On> {
  readonly on: () => Promise<On>;
  readonly off: () => Promise<void>;
}

/**
 * Runs `phases` with a switch for the course override of `courseKey`, and turns
 * the flag off afterwards when a failure left it on. `on` returns whether the
 * flag is on and how many forward migration runs the course has recorded, in
 * any status.
 */
async function withCourseFlag(
  adminLms: AdminLmsRunner,
  config: AppConfig,
  courseKey: string,
  mode: MigrationMode,
  note: string,
  phases: (flag: FlagSwitch<{ enabled: boolean; forwardRuns: number }>) => Promise<void>,
): Promise<void> {
  let flagOn = false;
  const off = async () => {
    await adminLms((session) => disableAuthzForCourse(session, config, courseKey, { mode }));
    flagOn = false;
  };
  const on = () =>
    adminLms(async (session) => {
      flagOn = true;
      const outcome = await enableAuthzForCourse(session, config, courseKey, { mode, note });
      const forwardRuns = await countMigrationRuns(session, config, {
        scopeKey: courseKey,
        migrationType: 'forward',
      });
      return { enabled: outcome.enabled, forwardRuns };
    });
  try {
    await phases({ on, off });
  } finally {
    if (flagOn) await off();
  }
}

/**
 * Runs `phases` with a switch for the org override of `org` on a target that
 * migrates automatically. `on` and `off` wait for the completed forward and
 * rollback run of the organization. Afterwards it turns the flag off when a
 * failure left it on, and removes the org role rows of `orgRolePks` when no
 * forward run moved them. A completed forward run deletes those rows, and the
 * rollback writes new ones in the case's own organization, which no other case
 * uses.
 */
async function withOrgFlag(
  adminLms: AdminLmsRunner,
  config: AppConfig,
  org: string,
  note: string,
  orgRolePks: readonly string[],
  phases: (flag: FlagSwitch<void>) => Promise<void>,
): Promise<void> {
  let flagOn = false;
  let moved = false;
  const runCompleted = (session: APIRequestContext, migrationType: 'forward' | 'rollback') =>
    expect
      .poll(() => hasCompletedMigrationRun(session, config, org, migrationType), {
        timeout: TIMEOUTS.rbacMigration,
      })
      .toBe(true);
  const on = () =>
    adminLms(async (session) => {
      flagOn = true;
      await setOrgFlagOverride(session, config, org, {
        flag: AUTHZ_COURSE_AUTHORING_FLAG,
        choice: 'on',
        enabled: true,
        note,
      });
      await runCompleted(session, 'forward');
      moved = true;
    });
  const off = () =>
    adminLms(async (session) => {
      await clearOrgFlagOverride(session, config, org, AUTHZ_COURSE_AUTHORING_FLAG, note);
      flagOn = false;
      await runCompleted(session, 'rollback');
    });
  try {
    await phases({ on, off });
  } finally {
    if (flagOn || !moved) {
      await adminLms(async (session) => {
        if (flagOn) {
          await clearOrgFlagOverride(session, config, org, AUTHZ_COURSE_AUTHORING_FLAG, note);
        }
        if (!moved) {
          for (const pk of orgRolePks) await revokeLegacyRole(session, config, pk);
        }
      });
    }
  }
}

test.describe('Instructor dashboard flag changes', { tag: [...DASHBOARD_AUTHZ_TAGS] }, () => {
  test.describe.configure({ timeout: TIMEOUTS.contentTest });

  /**
   * T-21 and T-25: in automatic mode, turning the flag on through a course
   * override moves each legacy course role to its AuthZ equivalent, turning it
   * on a second time records no migration run and changes no reading, and
   * turning it off moves every role back to its legacy results.
   */
  test(
    'a course override in automatic mode moves the legacy roles to AuthZ and back',
    { tag: ['@regression', '@authz-auto-migration'] },
    async (
      {
        page,
        config,
        adminLms,
        authzMigrationMode,
        studioAuthorSession,
        resyncStudioAuthor,
        rbacCast,
        newLearner,
      },
      testInfo,
    ) => {
      void studioAuthorSession;
      const mode: MigrationMode = 'automatic';
      expect(authzMigrationMode?.mode, authzMigrationMode?.evidence).toBe(mode);
      const slot = `FA${testInfo.parallelIndex}R${testInfo.retry}`;
      const actors = await castMembers(AUTOMATIC_COURSE_TEAM, rbacCast, newLearner);
      await resyncStudioAuthor();
      const courseKey = await migrationCourse(page.request, config, getRunId(), slot);
      await grantCourseRoles(page.request, config, courseKey, actors);
      await adminLms((session) =>
        grantAdminRoles(session, config, courseKey, orgOf(courseKey), actors),
      );

      await test.step('flag off: every member gets its legacy row', () =>
        expectRows(actors, config, courseKey, legacyRow));

      await withCourseFlag(adminLms, config, courseKey, mode, `e2e ${slot}`, async (flag) => {
        const firstEnable = await flag.on();
        expect(firstEnable).toEqual({ enabled: true, forwardRuns: 1 });

        await test.step('flag on: each legacy role gets the row of its AuthZ equivalent', () =>
          expectRows(actors, config, courseKey, (role) => rowWithFlagOn(role, mode)));

        expect(await flag.on()).toEqual(firstEnable);

        await test.step('flag on a second time: every member keeps its row', () =>
          expectRows(actors, config, courseKey, (role) => rowWithFlagOn(role, mode)));

        await flag.off();

        await test.step('flag off again: every member is back on its legacy row', () =>
          expectRows(actors, config, courseKey, legacyRow));
      });
    },
  );

  /**
   * T-22: in manual mode, turning the flag on through a course override moves
   * nothing, so the Admin role and the Staff role get the row of a legacy role
   * without an AuthZ assignment while Course Staff keeps its AuthZ results, and
   * turning it off gives every member its legacy results again.
   */
  test(
    'a course override in manual mode takes the dashboard from legacy-only roles until it is off',
    { tag: ['@regression', '@authz-manual-migration'] },
    async (
      {
        page,
        config,
        adminLms,
        authzMigrationMode,
        studioAuthorSession,
        resyncStudioAuthor,
        rbacCast,
        newLearner,
      },
      testInfo,
    ) => {
      void studioAuthorSession;
      const mode: MigrationMode = 'manual';
      expect(authzMigrationMode?.mode, authzMigrationMode?.evidence).toBe(mode);
      const slot = `FM${testInfo.parallelIndex}R${testInfo.retry}`;
      const actors = await castMembers(MANUAL_COURSE_TEAM, rbacCast, newLearner);
      await resyncStudioAuthor();
      const courseKey = await migrationCourse(page.request, config, getRunId(), slot);
      await grantCourseRoles(page.request, config, courseKey, actors);
      await adminLms((session) =>
        grantAdminRoles(session, config, courseKey, orgOf(courseKey), actors),
      );

      await test.step('flag off: every member gets its legacy row', () =>
        expectRows(actors, config, courseKey, legacyRow));

      await withCourseFlag(adminLms, config, courseKey, mode, `e2e ${slot}`, async (flag) => {
        expect(await flag.on()).toEqual({ enabled: true, forwardRuns: 0 });

        await test.step('flag on: legacy-only roles lose the dashboard, Course Staff keeps it', () =>
          expectRows(actors, config, courseKey, (role) => rowWithFlagOn(role, mode)));

        await flag.off();

        await test.step('flag off again: every member is back on its legacy row', () =>
          expectRows(actors, config, courseKey, legacyRow));
      });
    },
  );

  /**
   * T-23: in automatic mode, turning the flag on through an org override moves
   * Org Staff and Org Instructor to the org-wide Course Staff and Course Admin,
   * which the course of that organization honours, and turning it off moves
   * them back to their legacy org roles.
   */
  test(
    'an org override in automatic mode moves Org Staff and Org Instructor to the org-wide roles and back',
    { tag: ['@regression', '@authz-auto-migration'] },
    async (
      {
        page,
        config,
        adminLms,
        authzMigrationMode,
        studioAuthorSession,
        resyncStudioAuthor,
        rbacCast,
        newLearner,
      },
      testInfo,
    ) => {
      void studioAuthorSession;
      const mode: MigrationMode = 'automatic';
      expect(authzMigrationMode?.mode, authzMigrationMode?.evidence).toBe(mode);
      const slot = `FO${testInfo.parallelIndex}R${testInfo.retry}`;
      const org = newOrgName(getRunId(), slot);
      const actors = await castMembers(ORG_TEAM, rbacCast, newLearner);
      await resyncStudioAuthor();
      const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
      const orgRolePks = await adminLms((session) =>
        grantAdminRoles(session, config, courseKey, org, actors),
      );

      await withOrgFlag(adminLms, config, org, `e2e ${slot}`, orgRolePks, async (flag) => {
        await test.step('flag off: every member gets its legacy row', () =>
          expectRows(actors, config, courseKey, legacyRow));

        await flag.on();

        await test.step('flag on: each org role gets the row of its org-wide AuthZ role', () =>
          expectRows(actors, config, courseKey, (role) => rowWithFlagOn(role, mode)));

        await flag.off();

        await test.step('flag off again: every member is back on its legacy row', () =>
          expectRows(actors, config, courseKey, legacyRow));
      });
    },
  );

  /**
   * T-24: a course override that forces the flag off for one course keeps that
   * course on the legacy path when an org override turns the flag on for its
   * organization, and the automatic migration skips the course
   * (`get_excluded_course_ids_for_org_migration` in openedx-authz). The legacy
   * path holds in both modes, so the case carries no mode tag.
   */
  test(
    'a course override that keeps the flag off under an org override on keeps the course on the legacy path',
    { tag: ['@regression'] },
    async (
      { page, config, adminLms, studioAuthorSession, resyncStudioAuthor, rbacCast, newLearner },
      testInfo,
    ) => {
      void studioAuthorSession;
      const slot = `FX${testInfo.parallelIndex}R${testInfo.retry}`;
      const org = newOrgName(getRunId(), slot);
      const note = `e2e ${slot} flag changes`;
      const actors = await castMembers(OPPOSING_OVERRIDE_TEAM, rbacCast, newLearner);
      await resyncStudioAuthor();
      const courseKey = await migrationCourse(page.request, config, getRunId(), slot, org);
      await grantCourseRoles(page.request, config, courseKey, actors);

      try {
        const flags = await adminLms(async (session) => {
          await setCourseFlagOverride(session, config, courseKey, {
            flag: AUTHZ_COURSE_AUTHORING_FLAG,
            choice: 'off',
            enabled: true,
            note,
          });
          await setOrgFlagOverride(session, config, org, {
            flag: AUTHZ_COURSE_AUTHORING_FLAG,
            choice: 'on',
            enabled: true,
            note,
          });
          const states = await fetchWaffleFlagStates(session, config);
          return {
            orgOn: states.orgOverrides.on.includes(org),
            courseAuthz: await isAuthzEnabledForCourse(session, config, courseKey),
          };
        });
        expect(flags).toEqual({ orgOn: true, courseAuthz: false });

        await test.step('org flag on, course flag off: every member gets its legacy row', () =>
          expectRows(actors, config, courseKey, legacyRow));
      } finally {
        // The org override goes first, so the course never falls back to an org
        // override that is still on.
        await adminLms(async (session) => {
          await clearOrgFlagOverride(session, config, org, AUTHZ_COURSE_AUTHORING_FLAG, note);
          await clearCourseFlagOverride(
            session,
            config,
            courseKey,
            AUTHZ_COURSE_AUTHORING_FLAG,
            note,
          );
        });
      }
    },
  );
});
