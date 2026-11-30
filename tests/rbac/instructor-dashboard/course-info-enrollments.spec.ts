import type { APIResponse, Locator } from '@playwright/test';

import { expect, test, type RoundTripLearner } from '../../../src/fixtures';
import {
  INSTRUCTOR_TAB_IDS,
  TIMEOUTS,
  getRunId,
  type AppConfig,
  type InstructorTabId,
} from '../../../src/config';
import { isEnrolled, listEnrollments, type EnrollmentModifyResult } from '../../../src/api';
import { InstructorCourseInfoPage } from '../../../src/pages/lms/instructor/course-info.page';
import { InstructorEnrollmentsPage } from '../../../src/pages/lms/instructor/enrollments.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { newOrgName } from '../transition/helpers';
import {
  addLearnerContent,
  betaTesterModifyProbe,
  enrollmentModifyProbe,
  enrollmentsProbe,
  expectedOutcomes,
  outcomeOf,
  readActions,
  readCourseInfo,
  sharedCaseCourse,
  type CaseLearner,
} from './case-setup';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { behavesAsLegacy, rowName, rowsFor, type ActionId, type MatrixRow } from './role-matrix';

/**
 * The Course Info and Enrollments tabs (FR-2, FR-3 and FR-10 of the
 * openedx-authz#485 e2e spec; actions B to E of the role matrix), with
 * `authz.enable_course_authoring` off and on. openedx-platform#39402 moves
 * Course Info to `courses.view_course_info`, and #39403 moves the Enrollments
 * endpoints to `courses.view_enrollments`, `courses.enroll_learners`,
 * `courses.unenroll_learners` and, for beta testers, `courses.manage_course_team`.
 *
 * Each case puts one actor in one role on a course its row shares with the
 * row's other capability tests in the worker, enrolls one learner of its own
 * the actions target, and checks one capability of that role:
 * one action of the matrix, or A and B together, which one request answers. A
 * difference on one capability then leaves the result of the others visible.
 * The UI cases run on the AuthZ path only, where the MFE reads the actor's
 * permissions from openedx-authz, and check that each control is rendered
 * exactly when its matrix cells allow it.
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

/**
 * A capability test's title. An AuthZ-path row whose result on these actions is
 * its role's result on `master` is marked, so a reader of the report does not
 * take a pass for AuthZ coverage.
 */
function capabilityTitle(row: MatrixRow, does: string, actions: readonly ActionId[]): string {
  const legacy = row.path === 'authz' && actions.every((action) => behavesAsLegacy(row, action));
  const marker = legacy ? ' [not migrated, behaves as on master]' : '';
  return `${rowName(row)} ${does} (${actions.join('/')})${marker}`;
}

/** The matrix cell of `allowed` as {@link outcomeOf} reads it. */
const outcome = (allowed: boolean) => (allowed ? 'allowed' : 'denied');

/** Whether the learner is listed as a beta tester, read through the actor's own enrollment list. */
async function listedAsBetaTester(
  actor: RoundTripLearner,
  config: AppConfig,
  courseKey: string,
  learner: CaseLearner,
): Promise<boolean | undefined> {
  const page = await listEnrollments(actor.request, config, courseKey, {
    search: learner.identity.username,
  });
  return page.results.find((row) => row.username === learner.identity.username)?.is_beta_tester;
}

/** The learner's enrollment state before and after enrolling them again, from the response's results. */
async function enrollmentChange(
  response: APIResponse,
): Promise<{ before: boolean | undefined; after: boolean | undefined }> {
  const body = (await response.json()) as { results: EnrollmentModifyResult[] };
  const [result] = body.results;
  return { before: result?.before?.enrollment, after: result?.after?.enrollment };
}

/** One API capability: the requests of its actions, what they left behind, and what the matrix expects of both. */
interface ApiCapability {
  readonly actions: readonly ActionId[];
  /** What the capability does, as the test title states it. */
  readonly does: string;
  readonly read: (
    actor: RoundTripLearner,
    learner: CaseLearner,
    config: AppConfig,
    courseKey: string,
  ) => Promise<Record<string, unknown>>;
  readonly expected: (row: MatrixRow) => Record<string, unknown>;
}

/**
 * The API capabilities of the two tabs. A and B share one test because one
 * request to the dashboard model answers both.
 */
const API_CAPABILITIES: readonly ApiCapability[] = [
  {
    actions: ['A', 'B'],
    does: 'opens the dashboard and reads Course Info',
    read: async (actor, _learner, config, courseKey) => ({
      ...(await readCourseInfo(actor.request, config, courseKey)),
    }),
    expected: (row) => expectedOutcomes(row, ['A', 'B']),
  },
  {
    actions: ['C'],
    does: 'lists the enrollments',
    read: (actor, _learner, config, courseKey) =>
      readActions({ C: enrollmentsProbe(actor.request, config, courseKey) }),
    expected: (row) => expectedOutcomes(row, ['C']),
  },
  {
    actions: ['D'],
    does: 'enrolls and unenrolls the learner',
    read: readEnrollAndUnenroll,
    expected: expectedEnrollAndUnenroll,
  },
  {
    actions: ['E'],
    does: 'adds and removes the learner as a beta tester',
    read: readBetaTesters,
    expected: expectedBetaTesters,
  },
];

/**
 * Runs action D as the actor against the enrolled learner: enrolling them while
 * they are already enrolled (T-9), unenrolling them, and enrolling them again.
 * The enrollment is read back through the learner's own session after each write.
 */
async function readEnrollAndUnenroll(
  actor: RoundTripLearner,
  learner: CaseLearner,
  config: AppConfig,
  courseKey: string,
): Promise<Record<string, unknown>> {
  const enrollAgain = enrollmentModifyProbe(actor.request, config, courseKey, learner, 'enroll');
  const reEnrolled = await enrollAgain();
  const readings: Record<string, unknown> = { D: await outcomeOf('D', reEnrolled) };
  if (reEnrolled.ok()) readings.alreadyEnrolled = await enrollmentChange(reEnrolled);
  readings['D unenroll'] = await outcomeOf(
    'D',
    await enrollmentModifyProbe(actor.request, config, courseKey, learner, 'unenroll')(),
  );
  readings.enrolledAfterUnenroll = await isEnrolled(learner.request, config, courseKey);
  readings['D enroll'] = await outcomeOf('D', await enrollAgain());
  readings.enrolledAfterEnroll = await isEnrolled(learner.request, config, courseKey);
  return readings;
}

/**
 * What {@link readEnrollAndUnenroll} reads for a row whose D cell holds.
 * Enrolling a learner who is already enrolled succeeds and leaves them enrolled
 * (T-9), and a denied write leaves the learner as they were.
 */
function expectedEnrollAndUnenroll(row: MatrixRow): Record<string, unknown> {
  const { D } = row.actions;
  return {
    D: outcome(D),
    ...(D ? { alreadyEnrolled: { before: true, after: true } } : {}),
    'D unenroll': outcome(D),
    enrolledAfterUnenroll: !D,
    'D enroll': outcome(D),
    enrolledAfterEnroll: true,
  };
}

/**
 * Runs action E as the actor: adds the learner as a beta tester and removes them
 * again. The beta tester status can only be read back through the actor's own
 * enrollment list, so the test first asks for that list (action C) and reads the
 * status after each write only when the list answers. Action C itself is checked
 * by its own test.
 */
async function readBetaTesters(
  actor: RoundTripLearner,
  learner: CaseLearner,
  config: AppConfig,
  courseKey: string,
): Promise<Record<string, unknown>> {
  const canList =
    (await outcomeOf('C', await enrollmentsProbe(actor.request, config, courseKey)())) ===
    'allowed';
  const readings: Record<string, unknown> = {
    E: await outcomeOf(
      'E',
      await betaTesterModifyProbe(actor.request, config, courseKey, learner, 'add')(),
    ),
  };
  if (canList) {
    readings.betaTesterAfterAdd = await listedAsBetaTester(actor, config, courseKey, learner);
  }
  readings['E remove'] = await outcomeOf(
    'E',
    await betaTesterModifyProbe(actor.request, config, courseKey, learner, 'remove')(),
  );
  if (canList) {
    readings.betaTesterAfterRemove = await listedAsBetaTester(actor, config, courseKey, learner);
  }
  return readings;
}

/**
 * What {@link readBetaTesters} reads for a row whose C and E cells hold. The
 * beta tester status is expected only where C lets the actor list it.
 */
function expectedBetaTesters(row: MatrixRow): Record<string, unknown> {
  const { C, E } = row.actions;
  return {
    E: outcome(E),
    ...(C ? { betaTesterAfterAdd: E, betaTesterAfterRemove: false } : {}),
    'E remove': outcome(E),
  };
}

for (const path of ['legacy', 'authz'] as const) {
  /** One test per row and API capability, so each capability passes or fails on its own. */
  test.describe(
    `Instructor dashboard Course Info and Enrollments, ${path} path`,
    { tag: [...DASHBOARD_AUTHZ_TAGS] },
    () => {
      test.describe.configure({ timeout: TIMEOUTS.contentTest });

      rowsFor(path).forEach((row: MatrixRow, index) => {
        for (const capability of API_CAPABILITIES) {
          test(
            `${capabilityTitle(row, capability.does, capability.actions)}`,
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
              const slot = `E${path[0]}${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
              const org = orgFor(row, slot);
              await resyncStudioAuthor();
              const { courseKey, content } = await sharedCaseCourse(
                page.request,
                config,
                slot,
                org,
                {},
              );
              const learner = await newLearner();
              await addLearnerContent(learner, config, courseKey, content);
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
                const readings = await capability.read(actor, learner, config, courseKey);
                expect(readings).toEqual(capability.expected(row));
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

/** Whether a locator matches anything now; the callers poll it. */
const shown = async (locator: Locator): Promise<boolean> => (await locator.count()) > 0;

/** The two dashboard tabs a UI capability is read on, opened by URL. */
interface ControlPages {
  readonly courseInfo: InstructorCourseInfoPage;
  readonly enrollments: InstructorEnrollmentsPage;
}

/**
 * One UI capability: the tab it lives on, the controls its action gates, and
 * what the MFE renders for a row whose cells hold.
 */
interface UiCapability {
  readonly action: ActionId;
  /** What the capability shows, as the test title states it. */
  readonly does: string;
  readonly tab: keyof ControlPages;
  readonly read: (pages: ControlPages, learner: CaseLearner) => Promise<Record<string, boolean>>;
  readonly expected: (row: MatrixRow) => Record<string, boolean>;
}

/**
 * The controls of each action, following the MFE's rules. The MFE asks
 * openedx-authz for the actor's permissions, without the platform's legacy
 * fallback, so a role shows a tab's content only where it is offered the tab:
 * Course Data Researcher reads Course Info through the API (B) and gets Access
 * Denied on the tab. Course Info renders behind `courses.view_course_info`
 * alone. The Enrollments tab opens with view, enroll or unenroll, and renders
 * the table and its row actions only with view.
 *
 * Controls that several actions decide together go to one test each: the
 * Enrollments header menu and Access Denied alert to C, which opens the tab,
 * and the Enrollments view-only alert to D, since the actor sees it when it can
 * neither enroll, unenroll nor manage beta testers.
 */
const UI_CAPABILITIES: readonly UiCapability[] = [
  {
    action: 'B',
    does: 'sees the Course Info summary',
    tab: 'courseInfo',
    read: async ({ courseInfo }) => ({
      summary: await shown(courseInfo.enrollmentCounters),
      accessDenied: await shown(courseInfo.accessDeniedAlert),
      viewOnlyAlert: await shown(courseInfo.viewOnlyAlert),
    }),
    expected: (row) => {
      const B = row.actions.B && (row.tabs ?? []).includes('course_info');
      return { summary: B, accessDenied: !B, viewOnlyAlert: false };
    },
  },
  {
    action: 'C',
    does: 'sees the enrollment list',
    tab: 'enrollments',
    read: async ({ enrollments }, learner) => ({
      table: await shown(enrollments.table),
      learnerRow: await shown(enrollments.rowFor(learner.identity.username)),
      headerMenu: await shown(enrollments.headerMenu),
      accessDenied: await shown(enrollments.accessDeniedAlert),
    }),
    expected: (row) => {
      const { C, D } = row.actions;
      return { table: C, learnerRow: C, headerMenu: C || D, accessDenied: !C };
    },
  },
  {
    action: 'D',
    does: 'sees the Enroll and row Unenroll controls',
    tab: 'enrollments',
    read: async ({ enrollments }, learner) => ({
      enrollButton: await shown(enrollments.enrollLearnersButton),
      rowUnenrollButton: await shown(enrollments.rowUnenrollButton(learner.identity.username)),
      viewOnlyAlert: await shown(enrollments.viewOnlyAlert),
    }),
    expected: (row) => {
      const { C, D, E } = row.actions;
      return { enrollButton: D, rowUnenrollButton: C && D, viewOnlyAlert: (C || D) && !D && !E };
    },
  },
  {
    action: 'E',
    does: 'sees the beta tester controls',
    tab: 'enrollments',
    read: async ({ enrollments }, learner) => ({
      addBetaTestersButton: await shown(enrollments.addBetaTestersButton),
      rowBetaTesterMenu: await shown(enrollments.rowBetaTesterMenu(learner.identity.username)),
    }),
    expected: (row) => {
      const { C, D, E } = row.actions;
      return { addBetaTestersButton: (C || D) && E, rowBetaTesterMenu: C && E };
    },
  },
];

/** The tab id each {@link ControlPages} page is opened on. */
const CONTROL_TAB_IDS: Readonly<Record<keyof ControlPages, InstructorTabId>> = {
  courseInfo: INSTRUCTOR_TAB_IDS.courseInfo,
  enrollments: INSTRUCTOR_TAB_IDS.enrollments,
};

/**
 * The Course Info and Enrollments controls of every AuthZ-path row that opens
 * the dashboard (T-36, T-37), one test per row and action. Both tabs are opened
 * by URL, so a row the nav does not offer a tab reads that tab's Access Denied
 * view.
 */
test.describe(
  'Instructor dashboard Course Info and Enrollments controls, authz path',
  { tag: [...DASHBOARD_AUTHZ_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    rowsFor('authz')
      .filter((row) => row.actions.A)
      .forEach((row: MatrixRow, index) => {
        for (const capability of UI_CAPABILITIES) {
          test(
            `${capabilityTitle(row, capability.does, [capability.action])}`,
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
              const slot = `EUa${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
              const org = orgFor(row, slot);
              await resyncStudioAuthor();
              const { courseKey, content } = await sharedCaseCourse(
                page.request,
                config,
                slot,
                org,
                {},
              );
              const learner = await newLearner();
              await addLearnerContent(learner, config, courseKey, content);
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
                const pages: ControlPages = {
                  courseInfo: new InstructorCourseInfoPage(actor.page, config),
                  enrollments: new InstructorEnrollmentsPage(actor.page, config),
                };
                await pages[capability.tab].goto(courseKey, CONTROL_TAB_IDS[capability.tab]);
                await expect
                  .poll(() => capability.read(pages, learner), {
                    timeout: TIMEOUTS.rbacMigration,
                  })
                  .toEqual(capability.expected(row));
              } finally {
                await tearDownRow(ctx, setup);
              }
            },
          );
        }
      });
  },
);
