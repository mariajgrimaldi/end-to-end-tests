import { expect, test } from '../../../src/fixtures';
import { assignRole, fetchInstructorCourse, fetchStudioHome, revokeRole } from '../../../src/api';
import { TIMEOUTS } from '../../../src/config';
import { STUDIO_AUTHZ_TAGS } from './helpers';

/**
 * Platform-wide course roles: an assignment on `course-v1:*`, which applies to
 * every course on the instance. The legacy role checks still used by Studio
 * home and the instructor dashboard read AuthZ assignments through a
 * compatibility layer, and these cases are about that layer honouring a
 * platform-wide scope.
 *
 * Only an administrator may assign a platform-wide role, so the assignment
 * runs on the admin's LMS session, and it is removed when the case ends: it
 * would otherwise follow the account into every course the run creates.
 */
const PLATFORM_COURSE_SCOPE = 'course-v1:*';

test.describe(
  'Studio under AuthZ — platform-wide roles',
  { tag: ['@regression', ...STUDIO_AUTHZ_TAGS, '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    // Studio home lists the organizations a user may create libraries in through
    // `OrgStaffRole().get_orgs_for_user`, which has no course to read the AuthZ
    // flag for, so it takes the AuthZ path only where the flag is on for the
    // whole site (`rbac-global`). That path is where a `course-v1:*` assignment
    // used to crash the page.
    test(
      'opens Studio home for platform-wide course staff',
      { tag: '@rbac-global' },
      async ({ config, studioAuthorSession, adminLms, roleOnlyCast }) => {
        void studioAuthorSession;
        const staff = await roleOnlyCast('platformStaff');
        const assignment = {
          role: 'course_staff',
          scopes: [PLATFORM_COURSE_SCOPE],
          users: [staff.identity.username],
        };
        await adminLms((session) => assignRole(session, config, assignment));
        try {
          expect(await fetchStudioHome(staff.request, config)).toBeDefined();
        } finally {
          await adminLms((session) =>
            revokeRole(session, config, {
              role: assignment.role,
              scope: PLATFORM_COURSE_SCOPE,
              users: assignment.users,
            }),
          );
        }
      },
    );

    test(
      'opens the instructor dashboard of any course as a platform-wide course admin',
      { tag: '@instructor-dashboard' },
      async ({ config, authzTarget, studioAuthorSession, adminLms, roleOnlyCast }) => {
        void studioAuthorSession;
        const courseKey = authzTarget.courseKey;
        const admin = await roleOnlyCast('platformAdmin');
        const assignment = {
          role: 'course_admin',
          scopes: [PLATFORM_COURSE_SCOPE],
          users: [admin.identity.username],
        };
        await adminLms((session) => assignRole(session, config, assignment));
        try {
          expect(
            (await fetchInstructorCourse(admin.request, config, courseKey)).tabs.length,
          ).toBeGreaterThan(0);
        } finally {
          await adminLms((session) =>
            revokeRole(session, config, {
              role: assignment.role,
              scope: PLATFORM_COURSE_SCOPE,
              users: assignment.users,
            }),
          );
        }
      },
    );
  },
);
