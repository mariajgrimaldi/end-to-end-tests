import type { APIRequestContext } from '@playwright/test';

import { expect } from '../../../src/fixtures';
import {
  buildSection,
  createContentGroups,
  createCourseUpdate,
  createCustomPage,
  createTextbook,
  fetchCourseUpdates,
  fetchCustomPages,
  fetchGradingPolicy,
  fetchGroupConfigurations,
  fetchObjectTags,
  fetchTextbooks,
  setObjectTags,
  updateGradingPolicy,
} from '../../../src/api';
import { TAG_DRAWER_SELECTORS, TIMEOUTS, type AppConfig } from '../../../src/config';
import {
  COURSE_PAGE_PERMISSIONS,
  StudioCoursePermissions,
  waitForPermissionCheck,
} from '../../../src/pages/studio/course-permissions.block';
import { StudioGradingPage } from '../../../src/pages/studio/settings/grading.page';
import { StudioGroupConfigurationsPage } from '../../../src/pages/studio/settings/group-configurations.page';
import { AuthoringSidebar } from '../../../src/pages/studio/sidebar/authoring-sidebar.page';
import { TagDrawer } from '../../../src/pages/studio/sidebar/tag-drawer.page';
import { TextbooksPage } from '../../../src/pages/studio/textbooks/textbooks.page';
import { UpdatesPage } from '../../../src/pages/studio/updates/updates.page';
import { TAG } from '../../../src/steps';
import {
  STUDIO_COURSE_ROLE_TAGS,
  suffixOf,
  test,
  writeStatus,
  type StudioRoleActor,
} from './helpers';

/**
 * Course Editor and Course Auditor on the course's pages and the settings
 * Course Editor may change (`new-tests.md`: "Change pages, textbooks,
 * updates, tags, grading and group configurations").
 *
 * Course Editor holds `courses.manage_pages_and_resources` (custom pages and
 * textbooks), `courses.manage_course_updates`, `courses.manage_tags`,
 * `courses.edit_grading_settings` and `courses.manage_group_configurations`.
 * Course Auditor holds only their `view_*` counterparts (openedx-authz
 * `role_extensions.yaml:73-111`). Each page asks the platform for its own
 * permissions and, without the manage one, hides its add control and shows
 * the view-only alert or renders read-only (frontend-app-authoring
 * `src/authz/permissionHelpers.ts`). Each test checks one page for one role. It reads
 * what the page offers, and then what the platform does with the write.
 */

/** Custom pages' path under the course's authoring MFE base (`StudioCustomPagesPage.goto`). */
const CUSTOM_PAGES_PATH = 'custom-pages';

/**
 * Opens Custom pages as `actor` and waits for the page's permission answer.
 * The page object waits for "New page", which a read-only viewer never gets,
 * so both roles open the page this way.
 */
async function openCustomPages(
  actor: StudioRoleActor,
  config: AppConfig,
): Promise<StudioCoursePermissions> {
  const permissions = new StudioCoursePermissions(actor.page, config);
  await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.pagesAndResources, () =>
    permissions.gotoAuthoringPath(actor.courseKey, CUSTOM_PAGES_PATH),
  );
  return permissions;
}

/**
 * Builds a unit of the test's own as the worker author, opens it as `actor`
 * with the Align sidebar showing its tag drawer, and returns the unit's usage
 * key. The wait covers the page load and the sidebar, since the tags question
 * can be asked by either.
 */
async function openUnitTags(
  author: APIRequestContext,
  actor: StudioRoleActor,
  config: AppConfig,
  label: string,
): Promise<string> {
  const section = await buildSection(author, config, actor.courseKey, label, {
    subsections: [{ units: [{ blocks: [] }] }],
  });
  const unitKey = section.units[0]?.usageKey ?? '';
  const sidebar = new AuthoringSidebar(actor.page, config);
  await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.tags, async () => {
    await actor.unitPage.goto(unitKey);
    await sidebar.openPage('align');
  });
  await new TagDrawer(actor.page, config).waitOpen();
  return unitKey;
}

/** The tag values applied to `objectId`, across taxonomies. */
async function tagValues(
  request: APIRequestContext,
  config: AppConfig,
  objectId: string,
): Promise<string[]> {
  return (await fetchObjectTags(request, config, objectId)).flatMap((entry) =>
    entry.tags.map((row) => row.value),
  );
}

test.describe(
  'Course Editor and Course Auditor in Studio: pages and settings',
  { tag: [...STUDIO_COURSE_ROLE_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * Course Editor holds `courses.manage_pages_and_resources`, so Custom
     * pages offers "New page" (`custom-pages/CustomPages.tsx:177`) and the
     * platform creates a `static_tab` for it (openedx-platform
     * `xblock_storage_handlers/view_handlers.py:212-213`).
     */
    test('Course Editor adds a custom page', async ({ page, config, roleActor }) => {
      const editor = await roleActor('course_editor');
      const permissions = await openCustomPages(editor, config);

      await expect(permissions.addControl('customPage')).toBeVisible();
      const before = (await fetchCustomPages(page.request, config, editor.courseKey)).length;
      const created = await createCustomPage(editor.request, config, editor.courseKey);

      expect(created).toContain('static_tab');
      expect(await fetchCustomPages(page.request, config, editor.courseKey)).toHaveLength(
        before + 1,
      );
    });

    /**
     * Course Auditor lacks `courses.manage_pages_and_resources`, so Custom
     * pages shows the view-only alert and no "New page"
     * (`CustomPages.tsx:177-198`), and the platform refuses the page.
     */
    test('Course Auditor reads custom pages and cannot add one', async ({
      page,
      config,
      roleActor,
    }) => {
      const auditor = await roleActor('course_auditor');
      const permissions = await openCustomPages(auditor, config);

      await expect(permissions.viewOnlyAlert).toBeVisible();
      await expect(permissions.addControl('customPage')).toHaveCount(0);
      const before = (await fetchCustomPages(page.request, config, auditor.courseKey)).length;

      expect(await writeStatus(createCustomPage(auditor.request, config, auditor.courseKey))).toBe(
        403,
      );
      expect(await fetchCustomPages(page.request, config, auditor.courseKey)).toHaveLength(before);
    });

    /**
     * Textbook writes check `courses.manage_pages_and_resources` (openedx-platform
     * `contentstore/views/course.py:1680-1693`), which Course Editor holds, so
     * Textbooks offers "New textbook" (`textbooks/Textbooks.tsx:87-97`).
     */
    test('Course Editor adds a textbook', async ({ page, config, roleActor }, testInfo) => {
      const editor = await roleActor('course_editor');
      const textbooks = new TextbooksPage(editor.page, config);
      const permissions = new StudioCoursePermissions(editor.page, config);
      await waitForPermissionCheck(editor.page, COURSE_PAGE_PERMISSIONS.pagesAndResources, () =>
        textbooks.goto(editor.courseKey),
      );

      await expect(permissions.addControl('subHeaderAction')).toBeVisible();
      const tabTitle = `E2E editor textbook ${suffixOf(testInfo.testId)}`;
      await createTextbook(editor.request, config, editor.courseKey, {
        tabTitle,
        chapters: [{ title: 'Chapter 1', url: '/static/e2e-chapter-1.pdf' }],
      });

      expect(
        (await fetchTextbooks(page.request, config, editor.courseKey)).map((row) => row.tab_title),
      ).toContain(tabTitle);
    });

    /**
     * Course Auditor lacks `courses.manage_pages_and_resources`, so Textbooks
     * shows the view-only alert and no "New textbook" (`Textbooks.tsx:87-98`),
     * and the platform refuses the textbook.
     */
    test('Course Auditor reads textbooks and cannot add one', async ({
      page,
      config,
      roleActor,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      const textbooks = new TextbooksPage(auditor.page, config);
      const permissions = new StudioCoursePermissions(auditor.page, config);
      await waitForPermissionCheck(auditor.page, COURSE_PAGE_PERMISSIONS.pagesAndResources, () =>
        textbooks.goto(auditor.courseKey),
      );

      await expect(permissions.viewOnlyAlert).toBeVisible();
      await expect(permissions.addControl('subHeaderAction')).toHaveCount(0);
      const tabTitle = `E2E auditor textbook ${suffixOf(testInfo.testId)}`;

      expect(
        await writeStatus(
          createTextbook(auditor.request, config, auditor.courseKey, {
            tabTitle,
            chapters: [{ title: 'Chapter 1', url: '/static/e2e-chapter-1.pdf' }],
          }),
        ),
      ).toBe(403);
      expect(
        (await fetchTextbooks(page.request, config, auditor.courseKey)).map((row) => row.tab_title),
      ).not.toContain(tabTitle);
    });

    /**
     * Course Editor holds `courses.manage_course_updates`, which the updates
     * endpoint checks on a write (openedx-platform `contentstore/views/course.py:1349-1357`),
     * so Course Updates offers "New update" and the post lands.
     */
    test('Course Editor posts a course update', async ({ page, config, roleActor }, testInfo) => {
      const editor = await roleActor('course_editor');
      const updates = new UpdatesPage(editor.page, config);
      const permissions = new StudioCoursePermissions(editor.page, config);
      await waitForPermissionCheck(editor.page, COURSE_PAGE_PERMISSIONS.courseUpdates, () =>
        updates.goto(editor.courseKey),
      );

      await expect(permissions.addControl('subHeaderAction')).toBeVisible();
      const text = `E2E editor update ${suffixOf(testInfo.testId)}`;
      await updates.newUpdate(text);

      expect(
        (await fetchCourseUpdates(page.request, config, editor.courseKey)).some((row) =>
          row.content.includes(text),
        ),
      ).toBe(true);
    });

    /**
     * Course Auditor lacks `courses.manage_course_updates`, so Course Updates
     * shows the view-only alert and no "New update"
     * (`course-updates/CourseUpdates.tsx:146,161`), and the platform refuses the post.
     */
    test('Course Auditor reads course updates and cannot post one', async ({
      page,
      config,
      roleActor,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      const updates = new UpdatesPage(auditor.page, config);
      const permissions = new StudioCoursePermissions(auditor.page, config);
      await waitForPermissionCheck(auditor.page, COURSE_PAGE_PERMISSIONS.courseUpdates, () =>
        updates.goto(auditor.courseKey),
      );

      await expect(permissions.viewOnlyAlert).toBeVisible();
      await expect(permissions.addControl('subHeaderAction')).toHaveCount(0);
      const content = `<p>E2E auditor update ${suffixOf(testInfo.testId)}</p>`;

      expect(
        await writeStatus(
          createCourseUpdate(auditor.request, config, auditor.courseKey, {
            date: 'January 1, 2026',
            content,
          }),
        ),
      ).toBe(403);
      expect(
        (await fetchCourseUpdates(page.request, config, auditor.courseKey)).map(
          (row) => row.content,
        ),
      ).not.toContain(content);
    });

    /**
     * Tagging a unit checks `courses.manage_tags` on a course under AuthZ
     * (openedx-platform `content_tagging/rules.py:281-285`), which Course
     * Editor holds, so the unit's tag drawer offers "Manage tags"
     * (frontend-app-authoring `content-tags-drawer/ContentTagsDrawer.tsx:209-219`).
     */
    test(
      'Course Editor tags a unit',
      { tag: '@taxonomies' },
      async ({ page, config, roleActor, workerTaxonomy }, testInfo) => {
        const editor = await roleActor('course_editor');
        const unitKey = await openUnitTags(
          page.request,
          editor,
          config,
          `E2E editor tags ${suffixOf(testInfo.testId)}`,
        );

        await expect(editor.page.locator(TAG_DRAWER_SELECTORS.enterEditButton)).toBeVisible();
        await setObjectTags(editor.request, config, unitKey, workerTaxonomy.taxonomy.id, [
          TAG.childOneA,
        ]);

        expect(await tagValues(page.request, config, unitKey)).toContain(TAG.childOneA);
      },
    );

    /**
     * Course Auditor lacks `courses.manage_tags`, so the Align sidebar shows
     * the drawer read-only with no "Manage tags"
     * (`course-unit/unit-sidebar/UnitAlignSidebar.tsx:39`), and the platform
     * refuses the tag.
     */
    test(
      'Course Auditor sees no option to add a tag and cannot tag a unit',
      { tag: '@taxonomies' },
      async ({ page, config, roleActor, workerTaxonomy }, testInfo) => {
        const auditor = await roleActor('course_auditor');
        const unitKey = await openUnitTags(
          page.request,
          auditor,
          config,
          `E2E auditor tags ${suffixOf(testInfo.testId)}`,
        );

        await expect(auditor.page.locator(TAG_DRAWER_SELECTORS.enterEditButton)).toHaveCount(0);

        expect(
          await writeStatus(
            setObjectTags(auditor.request, config, unitKey, workerTaxonomy.taxonomy.id, [
              TAG.childOneA,
            ]),
          ),
        ).toBe(403);
        expect(await tagValues(page.request, config, unitKey)).toEqual([]);
      },
    );

    /**
     * Course Editor holds `courses.edit_grading_settings`, which the grading
     * save checks (openedx-platform `rest_api/v3/views/authoring_grading.py:176`),
     * so the grade range is editable and a moved cutoff is saved. The worker
     * author first sets a single Pass cutoff at 50, so the handle to drag is
     * known.
     */
    test('Course Editor changes the grade cutoffs', async ({ page, config, roleActor }) => {
      const editor = await roleActor('course_editor');
      const before = await fetchGradingPolicy(page.request, config, editor.courseKey);
      await updateGradingPolicy(page.request, config, editor.courseKey, {
        ...before,
        grade_cutoffs: { Pass: 0.5 },
      });
      const grading = new StudioGradingPage(editor.page, config);
      await waitForPermissionCheck(editor.page, COURSE_PAGE_PERMISSIONS.grading, () =>
        grading.goto(editor.courseKey),
      );

      const settled = await grading.dragCutoff(50, 65);
      expect(settled).not.toBe(50);
      expect((await grading.save()).status).toBe(200);

      await expect
        .poll(async () => {
          const { grade_cutoffs } = await fetchGradingPolicy(
            page.request,
            config,
            editor.courseKey,
          );
          return Math.round((grade_cutoffs.Pass ?? 0) * 100);
        })
        .toBe(settled);
    });

    /**
     * Course Auditor lacks `courses.edit_grading_settings`, so Grading shows
     * the view-only alert with its fields disabled and no "New assignment
     * type" (`grading-settings/GradingSettings.jsx:129,210,275`,
     * `deadline-section/index.jsx:61`), and the platform refuses a new policy
     * (`rest_api/v1/views/grading.py:122`).
     */
    test('Course Auditor reads grading and cannot change the grade cutoffs', async ({
      page,
      config,
      roleActor,
    }) => {
      const auditor = await roleActor('course_auditor');
      const grading = new StudioGradingPage(auditor.page, config);
      const permissions = new StudioCoursePermissions(auditor.page, config);
      await waitForPermissionCheck(auditor.page, COURSE_PAGE_PERMISSIONS.grading, () =>
        grading.goto(auditor.courseKey),
      );

      await expect(permissions.viewOnlyAlert).toBeVisible();
      await expect(grading.gracePeriod).toBeDisabled();
      await expect(grading.addAssignmentTypeButton).toHaveCount(0);
      const before = await fetchGradingPolicy(page.request, config, auditor.courseKey);
      const pass = before.grade_cutoffs.Pass ?? 0.5;

      expect(
        await writeStatus(
          updateGradingPolicy(auditor.request, config, auditor.courseKey, {
            ...before,
            grade_cutoffs: { ...before.grade_cutoffs, Pass: pass === 0.6 ? 0.55 : 0.6 },
          }),
        ),
      ).toBe(403);
      expect(
        (await fetchGradingPolicy(page.request, config, auditor.courseKey)).grade_cutoffs,
      ).toEqual(before.grade_cutoffs);
    });

    /**
     * Course Editor holds `courses.manage_group_configurations`, which a group
     * configuration write checks (openedx-platform `contentstore/views/course.py:170-182`),
     * so Group Configurations offers a new content group and the group is saved.
     */
    test('Course Editor adds a content group', async ({ page, config, roleActor }, testInfo) => {
      const editor = await roleActor('course_editor');
      const groups = new StudioGroupConfigurationsPage(editor.page, config);
      await waitForPermissionCheck(editor.page, COURSE_PAGE_PERMISSIONS.groupConfigurations, () =>
        groups.goto(editor.courseKey),
      );

      const name = `E2E editor group ${suffixOf(testInfo.testId)}`;
      const { status } = await groups.addContentGroup(editor.courseKey, name);

      expect(status).toBeLessThan(300);
      expect(
        (await fetchGroupConfigurations(page.request, config, editor.courseKey)).flatMap((entry) =>
          entry.groups.map((group) => group.name),
        ),
      ).toContain(name);
    });

    /**
     * Course Auditor lacks `courses.manage_group_configurations`, so Group
     * Configurations renders read-only with no way to add a group
     * (`group-configurations/index.tsx:120-138`,
     * `content-groups-section/index.tsx:69,83`), and the platform refuses
     * the configuration. This page shows no view-only alert.
     */
    test('Course Auditor reads group configurations and cannot add one', async ({
      page,
      config,
      roleActor,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      const groups = new StudioGroupConfigurationsPage(auditor.page, config);
      await waitForPermissionCheck(auditor.page, COURSE_PAGE_PERMISSIONS.groupConfigurations, () =>
        groups.goto(auditor.courseKey),
      );

      await expect(groups.addContentGroupButton).toHaveCount(0);
      const name = `E2E auditor group ${suffixOf(testInfo.testId)}`;

      expect(
        await writeStatus(createContentGroups(auditor.request, config, auditor.courseKey, [name])),
      ).toBe(403);
      expect(
        (await fetchGroupConfigurations(page.request, config, auditor.courseKey)).flatMap((entry) =>
          entry.groups.map((group) => group.name),
        ),
      ).not.toContain(name);
    });
  },
);
