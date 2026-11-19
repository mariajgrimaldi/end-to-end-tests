import type { APIRequestContext } from '@playwright/test';

import { expect, test } from '../../../src/fixtures';
import {
  acceptSync,
  buildSection,
  commitLibrary,
  fetchDownstream,
  fetchDownstreamsSummary,
  importLibraryContent,
  libraryOlx,
  listDownstreams,
  publishLibraryBlock,
  setLibraryBlockOlx,
} from '../../../src/api';
import { TIMEOUTS, type AppConfig } from '../../../src/config';
import type { SeededLibrary } from '../../../src/fixtures';
import { seedScopeAssignments, waitForSyncAvailable } from '../../../src/steps';
import { STUDIO_AUTHZ_TAGS } from './helpers';

/**
 * Library updates in a course under AuthZ: who may see that a linked library
 * item has a new version, and who may bring it into the course.
 *
 * Reading the course's updates takes `courses.view_library_updates`, which a
 * Course Auditor holds; syncing one takes `courses.manage_library_updates` on
 * the course, which Course Editor, Course Staff and Course Admin hold, and no
 * role on the library itself. The library belongs to the worker author, and
 * every actor here is granted a course role only.
 */
test.describe(
  'Studio under AuthZ — library updates',
  { tag: ['@regression', ...STUDIO_AUTHZ_TAGS, '@content-libraries', '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * A course block linked to the seeded library's text block, with a newer
     * published library version waiting to be synced. Built by the worker
     * author, who administers both the course and the library.
     */
    const linkedBlockWithUpdate = async (
      request: APIRequestContext,
      config: AppConfig,
      courseKey: string,
      library: SeededLibrary,
      marker: string,
    ): Promise<{ readonly locator: string; readonly newText: string }> => {
      const { text } = library.blocks;
      const section = await buildSection(request, config, courseKey, marker, {
        subsections: [{ units: [{ blocks: [] }] }],
      });
      const unitKey = section.units[0]?.usageKey ?? '';
      await setLibraryBlockOlx(
        request,
        config,
        text.id,
        libraryOlx.html(text.display_name, `${marker} v1`),
      );
      await commitLibrary(request, config, library.libraryKey);
      const imported = await importLibraryContent(request, config, {
        parentLocator: unitKey,
        category: 'html',
        libraryContentKey: text.id,
      });
      const newText = `${marker} v2`;
      await setLibraryBlockOlx(
        request,
        config,
        text.id,
        libraryOlx.html(text.display_name, newText),
      );
      await publishLibraryBlock(request, config, text.id);
      const available = await waitForSyncAvailable(request, config, imported.locator);
      expect(available.satisfied, JSON.stringify(available.last)).toBe(true);
      return { locator: imported.locator, newText };
    };

    test('lists library updates as a course auditor but cannot sync them', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      resyncStudioAuthor,
      seededLibrary,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      await resyncStudioAuthor();
      const linked = await linkedBlockWithUpdate(
        page.request,
        config,
        courseKey,
        seededLibrary,
        `E2E auditor sync ${testInfo.testId.slice(-6)}`,
      );
      const auditor = await roleOnlyCast('courseAuditor');
      await seedScopeAssignments(
        page.request,
        config,
        courseKey,
        [auditor.identity.username],
        ['course_auditor'],
      );

      const rows = await listDownstreams(auditor.request, config, courseKey);
      expect(rows.find((row) => row.downstream_usage_key === linked.locator)?.ready_to_sync).toBe(
        true,
      );
      expect(await fetchDownstreamsSummary(auditor.request, config, courseKey)).toBeDefined();
      // The sync view answers a reader without the manage permission as if the
      // link did not exist, rather than with 403.
      await expect(acceptSync(auditor.request, config, linked.locator)).rejects.toMatchObject({
        status: 404,
      });
      expect((await fetchDownstream(page.request, config, linked.locator)).ready_to_sync).toBe(
        true,
      );
    });

    test('refuses library updates to an account with no course role', async ({
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const outsider = await roleOnlyCast('outsider');

      await expect(listDownstreams(outsider.request, config, courseKey)).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        fetchDownstreamsSummary(outsider.request, config, courseKey),
      ).rejects.toMatchObject({ status: 403 });
    });

    for (const actor of [
      { part: 'courseEditor', role: 'course_editor', title: 'a course editor' },
      { part: 'courseStaff', role: 'course_staff', title: 'course staff' },
      { part: 'courseAdmin', role: 'course_admin', title: 'a course admin' },
    ] as const) {
      test(`syncs a library update as ${actor.title} with no library role`, async ({
        page,
        config,
        authzTarget,
        studioAuthorSession,
        resyncStudioAuthor,
        seededLibrary,
        roleOnlyCast,
      }, testInfo) => {
        void studioAuthorSession;
        const courseKey = authzTarget.courseKey;
        await resyncStudioAuthor();
        const linked = await linkedBlockWithUpdate(
          page.request,
          config,
          courseKey,
          seededLibrary,
          `E2E ${actor.part} sync ${testInfo.testId.slice(-6)}`,
        );
        const member = await roleOnlyCast(actor.part);
        await seedScopeAssignments(
          page.request,
          config,
          courseKey,
          [member.identity.username],
          [actor.role],
        );

        await acceptSync(member.request, config, linked.locator);
        const synced = await fetchDownstream(page.request, config, linked.locator);
        expect(synced.ready_to_sync).toBe(false);
        expect(synced.version_synced).toBe(synced.version_available);
      });
    }
  },
);
