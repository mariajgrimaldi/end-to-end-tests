import type { APIRequestContext } from '@playwright/test';

import { expect } from '../../../src/fixtures';
import {
  buildSection,
  createXBlock,
  duplicateXBlock,
  fetchContainerChildren,
  fetchCourseIndex,
  fetchXBlock,
  fetchXBlockOutline,
  moveXBlock,
  publishXBlock,
  updateXBlock,
} from '../../../src/api';
import { STUDIO_OUTLINE_PAGE_SELECTORS, TIMEOUTS, type AppConfig } from '../../../src/config';
import { StudioCourseOutlinePage } from '../../../src/pages/studio/course-outline.page';
import {
  COURSE_OUTLINE_PERMISSIONS,
  waitForPermissionCheck,
} from '../../../src/pages/studio/course-permissions.block';
import { UnitPublishControls } from '../../../src/pages/studio/unit-publish-controls.block';
import {
  ROLE_NAME,
  STUDIO_COURSE_ROLE_TAGS,
  suffixOf,
  test,
  writeStatus,
  type StudioCourseRole,
} from './helpers';

/**
 * Course Editor and Course Auditor open the course, change its content, and
 * publish or discard a change (`new-tests.md`: "Open the course", "Create and
 * edit content", "Publish and discard changes").
 *
 * Course Editor holds `courses.edit_course_content` and not
 * `courses.publish_course_content`, and Course Auditor holds neither
 * (openedx-authz `role_extensions.yaml:73-111`). Studio checks the first for
 * every xblock write and the second for a write that only publishes or
 * discards (openedx-platform `xblock_storage_handlers/view_handlers.py:205-230`).
 * The authoring MFE hides what the role may not do, so each case asserts the
 * page first and then that the platform refuses the same write when the role
 * sends it anyway.
 */

/** The two roles, in the order the cases list them. */
const ROLES: readonly StudioCourseRole[] = ['course_editor', 'course_auditor'];

/**
 * Builds a published unit of the test's own and renames it as the worker
 * author, so it holds an unpublished change that Publish would push and
 * Discard Changes would drop. Returns the unit's usage key.
 */
async function unitWithDraftChange(
  author: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  label: string,
): Promise<string> {
  const section = await buildSection(author, config, courseKey, label, {
    subsections: [{ units: [{ blocks: ['html'] }] }],
  });
  const unitKey = section.units[0]?.usageKey ?? '';
  await publishXBlock(author, config, unitKey);
  await updateXBlock(author, config, unitKey, { metadata: { display_name: `${label} draft` } });
  return unitKey;
}

test.describe(
  'Course Editor and Course Auditor in Studio: content',
  { tag: [...STUDIO_COURSE_ROLE_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    for (const role of ROLES) {
      /**
       * Both roles hold `courses.view_course`, which is what Studio home lists
       * courses by and what the outline needs (openedx-platform
       * `contentstore/views/course.py:844-945`).
       */
      test(`${ROLE_NAME[role]} finds the course in Studio home and opens its outline`, async ({
        config,
        roleActor,
      }) => {
        const actor = await roleActor(role);
        const outline = new StudioCourseOutlinePage(actor.page, config);

        await actor.studioHomePage.goto();
        const card = actor.studioHomePage.courseCardLink(actor.courseKey);
        await expect(card).toBeVisible({ timeout: TIMEOUTS.navigation });
        await card.click();
        await outline.waitForCourse(actor.courseKey);

        await expect(outline.courseLockUp).toBeVisible();
        expect(await fetchCourseIndex(actor.request, config, actor.courseKey)).toBeDefined();
      });
    }

    /**
     * Course Editor's edits all need `courses.edit_course_content`. The unit
     * page offers the add-component tiles to a role that holds it
     * (frontend-app-authoring `src/course-unit/CourseUnit.tsx:388`), and the
     * writes go through the xblock API the outline and unit page call.
     */
    test('Course Editor adds a component, edits it, duplicates the unit and moves the copy', async ({
      page,
      config,
      roleActor,
    }, testInfo) => {
      const editor = await roleActor('course_editor');
      const suffix = suffixOf(testInfo.testId);
      const source = await buildSection(
        page.request,
        config,
        editor.courseKey,
        `E2E editor source ${suffix}`,
        { subsections: [{ units: [{ blocks: [] }] }] },
      );
      const target = await buildSection(
        page.request,
        config,
        editor.courseKey,
        `E2E editor target ${suffix}`,
        { subsections: [{ units: [] }] },
      );
      const unitKey = source.units[0]?.usageKey ?? '';
      const sourceParent = source.subsections[0]?.usageKey ?? '';
      const targetParent = target.subsections[0]?.usageKey ?? '';

      await editor.unitPage.goto(unitKey);
      await expect(editor.unitPage.addComponentTiles().first()).toBeVisible({
        timeout: TIMEOUTS.navigation,
      });

      const component = await createXBlock(editor.request, config, {
        parentLocator: unitKey,
        category: 'html',
      });
      const text = `<p>E2E edited by the editor ${suffix}</p>`;
      await updateXBlock(editor.request, config, component, { data: text });
      const copy = await duplicateXBlock(editor.request, config, {
        parentLocator: sourceParent,
        sourceLocator: unitKey,
      });
      await moveXBlock(editor.request, config, {
        sourceLocator: copy,
        parentLocator: targetParent,
      });

      expect(
        (await fetchContainerChildren(page.request, config, unitKey)).map(
          (child) => child.block_id,
        ),
      ).toContain(component);
      expect((await fetchXBlock(page.request, config, component)).data).toContain(text);
      const childrenOf = async (parent: string): Promise<string[]> =>
        (await fetchXBlockOutline(page.request, config, parent)).child_info?.children.map(
          (child) => child.id,
        ) ?? [];
      expect(await childrenOf(targetParent)).toContain(copy);
      expect(await childrenOf(sourceParent)).not.toContain(copy);
    });

    /**
     * Course Auditor lacks `courses.edit_course_content`, so the outline shows
     * no New section button, no card menu and no rename button
     * (frontend-app-authoring `src/course-outline/OutlineTree.tsx:186`,
     * `card-header/CardHeader.tsx:293,332`), and the unit page shows no
     * add-component tiles (`src/course-unit/CourseUnit.tsx:388`).
     */
    test('Course Auditor sees no option to add, edit, duplicate or move content', async ({
      page,
      config,
      roleActor,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      const suffix = suffixOf(testInfo.testId);
      const source = await buildSection(
        page.request,
        config,
        auditor.courseKey,
        `E2E auditor source ${suffix}`,
        { subsections: [{ units: [{ blocks: ['html'] }] }] },
      );
      const target = await buildSection(
        page.request,
        config,
        auditor.courseKey,
        `E2E auditor target ${suffix}`,
        { subsections: [{ units: [] }] },
      );
      const unitKey = source.units[0]?.usageKey ?? '';
      const blockKey = source.blocks[0]?.usageKey ?? '';
      const sourceParent = source.subsections[0]?.usageKey ?? '';
      const targetParent = target.subsections[0]?.usageKey ?? '';
      const outline = new StudioCourseOutlinePage(auditor.page, config);
      const outlineControl = (selector: string) => auditor.page.locator(selector);

      await waitForPermissionCheck(auditor.page, COURSE_OUTLINE_PERMISSIONS, () =>
        outline.goto(auditor.courseKey),
      );
      await expect(outline.sectionCards.first()).toBeVisible({ timeout: TIMEOUTS.navigation });
      await expect(outlineControl(STUDIO_OUTLINE_PAGE_SELECTORS.newSectionButton)).toHaveCount(0);
      await expect(outlineControl(STUDIO_OUTLINE_PAGE_SELECTORS.sectionMenuButton)).toHaveCount(0);
      await expect(outlineControl(STUDIO_OUTLINE_PAGE_SELECTORS.sectionEditButton)).toHaveCount(0);

      await waitForPermissionCheck(auditor.page, COURSE_OUTLINE_PERMISSIONS, () =>
        auditor.unitPage.goto(unitKey),
      );
      await expect(auditor.unitPage.addComponentTiles()).toHaveCount(0);

      const refused = {
        add: await writeStatus(
          createXBlock(auditor.request, config, { parentLocator: unitKey, category: 'html' }),
        ),
        edit: await writeStatus(
          updateXBlock(auditor.request, config, blockKey, { data: `<p>E2E ${suffix}</p>` }),
        ),
        duplicate: await writeStatus(
          duplicateXBlock(auditor.request, config, {
            parentLocator: sourceParent,
            sourceLocator: unitKey,
          }),
        ),
        move: await writeStatus(
          moveXBlock(auditor.request, config, {
            sourceLocator: unitKey,
            parentLocator: targetParent,
          }),
        ),
      };
      expect(refused).toEqual({ add: 403, edit: 403, duplicate: 403, move: 403 });
    });

    /**
     * Course Editor sees no Publish button, since the sidebar shows it only
     * with `courses.publish_course_content` (frontend-app-authoring
     * `legacy-sidebar/components/sidebar-footer/ActionButtons.tsx:34`). The
     * sidebar still shows Discard Changes, which needs only
     * `courses.edit_course_content` there (`ActionButtons.tsx:44`), and the
     * case clicks it. The platform treats a discard as a pure publish action
     * and refuses it without the publish permission (openedx-platform
     * `view_handlers.py:219-228`), so the change stays.
     */
    test('Course Editor does not see Publish and is refused Discard Changes', async ({
      page,
      config,
      roleActor,
    }, testInfo) => {
      const editor = await roleActor('course_editor');
      const label = `E2E editor publish ${suffixOf(testInfo.testId)}`;
      const unitKey = await unitWithDraftChange(page.request, config, editor.courseKey, label);
      const controls = new UnitPublishControls(editor.page, config);

      await controls.goto(unitKey);
      await expect(controls.discardButton).toBeVisible({ timeout: TIMEOUTS.navigation });
      await expect(controls.publishButton).toHaveCount(0);
      const discard = await controls.discardChanges();
      expect(discard.status()).toBe(403);

      expect(await writeStatus(publishXBlock(editor.request, config, unitKey))).toBe(403);
      expect((await fetchXBlockOutline(page.request, config, unitKey)).has_changes).toBe(true);
    });

    /**
     * Course Auditor holds neither content permission, so the sidebar shows
     * neither control (`ActionButtons.tsx:34,44`) and the platform refuses
     * both writes.
     */
    test('Course Auditor sees neither Publish nor Discard Changes', async ({
      page,
      config,
      roleActor,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      const label = `E2E auditor publish ${suffixOf(testInfo.testId)}`;
      const unitKey = await unitWithDraftChange(page.request, config, auditor.courseKey, label);
      const controls = new UnitPublishControls(auditor.page, config);

      await controls.goto(unitKey);
      await expect(controls.publishButton).toHaveCount(0);
      await expect(controls.discardButton).toHaveCount(0);

      const refused = {
        publish: await writeStatus(publishXBlock(auditor.request, config, unitKey)),
        discard: await writeStatus(
          updateXBlock(auditor.request, config, unitKey, { publish: 'discard_changes' }),
        ),
      };
      expect(refused).toEqual({ publish: 403, discard: 403 });
      expect((await fetchXBlockOutline(page.request, config, unitKey)).has_changes).toBe(true);
    });
  },
);
