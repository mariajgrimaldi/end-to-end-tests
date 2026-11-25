import type { InstructorTabId } from '../../../src/config';

/**
 * The expected result of every in-scope instructor-dashboard action for every
 * course role, with `authz.enable_course_authoring` off (`legacy`) and on
 * (`authz`), as the integration branch of openedx-authz#485 gives it
 * (openedx-platform `master` plus #39402, #39403, #39365, #39366, #39362 and
 * #39363, openedx-authz 4.0.0).
 *
 * This file is the only source of the expected results: each spec under this
 * folder iterates over the rows and reads the columns of its own tab, so the
 * cases, the BTR rows and the run report agree cell by cell.
 *
 * Columns, in the order of {@link ACTION_IDS}:
 *
 * - A: open the dashboard (`GET /api/instructor/v2/courses/<key>`)
 * - B: Course Info
 * - C: view enrollments; D: enroll and unenroll; E: beta testers
 * - F: list the course team; G: add or remove course roles; H: add or remove forum roles
 * - I: Single Learner grading actions; J: All Learners grading actions
 * - K: date extensions
 * - L: cohorts
 * - M: delete one learner's problem state through the v1 API; N: rescore the entrance exam
 * - O: Studio's cohort settings (`/courses/<key>/cohorts/settings`)
 * - P: cohort CSV upload
 */
export const ACTION_IDS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
] as const;

export type ActionId = (typeof ACTION_IDS)[number];

export type DashboardPath = 'legacy' | 'authz';

/** The six tabs whose visibility the integration branch moves to AuthZ (`TAB_PERMISSIONS`). */
export const AUTHZ_TABS = [
  'course_info',
  'enrollments',
  'course_team',
  'grading',
  'date_extensions',
  'cohorts',
] as const satisfies readonly InstructorTabId[];

export type AuthzTab = (typeof AUTHZ_TABS)[number];

/**
 * The roles of the matrix. Legacy roles are `CourseAccessRole` rows, AuthZ roles
 * are openedx-authz assignments, and `orgWide*` are AuthZ assignments on the
 * organization scope `course-v1:<ORG>+*`.
 */
export type MatrixRole =
  | 'globalStaff'
  | 'adminRole'
  | 'staffRole'
  | 'discussionAdmin'
  | 'limitedStaffRole'
  | 'dataResearcherRole'
  | 'betaTesterRole'
  | 'ccxCoachRole'
  | 'orgStaff'
  | 'orgInstructor'
  | 'courseAdmin'
  | 'courseStaff'
  | 'courseEditor'
  | 'courseAuditor'
  | 'courseLimitedStaff'
  | 'courseDataResearcher'
  | 'courseBetaTester'
  | 'authzCcxCoach'
  | 'orgWideCourseAdmin'
  | 'orgWideCourseStaff'
  | 'learner';

/** The migration mode a row needs, when it holds in one mode only. */
export type MigrationModeTag = '@authz-auto-migration' | '@authz-manual-migration';

export interface MatrixRow {
  readonly role: MatrixRole;
  readonly path: DashboardPath;
  /**
   * How the row reaches its role on the AuthZ path, when it differs from a plain
   * assignment: `migrated` grants the legacy role before the flag is turned on,
   * so the automatic migration moves it, and `unmigrated` does the same in
   * manual mode, where nothing moves it.
   */
  readonly origin?: 'migrated' | 'unmigrated';
  /** For `migrated` and `unmigrated` rows, the legacy role that is granted first. */
  readonly legacyRole?: MatrixRole;
  readonly mode?: MigrationModeTag;
  readonly actions: Readonly<Record<ActionId, boolean>>;
  /**
   * The {@link AUTHZ_TABS} the role sees, in the dashboard's order. `undefined`
   * when the role cannot open the dashboard (action A denied).
   */
  readonly tabs: readonly AuthzTab[] | undefined;
  /** Why a cell differs from what a reader would expect, as `role-matrix.md` notes it. */
  readonly note?: string;
}

/** Parses a row of 16 `Y`/`N` cells in {@link ACTION_IDS} order. */
function cells(row: string): Readonly<Record<ActionId, boolean>> {
  const values = row.replace(/\s/g, '');
  if (values.length !== ACTION_IDS.length || /[^YN]/.test(values)) {
    throw new Error(`A matrix row needs ${ACTION_IDS.length} Y/N cells, got "${row}"`);
  }
  return Object.fromEntries(ACTION_IDS.map((id, index) => [id, values[index] === 'Y'])) as Record<
    ActionId,
    boolean
  >;
}

const ALL_TABS: readonly AuthzTab[] = AUTHZ_TABS;
const STAFF_TABS: readonly AuthzTab[] = ['course_info', 'enrollments', 'grading', 'cohorts'];
const DISCUSSION_ADMIN_TABS: readonly AuthzTab[] = [
  'course_info',
  'enrollments',
  'course_team',
  'grading',
  'cohorts',
];
const READ_ONLY_TABS: readonly AuthzTab[] = ['course_team', 'grading'];

//                         A B C D E F G H I J K L M N O P
const LEGACY_FULL = cells('Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y');
const LEGACY_ADMIN = cells('Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y N');
const LEGACY_STAFF = cells('Y Y Y Y N N N N Y N Y Y N N Y N');
const LEGACY_DISCUSSION_ADMIN = cells('Y Y Y Y N Y N Y Y N Y Y N N Y N');
const LEGACY_DATA_RESEARCHER = cells('Y Y N N N N N N N N N N N N N N');
const NONE = cells('N N N N N N N N N N N N N N N N');

const AUTHZ_FULL = cells('Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y');
const AUTHZ_STAFF = cells('Y Y Y Y N Y N N Y Y Y Y N N Y Y');
const AUTHZ_READ_ONLY = cells('Y N N N N Y N N N N N N N N N N');

/**
 * `role-matrix.md`, "Legacy path (flag off)". The compatibility layer reads each
 * AuthZ role as its legacy equivalent, so an AuthZ role gets that legacy role's
 * result; Course Editor and Course Auditor have no legacy equivalent.
 */
const LEGACY_ROWS: readonly MatrixRow[] = (
  [
    { role: 'globalStaff', actions: LEGACY_FULL, tabs: ALL_TABS },
    { role: 'adminRole', actions: LEGACY_ADMIN, tabs: ALL_TABS },
    { role: 'courseAdmin', actions: LEGACY_ADMIN, tabs: ALL_TABS },
    { role: 'orgInstructor', actions: LEGACY_ADMIN, tabs: ALL_TABS },
    { role: 'orgWideCourseAdmin', actions: LEGACY_ADMIN, tabs: ALL_TABS },
    { role: 'staffRole', actions: LEGACY_STAFF, tabs: STAFF_TABS },
    { role: 'courseStaff', actions: LEGACY_STAFF, tabs: STAFF_TABS },
    { role: 'orgStaff', actions: LEGACY_STAFF, tabs: STAFF_TABS },
    { role: 'orgWideCourseStaff', actions: LEGACY_STAFF, tabs: STAFF_TABS },
    { role: 'discussionAdmin', actions: LEGACY_DISCUSSION_ADMIN, tabs: DISCUSSION_ADMIN_TABS },
    { role: 'limitedStaffRole', actions: LEGACY_STAFF, tabs: STAFF_TABS },
    { role: 'courseLimitedStaff', actions: LEGACY_STAFF, tabs: STAFF_TABS },
    {
      role: 'dataResearcherRole',
      actions: LEGACY_DATA_RESEARCHER,
      tabs: [],
      note: 'Opens the dashboard, and every AuthZ tab keeps a staff-level legacy check, so only Data Downloads is offered',
    },
    { role: 'courseDataResearcher', actions: LEGACY_DATA_RESEARCHER, tabs: [] },
    { role: 'betaTesterRole', actions: NONE, tabs: undefined },
    { role: 'courseBetaTester', actions: NONE, tabs: undefined },
    { role: 'courseEditor', actions: NONE, tabs: undefined },
    { role: 'courseAuditor', actions: NONE, tabs: undefined },
    { role: 'ccxCoachRole', actions: NONE, tabs: undefined },
    { role: 'learner', actions: NONE, tabs: undefined },
  ] satisfies readonly Omit<MatrixRow, 'path'>[]
).map((row) => ({ ...row, path: 'legacy' as const }));

/**
 * `role-matrix.md`, "AuthZ path (flag on)". Only AuthZ decides, global staff is
 * allowed everything, and the three hidden legacy AuthZ roles fall back to their
 * legacy check when AuthZ denies.
 */
const AUTHZ_ROWS: readonly MatrixRow[] = (
  [
    { role: 'globalStaff', actions: AUTHZ_FULL, tabs: ALL_TABS },
    { role: 'courseAdmin', actions: AUTHZ_FULL, tabs: ALL_TABS },
    {
      role: 'orgWideCourseAdmin',
      actions: AUTHZ_FULL,
      tabs: ALL_TABS,
      note: 'Note 4: the org scope should match the course, which no PR test covers',
    },
    {
      role: 'courseStaff',
      actions: AUTHZ_STAFF,
      tabs: ALL_TABS,
      note: 'Notes 1 and 7: more than the Staff role (F, J, P), and the Course Team and Date Extensions tabs',
    },
    { role: 'orgWideCourseStaff', actions: AUTHZ_STAFF, tabs: ALL_TABS },
    {
      role: 'discussionAdmin',
      origin: 'migrated',
      legacyRole: 'discussionAdmin',
      mode: '@authz-auto-migration',
      actions: AUTHZ_STAFF,
      tabs: ALL_TABS,
      note: 'Note 2: migrated to Course Staff, loses forum-role management (H)',
    },
    {
      role: 'courseEditor',
      actions: AUTHZ_READ_ONLY,
      tabs: READ_ONLY_TABS,
      note: 'Note 3: opens the dashboard with a read-only Course Team and the Grading tab',
    },
    { role: 'courseAuditor', actions: AUTHZ_READ_ONLY, tabs: READ_ONLY_TABS },
    { role: 'courseLimitedStaff', actions: LEGACY_STAFF, tabs: STAFF_TABS },
    { role: 'courseDataResearcher', actions: LEGACY_DATA_RESEARCHER, tabs: [] },
    { role: 'courseBetaTester', actions: NONE, tabs: undefined },
    {
      role: 'authzCcxCoach',
      origin: 'migrated',
      legacyRole: 'ccxCoachRole',
      mode: '@authz-auto-migration',
      actions: NONE,
      tabs: undefined,
      note: 'Note 5: the migration assigns `ccx_coach`, a role no v4.0.0 schema defines',
    },
    {
      role: 'adminRole',
      origin: 'unmigrated',
      legacyRole: 'adminRole',
      mode: '@authz-manual-migration',
      actions: cells('N N N N N N N N N N N N Y Y N N'),
      tabs: undefined,
      note: 'Note 6: M and N keep their legacy rule with the flag on',
    },
    {
      role: 'staffRole',
      origin: 'unmigrated',
      legacyRole: 'staffRole',
      mode: '@authz-manual-migration',
      actions: NONE,
      tabs: undefined,
    },
    { role: 'learner', actions: NONE, tabs: undefined },
  ] satisfies readonly Omit<MatrixRow, 'path'>[]
).map((row) => ({ ...row, path: 'authz' as const }));

export const ROLE_MATRIX: readonly MatrixRow[] = [...LEGACY_ROWS, ...AUTHZ_ROWS];

/** The rows of one path. */
export function rowsFor(path: DashboardPath): readonly MatrixRow[] {
  return ROLE_MATRIX.filter((row) => row.path === path);
}

/** A row's name in a test title: the role, plus how it got there when that matters. */
export function rowName(row: MatrixRow): string {
  return row.origin === undefined ? row.role : `${row.role} (${row.origin})`;
}
