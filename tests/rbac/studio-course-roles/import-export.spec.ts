import { expect } from '../../../src/fixtures';
import { fetchImportState, startCourseExport } from '../../../src/api';
import { TIMEOUTS } from '../../../src/config';
import { StudioCourseOutlinePage } from '../../../src/pages/studio/course-outline.page';
import {
  COURSE_PAGE_PERMISSIONS,
  StudioCoursePermissions,
  waitForPermissionCheck,
} from '../../../src/pages/studio/course-permissions.block';
import {
  ROLE_NAME,
  STUDIO_COURSE_ROLE_TAGS,
  suffixOf,
  test,
  writeStatus,
  type StudioCourseRole,
} from './helpers';

/**
 * Course Editor and Course Auditor and the course header's Tools menu
 * (`new-tests.md`: "Import and export").
 *
 * Neither role holds `courses.import_course`, `courses.export_course` or
 * `courses.export_tags`, and both hold `courses.view_checklists`
 * (openedx-authz `role_extensions.yaml:73-111`). The Tools menu lists Import,
 * Export and Export Tags only with those permissions and Checklists with the
 * view one (frontend-app-authoring `header/hooks.tsx:150-199`), so Checklists
 * shows the menu was rendered from the role's answer. The import and export
 * endpoints check the same permissions (openedx-platform
 * `contentstore/views/import_export.py:91-97,286-292,366-372`).
 */

/** The two roles, in the order the case lists them. */
const ROLES: readonly StudioCourseRole[] = ['course_editor', 'course_auditor'];

test.describe(
  'Course Editor and Course Auditor in Studio: import and export',
  { tag: [...STUDIO_COURSE_ROLE_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    for (const role of ROLES) {
      /**
       * The menu offers neither import nor either export, and the platform
       * refuses the role an export and the import status, the two import and
       * export requests the suite can send without an archive.
       */
      test(`${ROLE_NAME[role]} does not see Import, Export or Export Tags`, async ({
        config,
        roleActor,
      }, testInfo) => {
        const actor = await roleActor(role);
        const outline = new StudioCourseOutlinePage(actor.page, config);
        const permissions = new StudioCoursePermissions(actor.page, config);
        await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.toolsMenu, () =>
          outline.goto(actor.courseKey),
        );

        await permissions.openToolsMenu();
        await expect(permissions.toolsMenuLink('checklists')).toBeVisible();
        await expect(permissions.toolsMenuLink('import')).toHaveCount(0);
        await expect(permissions.toolsMenuLink('export')).toHaveCount(0);
        await expect(permissions.toolsMenuLink('exportTags')).toHaveCount(0);

        const refused = {
          export: await writeStatus(startCourseExport(actor.request, config, actor.courseKey)),
          importStatus: await writeStatus(
            fetchImportState(
              actor.request,
              config,
              actor.courseKey,
              `e2e-${role}-${suffixOf(testInfo.testId)}.tar.gz`,
            ),
          ),
        };
        expect(refused).toEqual({ export: 403, importStatus: 403 });
      });
    }
  },
);
