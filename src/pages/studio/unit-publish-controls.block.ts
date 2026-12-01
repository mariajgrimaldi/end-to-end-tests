import type { Locator, Page, Response } from '@playwright/test';

import { STUDIO_UNIT_PAGE_SELECTORS, TIMEOUTS, type AppConfig } from '../../config';
import { XBLOCK_PATH } from '../../api';
import { COURSE_OUTLINE_PERMISSIONS, waitForPermissionCheck } from './course-permissions.block';
import { StudioUnitPage } from './unit.page';
import { waitForWrite } from './wait-for-write';

/**
 * Anchors for the publish controls in the unit page's sidebar footer
 * (`src/course-unit/legacy-sidebar/components/sidebar-footer/` of
 * frontend-app-authoring `master`, `3b17b19426`). Both unit sidebars render
 * this footer.
 */
export const UNIT_PUBLISH_CONTROL_SELECTORS = {
  /** The sidebar footer that holds Publish, Discard Changes and Copy unit. */
  footer: '.course-unit-sidebar-footer',
  /** "Discard changes", a link-styled button with its own class (`ActionButtons.tsx:44-53`). */
  discardButton: '.course-unit-sidebar-footer__discard-changes__btn',
  /**
   * The discard confirmation's "Discard changes" action, which is the primary button in
   * the footer of the `AlertModal`, beside the tertiary "Cancel".
   */
  confirmDiscardButton: '.pgn__alert-modal .pgn__modal-footer button.btn-primary',
} as const;

/**
 * The unit page's Publish and Discard Changes controls, which the authoring
 * MFE shows from the viewer's permissions on the course. Locators and actions
 * only; the spec asserts.
 */
export class UnitPublishControls {
  private readonly s = UNIT_PUBLISH_CONTROL_SELECTORS;
  private readonly unitPage: StudioUnitPage;
  readonly footer: Locator;
  readonly publishButton: Locator;
  readonly discardButton: Locator;

  constructor(
    private readonly page: Page,
    config: AppConfig,
  ) {
    this.unitPage = new StudioUnitPage(page, config);
    this.footer = page.locator(this.s.footer);
    this.publishButton = page.locator(STUDIO_UNIT_PAGE_SELECTORS.publishButton);
    this.discardButton = page.locator(this.s.discardButton);
  }

  /**
   * Opens the unit and waits for the MFE's answer to the outline permissions,
   * which decides both controls (`src/CourseAuthoringContext.tsx`), and then for
   * the sidebar footer they render in.
   */
  async goto(unitUsageKey: string): Promise<void> {
    await waitForPermissionCheck(this.page, COURSE_OUTLINE_PERMISSIONS, () =>
      this.unitPage.goto(unitUsageKey),
    );
    await this.footer.first().waitFor({ state: 'attached', timeout: TIMEOUTS.navigation });
  }

  /**
   * Clicks Discard Changes and confirms it, and returns the response to the
   * xblock write that the confirmation sends, whatever its status.
   */
  async discardChanges(): Promise<Response> {
    await this.discardButton.click();
    return waitForWrite(
      this.page,
      {
        method: ['POST', 'PATCH'],
        urlIncludes: `${XBLOCK_PATH}block-v1:`,
        timeout: TIMEOUTS.studioSettingsSave,
      },
      () => this.page.locator(this.s.confirmDiscardButton).click(),
    );
  }
}
