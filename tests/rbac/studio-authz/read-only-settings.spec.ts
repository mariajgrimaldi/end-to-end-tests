import type { APIRequestContext } from '@playwright/test';

import { expect, test } from '../../../src/fixtures';
import {
  canI,
  createCertificate,
  createContentGroups,
  fetchAdvancedSettings,
  fetchCertificateConfiguration,
  fetchGroupConfigurations,
  fetchGroupConfigurationsCanManage,
  fetchProctoredExamSettings,
  fetchProctoringErrors,
  openGroupConfigurationsPage,
  updateAdvancedSettings,
  updateProctoredExamSettings,
} from '../../../src/api';
import { TIMEOUTS, type AppConfig } from '../../../src/config';
import type { RoleOnlyCastPart, StudioColleague } from '../../../src/fixtures';
import { seedScopeAssignments } from '../../../src/steps';
import { STUDIO_AUTHZ_TAGS } from './helpers';

/**
 * The settings surfaces a course role may read without changing them: advanced
 * settings, certificates, group configurations and proctored exam settings.
 *
 * openedx-authz 1.23.0 gives Course Auditor and Course Editor a `view_*`
 * permission for each of these, and the platform checks it for reads and the
 * matching `manage_*` permission for writes. Each case drives the surface's API
 * **as the role** and reads the outcome back as the worker author, who is the
 * course's AuthZ admin.
 *
 * The proctoring cases read and change course settings only, so they need no
 * proctoring provider: they run with the platform's default (`null`) provider,
 * unlike TC-00637, which enables proctored exams.
 */
test.describe(
  'Studio under AuthZ — read-only settings',
  { tag: ['@regression', ...STUDIO_AUTHZ_TAGS, '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /** A cast member holding exactly `role` on the course under test. */
    const castAs = async (
      roleOnlyCast: (part: RoleOnlyCastPart) => Promise<StudioColleague>,
      request: APIRequestContext,
      config: AppConfig,
      courseKey: string,
      part: RoleOnlyCastPart,
      role: string,
    ): Promise<StudioColleague> => {
      const member = await roleOnlyCast(part);
      await seedScopeAssignments(request, config, courseKey, [member.identity.username], [role]);
      return member;
    };

    /**
     * openedx-authz 1.23.0 gives all four course roles the view permission of
     * each settings surface, and the manage permission only to the roles whose
     * job it is: Course Editor manages group configurations and library updates,
     * Course Staff and Course Admin manage all four.
     */
    for (const actor of [
      {
        part: 'courseAuditor',
        role: 'course_auditor',
        title: 'a course auditor',
        manages: [] as string[],
      },
      {
        part: 'courseEditor',
        role: 'course_editor',
        title: 'a course editor',
        manages: ['group_configurations', 'library_updates'],
      },
      {
        part: 'courseStaff',
        role: 'course_staff',
        title: 'course staff',
        manages: ['advanced_settings', 'certificates', 'group_configurations', 'library_updates'],
      },
      {
        part: 'courseAdmin',
        role: 'course_admin',
        title: 'a course admin',
        manages: ['advanced_settings', 'certificates', 'group_configurations', 'library_updates'],
      },
    ] as const) {
      test(`gives ${actor.title} the settings view permissions, and only the manage ones of its role`, async ({
        page,
        config,
        authzTarget,
        studioAuthorSession,
        roleOnlyCast,
      }) => {
        void studioAuthorSession;
        const courseKey = authzTarget.courseKey;
        const member = await castAs(
          roleOnlyCast,
          page.request,
          config,
          courseKey,
          actor.part,
          actor.role,
        );

        const surfaces = [
          'advanced_settings',
          'certificates',
          'group_configurations',
          'library_updates',
        ];
        const readings: Record<string, boolean> = {};
        const expected: Record<string, boolean> = {};
        for (const surface of surfaces) {
          for (const verb of ['view', 'manage']) {
            const action = `courses.${verb}_${surface}`;
            readings[action] = await canI(member.request, config, action, courseKey);
            expected[action] =
              verb === 'view' || (actor.manages as readonly string[]).includes(surface);
          }
        }
        expect(readings).toEqual(expected);
      });
    }

    test('reads advanced settings as a course auditor but cannot change them', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseAuditor',
        'course_auditor',
      );
      const before = (await fetchAdvancedSettings(page.request, config, courseKey))
        .display_coursenumber?.value;

      expect(
        (await fetchAdvancedSettings(auditor.request, config, courseKey)).display_coursenumber
          ?.value,
      ).toBe(before);
      await expect(
        updateAdvancedSettings(auditor.request, config, courseKey, {
          display_coursenumber: `E2E auditor ${testInfo.testId.slice(-6)}`,
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        (await fetchAdvancedSettings(page.request, config, courseKey)).display_coursenumber?.value,
      ).toBe(before);
    });

    test('reads advanced settings as a course editor but cannot change them', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const editor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseEditor',
        'course_editor',
      );
      const before = (await fetchAdvancedSettings(page.request, config, courseKey))
        .display_coursenumber?.value;

      expect(
        (await fetchAdvancedSettings(editor.request, config, courseKey)).display_coursenumber
          ?.value,
      ).toBe(before);
      await expect(
        updateAdvancedSettings(editor.request, config, courseKey, {
          display_coursenumber: `E2E editor ${testInfo.testId.slice(-6)}`,
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        (await fetchAdvancedSettings(page.request, config, courseKey)).display_coursenumber?.value,
      ).toBe(before);
    });

    test('reads proctoring errors as a course auditor', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseAuditor',
        'course_auditor',
      );

      // The Advanced Settings page reads this on load, so an auditor who may read
      // advanced settings must be able to read it too.
      expect(
        (await fetchProctoringErrors(auditor.request, config, courseKey)).proctoring_errors,
      ).toEqual((await fetchProctoringErrors(page.request, config, courseKey)).proctoring_errors);
    });

    test('changes advanced settings as course staff', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const staff = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseStaff',
        'course_staff',
      );

      const display = `E2E staff ${testInfo.testId.slice(-6)}`;
      await updateAdvancedSettings(staff.request, config, courseKey, {
        display_coursenumber: display,
      });
      expect(
        (await fetchAdvancedSettings(page.request, config, courseKey)).display_coursenumber?.value,
      ).toBe(display);
    });

    test('reads certificates as a course auditor but cannot create one', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseAuditor',
        'course_auditor',
      );

      expect(
        (await fetchCertificateConfiguration(auditor.request, config, courseKey)).canManage,
      ).toBe(false);
      const name = `E2E auditor certificate ${testInfo.testId.slice(-6)}`;
      await expect(
        createCertificate(auditor.request, config, courseKey, { name, signatories: [] }),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        (await fetchCertificateConfiguration(page.request, config, courseKey)).certificates.map(
          (row) => row.name,
        ),
      ).not.toContain(name);
    });

    test('reads certificates as a course editor but cannot create one', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const editor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseEditor',
        'course_editor',
      );

      expect(
        (await fetchCertificateConfiguration(editor.request, config, courseKey)).canManage,
      ).toBe(false);
      const name = `E2E editor certificate ${testInfo.testId.slice(-6)}`;
      await expect(
        createCertificate(editor.request, config, courseKey, { name, signatories: [] }),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        (await fetchCertificateConfiguration(page.request, config, courseKey)).certificates.map(
          (row) => row.name,
        ),
      ).not.toContain(name);
    });

    test('manages certificates as course staff', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const staff = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseStaff',
        'course_staff',
      );

      expect(
        (await fetchCertificateConfiguration(staff.request, config, courseKey)).canManage,
      ).toBe(true);
      const name = `E2E staff certificate ${testInfo.testId.slice(-6)}`;
      await createCertificate(staff.request, config, courseKey, { name, signatories: [] });
      expect(
        (await fetchCertificateConfiguration(page.request, config, courseKey)).certificates.map(
          (row) => row.name,
        ),
      ).toContain(name);
    });

    test('reads group configurations as a course auditor but cannot create one', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseAuditor',
        'course_auditor',
      );

      expect(await fetchGroupConfigurationsCanManage(auditor.request, config, courseKey)).toBe(
        false,
      );
      const groupName = `E2E auditor group ${testInfo.testId.slice(-6)}`;
      await expect(
        createContentGroups(auditor.request, config, courseKey, [groupName]),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        (await fetchGroupConfigurations(page.request, config, courseKey)).flatMap((entry) =>
          entry.groups.map((group) => group.name),
        ),
      ).not.toContain(groupName);
    });

    test('manages group configurations as a course editor', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }, testInfo) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const editor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseEditor',
        'course_editor',
      );

      expect(await fetchGroupConfigurationsCanManage(editor.request, config, courseKey)).toBe(true);
      const groupName = `E2E editor group ${testInfo.testId.slice(-6)}`;
      await createContentGroups(editor.request, config, courseKey, [groupName]);
      expect(
        (await fetchGroupConfigurations(page.request, config, courseKey)).flatMap((entry) =>
          entry.groups.map((group) => group.name),
        ),
      ).toContain(groupName);
    });

    test('opens the group configurations page as a course auditor', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseAuditor',
        'course_auditor',
      );

      // Studio's own URL for the page sends a reader on to the authoring MFE's
      // page; it used to refuse anyone without the manage permission.
      const opened = await openGroupConfigurationsPage(auditor.request, config, courseKey);
      expect(opened.status).toBe(302);
      expect(opened.location).toContain(courseKey);
    });

    test('reads proctored exam settings as a course auditor but cannot change them', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const auditor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseAuditor',
        'course_auditor',
      );

      const settings = await fetchProctoredExamSettings(auditor.request, config, courseKey);
      expect(settings).toEqual(await fetchProctoredExamSettings(page.request, config, courseKey));
      await expect(
        updateProctoredExamSettings(auditor.request, config, courseKey, {
          ...settings,
          allow_proctoring_opt_out: !settings.allow_proctoring_opt_out,
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(
        (await fetchProctoredExamSettings(page.request, config, courseKey))
          .allow_proctoring_opt_out,
      ).toBe(settings.allow_proctoring_opt_out);
    });

    test('changes proctored exam settings as course staff', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const staff = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseStaff',
        'course_staff',
      );

      const settings = await fetchProctoredExamSettings(staff.request, config, courseKey);
      const wanted = !settings.allow_proctoring_opt_out;
      await updateProctoredExamSettings(staff.request, config, courseKey, {
        ...settings,
        allow_proctoring_opt_out: wanted,
      });
      expect(
        (await fetchProctoredExamSettings(page.request, config, courseKey))
          .allow_proctoring_opt_out,
      ).toBe(wanted);
    });

    test('changes proctored exam settings as a course editor', async ({
      page,
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const editor = await castAs(
        roleOnlyCast,
        page.request,
        config,
        courseKey,
        'courseEditor',
        'course_editor',
      );

      // `allow_proctoring_opt_out` was reserved for global staff; under AuthZ the
      // manage permission (`manage_pages_and_resources`) is enough.
      const settings = await fetchProctoredExamSettings(editor.request, config, courseKey);
      const wanted = !settings.allow_proctoring_opt_out;
      await updateProctoredExamSettings(editor.request, config, courseKey, {
        ...settings,
        allow_proctoring_opt_out: wanted,
      });
      expect(
        (await fetchProctoredExamSettings(page.request, config, courseKey))
          .allow_proctoring_opt_out,
      ).toBe(wanted);
    });

    test('refuses the settings surfaces to an account with no course role', async ({
      config,
      authzTarget,
      studioAuthorSession,
      roleOnlyCast,
    }) => {
      void studioAuthorSession;
      const courseKey = authzTarget.courseKey;
      const outsider = await roleOnlyCast('outsider');

      await expect(
        fetchAdvancedSettings(outsider.request, config, courseKey),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        fetchCertificateConfiguration(outsider.request, config, courseKey),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        fetchGroupConfigurations(outsider.request, config, courseKey),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        fetchProctoredExamSettings(outsider.request, config, courseKey),
      ).rejects.toMatchObject({ status: 403 });
    });
  },
);
