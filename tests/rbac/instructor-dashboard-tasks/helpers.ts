import type { APIRequestContext, APIResponse, Page } from '@playwright/test';

import type { StudioLearner, TestFixtures, WorkerFixtures } from '../../../src/fixtures';
import type { AppConfig } from '../../../src/config';
import { CSRF_HEADER, assignRole, fetchCsrfToken } from '../../../src/api';
import {
  disableAuthzForCourse,
  enableAuthzForCourse,
  type MigrationMode,
  type MigrationModeProbe,
} from '../../../src/steps';
import {
  addLearnerContent,
  sharedCaseCourse,
  type CourseContentOptions,
} from '../instructor-dashboard/case-setup';
import { DASHBOARD_AUTHZ_TAGS } from '../instructor-dashboard/helpers';

/**
 * Shared setup for the background task specs. Each test needs a course whose
 * flag is on through a course override, a learner with a wrong answer to start
 * a grading task on, and one or more accounts holding AuthZ roles, so the setup
 * lives here once.
 */

/** The tags of every spec in this folder: the instructor dashboard AuthZ tags, plus cohorts for the CSV upload. */
export const LEGACY_PATHS_TAGS: string[] = [...DASHBOARD_AUTHZ_TAGS, '@cohorts'];

/**
 * What every case course holds. One value for every call site keeps the shared
 * course the same whichever test of a worker builds it first.
 */
const CASE_CONTENT: CourseContentOptions = { gradedProblem: true, cohorts: true };

/** An account and the openedx-authz role it gets on the case course once the flag is on. */
export interface CastMember {
  readonly account: {
    readonly request: APIRequestContext;
    readonly identity: { readonly username: string; readonly email: string };
  };
  readonly role: string;
}

/** The fixtures the setup reads, as the specs pass them through. */
export type CaseFixtures = Pick<
  TestFixtures,
  'config' | 'adminLms' | 'resyncStudioAuthor' | 'newLearner'
> &
  Pick<WorkerFixtures, 'authzMigrationMode'> & { readonly page: Page };

/** What a test body gets once the course is ready and the flag is on. */
export interface FlaggedCase {
  readonly courseKey: string;
  /** The learner who answered the graded problem wrong before the flag went on. */
  readonly learner: StudioLearner;
  readonly problemKey: string;
}

/**
 * The target's migration mode. Without an admin account there is none, and
 * every case skips at its first admin step before the mode matters.
 */
function modeOf(probe: MigrationModeProbe | undefined): MigrationMode {
  return probe?.mode ?? 'manual';
}

/**
 * Builds or reuses the slot's course, adds a fresh learner with a wrong answer,
 * turns the flag on for the course, assigns each cast member its role and runs
 * `body`. Teardown turns the course override off again, which on an automatic target also rolls the
 * course's assignments back.
 *
 * `slot` must name one call site, with the worker and retry in it, as
 * `sharedCaseCourse` requires.
 */
export async function withFlaggedCourse(
  fixtures: CaseFixtures,
  slot: string,
  cast: readonly CastMember[],
  body: (testCase: FlaggedCase) => Promise<void>,
): Promise<void> {
  const { page, config, adminLms, authzMigrationMode, resyncStudioAuthor, newLearner } = fixtures;
  const author = page.request;
  await resyncStudioAuthor();
  const { courseKey, content } = await sharedCaseCourse(
    author,
    config,
    slot,
    undefined,
    CASE_CONTENT,
  );
  const learner = await newLearner();
  const { graded } = await addLearnerContent(learner, config, courseKey, content);

  const mode = modeOf(authzMigrationMode);
  try {
    await adminLms(async (session) => {
      await enableAuthzForCourse(session, config, courseKey, {
        mode,
        note: `e2e instructor dashboard background tasks ${slot}`,
      });
      for (const { account, role } of cast) {
        await assignRole(session, config, {
          role,
          scopes: [courseKey],
          users: [account.identity.username],
        });
      }
    });
    await body({ courseKey, learner, problemKey: graded!.problem.usageKey });
  } finally {
    await adminLms((session) => disableAuthzForCourse(session, config, courseKey, { mode }));
  }
}

/** The CSRF and referer headers a session write needs, with the caller's own token. */
async function writeHeaders(
  request: APIRequestContext,
  config: AppConfig,
): Promise<Record<string, string>> {
  const token = await fetchCsrfToken(request, config);
  return { [CSRF_HEADER]: token, Referer: config.baseUrls.lms, Accept: 'application/json' };
}

/** A JSON write, the encoding the MFE uses for the v2 endpoints. Returns the raw response. */
export async function sendJson(
  request: APIRequestContext,
  config: AppConfig,
  method: 'POST' | 'PUT',
  url: string,
  data?: unknown,
): Promise<APIResponse> {
  return request.fetch(url, {
    method,
    ...(data !== undefined ? { data } : {}),
    headers: await writeHeaders(request, config),
  });
}

/** A form `POST`, the encoding the v1 instructor views read. Returns the raw response. */
export async function postForm(
  request: APIRequestContext,
  config: AppConfig,
  url: string,
  form: Record<string, string>,
): Promise<APIResponse> {
  return request.post(url, { form, headers: await writeHeaders(request, config) });
}

/** Uploads a cohort CSV under the `uploaded-file` key `CohortCSV` reads. Returns the raw response. */
export async function postCohortCsv(
  request: APIRequestContext,
  config: AppConfig,
  url: string,
  fileName: string,
  csv: string,
): Promise<APIResponse> {
  return request.post(url, {
    headers: await writeHeaders(request, config),
    multipart: {
      'uploaded-file': { name: fileName, mimeType: 'text/csv', buffer: Buffer.from(csv) },
    },
  });
}

/** A `GET` that asks for JSON. Returns the raw response. */
export function getJson(request: APIRequestContext, url: string): Promise<APIResponse> {
  return request.get(url, { headers: { Accept: 'application/json' } });
}
