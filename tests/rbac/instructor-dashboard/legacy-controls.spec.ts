import type { APIRequestContext, Locator, Page } from '@playwright/test';

import { expect, test, type StudioLearner } from '../../../src/fixtures';
import { INSTRUCTOR_TAB_IDS, TIMEOUTS, getRunId, type AppConfig } from '../../../src/config';
import { addToCohortV1, createCohortV1, grantCourseTeamRole } from '../../../src/api';
import { InstructorCohortsPage } from '../../../src/pages/lms/instructor/cohorts.page';
import { InstructorCourseInfoPage } from '../../../src/pages/lms/instructor/course-info.page';
import { InstructorCourseTeamPage } from '../../../src/pages/lms/instructor/course-team.page';
import { InstructorDateExtensionsPage } from '../../../src/pages/lms/instructor/date-extensions.page';
import { InstructorEnrollmentsPage } from '../../../src/pages/lms/instructor/enrollments.page';
import { InstructorGradingPage } from '../../../src/pages/lms/instructor/grading.page';
import type { MigrationMode, MigrationModeProbe } from '../../../src/steps';
import { newOrgName } from '../transition/helpers';
import { addLearnerContent, dateExtensionProbes, sharedCaseCourse } from './case-setup';
import { DASHBOARD_AUTHZ_TAGS, needsOwnOrg, setUpRow, tearDownRow } from './helpers';
import { rowName, rowsFor, type ActionId, type AuthzTab, type MatrixRow } from './role-matrix';

/**
 * The tab controls with `authz.enable_course_authoring` off (T-38 of the
 * openedx-authz#485 e2e spec, FR-10).
 *
 * The openedx-authz#494 PRs gate each control on an AuthZ permission, and the
 * MFE asks openedx-authz only when the dashboard model returns
 * `authz_enabled`. With the flag off, frontend-base's `usePermissions` makes no
 * request and resolves every permission to true, so the MFE renders the
 * controls of MFE `main` and the backend alone decides what each request may
 * do. Each case puts one legacy-path row on the course that row's cases share
 * in the worker, opens one tab the matrix offers it, and finds the controls of one action of that tab
 * rendered, so every action gets its own pass or fail. A row may see a control
 * whose request the backend refuses on this path, such as the Staff role's
 * beta tester controls (E) and All Learners cards (J), as on MFE `main`.
 *
 * The cases for Course Editor, Course Auditor and Course Staff with the flag
 * on (T-26, T-27, T-28) are the AuthZ-path control cases of the tab specs:
 * `course-team.spec.ts`, `grading.spec.ts` and
 * `course-info-enrollments.spec.ts`.
 */

/** The organization of the row's course: one of its own when its role reaches a whole organization. */
function orgFor(row: MatrixRow, slot: string): string | undefined {
  return needsOwnOrg(row) ? newOrgName(getRunId(), slot) : undefined;
}

/**
 * The target's migration mode. Without an admin account there is none, and
 * every case skips at its first admin step before the mode matters.
 */
function modeOf(probe: MigrationModeProbe | undefined): MigrationMode {
  return probe?.mode ?? 'manual';
}

/** Whether a locator matches anything now; the callers poll it. */
const shown = async (locator: Locator): Promise<boolean> => (await locator.count()) > 0;

/**
 * What each tab renders on MFE `main`, read with the same locators as the
 * AuthZ-path control cases of the tab specs. Every control is shown and
 * neither alert is.
 */
const MAIN_CONTROLS = {
  course_info: { summary: true, accessDenied: false, viewOnlyAlert: false },
  enrollments: {
    table: true,
    learnerRow: true,
    headerMenu: true,
    enrollButton: true,
    rowUnenrollButton: true,
    addBetaTestersButton: true,
    rowBetaTesterMenu: true,
    accessDenied: false,
    viewOnlyAlert: false,
  },
  course_team: { addMember: true, edit: true, viewOnlyAlert: false },
  grading: {
    accessDenied: false,
    errorDialog: false,
    viewOnlyAlert: false,
    learnerTools: true,
    singleLearnerCards: 5,
    pendingTasks: true,
    gradebookLink: true,
    allLearnersCards: 3,
    gradingSettingsLink: true,
  },
  date_extensions: {
    accessDenied: false,
    viewOnlyAlert: false,
    addButton: true,
    resetButton: true,
  },
  cohorts: {
    accessDenied: false,
    viewOnlyAlert: false,
    cohortPicker: true,
    cohortSettings: true,
    addCohort: true,
    disableCohorts: true,
    manageLearners: true,
    csvUpload: true,
  },
} as const satisfies Record<AuthzTab, Record<string, boolean | number>>;

type TabReading = Record<string, boolean | number>;

/** What the worker author put in the case's course for the tabs the row is offered. */
interface LegacyCase {
  readonly courseKey: string;
  readonly org: string | undefined;
  /** The enrolled learner the Enrollments and Date Extensions rows show. */
  readonly learner: string;
  /** A `Moderator` other than the actor, for the Course Team tab. */
  readonly member?: string;
  /** A manual cohort holding the learner, for the Cohorts tab. */
  readonly cohortId?: number;
}

/**
 * Takes the row's shared course and adds this test's part of what each tab the
 * row is offered needs before its controls render. The course, with cohorts on
 * and the graded subsection, is built once per row by `sharedCaseCourse`, so the
 * capability tests of one row read the same course. Each test still enrolls its
 * own learner, extends that learner's due date, puts the learner in a cohort of
 * its own and adds a team member other than its actor, since the learner and
 * the actor are fresh accounts per test. `testId` keeps the cohort name apart
 * from the other tests on the same course. All of it is written by the worker
 * author before the row is set up.
 */
async function prepareCase(
  author: APIRequestContext,
  config: AppConfig,
  row: MatrixRow,
  slot: string,
  testId: string,
  newLearner: () => Promise<StudioLearner>,
): Promise<LegacyCase> {
  const sees = (tab: AuthzTab): boolean => (row.tabs ?? []).includes(tab);
  const org = orgFor(row, slot);
  const { courseKey, content: course } = await sharedCaseCourse(author, config, slot, org, {
    gradedProblem: sees(INSTRUCTOR_TAB_IDS.dateExtensions),
    cohorts: sees(INSTRUCTOR_TAB_IDS.cohorts),
  });
  const learner = await newLearner();
  const { username } = learner.identity;
  const content = await addLearnerContent(learner, config, courseKey, course);
  if (content.graded !== undefined) {
    const { subsectionKey } = content.graded;
    const seeded = await dateExtensionProbes(
      author,
      config,
      courseKey,
      learner,
      subsectionKey,
    ).grant();
    if (seeded.status() !== 200) {
      throw new Error(
        `Seeding the date extension answered ${seeded.status()}: ${await seeded.text()}`,
      );
    }
  }
  let cohortId: number | undefined;
  if (sees(INSTRUCTOR_TAB_IDS.cohorts)) {
    const cohort = await createCohortV1(author, config, courseKey, {
      name: `E2E cohort ${testId}`,
      assignmentType: 'manual',
    });
    await addToCohortV1(author, config, courseKey, cohort.id, [username]);
    cohortId = cohort.id;
  }
  let member: string | undefined;
  if (sees(INSTRUCTOR_TAB_IDS.courseTeam)) {
    member = (await newLearner()).identity.username;
    await grantCourseTeamRole(author, config, courseKey, [member], 'Moderator');
  }
  return { courseKey, org, learner: username, member, cohortId };
}

/**
 * Opens one tab as the actor and reads its controls, in the shape of
 * {@link MAIN_CONTROLS}. Each reading opens the tab again, so a poll retries
 * from a fresh load.
 */
type TabReader = (page: Page, config: AppConfig, testCase: LegacyCase) => Promise<TabReading>;

/** One reader per tab, except Grading, whose All Learners reading has a reader of its own. */
const TAB_READERS = {
  course_info: async (page, config, { courseKey }) => {
    const courseInfo = new InstructorCourseInfoPage(page, config);
    await courseInfo.goto(courseKey, INSTRUCTOR_TAB_IDS.courseInfo);
    await courseInfo.enrollmentCounters
      .or(courseInfo.accessDeniedAlert)
      .or(courseInfo.viewOnlyAlert)
      .first()
      .waitFor();
    return {
      summary: await shown(courseInfo.enrollmentCounters),
      accessDenied: await shown(courseInfo.accessDeniedAlert),
      viewOnlyAlert: await shown(courseInfo.viewOnlyAlert),
    };
  },

  enrollments: async (page, config, { courseKey, learner }) => {
    const enrollments = new InstructorEnrollmentsPage(page, config);
    await enrollments.goto(courseKey, INSTRUCTOR_TAB_IDS.enrollments);
    await enrollments.rowFor(learner).or(enrollments.accessDeniedAlert).first().waitFor();
    return {
      table: await shown(enrollments.table),
      learnerRow: await shown(enrollments.rowFor(learner)),
      headerMenu: await shown(enrollments.headerMenu),
      enrollButton: await shown(enrollments.enrollLearnersButton),
      rowUnenrollButton: await shown(enrollments.rowUnenrollButton(learner)),
      addBetaTestersButton: await shown(enrollments.addBetaTestersButton),
      rowBetaTesterMenu: await shown(enrollments.rowBetaTesterMenu(learner)),
      accessDenied: await shown(enrollments.accessDeniedAlert),
      viewOnlyAlert: await shown(enrollments.viewOnlyAlert),
    };
  },

  course_team: async (page, config, { courseKey, member }) => {
    const team = new InstructorCourseTeamPage(page, config);
    await team.gotoTab(courseKey);
    await team.rowFor(member!).waitFor();
    return {
      addMember: await shown(team.addMemberButton()),
      edit: await shown(team.editButtonFor(member!)),
      viewOnlyAlert: await shown(team.viewOnlyAlert),
    };
  },

  /** Reads the tab as it loads, with the learner tools on Single Learner. */
  grading: async (page, config, { courseKey }) => {
    const grading = new InstructorGradingPage(page, config);
    await grading.goto(courseKey, INSTRUCTOR_TAB_IDS.grading);
    await grading.waitForPermissions();
    return {
      accessDenied: await shown(grading.accessDeniedAlert),
      errorDialog: await shown(grading.dialog),
      viewOnlyAlert: await shown(grading.viewOnlyAlert),
      learnerTools: await shown(grading.scopeGroup),
      singleLearnerCards: await grading.actionCards.count(),
      pendingTasks: await shown(grading.pendingTasks),
      gradebookLink: await shown(grading.gradebookLink),
    };
  },

  /**
   * Opens the tab, switches the learner tools to All Learners and opens the
   * header's overflow menu. It is a reader of its own so the All Learners
   * tools (J) get a test apart from the Single Learner ones (I).
   */
  grading_all_learners: async (page, config, { courseKey }) => {
    const grading = new InstructorGradingPage(page, config);
    await grading.goto(courseKey, INSTRUCTOR_TAB_IDS.grading);
    await grading.waitForPermissions();
    await grading.showAllLearnersTools();
    await grading.openGradingMenu();
    return {
      allLearnersCards: await grading.actionCards.count(),
      gradingSettingsLink: await shown(grading.studioGradingLink),
    };
  },

  date_extensions: async (page, config, { courseKey, learner }) => {
    const extensions = new InstructorDateExtensionsPage(page, config);
    await extensions.goto(courseKey, INSTRUCTOR_TAB_IDS.dateExtensions);
    await extensions.rowFor(learner).or(extensions.accessDeniedAlert).first().waitFor();
    return {
      accessDenied: await shown(extensions.accessDeniedAlert),
      viewOnlyAlert: await shown(extensions.viewOnlyAlert),
      addButton: await shown(extensions.addButton),
      resetButton: await shown(extensions.resetButtonFor(learner)),
    };
  },

  cohorts: async (page, config, { courseKey, cohortId }) => {
    const cohortsTab = new InstructorCohortsPage(page, config);
    if ((await cohortsTab.openAsViewer(courseKey)) === 'cohorts') {
      await cohortsTab.showCohortCard(cohortId!);
    }
    return {
      accessDenied: await shown(cohortsTab.accessDeniedAlert),
      viewOnlyAlert: await shown(cohortsTab.viewOnlyAlert),
      cohortPicker: await shown(cohortsTab.cohortPicker),
      cohortSettings: await shown(cohortsTab.cohortSettingsTab),
      addCohort: await shown(cohortsTab.addCohortButton),
      disableCohorts: await shown(cohortsTab.disableCohortsButton),
      manageLearners: await shown(cohortsTab.manageLearnersTab),
      csvUpload: await shown(cohortsTab.csvUpload),
    };
  },
} satisfies Record<AuthzTab | 'grading_all_learners', TabReader>;

/** The part of a {@link TabReading} one capability keeps. */
type ControlReading = Partial<TabReading>;

/**
 * The controls of one matrix action on one tab: what a test reads, and the
 * part of {@link MAIN_CONTROLS} it expects. Cutting a tab by action lets a
 * difference on one action leave the result of the others visible.
 */
interface Capability {
  readonly tab: AuthzTab;
  /** The action the controls belong to; two when the MFE gates them on one permission. */
  readonly actions: readonly ActionId[];
  /** What the row does with the controls, for the test title. */
  readonly does: string;
  readonly read: (page: Page, config: AppConfig, testCase: LegacyCase) => Promise<ControlReading>;
  readonly expected: ControlReading;
}

/**
 * Builds a {@link Capability} whose reading and expectation keep only
 * `controls`, typed against the tab's {@link MAIN_CONTROLS} so a control name
 * cannot drift from the tab's reader.
 */
function capability<T extends AuthzTab>(
  tab: T,
  actions: readonly ActionId[],
  does: string,
  controls: readonly (keyof (typeof MAIN_CONTROLS)[T] & string)[],
  read: TabReader = TAB_READERS[tab],
): Capability {
  const keep = (reading: TabReading): ControlReading =>
    Object.fromEntries(controls.map((control) => [control, reading[control]]));
  return {
    tab,
    actions,
    does,
    read: async (page, config, testCase) => keep(await read(page, config, testCase)),
    expected: keep(MAIN_CONTROLS[tab]),
  };
}

/**
 * Every capability the legacy-path case checks, in tab order. The view-only and
 * Access Denied alerts go with the action that decides them, as the AuthZ-path
 * control cases of the tab specs read them: Access Denied on Enrollments with
 * the list (C), and the Enrollments view-only alert, which needs neither D nor
 * E, with the enroll controls (D). The Grading alerts and error dialog go with
 * the Single Learner tools (I), whose absence brings the view-only alert, and
 * the Course Grading Settings link, which no action gates, with the All
 * Learners tools (J) it is read beside. The Course Team controls cover G and H
 * together, since the MFE gates both on `courses.manage_course_team`.
 */
const CAPABILITIES: readonly Capability[] = [
  capability('course_info', ['B'], 'sees the Course Info summary', [
    'summary',
    'accessDenied',
    'viewOnlyAlert',
  ]),
  capability('enrollments', ['C'], 'sees the enrollment list', [
    'table',
    'learnerRow',
    'headerMenu',
    'accessDenied',
  ]),
  capability('enrollments', ['D'], 'sees the enroll and unenroll controls', [
    'enrollButton',
    'rowUnenrollButton',
    'viewOnlyAlert',
  ]),
  capability('enrollments', ['E'], 'sees the beta tester controls', [
    'addBetaTestersButton',
    'rowBetaTesterMenu',
  ]),
  capability('course_team', ['G', 'H'], 'sees the course team management controls', [
    'addMember',
    'edit',
    'viewOnlyAlert',
  ]),
  capability('grading', ['I'], 'sees the Single Learner grading tools', [
    'accessDenied',
    'errorDialog',
    'viewOnlyAlert',
    'learnerTools',
    'singleLearnerCards',
    'pendingTasks',
    'gradebookLink',
  ]),
  capability(
    'grading',
    ['J'],
    'sees the All Learners grading tools',
    ['allLearnersCards', 'gradingSettingsLink'],
    TAB_READERS.grading_all_learners,
  ),
  capability('date_extensions', ['K'], 'sees the date extension controls', [
    'accessDenied',
    'viewOnlyAlert',
    'addButton',
    'resetButton',
  ]),
  capability('cohorts', ['L'], 'sees the cohort controls', [
    'accessDenied',
    'viewOnlyAlert',
    'cohortPicker',
    'cohortSettings',
    'addCohort',
    'disableCohorts',
    'manageLearners',
  ]),
  capability('cohorts', ['P'], 'sees the cohort CSV upload', ['csvUpload']),
];

test.describe(
  'Instructor dashboard controls, legacy path',
  { tag: [...DASHBOARD_AUTHZ_TAGS, '@cohorts'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    rowsFor('legacy').forEach((row: MatrixRow, index) => {
      CAPABILITIES.filter(({ tab }) => (row.tabs ?? []).includes(tab)).forEach((checked) => {
        const letters = checked.actions.join('');

        test(
          `${rowName(row)} ${checked.does} (${checked.actions.join(', ')})`,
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
              newLearner,
            },
            testInfo,
          ) => {
            void studioAuthorSession;
            const slot = `LU${index}W${testInfo.parallelIndex}R${testInfo.retry}`;
            await resyncStudioAuthor();
            const testCase = await prepareCase(
              page.request,
              config,
              row,
              slot,
              `${slot}${letters}`,
              newLearner,
            );
            const { courseKey } = testCase;
            const actor = roundTripLearner;
            const ctx = {
              config,
              author: page.request,
              adminLms,
              courseKey,
              org:
                testCase.org ?? config.org ?? courseKey.slice('course-v1:'.length).split('+')[0]!,
              mode: modeOf(authzMigrationMode),
              actor,
            };
            const setup = await setUpRow(row, ctx);
            try {
              await expect
                .poll(() => checked.read(actor.page, config, testCase), {
                  message: `${checked.tab} controls of ${letters}`,
                  timeout: TIMEOUTS.rbacMigration,
                })
                .toEqual(checked.expected);
            } finally {
              await tearDownRow(ctx, setup);
            }
          },
        );
      });
    });
  },
);
