import type { APIRequestContext, APIResponse } from '@playwright/test';

import { getRunId, type AppConfig } from '../../../src/config';
import {
  CSRF_HEADER,
  buildSection,
  fetchCsrfToken,
  enableCohorts,
  enrollInCourseViaApi,
  firstProblem,
  instructorApiBase,
  primeCoursewareForLearner,
  updateCourseDetails,
  updateXBlock,
  type AuthoredProblem,
  type AuthoredSection,
} from '../../../src/api';
import { submitProblem } from '../../../src/steps';
import { migrationCourse } from '../transition/helpers';
import { ACTION_IDS, type ActionId, type MatrixRow } from './role-matrix';

/**
 * The setup and readings every tab spec shares (ticket 02b): the content a case
 * adds to its own course, and one shape for the result of each action, so a spec
 * compares a whole matrix row at once and the flag-change spec can compare the
 * readings taken before and after a change.
 */

/** A learner the case acts on, other than the actor: a `newLearner()` account. */
export interface CaseLearner {
  readonly request: APIRequestContext;
  readonly identity: { readonly username: string; readonly email: string };
}

/** What a case asks its course to hold, beyond the published unit `migrationCourse` builds. */
export interface CaseContent {
  /** Enroll this learner, the one enrollment, grading and extension actions target. */
  readonly learner?: CaseLearner;
  /**
   * A graded Homework subsection with one problem, due a week from now, which the
   * learner (required) has answered wrong: what the grading actions reset,
   * rescore and override, and what a date extension extends.
   */
  readonly gradedProblem?: boolean;
  /** Turn cohorts on, which the Cohorts tab needs before it lists or creates any. */
  readonly cohorts?: boolean;
  /**
   * Give the course an entrance exam through Schedule & Details, which the
   * entrance exam rescore (action N) needs. The stack must set `ENTRANCE_EXAMS`.
   */
  readonly entranceExam?: boolean;
}

/** What {@link addCaseContent} built. */
export interface CaseCourseContent {
  readonly learner?: CaseLearner;
  readonly graded?: {
    readonly section: AuthoredSection;
    readonly subsectionKey: string;
    readonly problem: AuthoredProblem;
    /** The subsection's due date (ISO). */
    readonly due: string;
  };
}

/** A week out: what the extension cases extend, harmless for the others. */
const DUE_IN_MS = 7 * 24 * 60 * 60 * 1000;

/** What {@link addCourseContent} adds to a course, apart from the learner. */
export type CourseContentOptions = Omit<CaseContent, 'learner'>;

/** What {@link addCourseContent} built: the graded subsection, without any learner's answer. */
export interface SharedCourseContent {
  readonly graded?: CaseCourseContent['graded'];
}

/**
 * Adds the learner-independent part of a case's content to a course, as the
 * worker author: cohorts on, the entrance exam, and the graded subsection with
 * its due date. The capability tests of one role share this part.
 */
export async function addCourseContent(
  author: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  label: string,
  options: CourseContentOptions,
): Promise<SharedCourseContent> {
  if (options.cohorts) await enableCohorts(author, config, courseKey);
  if (options.entranceExam) {
    // `update_course_details` creates the exam only for the string 'true'.
    await updateCourseDetails(author, config, courseKey, {
      entrance_exam_enabled: 'true',
      entrance_exam_minimum_score_pct: '50',
    });
  }
  if (!options.gradedProblem) return {};

  const section = await buildSection(author, config, courseKey, `${label} graded`, {
    subsections: [{ gradedAs: 'Homework', units: [{ blocks: ['multiplechoiceresponse'] }] }],
    publish: true,
  });
  const { subsectionKey, problem } = firstProblem(section);
  const due = new Date(Date.now() + DUE_IN_MS).toISOString();
  await updateXBlock(author, config, subsectionKey, { metadata: { due } });
  return { graded: { section, subsectionKey, problem, due } };
}

/**
 * Adds one test's learner to a course built by {@link addCourseContent}: the
 * enrollment, and a wrong answer to the graded problem when the course has one.
 * Call it before `setUpRow`, so that on an automatic target the enrollment and
 * the submission exist when the flag is turned on.
 */
export async function addLearnerContent(
  learner: CaseLearner,
  config: AppConfig,
  courseKey: string,
  course: SharedCourseContent,
): Promise<CaseCourseContent> {
  await enrollInCourseViaApi(learner.request, config, courseKey);
  if (course.graded === undefined) return { learner };
  const { subsectionKey, problem } = course.graded;
  await primeCoursewareForLearner(learner.request, config, subsectionKey);
  await submitProblem(learner.request, config, courseKey, problem, problem.incorrect);
  return { learner, graded: course.graded };
}

/**
 * Adds a case's content to the course it created with `migrationCourse`, as the
 * worker author. Call it before `setUpRow`, so that on an automatic target the
 * learner's enrollment and submission exist when the flag is turned on.
 */
export async function addCaseContent(
  author: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  label: string,
  content: CaseContent,
): Promise<CaseCourseContent> {
  const { learner, ...options } = content;
  if (options.gradedProblem && learner === undefined) {
    throw new Error('A graded problem needs a learner to answer it.');
  }
  const course = await addCourseContent(author, config, courseKey, label, options);
  if (learner === undefined) return {};
  return addLearnerContent(learner, config, courseKey, course);
}

/**
 * One value per key for the life of the worker process. Playwright runs each
 * worker in its own process and starts a new one after a failure, so the cache
 * never crosses workers, and a retry builds again. A build that fails is
 * dropped, so the next test that needs it builds it again.
 */
const workerCache = new Map<string, Promise<unknown>>();

function oncePerWorker<T>(key: string, build: () => Promise<T>): Promise<T> {
  const cached = workerCache.get(key);
  if (cached !== undefined) return cached as Promise<T>;
  const built = build().catch((error: unknown) => {
    workerCache.delete(key);
    throw error;
  });
  workerCache.set(key, built);
  return built;
}

/** A course the capability tests of one role share, and the content built in it. */
export interface SharedCaseCourse {
  readonly courseKey: string;
  readonly content: SharedCourseContent;
}

/**
 * The course the capability tests of one role share in this worker: the first
 * test that asks for `slot` creates it with `migrationCourse` and adds the
 * learner-independent content, and the others reuse it. Each test still adds
 * its own learner with {@link addLearnerContent} and sets up its own actor,
 * since both are fresh accounts per test. `slot` must name one call site and
 * one row, with the worker and retry in it, and the same call site must always
 * pass the same `org` and `options`.
 */
export function sharedCaseCourse(
  author: APIRequestContext,
  config: AppConfig,
  slot: string,
  org: string | undefined,
  options: CourseContentOptions,
): Promise<SharedCaseCourse> {
  return oncePerWorker(`case-course:${slot}`, async () => {
    const courseSlot = nextCourseSlot(slot);
    const courseKey = await migrationCourse(author, config, getRunId(), courseSlot, org);
    const content = await addCourseContent(author, config, courseKey, courseSlot, options);
    return { courseKey, content };
  });
}

/** How many times this worker process has started building the course of each slot. */
const courseBuilds = new Map<string, number>();

/**
 * A short token for this worker process. The run ID is shared by every worker
 * of a run, and Playwright starts a new worker process with an empty cache after
 * a failure, so without this token the new process would build its course under
 * a name an earlier process already used.
 */
const PROCESS_TOKEN = `P${Math.random().toString(36).slice(2, 6)}`;

/**
 * The slot that names the course of a build: `slot` with this process's token,
 * and with the attempt number after a failed build. Studio can finish creating
 * a course after the client gave up waiting, so a new attempt under the same
 * name would fail with `CourseExistsError`.
 *
 * Args:
 *   slot: the slot `sharedCaseCourse` was called with, for example `CTl3W0R0`.
 *
 * Returns:
 *   The slot for this build, for example `CTl3W0R0Pab12` and then `CTl3W0R0Pab12B1`.
 */
function nextCourseSlot(slot: string): string {
  const attempt = courseBuilds.get(slot) ?? 0;
  courseBuilds.set(slot, attempt + 1);
  const base = `${slot}${PROCESS_TOKEN}`;
  return attempt === 0 ? base : `${base}B${attempt}`;
}

/**
 * The outcome of one action as the matrix states it. A denial on a DRF endpoint
 * must carry the platform's standard body (`error_code: permission_denied`,
 * NFR-3), so a `403` without it reads as `denied without permission_denied`.
 */
export type ActionOutcome = 'allowed' | 'denied' | `unexpected ${string}`;

/**
 * Actions answered by DRF views, whose denial carries the standard error body.
 * M is a v1 function view and O a Studio view that answers `404`.
 */
const DRF_ACTIONS: ReadonlySet<ActionId> = new Set([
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
  'N',
  'P',
  'Q',
  'R',
]);

/** The status a denied request answers with: `404` for the cohort settings endpoint (O), `403` elsewhere. */
const deniedStatus = (action: ActionId): number => (action === 'O' ? 404 : 403);

/** Reads one response as an {@link ActionOutcome} of `action`. */
export async function outcomeOf(action: ActionId, response: APIResponse): Promise<ActionOutcome> {
  const status = response.status();
  if (status >= 200 && status < 300) {
    return 'allowed';
  }
  if (status !== deniedStatus(action)) return `unexpected ${status}`;
  if (!DRF_ACTIONS.has(action)) return 'denied';
  const body = (await response.json().catch(() => ({}))) as { error_code?: string };
  return body.error_code === 'permission_denied'
    ? 'denied'
    : 'unexpected 403 without permission_denied';
}

/** One request per action, run as the actor. Each returns the raw response. */
export type ActionProbes = Partial<Record<ActionId, () => Promise<APIResponse>>>;

/**
 * Runs each probe in {@link ACTION_IDS} order, one after another (some actions
 * change state another reads), and returns every outcome together, so a failure
 * names each cell that moved.
 */
export async function readActions(
  probes: ActionProbes,
): Promise<Partial<Record<ActionId, ActionOutcome>>> {
  const readings: Partial<Record<ActionId, ActionOutcome>> = {};
  for (const action of ACTION_IDS) {
    const probe = probes[action];
    if (probe !== undefined) readings[action] = await outcomeOf(action, await probe());
  }
  return readings;
}

/** What {@link readActions} reads for `row` when every one of `actions` follows the matrix. */
export function expectedOutcomes(
  row: MatrixRow,
  actions: readonly ActionId[],
): Partial<Record<ActionId, ActionOutcome>> {
  return Object.fromEntries(
    actions.map((action) => [action, row.actions[action] ? 'allowed' : 'denied']),
  );
}

/**
 * The learner search the Grading and Date Extensions tabs share
 * (`GET /api/instructor/v2/courses/<key>/learners/<user>`, `LearnerView`), as a
 * probe of action R for {@link readActions}.
 */
export function learnerSearchProbe(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  learner: CaseLearner,
): () => Promise<APIResponse> {
  const url = `${instructorApiBase(config, courseKey)}/learners/${encodeURIComponent(learner.identity.username)}`;
  return () => actor.get(url, { headers: { Accept: 'application/json' } });
}

/**
 * The Course Info fields of the dashboard model (openedx-platform#39402). A user
 * who opens the dashboard without `courses.view_course_info` still gets `200`,
 * with each of these fields `null` (FR-2).
 */
export const COURSE_INFO_FIELDS = [
  'enrollment_start',
  'enrollment_end',
  'start',
  'end',
  'pacing',
  'has_started',
  'has_ended',
  'total_enrollment',
  'learner_count',
  'staff_count',
  'enrollment_counts',
  'num_sections',
  'grade_cutoffs',
  'course_errors',
  'studio_url',
] as const;

/**
 * The Course Info fields the model always fills for a user who may see them.
 * The enrollment dates and the end date stay `null` on a course that sets none.
 */
const ALWAYS_SET_COURSE_INFO_FIELDS = COURSE_INFO_FIELDS.filter(
  (field) => !['enrollment_start', 'enrollment_end', 'end'].includes(field),
);

/**
 * Reads actions A and B from one request to the dashboard model
 * (`GET /api/instructor/v2/courses/<key>`), as the actor. B is allowed when the
 * model fills the Course Info fields, and denied either with the dashboard's
 * `403` or with a `200` whose Course Info fields are all `null`. Any other mix
 * reads as unexpected.
 */
export async function readCourseInfo(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): Promise<{ readonly A: ActionOutcome; readonly B: ActionOutcome }> {
  const response = await actor.get(instructorApiBase(config, courseKey), {
    headers: { Accept: 'application/json' },
  });
  const A = await outcomeOf('A', response);
  if (A !== 'allowed') return { A, B: await outcomeOf('B', response) };
  const body = (await response.json()) as Record<string, unknown>;
  const set = (field: string): boolean => body[field] !== null && body[field] !== undefined;
  if (ALWAYS_SET_COURSE_INFO_FIELDS.every(set)) return { A, B: 'allowed' };
  if (!COURSE_INFO_FIELDS.some(set)) return { A, B: 'denied' };
  return {
    A,
    B: `unexpected 200 with Course Info fields ${COURSE_INFO_FIELDS.filter(set).join(', ')} only`,
  };
}

/** The enrollment list of the Enrollments tab (`GET …/enrollments`, action C), as a probe. */
export function enrollmentsProbe(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): () => Promise<APIResponse> {
  const url = `${instructorApiBase(config, courseKey)}/enrollments?page_size=100`;
  return () => actor.get(url, { headers: { Accept: 'application/json' } });
}

/** The course team list of the Course Team tab (`GET …/team`, action F), as a probe. */
export function courseTeamListProbe(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): () => Promise<APIResponse> {
  const url = `${instructorApiBase(config, courseKey)}/team`;
  return () => actor.get(url, { headers: { Accept: 'application/json' } });
}

/**
 * Enrolls or unenrolls `learner` (`POST …/enrollments/modify`, action D) without
 * e-mailing them, as a probe.
 */
export function enrollmentModifyProbe(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  learner: CaseLearner,
  action: 'enroll' | 'unenroll',
): () => Promise<APIResponse> {
  return () =>
    postAsActor(actor, config, `${instructorApiBase(config, courseKey)}/enrollments/modify`, {
      identifier: [learner.identity.email],
      action,
      auto_enroll: false,
      email_students: false,
    });
}

/**
 * Adds or removes `learner` as a beta tester (`POST …/beta_testers/modify`,
 * action E) without e-mailing them, as a probe.
 */
export function betaTesterModifyProbe(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  learner: CaseLearner,
  action: 'add' | 'remove',
): () => Promise<APIResponse> {
  return () =>
    postAsActor(actor, config, `${instructorApiBase(config, courseKey)}/beta_testers/modify`, {
      identifier: [learner.identity.email],
      action,
      auto_enroll: false,
      email_students: false,
    });
}

/** A JSON `POST` with the actor's CSRF token, answered with the raw response whatever its status. */
async function postAsActor(
  actor: APIRequestContext,
  config: AppConfig,
  url: string,
  data: unknown,
): Promise<APIResponse> {
  const token = await fetchCsrfToken(actor, config);
  return actor.post(url, {
    data,
    headers: { [CSRF_HEADER]: token, Referer: config.baseUrls.lms, Accept: 'application/json' },
  });
}

/**
 * The requests of action K, in the order the Date Extensions tab sends them:
 * the learner search, the extension list (`unit_extensions`), granting one
 * (`change_due_date`) and resetting it (the legacy `reset_due_date`, which the
 * MFE still calls).
 */
export const DATE_EXTENSION_STEPS = ['search', 'list', 'grant', 'reset'] as const;

export type DateExtensionStep = (typeof DATE_EXTENSION_STEPS)[number];

/** How far a granted extension moves the due date: past the subsection's own due date. */
const EXTENSION_IN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * One probe per {@link DATE_EXTENSION_STEPS} step, run as `actor` on the
 * learner's extension of `subsectionKey`, each with the payload the MFE sends.
 * The writes fetch a CSRF token on the actor's own context first.
 */
export function dateExtensionProbes(
  actor: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  learner: CaseLearner,
  subsectionKey: string,
): Record<DateExtensionStep, () => Promise<APIResponse>> {
  const base = instructorApiBase(config, courseKey);
  const { username } = learner.identity;
  const post = async (url: string, data: Record<string, string>) => {
    const token = await fetchCsrfToken(actor, config);
    return actor.post(url, {
      data,
      headers: { [CSRF_HEADER]: token, Referer: config.baseUrls.lms },
    });
  };
  return {
    search: learnerSearchProbe(actor, config, courseKey, learner),
    list: () =>
      actor.get(`${base}/unit_extensions?${new URLSearchParams({ email_or_username: username })}`, {
        headers: { Accept: 'application/json' },
      }),
    grant: () =>
      post(`${base}/change_due_date`, {
        email_or_username: username,
        block_id: subsectionKey,
        due_datetime: new Date(Date.now() + EXTENSION_IN_MS).toISOString(),
        reason: 'e2e date extension',
      }),
    reset: () =>
      post(`${config.baseUrls.lms}/courses/${courseKey}/instructor/api/reset_due_date`, {
        student: username,
        url: subsectionKey,
      }),
  };
}

/** The matrix action each {@link DATE_EXTENSION_STEPS} step reads as. */
export const DATE_EXTENSION_STEP_ACTION: Readonly<Record<DateExtensionStep, ActionId>> = {
  search: 'R',
  list: 'Q',
  grant: 'K',
  reset: 'K',
};

/**
 * Runs the probes of {@link dateExtensionProbes} in order, each read as its
 * {@link DATE_EXTENSION_STEP_ACTION} through {@link readActions}, and returns
 * every step's outcome together.
 */
export async function readDateExtensions(
  probes: Record<DateExtensionStep, () => Promise<APIResponse>>,
): Promise<Record<DateExtensionStep, ActionOutcome | undefined>> {
  const readings = {} as Record<DateExtensionStep, ActionOutcome | undefined>;
  for (const step of DATE_EXTENSION_STEPS) {
    const action = DATE_EXTENSION_STEP_ACTION[step];
    readings[step] = (await readActions({ [action]: probes[step] }))[action];
  }
  return readings;
}
