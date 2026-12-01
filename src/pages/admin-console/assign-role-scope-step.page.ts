import type { Locator, Page, Response } from '@playwright/test';

import { TIMEOUTS } from '../../config';
import { AUTHZ_BASE } from '../../api';

/**
 * Anchors of the Assign Role wizard's second step ("Where it applies") on
 * frontend-app-admin-console `master` 18ce66c
 * (`role-assignation-wizard/components/`).
 */
const SCOPE_STEP_SELECTORS = {
  /** The scope search box, the one control the step gives an id (`controlId="scope-search"`). */
  searchInput: '#scope-search',
  /**
   * The inline report of a save the API took only in part: a warning alert
   * when some assignments landed, a danger alert when none did
   * (`DefineApplicationScopeStep.tsx`). The modal's request-failure alert is a
   * danger alert too, but it sits outside the step.
   */
  partialFailure: '.assign-role-wizard .define-application-scope-step .alert-warning',
  totalFailure: '.assign-role-wizard .define-application-scope-step .alert-danger',
  /** One line per failed user and scope pair, under either report. */
  failureLine: 'li',
} as const;

/** The aggregate scope that covers every course of one organization, as the wizard keys it. */
export const orgCoursesScope = (org: string): string => `course-v1:${org}+*`;

/** The aggregate scope that covers every course on the platform, as the wizard keys it. */
export const PLATFORM_COURSES_SCOPE = 'course-v1:*';

/**
 * The Assign Role wizard's second step, the part {@link AssignRoleWizard} does
 * not cover: the scope search and the report of a save that failed in part.
 *
 * The scope list is paginated and loads more pages as it scrolls, so a scope
 * the test needs may not be on the first page. {@link search} narrows it by
 * display name (`GET scopes/?search=`), which is what puts a test's own course
 * and its organization's aggregate entry on screen. The toggles themselves,
 * aggregate ones included, are {@link AssignRoleWizard.scopeToggle}.
 */
export class AssignRoleScopeStep {
  private readonly s = SCOPE_STEP_SELECTORS;

  readonly searchInput: Locator;
  readonly partialFailure: Locator;
  readonly totalFailure: Locator;
  readonly partialFailureLines: Locator;

  constructor(readonly page: Page) {
    this.searchInput = page.locator(this.s.searchInput);
    this.partialFailure = page.locator(this.s.partialFailure);
    this.totalFailure = page.locator(this.s.totalFailure);
    this.partialFailureLines = this.partialFailure.locator(this.s.failureLine);
  }

  /**
   * Types a search term and waits for the debounced `scopes/` request that
   * carries it.
   */
  async search(term: string): Promise<Response> {
    const [response] = await Promise.all([
      this.page.waitForResponse(
        (r) => {
          const url = new URL(r.url());
          return (
            url.pathname.endsWith(`${AUTHZ_BASE}/scopes/`) &&
            url.searchParams.get('search') === term
          );
        },
        { timeout: TIMEOUTS.navigation },
      ),
      this.searchInput.fill(term),
    ]);
    return response;
  }
}
