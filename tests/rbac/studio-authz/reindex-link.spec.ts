import { expect, test } from '../../../src/fixtures';
import { COURSE_INDEX_PATH, fetchCourseIndex } from '../../../src/api';
import { STUDIO_OUTLINE_PAGE_SELECTORS, TIMEOUTS } from '../../../src/config';
import { seedScopeAssignments } from '../../../src/steps';
import { STUDIO_AUTHZ_TAGS } from './helpers';

/**
 * The outline's Reindex link under AuthZ. On a course with AuthZ on, the link
 * follows the same rule as the reindex itself, `courses.publish_course_content`:
 * Course Staff holds it without being global staff, and a Course Editor does
 * not. The course index's `reindex_link` decides; the outline's Reindex button
 * is the rendering of it.
 */
test.describe(
  'Studio under AuthZ — reindex link',
  { tag: ['@regression', ...STUDIO_AUTHZ_TAGS, '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    test('offers course staff the reindex link without global staff', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const staff = await roleOnlyCast('courseStaff');
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [staff.identity.username],
        ['course_staff'],
      );

      expect((await fetchCourseIndex(staff.request, config, courseKey)).reindex_link).toBe(
        `/course/${courseKey}/search_reindex`,
      );
      await staff.page.goto(`${config.mfeUrls.authoring}/course/${courseKey}`, {
        waitUntil: 'domcontentloaded',
      });
      await expect(staff.page.locator(STUDIO_OUTLINE_PAGE_SELECTORS.reindexButton)).toBeVisible({
        timeout: TIMEOUTS.navigation,
      });
    });

    test('hides the reindex link from a course editor', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const editor = await roleOnlyCast('courseEditor');
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [editor.identity.username],
        ['course_editor'],
      );

      expect((await fetchCourseIndex(editor.request, config, courseKey)).reindex_link).toBeNull();
      // The outline renders its header from the course index; wait for that
      // answer before reading the button's absence.
      await Promise.all([
        editor.page.waitForResponse((response) => response.url().includes(COURSE_INDEX_PATH), {
          timeout: TIMEOUTS.navigation,
        }),
        editor.page.goto(`${config.mfeUrls.authoring}/course/${courseKey}`, {
          waitUntil: 'domcontentloaded',
        }),
      ]);
      await expect(editor.page.locator(STUDIO_OUTLINE_PAGE_SELECTORS.reindexButton)).toHaveCount(0);
    });
  },
);
