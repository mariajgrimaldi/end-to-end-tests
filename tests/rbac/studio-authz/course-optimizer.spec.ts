import { expect, test } from '../../../src/fixtures';
import { fetchLinkCheckStatus, startLinkCheck } from '../../../src/api';
import { TIMEOUTS } from '../../../src/config';
import { seedScopeAssignments } from '../../../src/steps';
import { STUDIO_AUTHZ_TAGS } from './helpers';

/**
 * The course optimizer's broken-link scan under AuthZ. Starting a scan and
 * reading its results take `courses.edit_course_content`, which a Course Editor
 * holds and a Course Auditor does not. The scan runs as a background task, so
 * the cases assert the views' answers and not the scan's findings.
 */
test.describe(
  'Studio under AuthZ — course optimizer',
  { tag: ['@regression', ...STUDIO_AUTHZ_TAGS, '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    test('runs the course optimizer as a course editor', async ({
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

      expect((await startLinkCheck(editor.request, config, courseKey)).LinkCheckStatus).toBe(
        'Pending',
      );
      expect(await fetchLinkCheckStatus(editor.request, config, courseKey)).toBeDefined();
    });

    test('refuses the course optimizer to a course auditor', async ({
      page,
      config,
      authzTarget,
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

      await expect(startLinkCheck(auditor.request, config, courseKey)).rejects.toMatchObject({
        status: 403,
      });
      await expect(fetchLinkCheckStatus(auditor.request, config, courseKey)).rejects.toMatchObject({
        status: 403,
      });
    });
  },
);
