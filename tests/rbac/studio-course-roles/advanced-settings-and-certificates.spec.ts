import { expect } from '../../../src/fixtures';
import {
  createCertificate,
  fetchAdvancedSettings,
  fetchCertificateConfiguration,
  updateAdvancedSettings,
} from '../../../src/api';
import { TIMEOUTS } from '../../../src/config';
import {
  COURSE_PAGE_PERMISSIONS,
  StudioCoursePermissions,
  waitForPermissionCheck,
} from '../../../src/pages/studio/course-permissions.block';
import { StudioAdvancedSettingsPage } from '../../../src/pages/studio/settings/advanced-settings.page';
import { StudioCertificatesPage } from '../../../src/pages/studio/settings/certificates.page';
import {
  ROLE_NAME,
  STUDIO_COURSE_ROLE_TAGS,
  suffixOf,
  test,
  writeStatus,
  type StudioCourseRole,
} from './helpers';

/**
 * Course Editor and Course Auditor on Settings > Advanced Settings and
 * Settings > Certificates (`new-tests.md`: "Change advanced settings and
 * certificates").
 *
 * Both roles hold `courses.view_advanced_settings` and
 * `courses.view_certificates`, and neither holds
 * `courses.manage_advanced_settings` or `courses.manage_certificates`
 * (openedx-authz `role_extensions.yaml:73-111`). Both pages then show the
 * view-only alert at the top (frontend-app-authoring
 * `advanced-settings/AdvancedSettings.tsx:202,248`,
 * `certificates/layout/MainLayout.tsx:44`). Each test checks one page for one
 * role. It reads the alert, and then what the platform does with the write.
 */

/** The two roles, in the order the case lists them. */
const ROLES: readonly StudioCourseRole[] = ['course_editor', 'course_auditor'];

test.describe(
  'Course Editor and Course Auditor in Studio: advanced settings and certificates',
  { tag: [...STUDIO_COURSE_ROLE_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    for (const role of ROLES) {
      /**
       * Saving advanced settings checks `courses.manage_advanced_settings` on
       * a course under AuthZ (openedx-platform `common/djangoapps/student/auth.py:218-222`,
       * `rest_api/v0/views/advanced_settings.py:191`), so the page renders its
       * fields disabled and the platform refuses the save.
       */
      test(`${ROLE_NAME[role]} sees Advanced Settings read-only and cannot change a value`, async ({
        page,
        config,
        roleActor,
      }, testInfo) => {
        const actor = await roleActor(role);
        const advanced = new StudioAdvancedSettingsPage(actor.page, config);
        const permissions = new StudioCoursePermissions(actor.page, config);
        await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.advancedSettings, () =>
          advanced.goto(actor.courseKey),
        );

        await expect(permissions.viewOnlyAlert).toBeVisible();
        await expect(advanced.field('displayName')).toBeDisabled();
        const before = (await fetchAdvancedSettings(page.request, config, actor.courseKey))
          .display_coursenumber?.value;

        expect(
          await writeStatus(
            updateAdvancedSettings(actor.request, config, actor.courseKey, {
              display_coursenumber: `E2E ${role} ${suffixOf(testInfo.testId)}`,
            }),
          ),
        ).toBe(403);
        expect(
          (await fetchAdvancedSettings(page.request, config, actor.courseKey)).display_coursenumber
            ?.value,
        ).toEqual(before);
      });

      /**
       * Certificates shows the view-only alert without
       * `courses.manage_certificates`, and the platform refuses a new
       * certificate. The refusal comes from the certificate write handler's
       * legacy Studio write check (openedx-platform
       * `contentstore/views/certificates.py:58-66,137-141`), which neither role
       * passes because neither maps to a legacy course role.
       */
      test(`${ROLE_NAME[role]} sees Certificates read-only and cannot add a certificate`, async ({
        page,
        config,
        roleActor,
      }, testInfo) => {
        const actor = await roleActor(role);
        const certificates = new StudioCertificatesPage(actor.page, config);
        const permissions = new StudioCoursePermissions(actor.page, config);
        await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.certificates, () =>
          certificates.goto(actor.courseKey),
        );

        await expect(permissions.viewOnlyAlert).toBeVisible();
        const name = `E2E ${role} certificate ${suffixOf(testInfo.testId)}`;

        expect(
          await writeStatus(
            createCertificate(actor.request, config, actor.courseKey, { name, signatories: [] }),
          ),
        ).toBe(403);
        expect(
          (
            await fetchCertificateConfiguration(page.request, config, actor.courseKey)
          ).certificates.map((row) => row.name),
        ).not.toContain(name);
      });
    }
  },
);
