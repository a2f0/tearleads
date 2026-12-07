// Reserve half of the API's 1024 same-KEK write-history budget for ordinary
// mutations. This absolute epoch ceiling does not reset when a container
// rekeys. `@tearleads/core` holds a re-citation to it
// (`MAX_CONTAINER_RECITATION_EPOCH` in `keying/container/grants`).
export const MAX_CONTAINER_RECITATION_EPOCH = 512;
