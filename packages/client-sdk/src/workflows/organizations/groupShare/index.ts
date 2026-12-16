// Sharing a container with a group commits a grant to the group's principal
// policy and re-wraps the container under it.

export { createRuntimeCurrentGroupShare } from "./runtimeCurrentGroupShare";

export { shareRemoteContainerWithGroup } from "./shareWithGroup";
