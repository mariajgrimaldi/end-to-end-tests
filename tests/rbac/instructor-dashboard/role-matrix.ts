import type { InstructorTabId } from '../../../src/config';

/**
 * The expected result of every in-scope instructor-dashboard action for every
 * course role, with `authz.enable_course_authoring` off (`legacy`) and on
 * (`authz`), as the integration branch of openedx-authz#485 gives it
 * (openedx-platform `master` plus #39402, #39403, #39365, #39366, #39362 and
 * #39363, with openedx-authz#661 and #664 installed).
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
 * - K: grant and reset a date extension
 * - L: cohorts
 * - M: delete one learner's problem state through the v1 API; N: rescore the entrance exam
 * - O: the cohort settings endpoint (`/courses/<key>/cohorts/settings`), which only the legacy LMS cohort page calls
 * - P: cohort CSV upload
 * - Q: list a learner's date extensions
 * - R: search a learner (`LearnerView`), which Grading and Date Extensions share
 * - S: use the Gradebook: `has_gradebook_access` of the dashboard model, which
 *   shows View Gradebook, and the Gradebook API (`GET /api/grades/v1/gradebook/<key>/grading-info`)
 * - T: view the grading settings: the Grading tab's options menu and the grading
 *   configuration (`GET …/grading-config`)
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
  'Q',
  'R',
  'S',
  'T',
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

type Cells = Readonly<Record<ActionId, boolean>>;

/**
 * The PR that moves each action to AuthZ, or `null` when no PR migrates it.
 * An action that is not migrated behaves as it does on `master`, flag on or
 * off, so every row gets its role's legacy result there.
 *
 * The forum roles (H) are not part of the migration (openedx-authz#485),
 * although they are added and removed through the Course Team endpoint that
 * #39365 migrates. M and N are v1 views the MFE does not call. S is the access
 * check of the Gradebook API (`has_gradebook_api_access` in
 * `lms/djangoapps/grades/rest_api/v1/gradebook_views.py`), which #39445 reports
 * as `has_gradebook_access` and which never reads AuthZ permissions.
 */
export const ACTION_MIGRATED_BY: Readonly<Record<ActionId, string | null>> = {
  A: '#39255',
  B: '#39402',
  C: '#39403',
  D: '#39403',
  E: '#39403',
  F: '#39365',
  G: '#39365',
  H: null,
  I: '#39366',
  J: '#39366',
  K: '#39362',
  L: '#39363',
  M: null,
  N: null,
  O: '#39363',
  P: '#39363',
  Q: '#39362',
  R: '#39362',
  S: null,
  T: '#39366',
};

/** Whether a PR moves `action` to AuthZ. */
export function isActionMigrated(action: ActionId): boolean {
  return ACTION_MIGRATED_BY[action] !== null;
}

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
  /**
   * Set on an AuthZ-path row whose AuthZ role is not migrated: one of the hidden
   * legacy roles of openedx-authz, or a role no schema defines. The platform
   * hands such a role back to the legacy check, so it behaves as on `master`,
   * except on the actions of {@link grantedByAuthz}.
   */
  readonly notMigrated?: true;
  /**
   * The migrated actions a row that is not migrated gets although its role is
   * denied them on `master`, because openedx-authz#664 gives the hidden role a
   * permission for them. The platform asks AuthZ first and falls back to the
   * legacy check only when AuthZ denies (`user_has_instructor_permission` in
   * `lms/djangoapps/instructor/authz/api.py`), so such a role holds the union.
   */
  readonly grantedByAuthz?: readonly ActionId[];
  readonly actions: Cells;
  /**
   * The {@link AUTHZ_TABS} the role sees, in the dashboard's order. `undefined`
   * when the role cannot open the dashboard (action A denied).
   */
  readonly tabs: readonly AuthzTab[] | undefined;
  /** Why a cell differs from what a reader would expect, as `role-matrix.md` notes it. */
  readonly note?: string;
}

/**
 * Whether the row's result for `action` is its role's result on `master`: on
 * the legacy path, for an action no PR migrates, and for a role that is not
 * migrated, unless openedx-authz#664 gives that role the action.
 */
export function behavesAsLegacy(row: MatrixRow, action: ActionId): boolean {
  return (
    row.path === 'legacy' ||
    !isActionMigrated(action) ||
    (row.notMigrated === true && !(row.grantedByAuthz ?? []).includes(action))
  );
}

/** Parses a row of `Y`/`N` cells, one per action in {@link ACTION_IDS} order. */
function cells(row: string): Cells {
  const values = row.replace(/\s/g, '');
  if (values.length !== ACTION_IDS.length || /[^YN]/.test(values)) {
    throw new Error(`A matrix row needs ${ACTION_IDS.length} Y/N cells, got "${row}"`);
  }
  return Object.fromEntries(ACTION_IDS.map((id, index) => [id, values[index] === 'Y'])) as Record<
    ActionId,
    boolean
  >;
}

/**
 * Parses what AuthZ gives a role on the migrated actions: a `Y` or `N` cell for
 * each action a PR migrates, and `-` for each action none does, which the row
 * takes from its legacy cells instead.
 */
function authzCells(row: string): Readonly<Partial<Record<ActionId, boolean>>> {
  const values = row.replace(/\s/g, '');
  const valid = ACTION_IDS.every((id, index) =>
    isActionMigrated(id) ? /[YN]/.test(values[index] ?? '') : values[index] === '-',
  );
  if (values.length !== ACTION_IDS.length || !valid) {
    throw new Error(
      `An AuthZ row needs Y/N for each migrated action and - for each other one, got "${row}"`,
    );
  }
  return Object.fromEntries(
    ACTION_IDS.filter(isActionMigrated).map((id) => [id, values[ACTION_IDS.indexOf(id)] === 'Y']),
  );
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

/*
 * What each legacy role gets on `master`. M is the v1 `reset_student_attempts`
 * with `delete_module`, which checks the staff level (`GIVE_STUDENT_EXTENSION`)
 * and asks for the instructor level only for `all_students`. Q and R check
 * `VIEW_DASHBOARD`, the rule of A, so Data Researcher lists extensions and
 * searches learners although it is not offered either tab. T checks
 * `VIEW_DASHBOARD` too (`GradingConfigView.permission_name`). S needs course
 * author access (`has_course_author_access`), which the staff and instructor
 * roles give at the course or organization level and Limited Staff gives in
 * the LMS only (`get_user_permissions` in `common/djangoapps/student/auth.py`).
 */
//                         A B C D E F G H I J K L M N O P Q R S T
const LEGACY_FULL = cells('Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y');
const LEGACY_ADMIN = cells('Y Y Y Y Y Y Y Y Y Y Y Y Y Y Y N Y Y Y Y');
const LEGACY_STAFF = cells('Y Y Y Y N N N N Y N Y Y Y N Y N Y Y Y Y');
const LEGACY_DISCUSSION_ADMIN = cells('Y Y Y Y N Y N Y Y N Y Y Y N Y N Y Y Y Y');
const LEGACY_DATA_RESEARCHER = cells('Y Y N N N N N N N N N N N N N N Y Y N Y');
const NONE = cells('N N N N N N N N N N N N N N N N N N N N');

/*
 * What AuthZ gives each role on the migrated actions. The All Learners actions
 * (J) need `courses.manage_bulk_learner_grading`, which only Course Admin holds
 * (openedx-authz#661), and the learner search (R) needs
 * `courses.view_learner_course_status`. The grading settings (T) need
 * `courses.view_grading_settings`, which Course Admin, Course Staff, Course
 * Editor and Course Auditor hold (`course_authoring/schema/role_extensions.yaml`
 * in openedx-authz#664).
 */
//                              A B C D E F G H I J K L M N O P Q R S T
const AUTHZ_FULL = authzCells('Y Y Y Y Y Y Y - Y Y Y Y - - Y Y Y Y - Y');
const AUTHZ_STAFF = authzCells('Y Y Y Y N Y N - Y N Y Y - - Y Y Y Y - Y');
const AUTHZ_READ_ONLY = authzCells('Y N N N N Y N - N N N N - - N N N N - Y');
const AUTHZ_NONE = authzCells('N N N N N N N - N N N N - - N N N N - N');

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

/** An AuthZ-path row before its cells are derived. */
interface AuthzRowSpec extends Omit<
  MatrixRow,
  'path' | 'actions' | 'notMigrated' | 'grantedByAuthz'
> {
  /** The role's result on `master`, which the row keeps wherever AuthZ does not decide. */
  readonly legacy: Cells;
  /**
   * What AuthZ gives the role on the migrated actions. Absent when the role is
   * not migrated, so the row keeps its legacy result on every action.
   */
  readonly authz?: Readonly<Partial<Record<ActionId, boolean>>>;
  /**
   * For a role that is not migrated, the migrated actions whose permission
   * openedx-authz#664 gives it, which the row allows on top of its legacy result.
   */
  readonly hiddenRoleGrants?: readonly ActionId[];
}

/**
 * The row's cells: AuthZ's answer on each migrated action of a migrated role,
 * and the role's legacy result everywhere else. A role that is not migrated
 * also gets the migrated actions openedx-authz#664 gives it.
 */
function authzRow({ legacy, authz, hiddenRoleGrants = [], ...row }: AuthzRowSpec): MatrixRow {
  if (authz === undefined) {
    const granted = hiddenRoleGrants.filter((id) => isActionMigrated(id) && !legacy[id]);
    const actions = Object.fromEntries(
      ACTION_IDS.map((id) => [id, legacy[id] || granted.includes(id)]),
    ) as Record<ActionId, boolean>;
    return granted.length === 0
      ? { ...row, path: 'authz', notMigrated: true, actions }
      : { ...row, path: 'authz', notMigrated: true, grantedByAuthz: granted, actions };
  }
  const actions = Object.fromEntries(
    ACTION_IDS.map((id) => [id, (isActionMigrated(id) ? authz[id] : undefined) ?? legacy[id]]),
  ) as Record<ActionId, boolean>;
  return { ...row, path: 'authz', actions };
}

/**
 * The migrated actions whose permission openedx-authz#664 gives Course Limited
 * Staff (`course_limited_staff` in the `role_extensions.yaml` files of the
 * `course_authoring`, `enrollments`, `learner_administration` and
 * `learner_grading` applets): any dashboard permission (A),
 * `courses.view_course_info` (B), the enrollment permissions (C, D),
 * `courses.manage_learner_grading` (I), `courses.view_cohorts` and
 * `courses.manage_cohorts` (L, O, P), `courses.view_learner_course_status` (R)
 * and `courses.view_grading_settings` (T). Of these, only the cohort CSV upload
 * (P, `CohortCSV` with `courses.manage_cohorts`) is denied to the role on
 * `master`. The other hidden roles get no dashboard permission.
 */
const LIMITED_STAFF_GRANTS: readonly ActionId[] = [
  'A',
  'B',
  'C',
  'D',
  'I',
  'L',
  'O',
  'P',
  'R',
  'T',
];

/**
 * `role-matrix.md`, "AuthZ path (flag on)". AuthZ decides the migrated actions
 * of a migrated role, and global staff is allowed everything. A legacy role
 * left unmigrated in manual mode holds no AuthZ assignment, so it is denied
 * every migrated action and keeps its legacy result on the others.
 */
const AUTHZ_ROWS: readonly MatrixRow[] = (
  [
    { role: 'globalStaff', legacy: LEGACY_FULL, authz: AUTHZ_FULL, tabs: ALL_TABS },
    { role: 'courseAdmin', legacy: LEGACY_ADMIN, authz: AUTHZ_FULL, tabs: ALL_TABS },
    {
      role: 'orgWideCourseAdmin',
      legacy: LEGACY_ADMIN,
      authz: AUTHZ_FULL,
      tabs: ALL_TABS,
      note: 'Note 4: the org scope should match the course, which no PR test covers',
    },
    {
      role: 'courseStaff',
      legacy: LEGACY_STAFF,
      authz: AUTHZ_STAFF,
      tabs: ALL_TABS,
      note: 'Notes 1 and 7: more than the Staff role (F, P), and the Course Team and Date Extensions tabs',
    },
    { role: 'orgWideCourseStaff', legacy: LEGACY_STAFF, authz: AUTHZ_STAFF, tabs: ALL_TABS },
    {
      role: 'discussionAdmin',
      origin: 'migrated',
      legacyRole: 'discussionAdmin',
      mode: '@authz-auto-migration',
      legacy: LEGACY_DISCUSSION_ADMIN,
      authz: AUTHZ_STAFF,
      tabs: ALL_TABS,
      note: 'Note 2: migrated to Course Staff, and keeps forum-role management (H), which is not migrated',
    },
    {
      role: 'courseEditor',
      legacy: NONE,
      authz: AUTHZ_READ_ONLY,
      tabs: READ_ONLY_TABS,
      note: 'Note 3: opens the dashboard with a read-only Course Team and the Grading tab',
    },
    { role: 'courseAuditor', legacy: NONE, authz: AUTHZ_READ_ONLY, tabs: READ_ONLY_TABS },
    {
      role: 'courseLimitedStaff',
      legacy: LEGACY_STAFF,
      hiddenRoleGrants: LIMITED_STAFF_GRANTS,
      tabs: STAFF_TABS,
      note: 'Not migrated, and openedx-authz#664 adds the cohort CSV upload (P) to its legacy result',
    },
    { role: 'courseDataResearcher', legacy: LEGACY_DATA_RESEARCHER, tabs: [] },
    { role: 'courseBetaTester', legacy: NONE, tabs: undefined },
    {
      role: 'authzCcxCoach',
      origin: 'migrated',
      legacyRole: 'ccxCoachRole',
      mode: '@authz-auto-migration',
      legacy: NONE,
      tabs: undefined,
      note: 'Note 5: the migration assigns `ccx_coach`, a role no v4.0.0 schema defines',
    },
    {
      role: 'adminRole',
      origin: 'unmigrated',
      legacyRole: 'adminRole',
      mode: '@authz-manual-migration',
      legacy: LEGACY_ADMIN,
      authz: AUTHZ_NONE,
      tabs: undefined,
      note: 'Note 6: H, M and N keep their legacy rule with the flag on',
    },
    {
      role: 'staffRole',
      origin: 'unmigrated',
      legacyRole: 'staffRole',
      mode: '@authz-manual-migration',
      legacy: LEGACY_STAFF,
      authz: AUTHZ_NONE,
      tabs: undefined,
    },
    { role: 'learner', legacy: NONE, authz: AUTHZ_NONE, tabs: undefined },
  ] satisfies readonly AuthzRowSpec[]
).map(authzRow);

export const ROLE_MATRIX: readonly MatrixRow[] = [...LEGACY_ROWS, ...AUTHZ_ROWS];

/** The rows of one path. */
export function rowsFor(path: DashboardPath): readonly MatrixRow[] {
  return ROLE_MATRIX.filter((row) => row.path === path);
}

/** A row's name in a test title: the role, plus how it got there when that matters. */
export function rowName(row: MatrixRow): string {
  return row.origin === undefined ? row.role : `${row.role} (${row.origin})`;
}
