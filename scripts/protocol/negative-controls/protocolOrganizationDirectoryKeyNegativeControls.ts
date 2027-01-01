import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const ORGANIZATION_DIRECTORY_KEY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/OrganizationDirectoryKey",
    `
    organization-directory-key-kept-on-shrink | RotateOnShrink=FALSE | RemovedAdminLacksCurrentKey | A directory write that removes an admin must rotate the organization key, or the removed admin still holds the current key (#2903 P18).
    organization-directory-key-always-rotates | KeepWhenVerifiable=FALSE | action:EpochHeldUnlessShrink | A directory write that removes no admin keeps the key epoch while the writer can verify the held key; a builder that always rotates loses that (#2903 P18).
    `,
  );
