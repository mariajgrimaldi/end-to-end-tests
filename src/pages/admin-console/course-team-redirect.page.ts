import type { Locator, Page } from '@playwright/test';

import { TIMEOUTS, type AppConfig } from '../../config';

/** Anchors of the authoring MFE's Course Team page, on frontend-app-authoring `master`. */
const COURSE_TEAM_SELECTORS = {
  /**
   * The permission-denied alert ("You are not authorized to view this page."),
   * the one element `PermissionDeniedAlert.jsx` gives a test id.
   */
  permissionDenied: '[data-testid="permissionDeniedAlert"]',
} as const;

/**
 * The authoring MFE's Course Team page (`/course/<course key>/course_team`)
 * as a way into the console. With `authz.enable_course_authoring` on for the
 * course, the page sends a user who holds `courses.view_course_team` to the
 * console's team of that course and shows anyone else its permission-denied
 * alert (`src/course-team/CourseTeam.tsx:63-87` in frontend-app-authoring
 * `master`).
 *
 * It lives beside the console's page objects because the console is where it
 * leads; it only opens the page and reports where it ended up.
 */
export class CourseTeamRedirect {
  /** The authoring MFE's permission-denied alert. */
  readonly permissionDenied: Locator;

  constructor(
    readonly page: Page,
    private readonly config: AppConfig,
    /** The console's origin, e.g. `http://apps.example.org/admin-console`. */
    private readonly consoleOrigin: string,
  ) {
    this.permissionDenied = page.locator(COURSE_TEAM_SELECTORS.permissionDenied);
  }

  /** The Course Team page of one course in the authoring MFE. */
  url(courseKey: string): string {
    return `${this.config.mfeUrls.authoring}/course/${courseKey}/course_team`;
  }

  /**
   * Opens the Course Team page and waits until it has settled: on the console
   * or on the permission-denied alert. The page keeps a spinner up while it
   * checks the flag and the permission, so neither ending can be read sooner.
   */
  async open(courseKey: string): Promise<void> {
    await this.page.goto(this.url(courseKey), { waitUntil: 'domcontentloaded' });
    // Whichever ending comes first settles the page. The other wait runs out
    // on its own and is answered here, so it never fails the test later; if
    // neither comes, the spec's assertions say what the page showed instead.
    const settled = (wait: Promise<unknown>) =>
      wait.then(
        () => true,
        () => false,
      );
    await Promise.race([
      settled(this.page.waitForURL((url) => this.isConsole(url), { timeout: TIMEOUTS.navigation })),
      settled(this.permissionDenied.waitFor({ state: 'visible', timeout: TIMEOUTS.navigation })),
    ]);
  }

  /** Whether `url` is the console's home, whatever its query. */
  isConsole(url: URL): boolean {
    return `${url.origin}${url.pathname}`.replace(/\/$/, '') === `${this.consoleOrigin}/authz`;
  }
}
