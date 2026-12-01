import { test as base } from '../../../src/fixtures';
import type { StudioColleague } from '../../../src/fixtures';
import { AccountNotConfiguredError, provisionAuthorSession } from '../../../src/accounts';
import {
  authStateFile,
  isUsableStateFile,
  newCleanBrowserContext,
  newCleanRequestContext,
} from '../../../src/auth';
import { ApiError, acceptAgreement, type LearnerIdentity } from '../../../src/api';
import { TIMEOUTS, getConfig, type AppConfig } from '../../../src/config';
import { StudioHomePage } from '../../../src/pages/studio/home/studio-home.page';
import { StudioUnitPage } from '../../../src/pages/studio/unit.page';
import { LibraryPage, LibraryPickerDialog } from '../../../src/pages/studio/library';
import { seedScopeAssignments } from '../../../src/steps';
import { STUDIO_AUTHZ_TAGS } from '../studio-authz/helpers';

/**
 * Course Editor and Course Auditor in Studio, the two course roles Willow adds
 * (openedx-authz `applets/course_authoring/schema/role_extensions.yaml:73-111`).
 * Course Editor edits content, files, grading, details, group configurations,
 * tags, pages and updates. Course Auditor holds only the `view_*` permissions.
 *
 * Every spec here runs on the worker's AuthZ course (`authzTarget`), which the
 * worker already put under `authz.enable_course_authoring`, and gives one cast
 * account the role under test there. They carry `@rbac`, so a release without
 * it skips.
 */
export const STUDIO_COURSE_ROLE_TAGS: string[] = ['@regression', ...STUDIO_AUTHZ_TAGS];

/** The two roles these specs cover, by their openedx-authz key. */
export type StudioCourseRole = 'course_editor' | 'course_auditor';

/** A role's display name in a test title, as `new-tests.md` writes it. */
export const ROLE_NAME: Readonly<Record<StudioCourseRole, string>> = {
  course_editor: 'Course Editor',
  course_auditor: 'Course Auditor',
};

/** A cast account that holds one of the two roles on the course under test. */
export interface StudioRoleActor extends StudioColleague {
  /** The course the role is held on. */
  readonly courseKey: string;
}

interface RoleCastWorkerFixtures {
  /**
   * One account per role per worker, signed into the LMS and Studio, following
   * the `rbacCast` rule. An account plays only the role it is cast for, so reusing
   * it across tests changes nothing a test reads. The shared `rbacCast` has no
   * part for these two roles, so this worker fixture casts them the same way.
   */
  studioRoleCast: (role: StudioCourseRole) => Promise<StudioColleague>;
}

interface RoleCastTestFixtures {
  /**
   * The cast account of `role`, with `role` assigned on the worker's AuthZ
   * course. Assigning is idempotent, so every test of a role asks for it and
   * shares the same account and course.
   */
  roleActor: (role: StudioCourseRole) => Promise<StudioRoleActor>;
}

/**
 * The suite's `test` with the two role casts added. Specs under this folder
 * import `test` from here and everything else from `src/`.
 */
export const test = base.extend<RoleCastTestFixtures, RoleCastWorkerFixtures>({
  studioRoleCast: [
    async ({ playwright, browser }, use) => {
      const config = getConfig();
      const cast = new Map<StudioCourseRole, StudioColleague>();

      await use(async (role) => {
        const existing = cast.get(role);
        if (existing !== undefined) return existing;

        const request = await newCleanRequestContext(playwright.request);
        const staffState = authStateFile('staff');
        let identity: LearnerIdentity;
        try {
          identity = await provisionAuthorSession(request, config, {
            adminStorageState: isUsableStateFile(staffState) ? staffState : undefined,
          });
        } catch (error) {
          if (error instanceof AccountNotConfiguredError) {
            // skip-kind: suite-config
            base.skip(true, error.message);
          }
          throw error;
        }
        const context = await newCleanBrowserContext(browser);
        await context.addCookies((await request.storageState()).cookies);
        const castPage = await context.newPage();
        const member: StudioColleague = {
          identity,
          request,
          context,
          page: castPage,
          libraryPage: new LibraryPage(castPage, config),
          unitPage: new StudioUnitPage(castPage, config),
          libraryPicker: new LibraryPickerDialog(castPage, config),
          studioHomePage: new StudioHomePage(castPage, config),
        };
        cast.set(role, member);
        return member;
      });

      for (const member of cast.values()) {
        await member.context.close();
        await member.request.dispose();
      }
    },
    { scope: 'worker', timeout: TIMEOUTS.studioSetup },
  ],

  roleActor: async (
    { page, config, authzTarget, studioAuthorSession, resyncStudioAuthor, studioRoleCast },
    use,
  ) => {
    void studioAuthorSession;
    await use(async (role) => {
      const member = await studioRoleCast(role);
      await seedScopeAssignments(
        page.request,
        config,
        authzTarget.courseKey,
        [member.identity.username],
        [role],
      );
      // Provisioning an account can rotate the worker author's Studio session,
      // and the author's own writes in the test need it live again.
      await resyncStudioAuthor();
      return { ...member, courseKey: authzTarget.courseKey };
    });
  },
});

/**
 * The HTTP status a Studio write answered, which is `200` when the helper
 * returned and the status of the `ApiError` it threw otherwise. A spec that expects a refusal reads
 * several writes this way and compares them in one assertion, so a failure
 * names every write that was let through.
 */
export async function writeStatus(write: Promise<unknown>): Promise<number> {
  try {
    await write;
    return 200;
  } catch (error) {
    if (error instanceof ApiError) return error.status;
    throw error;
  }
}

/** A short suffix unique to the test, for the names of what it creates. */
export function suffixOf(testId: string): string {
  return testId.slice(-6);
}

/**
 * Accepts every upload agreement the worker seeded, as `actor`. While an
 * agreement is outstanding the Files page disables itself whole
 * (CONVENTIONS.md, "Tagging, the authoring sidebar, and course files"), which
 * would hide the very controls a Files case reads. Acceptance is per user, so
 * the role's account accepts for itself.
 */
export async function acceptUploadAgreementsAs(
  actor: StudioRoleActor,
  config: AppConfig,
  agreementTypes: readonly string[],
): Promise<void> {
  for (const type of agreementTypes) {
    await acceptAgreement(actor.request, config, type);
  }
}

/** A one-pixel PNG, so an upload carries a real file without a fixture on disk. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
