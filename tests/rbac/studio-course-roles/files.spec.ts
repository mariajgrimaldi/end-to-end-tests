import type { APIRequestContext } from '@playwright/test';

import { expect } from '../../../src/fixtures';
import {
  deleteAsset,
  fetchAllAssets,
  setAssetLock,
  uploadAsset,
  type CourseAsset,
} from '../../../src/api';
import { STUDIO_FILES_SELECTORS, TIMEOUTS, type AppConfig } from '../../../src/config';
import { FilesPage } from '../../../src/pages/studio/files/files.page';
import {
  COURSE_PAGE_PERMISSIONS,
  StudioCoursePermissions,
  waitForPermissionCheck,
} from '../../../src/pages/studio/course-permissions.block';
import { waitForWrite } from '../../../src/pages/studio/wait-for-write';
import {
  PNG,
  STUDIO_COURSE_ROLE_TAGS,
  acceptUploadAgreementsAs,
  suffixOf,
  test,
  writeStatus,
  type StudioRoleActor,
} from './helpers';

/**
 * Course Editor and Course Auditor on Content > Files & Uploads
 * (`new-tests.md`: "Manage files").
 *
 * Course Editor holds `courses.create_files` and `courses.edit_files` and not
 * `courses.delete_files`. Course Auditor holds only `courses.view_files`
 * (openedx-authz `role_extensions.yaml:73-111`). On the asset endpoint
 * Studio checks create for an upload, edit for a lock and delete for a
 * delete (openedx-platform
 * `contentstore/asset_storage_handlers.py:101-142`). The Files page hides
 * "Add files" without create and each file's lock and delete entries without
 * edit and delete (frontend-app-authoring `files-and-videos/generic/FileMenu.tsx:38,75`,
 * `table-components/TableActions.jsx:94`). Each test checks one capability of
 * one role. It reads what the page offers, and then what the platform does
 * with the write.
 */

/**
 * The links of a file's open actions menu. Only Delete has a test id, so the
 * other entries are counted as the Files page object already reads them.
 */
const OPEN_MENU_LINKS = STUDIO_FILES_SELECTORS.openMenuLink;

/**
 * Uploads a file of the test's own as the worker author and returns it, so a
 * role has a file to lock, delete or list that no other test touches.
 */
async function authorFile(
  author: APIRequestContext,
  config: AppConfig,
  courseKey: string,
  name: string,
): Promise<CourseAsset> {
  return uploadAsset(author, config, courseKey, { name, mimeType: 'image/png', buffer: PNG });
}

/**
 * Opens the Files page as `actor` and waits for the page's permission answer,
 * then narrows the list to `name` so the file's card is on screen whatever
 * else the course holds.
 */
async function openFiles(
  actor: StudioRoleActor,
  config: AppConfig,
  name: string,
): Promise<FilesPage> {
  const files = new FilesPage(actor.page, config);
  await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.files, () =>
    files.goto(actor.courseKey),
  );
  await files.search(name);
  return files;
}

test.describe(
  'Course Editor and Course Auditor in Studio: files',
  { tag: [...STUDIO_COURSE_ROLE_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /** Course Editor holds `courses.create_files`, so it is offered Add files and the upload lands. */
    test('Course Editor uploads a file', async ({
      page,
      config,
      roleActor,
      seededUploadAgreements,
    }, testInfo) => {
      const editor = await roleActor('course_editor');
      await acceptUploadAgreementsAs(editor, config, seededUploadAgreements.types);
      const suffix = suffixOf(testInfo.testId);
      const seed = `e2e-editor-seed-${suffix}.png`;
      await authorFile(page.request, config, editor.courseKey, seed);
      const files = await openFiles(editor, config, seed);
      const permissions = new StudioCoursePermissions(editor.page, config);

      await expect(permissions.addControl('files')).toBeVisible();
      const name = `e2e-editor-upload-${suffix}.png`;
      const upload = await waitForWrite(
        editor.page,
        { method: 'POST', urlIncludes: '/assets/', timeout: TIMEOUTS.contentWrite },
        () => files.upload([{ name, mimeType: 'image/png', buffer: PNG }]),
      );

      expect(upload.ok()).toBe(true);
      expect(
        (await fetchAllAssets(page.request, config, editor.courseKey)).map(
          (asset) => asset.display_name,
        ),
      ).toContain(name);
    });

    /** Course Editor holds `courses.edit_files`, which is what locking a file checks. */
    test('Course Editor locks a file', async ({
      page,
      config,
      roleActor,
      seededUploadAgreements,
    }, testInfo) => {
      const editor = await roleActor('course_editor');
      await acceptUploadAgreementsAs(editor, config, seededUploadAgreements.types);
      const name = `e2e-editor-lock-${suffixOf(testInfo.testId)}.png`;
      const asset = await authorFile(page.request, config, editor.courseKey, name);
      const files = await openFiles(editor, config, name);

      await files.toggleLock(asset.id);

      expect(
        (await fetchAllAssets(page.request, config, editor.courseKey)).find(
          (row) => row.display_name === name,
        )?.locked,
      ).toBe(true);
    });

    /**
     * Course Editor lacks `courses.delete_files`, so the file's menu has no
     * Delete, and the platform refuses the delete when the role sends it.
     */
    test('Course Editor does not see Delete and cannot delete a file', async ({
      page,
      config,
      roleActor,
      seededUploadAgreements,
    }, testInfo) => {
      const editor = await roleActor('course_editor');
      await acceptUploadAgreementsAs(editor, config, seededUploadAgreements.types);
      const name = `e2e-editor-delete-${suffixOf(testInfo.testId)}.png`;
      const asset = await authorFile(page.request, config, editor.courseKey, name);
      const files = await openFiles(editor, config, name);

      await files.openItemMenu(asset.id);
      await expect(editor.page.locator(OPEN_MENU_LINKS).first()).toBeVisible();
      await expect(editor.page.locator(STUDIO_FILES_SELECTORS.deleteMenuItem)).toHaveCount(0);

      expect(await writeStatus(deleteAsset(editor.request, config, editor.courseKey, asset))).toBe(
        403,
      );
      expect(
        (await fetchAllAssets(page.request, config, editor.courseKey)).map(
          (row) => row.display_name,
        ),
      ).toContain(name);
    });

    /**
     * Course Auditor holds `courses.view_files` and not `courses.create_files`,
     * so it sees the course's files and no Add files, and the platform refuses
     * its upload.
     */
    test('Course Auditor sees the files and cannot add one', async ({
      page,
      config,
      roleActor,
      seededUploadAgreements,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      await acceptUploadAgreementsAs(auditor, config, seededUploadAgreements.types);
      const suffix = suffixOf(testInfo.testId);
      const listed = `e2e-auditor-listed-${suffix}.png`;
      const asset = await authorFile(page.request, config, auditor.courseKey, listed);
      const files = await openFiles(auditor, config, listed);
      const permissions = new StudioCoursePermissions(auditor.page, config);

      await expect(files.card(asset.id)).toBeVisible();
      await expect(permissions.addControl('files')).toHaveCount(0);

      const refused = `e2e-auditor-upload-${suffix}.png`;
      expect(
        await writeStatus(
          uploadAsset(auditor.request, config, auditor.courseKey, {
            name: refused,
            mimeType: 'image/png',
            buffer: PNG,
          }),
        ),
      ).toBe(403);
      expect(
        (await fetchAllAssets(page.request, config, auditor.courseKey)).map(
          (row) => row.display_name,
        ),
      ).not.toContain(refused);
    });

    /**
     * Course Auditor lacks `courses.edit_files`, so the file's menu offers
     * only the file's details (`FileMenu.tsx:38-66` hides the copy, lock and
     * download entries), and the platform refuses the lock.
     */
    test('Course Auditor sees no option to lock a file and cannot lock it', async ({
      page,
      config,
      roleActor,
      seededUploadAgreements,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      await acceptUploadAgreementsAs(auditor, config, seededUploadAgreements.types);
      const name = `e2e-auditor-lock-${suffixOf(testInfo.testId)}.png`;
      const asset = await authorFile(page.request, config, auditor.courseKey, name);
      const files = await openFiles(auditor, config, name);

      await files.openItemMenu(asset.id);
      await expect(auditor.page.locator(OPEN_MENU_LINKS)).toHaveCount(1);

      expect(
        await writeStatus(setAssetLock(auditor.request, config, auditor.courseKey, asset, true)),
      ).toBe(403);
      expect(
        (await fetchAllAssets(page.request, config, auditor.courseKey)).find(
          (row) => row.display_name === name,
        )?.locked,
      ).toBe(false);
    });

    /**
     * Course Auditor lacks `courses.delete_files`, so the file's menu has no
     * Delete, and the platform refuses the delete.
     */
    test('Course Auditor sees no option to delete a file and cannot delete it', async ({
      page,
      config,
      roleActor,
      seededUploadAgreements,
    }, testInfo) => {
      const auditor = await roleActor('course_auditor');
      await acceptUploadAgreementsAs(auditor, config, seededUploadAgreements.types);
      const name = `e2e-auditor-delete-${suffixOf(testInfo.testId)}.png`;
      const asset = await authorFile(page.request, config, auditor.courseKey, name);
      const files = await openFiles(auditor, config, name);

      await files.openItemMenu(asset.id);
      await expect(auditor.page.locator(OPEN_MENU_LINKS).first()).toBeVisible();
      await expect(auditor.page.locator(STUDIO_FILES_SELECTORS.deleteMenuItem)).toHaveCount(0);

      expect(
        await writeStatus(deleteAsset(auditor.request, config, auditor.courseKey, asset)),
      ).toBe(403);
      expect(
        (await fetchAllAssets(page.request, config, auditor.courseKey)).map(
          (row) => row.display_name,
        ),
      ).toContain(name);
    });
  },
);
