import type { APIRequestContext, APIResponse, Page } from '@playwright/test';

import type { AdminLmsRunner, RoundTripLearner, StudioLearner } from '../../../src/fixtures';
import { getRunId, type AppConfig } from '../../../src/config';
import {
  CSRF_HEADER,
  addToCohortV1,
  assignRole,
  createCohortV1,
  enrollInCourseViaApi,
  fetchCsrfToken,
  grantCourseTeamRole,
  grantLegacyRole,
  revokeLegacyRole,
  type Cohort,
  type CourseTeamRoleV2,
} from '../../../src/api';
import {
  disableAuthzForCourse,
  enableAuthzForCourse,
  type MigrationMode,
  type MigrationModeProbe,
} from '../../../src/steps';
import {
  addLearnerContent,
  sharedCaseCourse,
  type CaseCourseContent,
  type CaseLearner,
  type CourseContentOptions,
} from '../instructor-dashboard/case-setup';
import type { DashboardPath } from '../instructor-dashboard/role-matrix';
import { newOrgName } from '../transition/helpers';

/**
 * Setup for the cases the instructor-dashboard role matrix cannot express:
 * one actor holding several roles at once, an organization role next to a
 * course role, and readings of the response body. The role matrix gives each
 * actor a single role, so these cases put their actor in place here.
 */

/**
 * The roles one actor holds on the test's course on one path. The legacy path
 * uses the roles a `master` user would hold, and the AuthZ path uses the
 * openedx-authz roles the same user holds with the flag on, plus any forum role,
 * since forum roles are not migrated (openedx-authz#485).
 */
export interface UserSetup {
  /** How a test title names the setup, for example `Course Beta Tester and Community TA`. */
  readonly name: string;
  /**
   * Legacy course roles and forum roles, granted by the worker author through
   * the course team API while the flag is still off. On the AuthZ path only
   * forum roles go here, so the automatic migration has nothing of the actor's
   * to move.
   */
  readonly courseTeam?: readonly CourseTeamRoleV2[];
  /**
   * openedx-authz roles on the course scope, assigned after the flag is on. On
   * the legacy path they are only used for a role `master` does not have
   * (Course Auditor), whose `master` result is that of a user with no role.
   */
  readonly authz?: readonly string[];
  /** A legacy organization role, written through the Django admin in an organization of the case's own. */
  readonly orgRole?: 'staff' | 'instructor';
}

/** The user setup of each path for one case. */
export type PathSetups = Readonly<Record<DashboardPath, UserSetup>>;

/**
 * A flag-on result that differs from `master` without a PR that states the
 * change on purpose. The AuthZ path test asserts the `master` result and is
 * marked `test.fail` with this reason and link.
 */
export interface KnownGapMark {
  readonly reason: string;
  readonly issue: string;
}

/** The fixtures every case of this folder takes. */
export interface GapFixtures {
  readonly page: Page;
  readonly config: AppConfig;
  readonly adminLms: AdminLmsRunner;
  readonly authzMigrationMode: MigrationModeProbe | undefined;
  readonly resyncStudioAuthor: () => Promise<void>;
  readonly roundTripLearner: RoundTripLearner;
  readonly newLearner: () => Promise<StudioLearner>;
}

/** What the worker author builds for a case before the actor gets its roles. */
export interface CaseNeeds {
  /** A manual cohort with an enrolled learner in it, which the cohort reads list. */
  readonly cohort?: boolean;
  /** A fresh account a course team write grants a role to. */
  readonly target?: boolean;
  /**
   * Give the target the Moderator forum role, so the course team list has a
   * member the actor did not add. Forum roles stay where they are when the
   * flag changes, so the member is listed on both paths in either mode.
   */
  readonly forumMember?: boolean;
  /** An enrolled learner who answered the course's graded problem wrong. */
  readonly gradedLearner?: boolean;
  /** A date extension for the graded learner, so the extension list has a row. */
  readonly extension?: boolean;
}

/** What {@link withGapCase} hands a case body. */
export interface GapCaseContext {
  readonly config: AppConfig;
  readonly courseKey: string;
  /** The actor's request context, holding its LMS session. */
  readonly actor: APIRequestContext;
  readonly cohort?: Cohort;
  readonly learner?: CaseLearner;
  readonly target?: CaseLearner;
  readonly graded?: CaseCourseContent['graded'];
}

/**
 * One capability of one user setup, checked on both paths by the status of
 * each request it sends. `expected` holds the `master` status of each request,
 * or the flag-on status a PR states on purpose, and `gap` marks an AuthZ path
 * whose code gives a different status that no PR states.
 */
export interface StatusCase {
  readonly id: string;
  readonly does: string;
  readonly setups: PathSetups;
  readonly needs: CaseNeeds;
  readonly cohorts?: true;
  readonly requests: (ctx: GapCaseContext) => Record<string, () => Promise<APIResponse>>;
  readonly expected: Readonly<Record<DashboardPath, Readonly<Record<string, number>>>>;
  readonly gap?: KnownGapMark;
}

/**
 * The target's migration mode. Without an admin account there is none, and
 * every case skips at its first admin step before the mode matters.
 */
export function modeOf(probe: MigrationModeProbe | undefined): MigrationMode {
  return probe?.mode ?? 'manual';
}

/** How far the extension a case grants moves the due date, past the subsection's own due date. */
const EXTENSION_IN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Sends a JSON or multipart write as `actor` with the CSRF token of its own
 * session and the LMS as `Referer`, as the dashboard does, and returns the raw
 * response whatever its status.
 */
export async function sendWrite(
  actor: APIRequestContext,
  config: AppConfig,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body: {
    readonly json?: unknown;
    readonly multipart?: Record<
      string,
      { readonly name: string; readonly mimeType: string; readonly buffer: Buffer }
    >;
  } = {},
): Promise<APIResponse> {
  const token = await fetchCsrfToken(actor, config);
  return actor.fetch(url, {
    method,
    ...(body.json !== undefined ? { data: body.json } : {}),
    ...(body.multipart !== undefined ? { multipart: body.multipart } : {}),
    headers: { [CSRF_HEADER]: token, Referer: config.baseUrls.lms, Accept: 'application/json' },
    maxRedirects: 0,
  });
}

/**
 * A JSON `GET` as `actor`. A redirect is returned as it comes, so a session
 * view that sends the actor to sign-in reads as its own status instead of the
 * sign-in page's `200`.
 */
export function getJson(actor: APIRequestContext, url: string): Promise<APIResponse> {
  return actor.get(url, { headers: { Accept: 'application/json' }, maxRedirects: 0 });
}

/**
 * Sends each request in order and returns every status together, keyed by the
 * request's label, so a failure names each request that moved. The requests run
 * one after another because some of them write what another one reads.
 */
export async function readStatuses(
  requests: Readonly<Record<string, () => Promise<APIResponse>>>,
): Promise<Record<string, number>> {
  const statuses: Record<string, number> = {};
  for (const [label, send] of Object.entries(requests)) {
    statuses[label] = (await send()).status();
  }
  return statuses;
}

/** The sorted keys of an object, so a reading lists every field a response exposes. */
export function keysOf(value: unknown): string[] {
  return value !== null && typeof value === 'object' ? Object.keys(value).sort() : [];
}

/**
 * Builds the worker author's part of a case on `courseKey`: the cohort with its
 * member, the target account and the graded learner with an extension. It runs
 * while the flag is off, so on an automatic target the migration finds every
 * enrollment and submission when the flag is turned on.
 */
async function prepareCase(
  fixtures: GapFixtures,
  courseKey: string,
  course: Awaited<ReturnType<typeof sharedCaseCourse>>['content'],
  label: string,
  needs: CaseNeeds,
): Promise<Omit<GapCaseContext, 'config' | 'courseKey' | 'actor'>> {
  const { page, config, newLearner } = fixtures;
  const author = page.request;
  const wantsLearner =
    needs.cohort === true || needs.gradedLearner === true || needs.extension === true;
  const learner = wantsLearner ? await newLearner() : undefined;
  const content =
    learner === undefined ? {} : await addLearnerContent(learner, config, courseKey, course);
  let cohort: Cohort | undefined;
  if (needs.cohort && learner !== undefined) {
    cohort = await createCohortV1(author, config, courseKey, {
      name: `E2E gap cohort ${label}`,
      assignmentType: 'manual',
    });
    await addToCohortV1(author, config, courseKey, cohort.id, [learner.identity.username]);
  }
  if (needs.extension && learner !== undefined && content.graded !== undefined) {
    const granted = await sendWrite(
      author,
      config,
      'POST',
      `${config.baseUrls.lms}/api/instructor/v2/courses/${courseKey}/change_due_date`,
      {
        json: {
          email_or_username: learner.identity.username,
          block_id: content.graded.subsectionKey,
          due_datetime: new Date(Date.now() + EXTENSION_IN_MS).toISOString(),
          reason: 'e2e gap extension',
        },
      },
    );
    if (!granted.ok()) {
      throw new Error(
        `Granting the case's date extension failed (HTTP ${granted.status()}): ${await granted.text()}`,
      );
    }
  }
  const target = needs.target || needs.forumMember ? await newLearner() : undefined;
  if (needs.forumMember && target !== undefined) {
    await grantCourseTeamRole(author, config, courseKey, [target.identity.username], 'Moderator');
  }
  return { cohort, learner, target, graded: content.graded };
}

/** What {@link setUpActor} left behind outside the course, for {@link tearDownActor}. */
interface ActorSetupResult {
  readonly flagEnabled: boolean;
  readonly orgRolePk?: string;
}

/**
 * Gives the actor every role of `setup` on the course, and turns the flag on
 * for the course on the AuthZ path before any AuthZ role is assigned. The actor is enrolled first, since a forum
 * role grant does not enroll it (`CourseTeamView.post` in
 * `lms/djangoapps/instructor/views/api_v2.py` enrolls only for course roles) and
 * the cohort list checks course `load` access. Course team grants come before
 * the flag, while the worker author still holds its legacy instructor role, and
 * the AuthZ assignments come after it, as in `setUpRow`. All admin work runs in
 * one admin session.
 */
async function setUpActor(
  fixtures: GapFixtures,
  path: DashboardPath,
  setup: UserSetup,
  courseKey: string,
  org: string | undefined,
): Promise<ActorSetupResult> {
  const { page, config, adminLms, authzMigrationMode, roundTripLearner: actor } = fixtures;
  await enrollInCourseViaApi(actor.request, config, courseKey);
  for (const role of setup.courseTeam ?? []) {
    await grantCourseTeamRole(page.request, config, courseKey, [actor.identity.email], role);
  }
  const needsAdmin =
    path === 'authz' || setup.orgRole !== undefined || (setup.authz ?? []).length > 0;
  if (!needsAdmin) return { flagEnabled: false };
  return adminLms(async (session) => {
    let orgRolePk: string | undefined;
    if (setup.orgRole !== undefined && org !== undefined) {
      orgRolePk = await grantLegacyRole(session, config, {
        email: actor.identity.email,
        org,
        role: setup.orgRole,
      });
    }
    if (path === 'authz') {
      await enableAuthzForCourse(session, config, courseKey, {
        mode: modeOf(authzMigrationMode),
        note: `e2e instructor dashboard gap ${setup.name}`,
      });
    }
    for (const role of setup.authz ?? []) {
      await assignRole(session, config, {
        role,
        scopes: [courseKey],
        users: [actor.identity.username],
      });
    }
    return { flagEnabled: path === 'authz', orgRolePk };
  });
}

/**
 * Revokes the organization role, which would otherwise reach every course of
 * the organization, and clears the course override, which on an automatic
 * target also rolls the course's roles back. The next case of the shared
 * course then starts with the flag off.
 */
async function tearDownActor(
  fixtures: GapFixtures,
  courseKey: string,
  result: ActorSetupResult,
): Promise<void> {
  if (!result.flagEnabled && result.orgRolePk === undefined) return;
  const { config, adminLms, authzMigrationMode } = fixtures;
  await adminLms(async (session) => {
    if (result.orgRolePk !== undefined) await revokeLegacyRole(session, config, result.orgRolePk);
    if (result.flagEnabled) {
      await disableAuthzForCourse(session, config, courseKey, { mode: modeOf(authzMigrationMode) });
    }
  });
}

/**
 * Runs one case. It gets the course the call site shares in this worker (in an
 * organization of its own when the setup holds an organization role), builds
 * the author's part of the case, puts the actor in the setup's roles, runs
 * `body`, and tears the actor's setup down. `slot` names the shared course and
 * must hold the call site, the worker and the retry; `label` is unique per case
 * of that course, since cohort names must be unique in it.
 */
export async function withGapCase(
  fixtures: GapFixtures,
  options: {
    readonly slot: string;
    readonly label: string;
    readonly path: DashboardPath;
    readonly setup: UserSetup;
    readonly content: CourseContentOptions;
    readonly needs: CaseNeeds;
  },
  body: (ctx: GapCaseContext) => Promise<void>,
): Promise<void> {
  const { page, config, resyncStudioAuthor, roundTripLearner } = fixtures;
  const { slot, label, path, setup, content, needs } = options;
  const org = setup.orgRole === undefined ? undefined : newOrgName(getRunId(), slot);
  await resyncStudioAuthor();
  const { courseKey, content: course } = await sharedCaseCourse(
    page.request,
    config,
    slot,
    org,
    content,
  );
  const prepared = await prepareCase(fixtures, courseKey, course, `${slot}${label}`, needs);
  const result = await setUpActor(fixtures, path, setup, courseKey, org);
  try {
    await body({ config, courseKey, actor: roundTripLearner.request, ...prepared });
  } finally {
    await tearDownActor(fixtures, courseKey, result);
  }
}
