import type { APIRequestContext } from '@playwright/test';

import type { AppConfig } from '../../../src/config';
import {
  assignRole,
  enrollInCourseViaApi,
  grantCourseTeamRole,
  grantLegacyRole,
  revokeLegacyRole,
  revokeRole,
  setGlobalStaff,
  type CourseTeamRoleV2,
} from '../../../src/api';
import type { AdminLmsRunner } from '../../../src/fixtures';
import {
  disableAuthzForCourse,
  enableAuthzForCourse,
  type MigrationMode,
} from '../../../src/steps';
import { RBAC_TAGS } from '../helpers';
import type { MatrixRole, MatrixRow } from './role-matrix';

/**
 * The instructor-dashboard AuthZ coverage (openedx-authz#485). Every spec here
 * runs as the worker author in the `studio-author` project, needs the `rbac`
 * capability for the AuthZ half and the `instructor-dashboard` one for the v2
 * instructor API, and reads the dashboard MFE.
 */
export const DASHBOARD_AUTHZ_TAGS: string[] = [
  ...RBAC_TAGS,
  '@instructor-dashboard',
  '@mfe-instructor-dashboard',
];

/** How a role is put in place, by the actor that can do it. */
export type RoleSetup =
  | { readonly kind: 'globalStaff' }
  | { readonly kind: 'enrollment' }
  | { readonly kind: 'courseTeam'; readonly roles: readonly CourseTeamRoleV2[] }
  | { readonly kind: 'orgRole'; readonly role: 'staff' | 'instructor' }
  | { readonly kind: 'authz'; readonly role: string; readonly scope: 'course' | 'org' };

/**
 * Where each role of the matrix comes from: the instructor course team API for
 * legacy course roles and forum roles, the Django admin for organization roles
 * and global staff (they have no API), and the openedx-authz REST API for AuthZ
 * roles.
 */
const SETUP: Readonly<Record<MatrixRole, RoleSetup>> = {
  globalStaff: { kind: 'globalStaff' },
  learner: { kind: 'enrollment' },
  adminRole: { kind: 'courseTeam', roles: ['instructor'] },
  staffRole: { kind: 'courseTeam', roles: ['staff'] },
  discussionAdmin: { kind: 'courseTeam', roles: ['staff', 'Administrator'] },
  limitedStaffRole: { kind: 'courseTeam', roles: ['limited_staff'] },
  dataResearcherRole: { kind: 'courseTeam', roles: ['data_researcher'] },
  betaTesterRole: { kind: 'courseTeam', roles: ['beta'] },
  ccxCoachRole: { kind: 'courseTeam', roles: ['ccx_coach'] },
  orgStaff: { kind: 'orgRole', role: 'staff' },
  orgInstructor: { kind: 'orgRole', role: 'instructor' },
  courseAdmin: { kind: 'authz', role: 'course_admin', scope: 'course' },
  courseStaff: { kind: 'authz', role: 'course_staff', scope: 'course' },
  courseEditor: { kind: 'authz', role: 'course_editor', scope: 'course' },
  courseAuditor: { kind: 'authz', role: 'course_auditor', scope: 'course' },
  courseLimitedStaff: { kind: 'authz', role: 'course_limited_staff', scope: 'course' },
  courseDataResearcher: { kind: 'authz', role: 'course_data_researcher', scope: 'course' },
  courseBetaTester: { kind: 'authz', role: 'course_beta_tester', scope: 'course' },
  authzCcxCoach: { kind: 'authz', role: 'ccx_coach', scope: 'course' },
  orgWideCourseAdmin: { kind: 'authz', role: 'course_admin', scope: 'org' },
  orgWideCourseStaff: { kind: 'authz', role: 'course_staff', scope: 'org' },
};

/** How `role` is put in place, for a case that grants several roles on one course. */
export function roleSetupOf(role: MatrixRole): RoleSetup {
  return SETUP[role];
}

/** Whether a row needs a course in an organization of its own. */
export function needsOwnOrg(row: MatrixRow): boolean {
  const setup = SETUP[row.legacyRole ?? row.role];
  return setup.kind === 'orgRole' || (setup.kind === 'authz' && setup.scope === 'org');
}

/** The organization-wide AuthZ scope of `org`, where the migration puts organization roles. */
export const orgScope = (org: string): string => `course-v1:${org}+*`;

export interface RowSetupContext {
  readonly config: AppConfig;
  /** The worker author, the course's instructor, on its Studio-synced request context. */
  readonly author: APIRequestContext;
  readonly adminLms: AdminLmsRunner;
  readonly courseKey: string;
  readonly org: string;
  readonly mode: MigrationMode;
  readonly actor: {
    readonly request: APIRequestContext;
    readonly identity: { readonly username: string; readonly email: string };
  };
}

/** What {@link setUpRow} left behind, for {@link tearDownRow}. */
export interface RowSetupResult {
  readonly flagEnabled: boolean;
  readonly globalStaff: boolean;
  readonly orgRolePk?: string;
  readonly orgWideAssignment?: { readonly role: string; readonly scope: string };
}

/**
 * Puts the row's actor in its role on the test's course, and turns the flag on
 * for that course when the row is on the AuthZ path.
 *
 * A `migrated` or `unmigrated` row grants its legacy role first and turns the
 * flag on afterwards, so the target's migration mode decides what the actor
 * holds. Every other AuthZ-path row turns the flag on first, so its assignment
 * is written on a course that already uses AuthZ. All admin work runs in one
 * admin session, since each costs a sign-in.
 */
export async function setUpRow(row: MatrixRow, ctx: RowSetupContext): Promise<RowSetupResult> {
  const { config, author, courseKey, org, actor } = ctx;
  const authzPath = row.path === 'authz';
  const legacyFirst = row.origin !== undefined;
  const setup = SETUP[row.legacyRole ?? row.role];

  if (setup.kind === 'enrollment') {
    await enrollInCourseViaApi(actor.request, config, courseKey);
  }
  if (setup.kind === 'courseTeam' && (!authzPath || legacyFirst)) {
    for (const role of setup.roles) {
      await grantCourseTeamRole(author, config, courseKey, [actor.identity.email], role);
    }
  }

  return ctx.adminLms(async (session) => {
    if (setup.kind === 'globalStaff') {
      await setGlobalStaff(session, config, actor.identity.username, true);
    }
    let orgRolePk: string | undefined;
    let orgWideAssignment: RowSetupResult['orgWideAssignment'];
    if (setup.kind === 'orgRole') {
      orgRolePk = await grantLegacyRole(session, config, {
        email: actor.identity.email,
        org,
        role: setup.role,
      });
    }
    if (authzPath) {
      await enableAuthzForCourse(session, config, courseKey, {
        mode: ctx.mode,
        note: `e2e instructor dashboard ${row.role}`,
      });
    }
    if (setup.kind === 'authz' && !legacyFirst) {
      const scope = setup.scope === 'org' ? orgScope(org) : courseKey;
      await assignRole(session, config, {
        role: setup.role,
        scopes: [scope],
        users: [actor.identity.username],
      });
      if (setup.scope === 'org') orgWideAssignment = { role: setup.role, scope };
    }
    return {
      flagEnabled: authzPath,
      globalStaff: setup.kind === 'globalStaff',
      orgRolePk,
      orgWideAssignment,
    };
  });
}

/**
 * Removes what {@link setUpRow} wrote outside the test's own course: global
 * staff, the organization role or organization-wide assignment, which would
 * reach every course of the organization, and the course override, which on an automatic
 * target also rolls the course's roles back.
 */
export async function tearDownRow(ctx: RowSetupContext, result: RowSetupResult): Promise<void> {
  const { config, courseKey, actor } = ctx;
  await ctx.adminLms(async (session) => {
    if (result.orgWideAssignment !== undefined) {
      await revokeRole(session, config, {
        ...result.orgWideAssignment,
        users: [actor.identity.username],
      });
    }
    if (result.globalStaff) {
      await setGlobalStaff(session, config, actor.identity.username, false);
    }
    if (result.orgRolePk !== undefined) {
      await revokeLegacyRole(session, config, result.orgRolePk);
    }
    if (result.flagEnabled) {
      await disableAuthzForCourse(session, config, courseKey, { mode: ctx.mode });
    }
  });
}
