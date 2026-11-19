import { expect, test } from '../../../src/fixtures';
import { buildSection, copyToClipboard, fetchContainer } from '../../../src/api';
import { STUDIO_UNIT_PAGE_SELECTORS, TAG_DRAWER_SELECTORS, TIMEOUTS } from '../../../src/config';
import { seedScopeAssignments } from '../../../src/steps';
import { STUDIO_AUTHZ_TAGS } from './helpers';

/**
 * The unit page under AuthZ: who may open a unit, which actions its component
 * cards offer, and who may copy it to the clipboard.
 *
 * The unit page's model (`container_handler`) and its component previews check
 * `courses.view_course`, which a Course Auditor holds, so the auditor reads the
 * unit; the card's action area (Edit, the three-dot menu) needs
 * `courses.edit_course_content`, and its "Manage Tags" item
 * `courses.manage_tags`, so it is offered to a Course Editor and not to the
 * auditor. Each case builds its own section in the worker's AuthZ course.
 */
test.describe(
  'Studio under AuthZ — units',
  { tag: ['@regression', ...STUDIO_AUTHZ_TAGS, '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    test('opens a unit as a course auditor, without the component action menu', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const section = await buildSection(
        page.request,
        config,
        courseKey,
        `E2E auditor unit ${testInfo.testId.slice(-6)}`,
        { subsections: [{ units: [{ blocks: ['html'] }] }] },
      );
      const unitKey = section.units[0]?.usageKey ?? '';
      const blockKey = section.blocks[0]?.usageKey ?? '';
      const auditor = await roleOnlyCast('courseAuditor');
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [auditor.identity.username],
        ['course_auditor'],
      );

      expect((await fetchContainer(auditor.request, config, unitKey)).xblock_info.id).toBe(unitKey);
      await auditor.unitPage.goto(unitKey);
      await expect(auditor.unitPage.component(blockKey)).toBeAttached({
        timeout: TIMEOUTS.navigation,
      });
      await expect(auditor.unitPage.componentHeader(blockKey)).toBeAttached();
      await expect(
        auditor.unitPage
          .componentHeader(blockKey)
          .locator(STUDIO_UNIT_PAGE_SELECTORS.componentHeaderActions),
      ).toHaveCount(0);
    });

    test(
      'shows a course editor the component edit actions, Manage Tags included',
      { tag: '@taxonomies' },
      async ({ page, config, authzTarget, studioAuthorSession, roleOnlyCast }, testInfo) => {
        void studioAuthorSession;
        const courseKey = authzTarget.courseKey;
        const section = await buildSection(
          page.request,
          config,
          courseKey,
          `E2E editor unit ${testInfo.testId.slice(-6)}`,
          { subsections: [{ units: [{ blocks: ['html'] }] }] },
        );
        const unitKey = section.units[0]?.usageKey ?? '';
        const blockKey = section.blocks[0]?.usageKey ?? '';
        const editor = await roleOnlyCast('courseEditor');
        await seedScopeAssignments(
          page.request,
          config,
          courseKey,
          [editor.identity.username],
          ['course_editor'],
        );

        await editor.unitPage.goto(unitKey);
        const header = editor.unitPage.componentHeader(blockKey);
        await expect(header.locator(STUDIO_UNIT_PAGE_SELECTORS.componentEditButton)).toBeVisible({
          timeout: TIMEOUTS.navigation,
        });
        await editor.unitPage.openComponentMenu(blockKey);
        await expect(
          header.locator(STUDIO_UNIT_PAGE_SELECTORS.componentDuplicateItem),
        ).toBeVisible();
        await expect(header.locator(STUDIO_UNIT_PAGE_SELECTORS.componentCopyItem)).toBeVisible();
        await editor.unitPage.chooseComponentManageTags(blockKey);
        await expect(editor.page.locator(TAG_DRAWER_SELECTORS.drawer)).toBeVisible();
      },
    );

    test('copies a unit to the clipboard as a course editor', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const section = await buildSection(
        page.request,
        config,
        courseKey,
        `E2E editor clipboard ${testInfo.testId.slice(-6)}`,
        { subsections: [{ units: [{ blocks: ['html'] }] }] },
      );
      const unitKey = section.units[0]?.usageKey ?? '';
      const editor = await roleOnlyCast('courseEditor');
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [editor.identity.username],
        ['course_editor'],
      );

      const clipboard = await copyToClipboard(editor.request, config, unitKey);
      expect(clipboard.source_usage_key).toBe(unitKey);
      expect(clipboard.content?.block_type).toBe('vertical');
    });

    test('copies a unit to the clipboard as a course auditor', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const section = await buildSection(
        page.request,
        config,
        courseKey,
        `E2E auditor clipboard ${testInfo.testId.slice(-6)}`,
        { subsections: [{ units: [{ blocks: ['html'] }] }] },
      );
      const unitKey = section.units[0]?.usageKey ?? '';
      const auditor = await roleOnlyCast('courseAuditor');
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [auditor.identity.username],
        ['course_auditor'],
      );

      // Copying reads the unit, so it takes `courses.view_course`, which an
      // auditor holds.
      const clipboard = await copyToClipboard(auditor.request, config, unitKey);
      expect(clipboard.source_usage_key).toBe(unitKey);
      expect(clipboard.content?.block_type).toBe('vertical');
    });

    test('refuses a unit and its copy to an account with no course role', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const section = await buildSection(
        page.request,
        config,
        courseKey,
        `E2E outsider unit ${testInfo.testId.slice(-6)}`,
        { subsections: [{ units: [{ blocks: ['html'] }] }] },
      );
      const unitKey = section.units[0]?.usageKey ?? '';
      const outsider = await roleOnlyCast('outsider');

      await expect(fetchContainer(outsider.request, config, unitKey)).rejects.toMatchObject({
        status: 403,
      });
      await expect(copyToClipboard(outsider.request, config, unitKey)).rejects.toMatchObject({
        status: 403,
      });
    });
  },
);
