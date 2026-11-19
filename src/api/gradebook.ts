import type { APIRequestContext } from '@playwright/test';

import type { AppConfig } from '../config';
import { lmsGet } from './lms-json';

/** The LMS gradebook API the gradebook MFE reads: `GET …/<course>/`. */
export const GRADEBOOK_PATH = '/api/grades/v1/gradebook';

/** One learner's row in the gradebook, as much of it as the specs read. */
export interface GradebookEntry {
  readonly username: string;
  readonly percent: number;
  readonly [key: string]: unknown;
}

/**
 * Lists the gradebook rows of the learners whose username contains
 * `usernameContains`, the request the gradebook MFE makes when it searches by
 * learner. This list path prefetches the course roles of every user it lists
 * before it grades them; a request with `username` grades one user and does not.
 * Returns the first page of rows.
 */
export async function searchGradebook(
  request: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  usernameContains: string,
): Promise<readonly GradebookEntry[]> {
  const page = await lmsGet<{ readonly results: readonly GradebookEntry[] }>(
    request,
    `${config.baseUrls.lms}${GRADEBOOK_PATH}/${courseKey}/?username_contains=${encodeURIComponent(usernameContains)}`,
    `Searching the gradebook of ${courseKey} for ${usernameContains}`,
  );
  return page.results;
}
