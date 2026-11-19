import type { APIRequestContext } from '@playwright/test';

import type { AppConfig } from '../config';
import { STUDIO_JSON_ACCEPT, studioJson, studioOrigin, studioWriteHeaders } from './studio-origin';

/** The course optimizer's broken-link scan: `POST` queues it, the status view reads it. */
export const LINK_CHECK_PATH = '/api/contentstore/v0/link_check';
export const LINK_CHECK_STATUS_PATH = '/api/contentstore/v0/link_check_status';

/** What the status view reports: the scan's task state, and its results once it has run. */
export interface LinkCheckStatus {
  /** `Pending`, `In Progress`, `Succeeded`, `Failed`, … or absent before any scan. */
  readonly LinkCheckStatus?: string;
  readonly [key: string]: unknown;
}

/**
 * Queues a broken-link scan of the course — the course optimizer's "Start
 * scanning". Returns the task state the view answers with.
 */
export async function startLinkCheck(
  request: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): Promise<LinkCheckStatus> {
  const headers = await studioWriteHeaders(request, config);
  const response = await request.post(`${studioOrigin(config)}${LINK_CHECK_PATH}/${courseKey}`, {
    headers,
  });
  return studioJson<LinkCheckStatus>(response, `Starting a link check of ${courseKey}`);
}

/** Reads the state (and, once finished, the results) of the course's latest scan. */
export async function fetchLinkCheckStatus(
  request: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): Promise<LinkCheckStatus> {
  const response = await request.get(
    `${studioOrigin(config)}${LINK_CHECK_STATUS_PATH}/${courseKey}`,
    { headers: STUDIO_JSON_ACCEPT },
  );
  return studioJson<LinkCheckStatus>(response, `Reading the link check status of ${courseKey}`);
}
