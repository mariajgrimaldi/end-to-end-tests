import type { Locator, Page, Response } from '@playwright/test';

import { STUDIO_SHELL_SELECTORS, TIMEOUTS, type AppConfig } from '../../config';
import { AUTHZ_BASE } from '../../api';
import { authoringCourseBaseUrl } from './authoring-base';

/**
 * Anchors for what the authoring MFE shows or hides on a course page from the
 * viewer's AuthZ permissions (`src/authz/permissionHelpers.ts` of
 * frontend-app-authoring). Measured from frontend-app-authoring `master`
 * (`3b17b19426`).
 */
export const STUDIO_COURSE_PERMISSION_SELECTORS = {
  /**
   * The info alert "You have view-only access to this page" that a page shows
   * a viewer who may read it and not change it. `ViewOnlyPermissionsAlert`
   * ships this test id (`src/generic/ViewOnlyPermissionsAlert.tsx:21`).
   */
  viewOnlyAlert: '[data-testid="viewOnlyPermissionsAlert"]',
  /**
   * The Schedule section of Schedule & Details, which shows its own view-only
   * alert to a viewer who may edit the details and not the dates
   * (`src/schedule-and-details/schedule-section/index.jsx:119-129`).
   */
  scheduleSection: 'section#schedule',
  /** The header dropdown menu that is open, which holds the menu's links. */
  openMenu: '.dropdown-menu.show',
  /**
   * The Tools menu's links, told apart by their target (`src/header/hooks.tsx:150-199`).
   * They are "Import", "Export Course", "Export Tags" and "Checklists".
   */
  toolsLink: {
    import: 'a[href$="/import"]',
    export: 'a[href$="/export"]',
    exportTags: 'a[href$="#export-tags"]',
    checklists: 'a[href$="/checklists"]',
  },
  /**
   * The control each page offers to add something, which the page renders only
   * to a viewer allowed to add it.
   */
  addControl: {
    /** Files: "Add files" (`files-and-videos/generic/table-components/TableActions.jsx:94-98`). */
    files: '.files-table button.btn-primary',
    /** Custom pages: "New page" in the header (`custom-pages/CustomPages.tsx:177-185`). */
    customPage: '[data-testid="header-add-button"]',
    /**
     * Textbooks and course updates: "New textbook" and "New update", the one
     * button of the sub-header's actions (`textbooks/Textbooks.tsx:87-97`,
     * `course-updates/CourseUpdates.tsx:146`).
     */
    subHeaderAction: 'header.sub-header .sub-header-actions button.btn-primary',
  },
} as const;

/** A link of the course header's Tools menu. */
export type ToolsMenuLink = keyof typeof STUDIO_COURSE_PERMISSION_SELECTORS.toolsLink;

/** The path the authoring MFE posts its permission questions to (`src/authz/data/api.ts`). */
const VALIDATE_PATH = `${AUTHZ_BASE}/permissions/validate/me`;

/**
 * The permissions `CourseAuthoringContext` asks about (`getCourseOutlinePermissions`
 * in `src/authz/permissionHelpers.ts`). The outline and the unit page decide
 * their edit and publish controls from this one question.
 */
export const COURSE_OUTLINE_PERMISSIONS: readonly string[] = [
  'courses.view_course',
  'courses.edit_course_content',
  'courses.publish_course_content',
];

/**
 * The permission question each course page of the authoring MFE asks for
 * itself, one helper of `src/authz/permissionHelpers.ts` each. A page decides
 * its add controls and its view-only alert from the answer, so a spec that
 * asserts either waits for this question first.
 */
export const COURSE_PAGE_PERMISSIONS = {
  /** `getFilesPermissions`, asked by the Files page (`files-page/FilesPage.jsx:42`). */
  files: [
    'courses.view_files',
    'courses.create_files',
    'courses.delete_files',
    'courses.edit_files',
  ],
  /**
   * `getPagesAndResourcesPermissions`, asked by Custom pages and Textbooks
   * (`custom-pages/CustomPages.tsx:88`, `textbooks/Textbooks.tsx:35`).
   */
  pagesAndResources: ['courses.view_pages_and_resources', 'courses.manage_pages_and_resources'],
  /** `getCourseUpdatesPermissions` (`course-updates/CourseUpdates.tsx:59`). */
  courseUpdates: ['courses.view_course_updates', 'courses.manage_course_updates'],
  /** `getGradingPermissions` (`grading-settings/GradingSettings.jsx:51`). */
  grading: ['courses.view_grading_settings', 'courses.edit_grading_settings'],
  /** `getGroupConfigurationsPermissions` (`group-configurations/index.tsx:44`). */
  groupConfigurations: ['courses.view_group_configurations', 'courses.manage_group_configurations'],
  /** `getScheduleAndDetailsPermissions` (`schedule-and-details/index.tsx:70`). */
  scheduleAndDetails: [
    'courses.view_schedule_and_details',
    'courses.edit_schedule',
    'courses.edit_details',
  ],
  /** `getAdvancedSettingsPermissions` (`advanced-settings/AdvancedSettings.tsx:51`). */
  advancedSettings: ['courses.view_advanced_settings', 'courses.manage_advanced_settings'],
  /** `getCertificatesPermissions` (`certificates/context.tsx:41`). */
  certificates: ['courses.view_certificates', 'courses.manage_certificates'],
  /**
   * `getTagsPermissions`, asked by the unit page's Align sidebar
   * (`course-unit/unit-sidebar/UnitAlignSidebar.tsx:17`).
   */
  tags: ['courses.manage_tags'],
  /**
   * The Settings menu's question, which names the view and edit permissions of each
   * settings page and `courses.view_course_team` (`header/hooks.tsx:86-93`).
   */
  settingsMenu: [
    'courses.view_advanced_settings',
    'courses.manage_advanced_settings',
    'courses.view_grading_settings',
    'courses.edit_grading_settings',
    'courses.view_schedule_and_details',
    'courses.edit_schedule',
    'courses.edit_details',
    'courses.view_course_team',
    'courses.view_group_configurations',
    'courses.manage_group_configurations',
    'courses.view_certificates',
    'courses.manage_certificates',
  ],
  /**
   * The Tools menu's question, which names the outline permissions, the checklists and
   * import and export (`header/hooks.tsx:154-158`).
   */
  toolsMenu: [
    ...COURSE_OUTLINE_PERMISSIONS,
    'courses.view_checklists',
    'courses.import_course',
    'courses.export_course',
    'courses.export_tags',
  ],
} as const satisfies Record<string, readonly string[]>;

/** The actions one permission question of the MFE names, in any order. */
function askedActions(body: string | null): string[] {
  try {
    const items = JSON.parse(body ?? '[]') as readonly { readonly action?: string }[];
    return items.map((item) => item.action ?? '').sort();
  } catch {
    return [];
  }
}

/**
 * Runs `action` and waits for the authoring MFE's permission question that
 * names exactly `permissions`. Each component asks its own set, and the header
 * menus ask sets that overlap with the page's, so matching the whole set picks
 * the question whose answer renders the controls a spec checks. A spec that
 * asserts a control is absent waits for it first, instead of reading the page
 * before the answer arrived.
 *
 * Returns the response, so a spec can also read what the platform answered.
 */
export async function waitForPermissionCheck(
  page: Page,
  permissions: readonly string[],
  action: () => Promise<unknown>,
): Promise<Response> {
  const wanted = JSON.stringify([...permissions].sort());
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        r.url().includes(VALIDATE_PATH) &&
        JSON.stringify(askedActions(r.request().postData())) === wanted,
      { timeout: TIMEOUTS.navigation },
    ),
    action(),
  ]);
  return response;
}

/**
 * The permission-gated parts every course page of the authoring MFE shares,
 * which are the view-only alert, the add controls and the header's Tools and Settings
 * menus. Locators and actions only; the spec asserts.
 */
export class StudioCoursePermissions {
  private readonly s = STUDIO_COURSE_PERMISSION_SELECTORS;
  /** The view-only alert, on whatever course page is open. */
  readonly viewOnlyAlert: Locator;
  /** The view-only alert of the Schedule section of Schedule & Details. */
  readonly scheduleViewOnlyAlert: Locator;
  /** The course header's Tools menu toggle. */
  readonly toolsMenuToggle: Locator;
  /** The course header's Settings menu toggle. */
  readonly settingsMenuToggle: Locator;

  constructor(
    private readonly page: Page,
    private readonly config: AppConfig,
  ) {
    this.viewOnlyAlert = page.locator(this.s.viewOnlyAlert);
    this.scheduleViewOnlyAlert = page.locator(this.s.scheduleSection).locator(this.s.viewOnlyAlert);
    this.toolsMenuToggle = page.locator(STUDIO_SHELL_SELECTORS.toolsMenu);
    this.settingsMenuToggle = page.locator(STUDIO_SHELL_SELECTORS.settingsMenu);
  }

  /** A page's add control, by the page that offers it. */
  addControl(kind: keyof typeof STUDIO_COURSE_PERMISSION_SELECTORS.addControl): Locator {
    return this.page.locator(this.s.addControl[kind]);
  }

  /**
   * Opens a page of the authoring MFE that Studio has no URL for, such as
   * Custom pages, from the course's MFE base. The page objects of those pages
   * wait for a control only an editing viewer gets, so a read-only viewer is
   * brought there with this.
   */
  async gotoAuthoringPath(courseKey: string, path: string): Promise<void> {
    const base = await authoringCourseBaseUrl(this.page, this.config, courseKey);
    await this.page.goto(`${base}/${path}`, { waitUntil: 'domcontentloaded' });
  }

  /** Opens the Tools menu and waits for it to show. */
  async openToolsMenu(): Promise<void> {
    await this.openMenu(this.toolsMenuToggle);
  }

  /** One link of the open Tools menu. Open the menu first. */
  toolsMenuLink(link: ToolsMenuLink): Locator {
    return this.page.locator(this.s.openMenu).locator(this.s.toolsLink[link]);
  }

  /** Opens the Settings menu and waits for it to show. */
  async openSettingsMenu(): Promise<void> {
    await this.openMenu(this.settingsMenuToggle);
  }

  /**
   * The link of the open Settings menu that points at `href`. "Roles and
   * Permissions" points at the admin console's URL for the course
   * (`header/hooks.tsx:115-127`, `authz/urls.ts:19-21`), which the spec builds
   * with the console page object.
   */
  settingsMenuLink(href: string): Locator {
    return this.page.locator(this.s.openMenu).locator(`a[href="${href}"]`);
  }

  private async openMenu(toggle: Locator): Promise<void> {
    await toggle.click();
    await this.page
      .locator(this.s.openMenu)
      .first()
      .waitFor({ state: 'visible', timeout: TIMEOUTS.optionalOverlay });
  }
}
