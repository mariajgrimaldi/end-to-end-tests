import type { APIRequestContext } from '@playwright/test';

import type { AppConfig } from '../config';
import { STUDIO_JSON_ACCEPT, studioJson, studioOrigin, studioWriteHeaders } from './studio-origin';

/** Proctored exam settings, as the authoring MFE's Pages & Resources reads and writes them. */
export const PROCTORED_EXAM_SETTINGS_PATH = '/api/contentstore/v1/proctored_exam_settings';

/** The proctoring validation the authoring MFE's Advanced Settings page reads. */
export const PROCTORING_ERRORS_PATH = '/api/contentstore/v1/proctoring_errors';

/** The course's proctoring configuration (`proctored_exam_settings`). */
export interface ProctoredExamSettings {
  readonly enable_proctored_exams: boolean;
  readonly allow_proctoring_opt_out: boolean;
  readonly proctoring_provider: string;
  readonly proctoring_escalation_email: string | null;
  readonly create_zendesk_tickets: boolean;
}

interface RawProctoredExamConfiguration {
  readonly proctored_exam_settings: ProctoredExamSettings;
}

/** Reads the course's proctored exam settings. */
export async function fetchProctoredExamSettings(
  request: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): Promise<ProctoredExamSettings> {
  const response = await request.get(
    `${studioOrigin(config)}${PROCTORED_EXAM_SETTINGS_PATH}/${courseKey}`,
    { headers: STUDIO_JSON_ACCEPT },
  );
  const raw = await studioJson<RawProctoredExamConfiguration>(
    response,
    `Reading the proctored exam settings of ${courseKey}`,
  );
  return raw.proctored_exam_settings;
}

/**
 * Saves proctored exam settings. The view validates the whole document, so a
 * caller sends the settings it read with only the fields it means to change.
 * Returns the settings as saved.
 */
export async function updateProctoredExamSettings(
  request: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  settings: ProctoredExamSettings,
): Promise<ProctoredExamSettings> {
  const headers = await studioWriteHeaders(request, config);
  const response = await request.post(
    `${studioOrigin(config)}${PROCTORED_EXAM_SETTINGS_PATH}/${courseKey}`,
    { data: { proctored_exam_settings: settings }, headers },
  );
  const raw = await studioJson<RawProctoredExamConfiguration>(
    response,
    `Saving the proctored exam settings of ${courseKey}`,
  );
  return raw.proctored_exam_settings;
}

/** What the Advanced Settings page reads about the course's proctoring setup. */
export interface ProctoringErrors {
  readonly mfe_proctored_exam_settings_url: string;
  readonly proctoring_errors: readonly unknown[];
}

/**
 * Reads the proctoring validation errors of the course's advanced settings —
 * the request the authoring MFE's Advanced Settings page makes on load.
 */
export async function fetchProctoringErrors(
  request: APIRequestContext,
  config: AppConfig,
  courseKey: string,
): Promise<ProctoringErrors> {
  const response = await request.get(
    `${studioOrigin(config)}${PROCTORING_ERRORS_PATH}/${courseKey}`,
    { headers: STUDIO_JSON_ACCEPT },
  );
  return studioJson<ProctoringErrors>(response, `Reading the proctoring errors of ${courseKey}`);
}
