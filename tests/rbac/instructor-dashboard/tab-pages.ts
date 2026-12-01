import type { Locator, Page, Response } from '@playwright/test';

import { TIMEOUTS } from '../../../src/config';
import { InstructorCohortsPage } from '../../../src/pages/lms/instructor/cohorts.page';
import { InstructorGradingPage } from '../../../src/pages/lms/instructor/grading.page';

/**
 * The Grading and Cohorts tab actions the Willow RBAC cases need and the shared
 * page objects do not offer. They work for a role that sees only part of a tab:
 * the shared grading actions find the options menu through the View Gradebook
 * link, which Course Editor and Course Auditor do not see.
 */

/**
 * The Gradebook MFE's warning that the user may not view the course's Gradebook
 * ("You are not authorized to view the gradebook for this course.",
 * `GradebookHeader` in frontend-app-gradebook 2.0.0-alpha.9). The header has one
 * other warning of the same shape, for frozen grades, which needs a course that
 * has ended.
 */
const GRADEBOOK_REFUSAL = '.gradebook-header [role="alert"].alert-warning';

/**
 * Whether a response answers the enrollment roles request the Gradebook MFE
 * sends before it loads any grade (`GET /api/enrollment/v2/roles/` in
 * frontend-app-gradebook 2.0.0-alpha.9, `/v1/` in older releases).
 */
function isEnrollmentRoles(response: Response): boolean {
  const path = new URL(response.url()).pathname;
  return path.startsWith('/api/enrollment/') && path.endsWith('/roles/');
}

/** The Gradebook as the actor reached it from View Gradebook. */
export interface GradebookVisit {
  /** The page that shows the Gradebook: the dashboard's own page, or a new tab. */
  readonly page: Page;
  /** The refusal warning, shown when the Gradebook MFE does not accept the user. */
  readonly refusal: Locator;
  /** Every grade list response the Gradebook received so far (`GET …/gradebook/<key>/`). */
  readonly gradeResponses: readonly Response[];
}

/** Studio's grading settings as the actor reached them from the options menu. */
export interface StudioGradingVisit {
  /** The new tab that shows Settings > Grading. */
  readonly page: Page;
  /** The grading policy response the page loaded the settings from. */
  readonly grading: Response;
}

/** The Grading tab, with its options menu reached whether or not View Gradebook is shown. */
export class GradingOptionsTab extends InstructorGradingPage {
  /** "View Grading Configuration" in the open options menu: its one item that is not a link to Studio. */
  get configurationOption(): Locator {
    return this.page.locator(
      `${this.s.openDropdownMenu} ${this.s.dropdownItem}:not([target="_blank"])`,
    );
  }

  /**
   * Chooses View Grading Configuration in the open options menu and waits for
   * the request the configuration modal sends when it opens
   * (`GET …/grading-config`), then for the modal.
   *
   * Returns:
   *   The `grading-config` response.
   */
  async openConfiguration(): Promise<Response> {
    const response = await this.waitForApi({ method: 'GET', urlIncludes: '/grading-config' }, () =>
      this.configurationOption.click(),
    );
    await this.dialog.waitFor();
    return response;
  }

  /**
   * Chooses View Course Grading Settings in the open options menu, which opens
   * Settings > Grading of the authoring MFE in a new tab, and waits for the
   * grading policy request that page sends on load
   * (`GET /api/contentstore/v1/course_grading/<key>`, `src/grading-settings/data/api.js`).
   *
   * Args:
   *   courseKey: the course whose grading settings the link opens.
   *
   * Returns:
   *   The new tab and the grading policy response.
   */
  async openStudioSettings(courseKey: string): Promise<StudioGradingVisit> {
    const context = this.page.context();
    const gradingPath = `/api/contentstore/v1/course_grading/${courseKey}`;
    const grading = context.waitForEvent('response', {
      predicate: (response) =>
        response.request().method() === 'GET' &&
        decodeURIComponent(new URL(response.url()).pathname) === gradingPath,
      timeout: TIMEOUTS.navigation,
    });
    const [popup] = await Promise.all([
      context.waitForEvent('page'),
      this.studioGradingLink.click(),
    ]);
    await popup.waitForLoadState('domcontentloaded');
    return { page: popup, grading: await grading };
  }

  /**
   * Follows View Gradebook and waits until the Gradebook MFE has asked the
   * enrollment roles API whether the user may see the course's Gradebook. The
   * grade list responses that follow are collected into the visit as they
   * arrive, on whichever page of the actor's context shows the Gradebook.
   *
   * Args:
   *   courseKey: the course whose Gradebook the link opens.
   *
   * Returns:
   *   The visit, for the spec to read the refusal and the grade list.
   */
  async followGradebook(courseKey: string): Promise<GradebookVisit> {
    const context = this.page.context();
    const gradeListPath = `/api/grades/v1/gradebook/${courseKey}/`;
    const gradeResponses: Response[] = [];
    context.on('response', (response) => {
      const path = decodeURIComponent(new URL(response.url()).pathname);
      if (path === gradeListPath && response.request().method() === 'GET') {
        gradeResponses.push(response);
      }
    });
    const roles = context.waitForEvent('response', {
      predicate: isEnrollmentRoles,
      timeout: TIMEOUTS.navigation,
    });
    const page = await this.viewGradebook();
    await roles;
    return { page, refusal: page.locator(GRADEBOOK_REFUSAL), gradeResponses };
  }
}

/** The Cohorts tab, with the selected cohort's settings and the switch that turns cohorts off. */
export class CohortManagementTab extends InstructorCohortsPage {
  /** The selected cohort's Settings panel, where its content group is chosen. */
  private get settingsPanel(): Locator {
    return this.main.locator('#cohort-management-tabs-tabpane-settings');
  }

  /** The content group `groupId` in the settings' "Select a Content Group" list. */
  contentGroupOption(groupId: number): Locator {
    return this.settingsPanel.locator(
      `${this.s.cohortContentGroupSelect} option[value="${groupId}"]`,
    );
  }

  /** The cohort `cohortId` in the cohort picker. */
  cohortOption(cohortId: number): Locator {
    return this.cohortPicker.locator(`option[value="${cohortId}"]`);
  }

  /**
   * Shows the cohort and opens its Settings tab, then waits for the settings
   * form. A user who may manage cohorts lands on Manage Learners first.
   */
  async openCohortSettings(cohortId: number): Promise<void> {
    await this.showCohortCard(cohortId);
    await this.cohortSettingsTab.click();
    await this.settingsPanel.locator('form').waitFor();
  }

  /**
   * Picks "Select a Content Group" and the group `groupId` in the open cohort
   * settings, and saves them.
   *
   * Returns:
   *   The response of the cohort update (`PATCH /api/cohorts/v1/courses/<key>/cohorts/<id>`).
   */
  async linkContentGroup(groupId: number): Promise<Response> {
    const form = this.settingsPanel.locator('form');
    await form.locator(this.s.cohortContentGroupRadio).check();
    await form.locator(this.s.cohortContentGroupSelect).selectOption(String(groupId));
    return this.waitForApi({ method: 'PATCH', urlIncludes: '/api/cohorts/v1/courses/' }, () =>
      form.locator(this.s.cohortFormSubmit).click(),
    );
  }

  /**
   * Opens Disable Cohorts from the gear beside the tab's title and confirms it.
   *
   * Returns:
   *   The response of the settings update (`PUT /api/cohorts/v1/settings/<key>`).
   */
  async disableCohorts(): Promise<Response> {
    await this.disableCohortsButton.click();
    await this.dialog.waitFor();
    return this.waitForApi({ method: 'PUT', urlIncludes: '/api/cohorts/v1/settings/' }, () =>
      this.dialogConfirmButton().click(),
    );
  }
}
