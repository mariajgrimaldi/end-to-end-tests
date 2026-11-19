import { expect, test } from '../../../src/fixtures';
import { enrollInCourseViaApi, searchGradebook } from '../../../src/api';
import { TIMEOUTS } from '../../../src/config';
import { seedScopeAssignments } from '../../../src/steps';

/**
 * The LMS gradebook of a course under AuthZ. Before it grades the users it
 * lists, the gradebook prefetches their course roles, legacy and AuthZ alike;
 * a listed user whose only role comes from AuthZ is the case under test. The
 * course's AuthZ admin (the worker author) searches the gradebook for that
 * user's username, so the user is the only one the prefetch sees. The user holds Course
 * Staff, a role the prefetch maps back to a legacy one, and comes from the
 * role-only cast: a course creator holds a legacy `CourseAccessRole` row, which
 * takes the prefetch down a different path.
 */
test.describe(
  'LMS under AuthZ — gradebook',
  // `@studio` and `@author`: the course is built in Studio and the reader is
  // the worker author, its AuthZ admin. No MFE is driven.
  { tag: ['@regression', '@studio', '@author', '@rbac', '@rbac-course-role-checks'] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    test('loads the gradebook when it lists a user who holds only an AuthZ role', async ({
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
      await enrollInCourseViaApi(staff.request, config, courseKey);

      const rows = await searchGradebook(page.request, config, courseKey, staff.identity.username);
      expect(rows.map((row) => row.username)).toEqual([staff.identity.username]);
    });
  },
);
