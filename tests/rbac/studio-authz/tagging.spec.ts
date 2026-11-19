import { expect, test } from '../../../src/fixtures';
import { fetchObjectTags, setObjectTags } from '../../../src/api';
import { TIMEOUTS } from '../../../src/config';
import { TAG, seedScopeAssignments } from '../../../src/steps';
import { STUDIO_AUTHZ_TAGS } from './helpers';

/**
 * Tagging the course itself under AuthZ. Whether a user may tag a course is
 * decided by the content-tagging rule `can_tag_object`, which checks
 * `courses.manage_tags` on a course with AuthZ on. A Course Editor holds that
 * permission and nothing legacy, so its write lands only when the rule asks
 * AuthZ.
 */
test.describe(
  'Studio under AuthZ — tagging',
  { tag: ['@regression', ...STUDIO_AUTHZ_TAGS, '@taxonomies', '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    test('tags the course as a course editor', async ({
      page,
      config,
      authzTarget,
      authoringTaxonomy,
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

      const tag = TAG.childOneA;
      await setObjectTags(editor.request, config, courseKey, authoringTaxonomy.taxonomy.id, [tag]);
      const applied = await fetchObjectTags(page.request, config, courseKey);
      expect(applied.flatMap((entry) => entry.tags.map((row) => row.value))).toContain(tag);
    });

    test('refuses tagging the course to a course auditor', async ({
      page,
      config,
      authzTarget,
      authoringTaxonomy,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await roleOnlyCast('courseAuditor');
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [auditor.identity.username],
        ['course_auditor'],
      );

      const tag = TAG.childOneB;
      await expect(
        setObjectTags(auditor.request, config, courseKey, authoringTaxonomy.taxonomy.id, [tag]),
      ).rejects.toMatchObject({ status: 403 });
      const applied = await fetchObjectTags(page.request, config, courseKey);
      expect(applied.flatMap((entry) => entry.tags.map((row) => row.value))).not.toContain(tag);
    });
  },
);
