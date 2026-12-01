import { expect } from '../../../src/fixtures';
import { fetchCourseDetails, updateCourseDetails } from '../../../src/api';
import { TIMEOUTS, type AppConfig } from '../../../src/config';
import {
  COURSE_PAGE_PERMISSIONS,
  StudioCoursePermissions,
  waitForPermissionCheck,
} from '../../../src/pages/studio/course-permissions.block';
import { StudioScheduleDetailsPage } from '../../../src/pages/studio/settings/schedule-details.page';
import { STUDIO_COURSE_ROLE_TAGS, test, writeStatus, type StudioRoleActor } from './helpers';

/**
 * Course Editor and Course Auditor on Settings > Schedule & Details
 * (`new-tests.md`: "Change the schedule and details").
 *
 * Course Editor holds `courses.edit_details` and not `courses.edit_schedule`.
 * Course Auditor holds only `courses.view_schedule_and_details`
 * (openedx-authz `role_extensions.yaml:73-111`). The platform checks
 * `edit_schedule` when a write changes a date and `edit_details` when it
 * changes anything else (openedx-platform
 * `contentstore/rest_api/v1/views/course_details.py:27-95,228-250`, and the
 * same in `v3`). The page shows a Course Editor the dates read-only with an
 * alert of the Schedule section, and a Course Auditor the whole page
 * read-only with the page's alert (frontend-app-authoring
 * `schedule-and-details/index.tsx:175,249,294-295`,
 * `schedule-section/index.jsx:51,125-129`).
 */

/** Opens Schedule & Details as `actor` and waits for the page's permission answer. */
async function openScheduleAndDetails(
  actor: StudioRoleActor,
  config: AppConfig,
): Promise<{ details: StudioScheduleDetailsPage; permissions: StudioCoursePermissions }> {
  const details = new StudioScheduleDetailsPage(actor.page, config);
  await waitForPermissionCheck(actor.page, COURSE_PAGE_PERMISSIONS.scheduleAndDetails, () =>
    details.goto(actor.courseKey),
  );
  return { details, permissions: new StudioCoursePermissions(actor.page, config) };
}

/**
 * An enrollment start that differs from `current`, so the write is a schedule
 * change. The platform classifies a write by the fields whose value changes,
 * and a date equal to the stored one would be read as a details write.
 */
function anotherEnrollmentStart(current: string | null | undefined): string {
  return (current ?? '').includes('2001-02-03') ? '2002-03-04T00:00:00Z' : '2001-02-03T00:00:00Z';
}

/** An effort value that differs from `current`, so the write is a details change. */
function anotherEffort(current: string | null | undefined): string {
  return current === '04:30' ? '05:45' : '04:30';
}

test.describe(
  'Course Editor and Course Auditor in Studio: schedule and details',
  { tag: [...STUDIO_COURSE_ROLE_TAGS] },
  () => {
    test.describe.configure({ timeout: TIMEOUTS.contentTest });

    /**
     * Course Editor lacks `courses.edit_schedule`, so the Schedule section
     * shows its alert with the dates disabled, and the platform refuses a
     * date change.
     */
    test('Course Editor sees the schedule read-only and cannot change it', async ({
      page,
      config,
      roleActor,
    }) => {
      const editor = await roleActor('course_editor');
      const { details, permissions } = await openScheduleAndDetails(editor, config);

      await expect(permissions.scheduleViewOnlyAlert).toBeVisible();
      await expect(details.startDate).toBeDisabled();
      const before = await fetchCourseDetails(page.request, config, editor.courseKey);

      expect(
        await writeStatus(
          updateCourseDetails(editor.request, config, editor.courseKey, {
            enrollment_start: anotherEnrollmentStart(before.enrollment_start),
          }),
        ),
      ).toBe(403);
      expect(
        (await fetchCourseDetails(page.request, config, editor.courseKey)).enrollment_start,
      ).toBe(before.enrollment_start);
    });

    /**
     * Course Editor holds `courses.edit_details`, so the details fields stay
     * editable and the page's save of a new effort value lands.
     */
    test('Course Editor edits and saves the course details', async ({
      page,
      config,
      roleActor,
    }) => {
      const editor = await roleActor('course_editor');
      const { details } = await openScheduleAndDetails(editor, config);
      const effort = anotherEffort(
        (await fetchCourseDetails(page.request, config, editor.courseKey)).effort,
      );

      await details.setEffort(effort);
      expect((await details.save()).status).toBe(200);

      expect((await fetchCourseDetails(page.request, config, editor.courseKey)).effort).toBe(
        effort,
      );
    });

    /**
     * Course Auditor holds neither edit permission, so the page shows its
     * view-only alert with the dates disabled, and the platform refuses a date
     * change.
     */
    test('Course Auditor sees the schedule read-only and cannot change it', async ({
      page,
      config,
      roleActor,
    }) => {
      const auditor = await roleActor('course_auditor');
      const { details, permissions } = await openScheduleAndDetails(auditor, config);

      await expect(permissions.viewOnlyAlert.first()).toBeVisible();
      await expect(details.startDate).toBeDisabled();
      const before = await fetchCourseDetails(page.request, config, auditor.courseKey);

      expect(
        await writeStatus(
          updateCourseDetails(auditor.request, config, auditor.courseKey, {
            enrollment_start: anotherEnrollmentStart(before.enrollment_start),
          }),
        ),
      ).toBe(403);
      expect(
        (await fetchCourseDetails(page.request, config, auditor.courseKey)).enrollment_start,
      ).toBe(before.enrollment_start);
    });

    /**
     * Course Auditor lacks `courses.edit_details`, so the details fields are
     * disabled (`requirements-section/index.jsx:78`), and the platform refuses
     * a details change.
     */
    test('Course Auditor sees the details read-only and cannot change them', async ({
      page,
      config,
      roleActor,
    }) => {
      const auditor = await roleActor('course_auditor');
      const { details, permissions } = await openScheduleAndDetails(auditor, config);

      await expect(permissions.viewOnlyAlert.first()).toBeVisible();
      await expect(details.effort).toBeDisabled();
      const before = await fetchCourseDetails(page.request, config, auditor.courseKey);

      expect(
        await writeStatus(
          updateCourseDetails(auditor.request, config, auditor.courseKey, {
            effort: anotherEffort(before.effort),
          }),
        ),
      ).toBe(403);
      expect((await fetchCourseDetails(page.request, config, auditor.courseKey)).effort).toBe(
        before.effort,
      );
    });
  },
);
